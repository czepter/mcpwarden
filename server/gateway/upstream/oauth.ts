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

/** Changes the session it is given; returning `false` means "nothing to store". */
export type Mutation = (d: OAuthData) => unknown

export class OAuthVault {
  constructor(private rows: OAuthRows, private masterKey: Buffer) {}
  private locks = new Map<string, Promise<unknown>>()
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
  /**
   * Read, change and write one session as a single step, one at a time per (user, upstream): `fn` sees what is stored right
   * now, so a writer that only means to change one field (or to delete tokens it has just seen) cannot overwrite what another
   * writer stored in between with its older copy. `fn` returns `false` to leave the row alone. Returns what is stored afterwards.
   * Process-wide, like `withMutex`: a second instance would need a database lock.
   */
  async update(userId: string, upstreamId: string, fn: Mutation, pending?: { stateHash: string, expiresAt: Date } | null): Promise<OAuthData> {
    const k = `${userId}:${upstreamId}`
    const run = (this.locks.get(k) ?? Promise.resolve()).then(async () => {
      const d = await this.load(userId, upstreamId)
      if (await fn(d) === false && pending === undefined) return d
      await this.save(userId, upstreamId, d, pending)
      return d
    })
    const tail = run.catch(() => {})
    this.locks.set(k, tail)
    void tail.then(() => { if (this.locks.get(k) === tail) this.locks.delete(k) })
    return await run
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
  log?: (msg: string, fields: Record<string, unknown>, level?: 'warn' | 'error') => void
  /** Storing a renewed session is tried this often right away (delay doubles), then again in the background after each of `laterMs`. */
  saveRetry?: { attempts: number, delayMs: number, laterMs: number[] }
}

const SAVE_RETRY = { attempts: 4, delayMs: 150, laterMs: [2_000, 10_000, 30_000, 60_000, 120_000] }
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

export class UpstreamOAuthProvider implements OAuthClientProvider {
  /** Set by `redirectToAuthorization` in interactive mode. */
  authorizationUrl: URL | null = null
  private data: OAuthData | null = null
  /** A renewed session the database did not take yet: the only copy of the newest refresh token, kept in memory until it is stored. */
  private unsaved: { tokens: StoredOAuthTokens, replaced?: string } | null = null
  private laterTimer: ReturnType<typeof setTimeout> | null = null
  constructor(private o: ProviderOptions) {}

  private async d(): Promise<OAuthData> { return (this.data ??= await this.o.vault.load(this.o.userId, this.o.upstreamId)) }
  /**
   * Changes ONE thing in what is stored right now (see `OAuthVault.update`) and takes the result as the new view. Writing the
   * whole cached copy instead would put an older refresh token back over a newer one that another connection stored.
   */
  private async mutate(fn: Mutation, pending?: { stateHash: string, expiresAt: Date } | null) {
    this.data = await this.o.vault.update(this.o.userId, this.o.upstreamId, fn, pending)
  }
  private log(msg: string, fields: Record<string, unknown> = {}, level: 'warn' | 'error' = 'warn') {
    const f = { upstream: this.o.slug ?? this.o.upstreamId, upstreamId: this.o.upstreamId, userId: this.o.userId, mode: this.o.interactive ? 'connect' : 'runtime', ...fields }
    if (this.o.log) this.o.log(msg, f, level); else logger[level](msg, f)
  }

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
    if (this.o.interactive) await this.mutate(() => {}, { stateHash: hashState(s), expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS) })
    return s
  }
  async clientInformation(_ctx?: OAuthClientInformationContext) { return (await this.d()).clientInfo }
  async saveClientInformation(info: StoredOAuthClientInformation) {
    if (this.o.interactive) { await this.mutate((d) => { d.clientInfo = info }); return }
    // At runtime the SDK only re-stamps what is stored (before it spends the refresh token): not worth failing the renewal over
    ;(await this.d()).clientInfo = info
    try { await this.mutate((d) => { d.clientInfo = info }) } catch { this.log('[mcp-sdk] OAuth refresh: storing the client registration failed, using it from memory') }
  }
  async tokens(_ctx?: OAuthClientInformationContext) { return (await this.d()).tokens }

  /**
   * The SDK calls this right after the token endpoint answered a refresh. With rotating refresh tokens the previous one is
   * dead from that moment, so this is the one chance to keep the session: the new tokens are written first (retried when the
   * database hiccups) and nothing else is allowed to get in the way. If the database stays away, the process keeps the
   * session in memory (the call that triggered the renewal still succeeds) and keeps trying to store it.
   */
  async saveTokens(tokens: StoredOAuthTokens) {
    const replaced = (await this.d()).tokens?.refresh_token
    const apply = (d: OAuthData) => { d.tokens = tokens; delete d.verifier /* single use */ }
    const r = this.o.saveRetry ?? SAVE_RETRY
    for (let attempt = 1; ; attempt++) {
      try {
        await this.mutate(apply)
        this.unsaved = null
        return
      } catch (e) {
        if (attempt >= r.attempts) {
          apply(await this.d())
          this.unsaved = { tokens, replaced }
          this.log('[mcp-sdk] OAuth refresh: the renewed session could not be stored, keeping it in memory and retrying', { attempts: attempt, error: e instanceof Error ? e.name : 'error' }, 'error')
          this.retryLater(0)
          return
        }
        this.log('[mcp-sdk] OAuth refresh: storing the renewed session failed, retrying', { attempt, error: e instanceof Error ? e.name : 'error' })
        await sleep(r.delayMs * 2 ** (attempt - 1))
      }
    }
  }

  /** One attempt to store `unsaved`; true once nothing is left unsaved. Does not overwrite a session another connection renewed again meanwhile. */
  private async flushUnsaved(): Promise<boolean> {
    const u = this.unsaved
    if (!u) return true
    try {
      await this.mutate((d) => {
        const stored = d.tokens?.refresh_token
        if (stored && stored !== u.replaced && stored !== u.tokens.refresh_token) return false // someone else already moved on
        d.tokens = u.tokens
        delete d.verifier
      })
      this.unsaved = null
      this.log('[mcp-sdk] OAuth refresh: the renewed session is stored now')
      return true
    } catch { return false }
  }
  private retryLater(i: number) {
    const delay = (this.o.saveRetry ?? SAVE_RETRY).laterMs[i]
    if (delay === undefined || this.laterTimer) return
    this.laterTimer = setTimeout(() => {
      this.laterTimer = null
      void this.flushUnsaved().then((done) => { if (!done) this.retryLater(i + 1) })
    }, delay)
    this.laterTimer.unref?.()
  }

  /**
   * Looks at what is stored right now, before a renewal starts: another connection, call or restart may have renewed the
   * session since this provider read it, and renewing again with its copy would spend a refresh token that is already gone.
   * Returns true if the stored tokens differ from what this provider had. A session that is still only in memory wins.
   */
  async adoptStored(): Promise<boolean> {
    if (!(await this.flushUnsaved())) return false
    const before = (await this.d()).tokens
    const stored = await this.o.vault.load(this.o.userId, this.o.upstreamId)
    this.data = stored
    return stored.tokens?.access_token !== before?.access_token || stored.tokens?.refresh_token !== before?.refresh_token
  }

  async saveCodeVerifier(v: string) {
    if (this.o.interactive) await this.mutate((d) => { d.verifier = v })
    else (await this.d()).verifier = v
  }
  async codeVerifier() {
    const v = (await this.d()).verifier
    if (!v) throw new Error('no PKCE verifier stored')
    return v
  }
  async saveDiscoveryState(s: OAuthDiscoveryState) {
    if (this.o.interactive) { await this.mutate((d) => { d.discovery = s }); return }
    // The SDK stores this before it spends the refresh token. A database hiccup here must not fail the renewal: the cache has it
    ;(await this.d()).discovery = s
    try { await this.mutate((d) => { d.discovery = s }) } catch { this.log('[mcp-sdk] OAuth refresh: storing the discovery state failed, using it from memory') }
  }
  async discoveryState() { return (await this.d()).discovery }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    const used = (await this.d()).tokens?.refresh_token // what the failed renewal sent
    const dropsTokens = scope === 'all' || scope === 'tokens'
    let kept = false
    // Decided on what is stored right now and in the same step as the deletion: the SDK calls this after `invalid_grant`; if
    // another actor stored a newer refresh token in the meantime, the failed renewal used a stale one and the session is fine.
    await this.mutate((d) => {
      if (dropsTokens && d.tokens?.refresh_token && d.tokens.refresh_token !== used) { kept = true; return false }
      if (scope === 'all' || scope === 'client') delete d.clientInfo
      if (dropsTokens) delete d.tokens
      if (scope === 'all' || scope === 'verifier') delete d.verifier
      if (scope === 'all' || scope === 'discovery') delete d.discovery
    })
    if (dropsTokens) {
      if (kept) this.log('upstream oauth: refresh lost a race, kept the newer session', { scope })
      else this.log('upstream oauth: stored login deleted, the upstream has to be connected again', { scope, hadRefresh: !!used })
    }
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

/** A provider that can re-read what is stored (`UpstreamOAuthProvider`); other providers are renewed without that look. */
type Reloadable = { adoptStored(): Promise<boolean> }
const reloadable = (p: unknown): p is Reloadable => typeof (p as Partial<Reloadable>)?.adoptStored === 'function'

/** An `AuthProvider` for the transport plus the fetch to hand to that transport (it notes which access token a 401 answered). */
export type SingleFlightAuth = AuthProvider & { wrapFetch: (f: FetchFn) => FetchFn }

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
 *
 * Before a renewal starts the stored session is read again, and a 401 whose request carried an access token that is not the
 * current one (it was sent before another call renewed, or before another connection stored a newer session) does not renew
 * at all: the transport just retries with the current token. So two parallel calls on an expired token cost exactly one renewal.
 */
export function singleFlightAuth(provider: OAuthClientProvider, key: string, opts: SingleFlightOptions | number = {}): SingleFlightAuth {
  const o: SingleFlightOptions = typeof opts === 'number' ? { retryDelayMs: opts } : opts
  const now = o.now ?? Date.now
  const retryDelayMs = o.retryDelayMs ?? 400
  const log = o.log ?? ((level, msg, fields) => logger[level](msg, fields))
  const who = o.who
  const ago = (t: number | undefined, at: number) => (t === undefined ? null : Math.max(0, at - t))
  /** Access token each 401 answered (set by the wrapped fetch). */
  const sentWith = new WeakMap<Response, string | undefined>()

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
    // Look at what is stored before spending a refresh token: someone else may have renewed already
    const carried = (await provider.tokens())?.access_token
    let adopted = false
    if (reloadable(provider)) {
      try { adopted = await provider.adoptStored() } catch (e) { log('warn', '[mcp-sdk] OAuth refresh: could not re-read the stored session, using the cached one', { ...base, error: e instanceof Error ? e.name : 'error' }) }
    }
    const current = (await provider.tokens())?.access_token
    const sent = sentWith.has(ctx.response) ? sentWith.get(ctx.response) : carried
    if (current && sent && sent !== current) {
      log('info', '[mcp-sdk] OAuth refresh skipped', { ...base, result: 'skipped', reason: adopted ? 'renewed_elsewhere' : 'stale_request', sharedBy: flight.joined })
      return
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
    wrapFetch: f => async (url, init) => {
      const res = await f(url, init)
      if (res.status === 401) sentWith.set(res, new Headers(init?.headers).get('authorization')?.replace(/^Bearer\s+/i, '') ?? undefined)
      return res
    },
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
