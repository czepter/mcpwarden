import { Client, SSEClientTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { AuthProvider, OAuthClientProvider, Transport } from '@modelcontextprotocol/client'
import type { FetchLike } from '../net/safe-fetch'
import { mergeTimeouts } from '../config'
import { classifyError, CredentialsMissingError, OAuthReauthError } from './errors'
import { singleFlightAuth, type RefreshFailedEvent, type SingleFlightAuth } from './oauth'
import { withRetry } from './retry'
import type { UpstreamRow } from './types'
import { RestClient, type RestToolRow } from '../rest/adapter'

export type Credentials = { bearer?: string, headers?: Record<string, string>, env?: Record<string, string> }

export type ConnectDeps = {
  safeFetch: FetchLike
  /** Decrypts fresh (only here, never cached). */
  credentials: (up: UpstreamRow, owner: string) => Promise<Credentials>
  clientInfo?: { name: string, version: string }
  /** For stdio: supplies the transport via the worker (task 1.3). */
  stdioTransport?: (up: UpstreamRow, creds: Credentials) => Promise<Transport>
  /** OAuth upstreams: session provider (tokens from the encrypted store, refresh through the SDK). */
  oauthProvider?: (up: UpstreamRow, owner: string) => OAuthClientProvider
  /** A token renewal failed for good: the cause for `lastError` and the audit trail. */
  onOAuthRefreshFailed?: (ev: RefreshFailedEvent) => void | Promise<void>
  /** REST upstreams: the user's tool definitions (loaded on every connection setup, so edits take effect after the version bump). */
  restTools?: (up: UpstreamRow, owner: string) => Promise<RestToolRow[]>
}

/** The default is `legacy`; only `auto` speaks revision 2026-07-28 (abort = close stream) and otherwise falls back to `initialize`. */
export const clientOptions = (connectMs: number) => ({ versionNegotiation: { mode: 'auto' as const, probe: { timeoutMs: connectMs, maxRetries: 0 } } })

/** Aborts as soon as the signal fires (the SDK probe does not honor `signal` everywhere). */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((res, rej) => {
    const onAbort = () => rej(signal.reason ?? new DOMException('aborted', 'AbortError'))
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(res, rej).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export function authHeaders(up: UpstreamRow, c: Credentials): Record<string, string> {
  const h: Record<string, string> = {}
  if (up.authType === 'bearer' && c.bearer) h.Authorization = `Bearer ${c.bearer}`
  if (up.authType === 'header' && up.authHeaderName && c.headers?.[up.authHeaderName]) h[up.authHeaderName] = c.headers[up.authHeaderName]!
  return h
}

/**
 * The ONLY place where HTTP transports are built (lint rule/test `no-direct-transport`);
 * all with `fetch: safeFetch`.
 */
function httpTransport(kind: 'streamable' | 'sse', url: URL, headers: Record<string, string>, safeFetch: FetchLike, authProvider?: AuthProvider): Transport {
  const requestInit = { headers }
  // OAuth: the same safeFetch, wrapped so that a 401 can tell which access token it answered (see singleFlightAuth)
  const fetch = (authProvider as Partial<SingleFlightAuth> | undefined)?.wrapFetch?.(safeFetch) ?? safeFetch
  return kind === 'streamable'
    ? new StreamableHTTPClientTransport(url, { fetch, requestInit, authProvider })
    : new SSEClientTransport(url, { fetch, requestInit, authProvider })
}

export type Connected = { client: Client, transport: 'streamable' | 'sse' | 'stdio' | 'rest' }

async function connectOnce(up: UpstreamRow, connectMs: number, kind: 'streamable' | 'sse', deps: ConnectDeps, headers: Record<string, string>, signal: AbortSignal, authProvider?: AuthProvider): Promise<Client> {
  const client = new Client(deps.clientInfo ?? { name: 'mcpwarden', version: '0.1.0' }, clientOptions(connectMs))
  try {
    await raceAbort(client.connect(httpTransport(kind, new URL(up.url!), headers, deps.safeFetch, authProvider), { signal }), signal)
    return client
  } catch (e) {
    await client.close().catch(() => {})
    throw e
  }
}

/** Connection setup with timeout and (for `auto`) SSE fallback with a fresh client. Retry only here (connect/init). */
export async function connectUpstream(up: UpstreamRow, deps: ConnectDeps, signal?: AbortSignal, owner: string = up.userId): Promise<Connected & { retries: number }> {
  const t = mergeTimeouts(up.timeouts)
  if (up.type === 'stdio') {
    if (!deps.stdioTransport) throw new Error('stdio not available')
    const ms = Math.max(t.connectMs, 60_000)
    const client = new Client(deps.clientInfo ?? { name: 'mcpwarden', version: '0.1.0' }, clientOptions(ms))
    const sig = AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])])
    const transport = await deps.stdioTransport(up, await deps.credentials(up, owner))
    try {
      await raceAbort(client.connect(transport, { signal: sig }), sig)
    } catch (e) {
      // Timeout/abort: otherwise the child process stays behind in the worker and exhausts MAX_CHILDREN
      await client.close().catch(() => {})
      await transport.close().catch(() => {})
      throw e
    }
    return { client, transport: 'stdio', retries: 0 }
  }
  if (up.type === 'rest') {
    const creds = await deps.credentials(up, owner)
    if ((up.authType === 'bearer' && !creds.bearer) || (up.authType === 'header' && !(up.authHeaderName && creds.headers?.[up.authHeaderName]))) throw new CredentialsMissingError()
    const tools = (await deps.restTools?.(up, owner)) ?? []
    const client = new RestClient({ baseUrl: up.url, tools, authHeaders: authHeaders(up, creds), safeFetch: deps.safeFetch, callMs: t.callMs })
    return { client: client.asClient(), transport: 'rest', retries: 0 }
  }
  const creds = await deps.credentials(up, owner)
  // Never connect silently without a header for an auth kind without a matching secret
  if ((up.authType === 'bearer' && !creds.bearer) || (up.authType === 'header' && !(up.authHeaderName && creds.headers?.[up.authHeaderName]))) throw new CredentialsMissingError()
  const headers = authHeaders(up, creds)
  let authProvider: AuthProvider | undefined
  if (up.authType === 'oauth') {
    if (!deps.oauthProvider) throw new CredentialsMissingError()
    const session = deps.oauthProvider(up, owner)
    // No stored session (never connected, or credentials were invalidated): connecting would only start a flow nobody can finish
    if (!(await session.tokens())) throw new OAuthReauthError()
    // Token renewal is serialized per upstream (see singleFlightAuth)
    authProvider = singleFlightAuth(session, `${owner}:${up.id}`, { who: { userId: owner, upstreamId: up.id, slug: up.slug, name: up.name }, onRefreshFailed: deps.onOAuthRefreshFailed })
  }
  const attempt = async () => {
    const sig = AbortSignal.any([AbortSignal.timeout(t.connectMs), ...(signal ? [signal] : [])])
    const order: Array<'streamable' | 'sse'> = up.transport === 'auto' ? ['streamable', 'sse'] : [up.transport]
    let lastErr: unknown
    for (const kind of order) {
      try { return { client: await connectOnce(up, t.connectMs, kind, deps, headers, sig, authProvider), transport: kind } } catch (e) {
        lastErr = e
        const c = classifyError(e, { hasAuth: up.authType !== 'none' })
        // Fallback only if the server does not speak Streamable; never on SSRF/redirect/auth/timeout.
        if (kind === 'sse' || up.transport !== 'auto' || ['ssrf_blocked', 'redirect', 'unauthorized', 'timeout'].includes(c.code)) throw e
      }
    }
    throw lastErr
  }
  const { value, retries } = await withRetry(attempt, {
    signal,
    shouldRetry: e => classifyError(e, { hasAuth: up.authType !== 'none' }).counts,
  })
  return { ...value, retries }
}
