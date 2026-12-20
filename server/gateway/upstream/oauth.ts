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
import { auth, extractWWWAuthenticateParams, OAuthError, UnauthorizedError } from '@modelcontextprotocol/client'
import type { AuthProvider, OAuthClientInformationContext, OAuthClientMetadata, OAuthClientProvider, OAuthDiscoveryState, StoredOAuthClientInformation, StoredOAuthTokens } from '@modelcontextprotocol/client'
import { decryptSecret, encryptSecret } from '../crypto/secrets'
import { logger } from '../../utils/logger'
import { attachRefreshFailure, OAuthRefreshError, OAuthReauthError, type RefreshFailure } from './errors'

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

/** `joined`: how many 401s are served by this one renewal (more than one means parallel calls hit an expired token together). */
type Flight = { promise: Promise<void>, joined: number }
const flights = new Map<string, Flight>()

/** A renewal ran for this (user, upstream) this recently: the log line says so, because parallel renewals are what a rotating refresh token cannot take. */
export const RECENT_REFRESH_MS = 10_000

/** In-memory trail per session; it only explains the log (after a restart the first line reports `null` for "unknown"). */
type Activity = { lastRequestAt?: number, prevRequestAt?: number, lastRefreshOkAt?: number, lastFlightEndAt?: number }
const activity = new Map<string, Activity>()
const MAX_TRACKED = 5_000
const activityOf = (key: string): Activity => {
  let a = activity.get(key)
  if (!a) {
    if (activity.size >= MAX_TRACKED) activity.delete(activity.keys().next().value!)
    activity.set(key, (a = {}))
  }
  return a
}
/** Test hook: forget what the trail knows. */
export const resetRefreshActivity = () => activity.clear()

type FetchFn = (url: string | URL, init?: RequestInit) => Promise<Response>
/** What the token endpoint answered to one refresh request: status and OAuth error code only. */
type Seen = { ok: boolean, status?: number, error?: string }

/** OAuth error codes are short snake_case words; anything else in the body (descriptions, tokens) is ignored. */
async function oauthErrorCode(res: Response): Promise<string | undefined> {
  try {
    const body = JSON.parse((await res.clone().text()).slice(0, 4_000)) as { error?: unknown }
    return typeof body.error === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(body.error) ? body.error : undefined
  } catch { return undefined }
}

/**
 * Passes the SDK's `fetchFn` through and notes how the token endpoint answered each refresh request. The SDK swallows
 * that answer (it only reports `invalid_grant` on its console and then tries to authorize again), so this is the only
 * place where the real cause is still visible. It never changes a request or a response.
 */
function observeRefresh(base: FetchFn | undefined, seen: Seen[]): FetchFn {
  const f: FetchFn = base ?? fetch
  return async (url, init) => {
    const body = init?.body
    if (!(body instanceof URLSearchParams) || body.get('grant_type') !== 'refresh_token') return await f(url, init)
    try {
      const res = await f(url, init)
      seen.push(res.ok ? { ok: true, status: res.status } : { ok: false, status: res.status, error: await oauthErrorCode(res) })
      return res
    } catch (e) {
      seen.push({ ok: false, error: 'network_error' })
      throw e
    }
  }
}

function describeFailure(e: unknown, seen: Seen[]): RefreshFailure {
  const bad = [...seen].reverse().find(x => !x.ok)
  const transient = e instanceof OAuthRefreshError
  if (bad) {
    // `server_error` is the OAuth word for "the endpoint itself broke"; a body without an error code gets the status as its code
    const code = bad.error ?? (!bad.status ? 'network_error' : bad.status >= 500 ? 'server_error' : `http_${bad.status}`)
    return { code, ...(bad.status ? { status: bad.status } : {}), transient }
  }
  if (e instanceof OAuthError) return { code: e.code, transient }
  if (e instanceof OAuthReauthError) return { code: 'no_refresh_token', transient }
  return { code: 'unauthorized', transient }
}

export type RefreshWho = { userId: string, upstreamId: string, /** What people call the upstream in tool names and logs. */ slug?: string, name?: string }
export type RefreshFailedEvent = RefreshWho & { failure: RefreshFailure, at: Date }

export type SingleFlightOptions = {
  retryDelayMs?: number
  who?: RefreshWho
  /** Defaults to the structured logger; tests capture it. */
  log?: (level: 'info' | 'warn', msg: string, fields: Record<string, unknown>) => void
  /** A renewal failed for good (after the retry): stores `lastError` and the audit entry. Must not throw; a throw is swallowed. */
  onRefreshFailed?: (ev: RefreshFailedEvent) => void | Promise<void>
  now?: () => number
}

/**
 * `AuthProvider` for a transport that serializes the token renewal per upstream. The SDK renews on every 401 on its own,
 * so parallel calls with an expired access token would each spend the same refresh token: with rotating refresh tokens
 * the first wins and the others get `invalid_grant`, which makes the SDK delete the session. Here concurrent 401s share
 * one renewal, and a renewal that failed for a transient reason is tried once more. A 401 that arrives just after a renewal
 * finished (its request still carried the replaced token) starts another one; that uses the new refresh token and is harmless.
 * `key` identifies the session (user and upstream), so providers of one upstream share the flight.
 *
 * Every attempt writes one `[mcp-sdk] OAuth` line: upstream, user, the pause since the last request and the last good
 * renewal, whether another renewal ran in the last 10 s, how many calls shared this one, and the result. A long pause
 * without a recent renewal points at an expired session; short gaps with recent renewals at a race.
 */
export function singleFlightAuth(provider: OAuthClientProvider, key: string, opts: SingleFlightOptions | number = {}): AuthProvider {
  const o: SingleFlightOptions = typeof opts === 'number' ? { retryDelayMs: opts } : opts
  const now = o.now ?? Date.now
  const retryDelayMs = o.retryDelayMs ?? 400
  const log = o.log ?? ((level, msg, fields) => logger[level](msg, fields))
  const who = o.who
  const ago = (t: number | undefined, at: number) => (t === undefined ? null : Math.max(0, at - t))

  const renew = async (ctx: Parameters<NonNullable<AuthProvider['onUnauthorized']>>[0], flight: Flight) => {
    const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(ctx.response)
    const a = activityOf(key)
    const startedAt = now()
    // The request that got the 401 has just asked for its token: the one before it tells how long the session had been quiet
    const sinceRequestMs = ago(a.prevRequestAt, startedAt)
    const sinceRefreshMs = ago(a.lastRefreshOkAt, startedAt)
    const known = [sinceRequestMs, sinceRefreshMs].filter((x): x is number => x !== null)
    const base = {
      upstream: who?.slug ?? who?.name ?? who?.upstreamId ?? null, upstreamId: who?.upstreamId ?? null, userId: who?.userId ?? null,
      pauseMs: known.length ? Math.min(...known) : null, sinceRequestMs, sinceRefreshMs,
      refreshWithin10s: a.lastFlightEndAt !== undefined && startedAt - a.lastFlightEndAt <= RECENT_REFRESH_MS,
    }
    for (let attempt = 0; ; attempt++) {
      const seen: Seen[] = []
      const t0 = now()
      const line = (result: 'ok' | 'failed', extra: Record<string, unknown> = {}) => ({
        ...base, attempt: attempt + 1, result, sharedBy: flight.joined, grantRequests: seen.length, durationMs: now() - t0, ...extra,
      })
      try {
        if (await auth(provider, { serverUrl: ctx.serverUrl, resourceMetadataUrl, scope, fetchFn: observeRefresh(ctx.fetchFn as FetchFn | undefined, seen) }) !== 'AUTHORIZED') throw new UnauthorizedError()
        // A rejected grant followed by success: the SDK kept a newer session that someone else had stored in the meantime
        const lost = seen.find(x => !x.ok)
        a.lastRefreshOkAt = now()
        log('info', '[mcp-sdk] OAuth refresh ok', line('ok', lost ? { recovered: lost.error ?? `http_${lost.status ?? 'error'}` } : {}))
        return
      } catch (e) {
        const failure = describeFailure(e, seen)
        const final = !(e instanceof OAuthRefreshError) || attempt > 0
        log('warn', '[mcp-sdk] OAuth refresh failed', line('failed', { error: failure.code, httpStatus: failure.status ?? null, transient: failure.transient, willRetry: !final }))
        if (final) {
          attachRefreshFailure(e, failure)
          if (who && o.onRefreshFailed) { try { await o.onRefreshFailed({ ...who, failure, at: new Date(now()) }) } catch { /* bookkeeping must not change the outcome of the call */ } }
          throw e
        }
        await new Promise(r => setTimeout(r, retryDelayMs))
      }
    }
  }
  return {
    token: async () => {
      const a = activityOf(key)
      a.prevRequestAt = a.lastRequestAt
      a.lastRequestAt = now()
      return (await provider.tokens())?.access_token
    },
    onUnauthorized: (ctx) => {
      const running = flights.get(key)
      if (running) { running.joined++; return running.promise }
      const flight: Flight = { joined: 1, promise: Promise.resolve() }
      flight.promise = renew(ctx, flight).finally(() => { activityOf(key).lastFlightEndAt = now(); flights.delete(key) })
      flights.set(key, flight)
      return flight.promise
    },
  }
}
