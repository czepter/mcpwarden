import { SdkHttpError, ProtocolError, UnauthorizedError } from '@modelcontextprotocol/client'
import { SsrfBlockedError, SSRF_MESSAGE } from '../net/ssrf'
import { UpstreamRedirectError, UpstreamResponseTooLargeError } from '../net/safe-fetch'
import { CatalogLimitError } from './catalog'

export type ErrorCode = 'ssrf_blocked' | 'redirect' | 'timeout' | 'connect_failed' | 'unauthorized' | 'upstream_error' | 'protocol' | 'awaiting_auth' | 'stdio_not_allowed' | 'cancelled'
/** No matching secret is stored for the auth kind (e.g. after renaming the header): do not connect without credentials. */
export class CredentialsMissingError extends Error {
  constructor() { super('credentials missing') }
}

/** The stored OAuth session is missing or no longer works (refresh failed): the user has to connect again. */
export class OAuthReauthError extends Error {
  constructor() { super('oauth reauthorization required') }
}

/**
 * Renewing the stored OAuth session failed for a reason that says nothing about the session itself (token endpoint
 * unreachable, 5xx, timeout): the refresh token is still stored, so this is transient and must not read as "expired".
 */
export class OAuthRefreshError extends Error {
  constructor() { super('oauth token refresh failed') }
}

/** Short cause of an auth failure (for the status reason and the audit trail); never contains a secret. */
export type Classified = { code: ErrorCode, message: string, status?: number, /** counts for breaker/degraded */ counts: boolean, auth: boolean, reason?: string }

const chain = (e: unknown) => { const out: unknown[] = []; for (let c = e, i = 0; c && i < 6; i++, c = (c as { cause?: unknown }).cause) out.push(c); return out }

/**
 * Why a token renewal failed: the OAuth error code of the token endpoint (`invalid_grant`, ...) or one of ours
 * (`network_error`, `no_refresh_token`), and the HTTP status if there was a response. Nothing else, so it is safe to log,
 * store and show.
 */
export type RefreshFailure = { code: string, status?: number, /** The session itself is fine (endpoint unreachable, 5xx): trying again later can work. */ transient: boolean }

const refreshFailures = new WeakMap<object, RefreshFailure>()
/** The SDK throws its own errors out of the renewal; the cause travels next to them instead of wrapping (and thereby re-classifying) them. */
export function attachRefreshFailure(e: unknown, f: RefreshFailure) { if (e && typeof e === 'object') refreshFailures.set(e, f) }
export const refreshFailureOf = (e: unknown): RefreshFailure | undefined => chain(e).map(x => (x && typeof x === 'object' ? refreshFailures.get(x) : undefined)).find(Boolean)

const REFRESH_REASONS: Record<string, string> = {
  invalid_grant: 'Refresh-Token widerrufen oder abgelaufen',
  invalid_client: 'Client-Registrierung vom Upstream abgelehnt',
  unauthorized_client: 'Client-Registrierung vom Upstream abgelehnt',
  network_error: 'Token-Endpunkt nicht erreichbar',
  server_error: 'Token-Endpunkt meldet einen Serverfehler',
  no_refresh_token: 'kein Refresh-Token gespeichert',
}
/** Human-readable cause with the technical code, e.g. `Refresh-Token widerrufen oder abgelaufen (invalid_grant, HTTP 400)`. */
export function refreshReason(f: RefreshFailure): string {
  const what = REFRESH_REASONS[f.code] ?? (f.status && f.status >= 500 ? REFRESH_REASONS.server_error : 'Token-Erneuerung abgelehnt')
  return `${what} (${f.code}${f.status ? `, HTTP ${f.status}` : ''})`
}

/** `lastError` of the upstream entry after a failed renewal: cause, time and upstream name. */
export const refreshLastError = (f: RefreshFailure, at: Date, upstreamName: string) =>
  `Token-Erneuerung fehlgeschlagen: ${refreshReason(f)} · ${at.toISOString()} · Upstream ${label(upstreamName)}`

/** User-chosen names go into messages: no control characters, bounded. */
// eslint-disable-next-line no-control-regex
const label = (name: string) => `„${name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60)}“`

export type ClassifyOptions = {
  hasAuth?: boolean
  aborted?: boolean
  /** The upstream the error belongs to: named in the messages for the user. `lastError` is the stored cause of its last failed renewal. */
  upstream?: { name: string, lastError?: string | null }
}

/**
 * The upstream no longer knows our MCP session (restart, session TTL): it answers 404 to a request that carries the
 * session ID. The request was not processed, so it is safe to reconnect and send it again.
 */
export function isSessionLost(e: unknown): boolean {
  return chain(e).some(x => x instanceof SdkHttpError && x.status === 404)
}

/** Sanitized messages: no internal IP, no secret. */
export function classifyError(e: unknown, opts: ClassifyOptions = {}): Classified {
  const all = chain(e)
  if (all.some(x => x instanceof SsrfBlockedError || (x as Error)?.message?.includes(SSRF_MESSAGE))) return { code: 'ssrf_blocked', message: SSRF_MESSAGE, counts: false, auth: false }
  if (all.some(x => x instanceof CredentialsMissingError)) return { code: 'awaiting_auth', message: 'Zugangsdaten fehlen noch', counts: false, auth: false }
  const redirect = all.find((x): x is UpstreamRedirectError => x instanceof UpstreamRedirectError)
  if (redirect) return { code: 'redirect', message: redirect.message, counts: false, auth: false }
  if (all.some(x => x instanceof UpstreamResponseTooLargeError)) return { code: 'protocol', message: 'Upstream-Antwort ist zu groß', counts: true, auth: false }
  if (all.some(x => x instanceof CatalogLimitError)) return { code: 'protocol', message: 'Upstream liefert eine zu grosse Tool-Liste', counts: true, auth: false }
  const failure = refreshFailureOf(e)
  const up = opts.upstream
  if (all.some(x => x instanceof OAuthRefreshError)) {
    const why = failure ? refreshReason(failure) : undefined
    return { code: 'connect_failed', message: `Token-Erneuerung ${up ? `bei ${label(up.name)} ` : 'beim Upstream '}fehlgeschlagen${why ? ` (${why})` : ''}, bitte erneut versuchen`, counts: true, auth: false }
  }
  if (all.some(x => x instanceof OAuthReauthError || x instanceof UnauthorizedError)) {
    // Right after the failed renewal the cause is at hand; on later calls the stored one (the session is gone, nothing is renewed any more).
    // "No refresh token" is only the aftermath of an earlier failure: it must not hide what the stored cause says.
    const why = failure && !(failure.code === 'no_refresh_token' && up?.lastError) ? refreshReason(failure) : undefined
    const stored = !why && up?.lastError ? up.lastError : undefined
    return {
      code: 'unauthorized', counts: false, auth: true, ...(why ? { reason: why } : {}),
      message: `Anmeldung ${up ? `bei ${label(up.name)} ` : 'beim Upstream '}abgelaufen${why ? `: ${why}` : ''}, bitte neu verbinden${stored ? `. Letzter Fehler: ${stored}` : ''}`,
    }
  }
  const http = all.find((x): x is SdkHttpError => x instanceof SdkHttpError)
  const status = http?.status ?? (all.map(x => (x as { status?: number, code?: number }).status).find(s => typeof s === 'number'))
  if (status === 401 || status === 403) {
    return { code: 'unauthorized', message: `${status} vom Upstream`, status, counts: false, auth: !!opts.hasAuth }
  }
  if (typeof status === 'number' && status >= 500) return { code: 'upstream_error', message: `${status} vom Upstream`, status, counts: true, auth: false }
  if (typeof status === 'number' && status >= 400) return { code: 'upstream_error', message: `${status} vom Upstream`, status, counts: false, auth: false }
  if (all.some(x => (x as Error)?.name === 'TimeoutError' || (x as { code?: string })?.code === 'REQUEST_TIMEOUT')) {
    return { code: 'timeout', message: 'Zeitüberschreitung beim Upstream', counts: true, auth: false }
  }
  if (opts.aborted || all.some(x => (x as Error)?.name === 'AbortError')) return { code: 'cancelled', message: 'Aufruf abgebrochen', counts: false, auth: false }
  const proto = all.find((x): x is ProtocolError => x instanceof ProtocolError)
  if (proto) return { code: 'protocol', message: 'Protokollfehler vom Upstream', counts: false, auth: false }
  return { code: 'connect_failed', message: 'Verbindung zum Upstream fehlgeschlagen', counts: true, auth: false }
}
