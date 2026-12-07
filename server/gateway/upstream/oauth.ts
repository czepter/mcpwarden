/**
 * OAuth against an upstream MCP server (authorization code + PKCE, dynamic client registration, refresh).
 *
 * One encrypted JSON document per upstream holds the client registration, tokens, discovery state and the PKCE verifier; the
 * hash of the pending `state` is stored next to it so that the callback can find the row. The SDK drives the protocol
 * (`auth()` / transport `authProvider`); this file only supplies storage. Two modes:
 *  - interactive (start/callback of the connect flow): `redirectToAuthorization` captures the authorization URL,
 *  - runtime (pool connections): a needed redirect means the user has to reconnect, never a silent flow.
 */
import { createHash, randomBytes } from 'node:crypto'
import { auth, extractWWWAuthenticateParams, UnauthorizedError } from '@modelcontextprotocol/client'
import type { AuthProvider, OAuthClientInformationContext, OAuthClientMetadata, OAuthClientProvider, OAuthDiscoveryState, StoredOAuthClientInformation, StoredOAuthTokens } from '@modelcontextprotocol/client'
import { decryptSecret, encryptSecret } from '../crypto/secrets'
import { logger } from '../../utils/logger'
import { OAuthRefreshError, OAuthReauthError } from './errors'

export type OAuthData = {
  clientInfo?: StoredOAuthClientInformation
  tokens?: StoredOAuthTokens
  discovery?: OAuthDiscoveryState
  verifier?: string
}

export const OAUTH_STATE_TTL_MS = 10 * 60_000
const KIND = 'oauth'
export const hashState = (state: string) => createHash('sha256').update(state).digest('hex')

/** Row access (implemented by `GatewayRepo`); ciphertext only. */
export interface OAuthRows {
  getOAuth(userId: string, upstreamId: string): Promise<{ data: string | null } | null>
  saveOAuth(userId: string, upstreamId: string, p: { data: string | null, pending?: { stateHash: string, expiresAt: Date } | null, connected: boolean }): Promise<void>
  deleteOAuth(userId: string, upstreamId: string): Promise<void>
}

export class OAuthVault {
  constructor(private rows: OAuthRows, private masterKey: Buffer) {}
  private ctx = (upstreamId: string) => ({ upstreamId, kind: KIND, name: '' })
  async load(userId: string, upstreamId: string): Promise<OAuthData> {
    const r = await this.rows.getOAuth(userId, upstreamId)
    if (!r?.data) return {}
    return JSON.parse(decryptSecret(this.masterKey, userId, this.ctx(upstreamId), r.data)) as OAuthData
  }
  async save(userId: string, upstreamId: string, data: OAuthData, pending?: { stateHash: string, expiresAt: Date } | null) {
    const ciphertext = encryptSecret(this.masterKey, userId, this.ctx(upstreamId), JSON.stringify(data))
    await this.rows.saveOAuth(userId, upstreamId, { data: ciphertext, pending, connected: !!data.tokens })
  }
  async remove(userId: string, upstreamId: string) { await this.rows.deleteOAuth(userId, upstreamId) }
}

export type ProviderOptions = {
  vault: OAuthVault
  userId: string
  upstreamId: string
  redirectUrl: string
  /** true: the connect flow (captures the authorization URL); false: runtime, a redirect means "reconnect". */
  interactive: boolean
  /** Upstream slug for log lines (the id alone tells nobody which connection lost its login). */
  slug?: string
  /** Defaults to the structured logger; tests capture it. */
  log?: (msg: string, fields: Record<string, unknown>) => void
}

export class UpstreamOAuthProvider implements OAuthClientProvider {
  /** Set by `redirectToAuthorization` in interactive mode. */
  authorizationUrl: URL | null = null
  private data: OAuthData | null = null
  constructor(private o: ProviderOptions) {}

  private async d(): Promise<OAuthData> { return (this.data ??= await this.o.vault.load(this.o.userId, this.o.upstreamId)) }
  private async persist(pending?: { stateHash: string, expiresAt: Date } | null) { await this.o.vault.save(this.o.userId, this.o.upstreamId, await this.d(), pending) }

  get redirectUrl() { return this.o.redirectUrl }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'mcpwarden', redirect_uris: [this.o.redirectUrl], grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'], token_endpoint_auth_method: 'none',
    }
  }

  async state() {
    const s = randomBytes(32).toString('base64url')
    // Runtime: nobody can finish a flow, so nothing is stored (a stored `pending` would overwrite the state of a connect flow the user has open)
    if (this.o.interactive) await this.persist({ stateHash: hashState(s), expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS) })
    return s
  }
  async clientInformation(_ctx?: OAuthClientInformationContext) { return (await this.d()).clientInfo }
  async saveClientInformation(info: StoredOAuthClientInformation) { (await this.d()).clientInfo = info; await this.persist() }
  async tokens(_ctx?: OAuthClientInformationContext) { return (await this.d()).tokens }
  async saveTokens(tokens: StoredOAuthTokens) {
    const d = await this.d()
    d.tokens = tokens
    delete d.verifier // single use
    await this.persist()
  }
  async saveCodeVerifier(v: string) {
    (await this.d()).verifier = v
    if (this.o.interactive) await this.persist()
  }
  async codeVerifier() {
    const v = (await this.d()).verifier
    if (!v) throw new Error('no PKCE verifier stored')
    return v
  }
  async saveDiscoveryState(s: OAuthDiscoveryState) { (await this.d()).discovery = s; await this.persist() }
  async discoveryState() { return (await this.d()).discovery }
  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    const d = await this.d()
    const log = this.o.log ?? ((m, f) => logger.warn(m, f))
    const who = { upstream: this.o.slug ?? this.o.upstreamId, upstreamId: this.o.upstreamId, userId: this.o.userId, mode: this.o.interactive ? 'connect' : 'runtime', scope }
    if (scope === 'all' || scope === 'tokens') {
      // The SDK calls this after `invalid_grant`. If another actor rotated the refresh token in the meantime, the failed
      // refresh used a stale token and the session itself is fine: adopt the newer tokens instead of deleting them.
      const stored = (await this.o.vault.load(this.o.userId, this.o.upstreamId)).tokens
      if (stored?.refresh_token && stored.refresh_token !== d.tokens?.refresh_token) {
        d.tokens = stored
        log('upstream oauth: refresh lost a race, kept the newer session', who)
        return
      }
      log('upstream oauth: stored login deleted, the upstream has to be connected again', { ...who, hadRefresh: !!d.tokens?.refresh_token })
    }
    if (scope === 'all' || scope === 'client') delete d.clientInfo
    if (scope === 'all' || scope === 'tokens') delete d.tokens
    if (scope === 'all' || scope === 'verifier') delete d.verifier
    if (scope === 'all' || scope === 'discovery') delete d.discovery
    await this.persist()
  }
  redirectToAuthorization(url: URL) {
    if (!this.o.interactive) {
      // The SDK only gets here after a refresh did not yield tokens. With the refresh token still stored the refresh
      // failed transiently (token endpoint unreachable); only without one does the user have to connect again.
      throw this.data?.tokens?.refresh_token ? new OAuthRefreshError() : new OAuthReauthError()
    }
    this.authorizationUrl = url
  }
}

const flights = new Map<string, Promise<void>>()

/**
 * `AuthProvider` for a transport that serializes the token renewal per upstream. The SDK renews on every 401 on its own,
 * so parallel calls with an expired access token would each spend the same refresh token: with rotating refresh tokens
 * the first wins and the others get `invalid_grant`, which makes the SDK delete the session. Here concurrent 401s share
 * one renewal, and a renewal that failed for a transient reason is tried once more. A 401 that arrives just after a renewal
 * finished (its request still carried the replaced token) starts another one; that uses the new refresh token and is harmless.
 * `key` identifies the session (user and upstream), so providers of one upstream share the flight.
 */
export function singleFlightAuth(provider: OAuthClientProvider, key: string, retryDelayMs = 400): AuthProvider {
  const renew = async (ctx: Parameters<NonNullable<AuthProvider['onUnauthorized']>>[0]) => {
    const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(ctx.response)
    for (let attempt = 0; ; attempt++) {
      try {
        if (await auth(provider, { serverUrl: ctx.serverUrl, resourceMetadataUrl, scope, fetchFn: ctx.fetchFn }) !== 'AUTHORIZED') throw new UnauthorizedError()
        return
      } catch (e) {
        if (!(e instanceof OAuthRefreshError) || attempt > 0) throw e
        await new Promise(r => setTimeout(r, retryDelayMs))
      }
    }
  }
  return {
    token: async () => (await provider.tokens())?.access_token,
    onUnauthorized: (ctx) => {
      let p = flights.get(key)
      if (!p) {
        p = renew(ctx).finally(() => flights.delete(key))
        flights.set(key, p)
      }
      return p
    },
  }
}
