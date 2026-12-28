import { MetaToolSource } from './proxy/meta'
import { POOL_IDLE_MS } from './config'
import { decryptSecret } from './crypto/secrets'
import { createSafeFetch, type FetchLike, type SafeFetch } from './net/safe-fetch'
import type { AllowList } from './net/ssrf'
import { GatewayCore, GET_STATS_DEF } from './proxy/handlers'
import { StatsBuffer, type CallStatRow } from './stats/buffer'
import type { StatsQuery } from './stats/query'
import type { StatsSummary } from '#shared/api-types'
import { Catalog } from './upstream/catalog'
import { connectUpstream, type ConnectDeps, type Credentials } from './upstream/connect'
import { Limiter } from './upstream/limiter'
import { UpstreamOAuthProvider, type OAuthVault, type RefreshFailedEvent } from './upstream/oauth'
import { upstreamContext } from './upstream/context'
import { Pool } from './upstream/pool'
import { UpstreamHealth, type StatusSink } from './upstream/status'
import type { GatewayStore, UpstreamRow } from './upstream/types'
import type { Transport } from '@modelcontextprotocol/client'

export type GatewayOptions = {
  store: GatewayStore
  masterKey: Buffer
  statusSink: StatusSink
  statsWrite: (rows: CallStatRow[]) => Promise<void>
  statsRead?: (q: StatsQuery) => Promise<StatsSummary>
  getAllow?: () => AllowList | Promise<AllowList>
  safeFetch?: FetchLike
  stdioTransport?: (up: UpstreamRow, creds: Credentials) => Promise<Transport>
  /** OAuth upstreams: encrypted session store and the callback URL registered at the upstream's authorization server. */
  oauth?: { vault: OAuthVault, redirectUrl: string }
  /** A token renewal at an OAuth upstream failed for good (cause without secrets): record `lastError` and the audit entry. */
  onOAuthRefreshFailed?: (ev: RefreshFailedEvent) => void | Promise<void>
  notifyChanged?: (userId: string) => void
  /** An http upstream answered with a pure HTTPS upgrade: store the https URL so the credentials stop going out over http. */
  onUrlUpgraded?: (up: UpstreamRow, url: string) => Promise<void>
  /** Effective tool mode ('direct' | 'meta') of the calling connection. Without it the gateway always serves the full catalog. */
  getToolMode?: (ctx: import('./ports').AuthContext) => Promise<import('#shared/api-types').ToolMode>
  log?: (msg: string, err?: unknown) => void
  now?: () => number
  /** Idle limit of the pool connections (default POOL_IDLE_MS) and interval of the cleanup loop (default 60 s); for tests. */
  poolIdleMs?: number
  sweepMs?: number
}

/**
 * Assembles the gateway parts with injected dependencies. The result `toolSource`
 * implements `ToolSource` (0b); DB binding and auth come via `GatewayStore`/`ports.ts`.
 */
export function createGateway(o: GatewayOptions) {
  const limiter = new Limiter(o.now)
  const safeFetch = o.safeFetch ?? createSafeFetch({
    getAllow: o.getAllow,
    // Retry-After of the upstream (429/503) blocks exactly this upstream in the limiter (P0-5); mapping via the call context
    onRetryAfter: (_host, seconds) => { const c = upstreamContext.getStore(); if (c) limiter.blockUpstream(c.upstreamId, Math.min(seconds, 3600)) },
  })
  const credentials = async (up: UpstreamRow, owner: string = up.userId): Promise<Credentials> => {
    // Key and query always from the owner in the auth context, never from the loaded row
    if (owner !== up.userId) throw new Error('upstream owner mismatch')
    const out: Credentials = { headers: {}, env: {} }
    for (const s of await o.store.getSecrets(owner, up.id)) {
      if (s.upstreamId !== up.id) throw new Error('secret row does not belong to this upstream')
      const v = decryptSecret(o.masterKey, owner, { upstreamId: s.upstreamId, kind: s.kind, name: s.name }, s.ciphertext)
      if (s.kind === 'bearer') out.bearer = v
      else if (s.kind === 'header') out.headers![s.name] = v
      else if (s.kind === 'env') out.env![s.name] = v
    }
    return out
  }
  const oauth = o.oauth
  const deps: ConnectDeps = {
    safeFetch, credentials, stdioTransport: o.stdioTransport,
    restTools: (up, owner) => (o.store.listRestTools ? o.store.listRestTools(owner, up.id) : Promise.resolve([])),
    oauthProvider: oauth ? (up, owner) => new UpstreamOAuthProvider({ vault: oauth.vault, userId: owner, upstreamId: up.id, slug: up.slug, redirectUrl: oauth.redirectUrl, interactive: false }) : undefined,
    onOAuthRefreshFailed: o.onOAuthRefreshFailed,
  }
  const upgradedUrl = (url: string) => (safeFetch as Partial<SafeFetch>).upgradedUrl?.(url) ?? null
  const connect = async (up: UpstreamRow, signal: AbortSignal | undefined, owner: string) => {
    const c = await connectUpstream(up, deps, signal, owner)
    // OAuth sessions are bound to the stored URL (resource indicator): those keep the runtime upgrade only
    const next = up.url && up.authType !== 'oauth' && o.onUrlUpgraded ? upgradedUrl(up.url) : null
    if (next) await o.onUrlUpgraded!(up, next).catch(e => o.log?.('url upgrade', e))
    return c
  }
  const pool = new Pool({ connect, maxFor: async u => (await o.store.getLimits(u)).maxConnections })
  // Without a cleanup loop connections (and thus stdio child processes) would stay open forever: the worker's idle timer
  // (processes = 0) would never kick in.
  const sweeper = setInterval(() => { limiter.prune(); void pool.sweepIdle(o.poolIdleMs ?? POOL_IDLE_MS).catch(e => o.log?.('pool sweep', e)) }, o.sweepMs ?? 60_000)
  sweeper.unref()
  const catalog = new Catalog({ pool, store: o.store, now: o.now, onToolsChanged: o.notifyChanged })
  const stats = new StatsBuffer({ write: o.statsWrite, log: o.log })
  stats.start() // timed flush (flushMs), otherwise rows would stay in memory until shutdown
  const health = new Map<string, UpstreamHealth>()
  const healthFor = (up: UpstreamRow) => {
    let h = health.get(up.id)
    if (!h) health.set(up.id, (h = new UpstreamHealth(up.userId, up.id, { enabled: up.enabled, setup: up.setup, status: up.status }, o.statusSink, o.now)))
    else h.configure({ enabled: up.enabled, setup: up.setup })
    return h
  }
  const core = new GatewayCore({ store: o.store, pool, catalog, limiter, stats, healthFor, notifyChanged: o.notifyChanged, statsRead: o.statsRead })
  // Same visibility rules as the catalog (owner, enabled, token restriction); counts come from the stored tool flags.
  // The status is only read: `healthFor` would publish it, and browsing must not write anything.
  const connections = async (ctx: import('./ports').AuthContext) => {
    const [ups, counts] = await Promise.all([o.store.listEnabledUpstreams(ctx.userId), o.store.toolCounts(ctx.userId, ctx.toolKinds, ctx.allowedTools)])
    return ups.filter(u => u.userId === ctx.userId && (!ctx.upstreamIds || ctx.upstreamIds.includes(u.id)))
      .map(u => ({ id: u.id, slug: u.slug, name: u.name, status: health.get(u.id)?.status ?? u.status, setup: u.setup, tools: counts.get(u.id) ?? null }))
  }
  return {
    toolSource: (o.getToolMode
      ? new MetaToolSource({ inner: core, getMode: o.getToolMode, stats, alwaysVisible: () => (o.statsRead ? [GET_STATS_DEF] : []), connections })
      : core) as import('./ports').ToolSource,
    core, pool, catalog, limiter, stats, healthFor, safeFetch, credentials, oauth,
    /** Latency check (p95 vs 7-day baseline): `slow` maps upstream ID -> reason; everything else is cleared. Unknown IDs are ignored. */
    applySlow(slow: Map<string, string>) { for (const [id, h] of health) h.setSlow(slow.get(id) ?? null) },
    /** An upstream was deleted: drop its health entry. */
    forgetUpstream(upstreamId: string) { health.delete(upstreamId) },
    /** Lifecycle: ban/delete. */
    async onUserDisabled(userId: string) {
      await pool.closeUser(userId)
      limiter.forgetUser(userId)
      catalog.forgetUser(userId)
      for (const [id, h] of health) if (h.userId === userId) health.delete(id)
    },
    async shutdown(drainMs = 30_000) {
      clearInterval(sweeper)
      await core.drain(drainMs)
      await pool.closeAll()
      await stats.stop()
      await (safeFetch as { close?: () => Promise<void> }).close?.()
    },
  }
}
export type Gateway = ReturnType<typeof createGateway>
