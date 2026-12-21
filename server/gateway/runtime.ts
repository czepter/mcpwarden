/**
 * Wiring of the gateway functions with database, settings and supervisor (plan task 1.2/1.4).
 * One runtime object per process (globalThis, survives dev HMR); `closeRuntime` is the shutdown path.
 */
import { AllowList } from './net/ssrf'
import { createGateway, type Gateway } from './index'
import { SHUTDOWN_DRAIN_MS, STATS } from './config'
import { IpcTransport } from './stdio/ipc-transport'
import { SessionCache } from './stdio/session-cache'
import { SupervisorClient, type WorkerSession } from './stdio/supervisor-client'
import { stdioPolicy, type StdioReason } from './stdio/policy'
import { refreshLastError } from './upstream/errors'
import { OAuthVault } from './upstream/oauth'
import { GatewayRepo } from './upstream/repo'
import type { UpstreamRow } from './upstream/types'
import { getDb } from '../db'
import { clientKeyOf } from '../auth/auth-context'
import { getMasterKey } from '../utils/master-key'
import { audit } from '../utils/audit'
import { getMailer } from '../mail'
import { createStatusNotifier } from '../mail/notify'
import { getConfig } from '../utils/config'
import { notifyToolsChanged } from '../mcp/notify'
import { registerGatewayLifecycle } from './lifecycle'
import { registerLifecycleHandler } from '../utils/user-lifecycle'
import { UPSTREAM_OAUTH_CALLBACK_PATH } from '../../shared/api-types'
import { revokeOAuthGrantsOfUser, revokePatsOfUser } from '../auth/pat-store'

export type Runtime = {
  repo: GatewayRepo
  gw: Gateway
  supervisor: SupervisorClient | null
  imageTarget: 'slim' | 'full'
  allow: () => Promise<AllowList>
  invalidateSettings: () => void
  draining: boolean
  stdioPolicyFor: (role: 'admin' | 'user', stdioAllowed: boolean) => Promise<{ allowed: true } | { allowed: false, reason: StdioReason }>
}

const g = globalThis as typeof globalThis & { __mcpwRuntime?: Promise<Runtime>, __mcpwRuntimeStop?: () => Promise<void>, __mcpwStatsDropped?: () => number, __mcpwSupervisorPing?: () => Promise<boolean> }
const SETTINGS_TTL_MS = 10_000

async function create(): Promise<Runtime> {
  const db = await getDb()
  const repo = new GatewayRepo(db)
  const log = (m: string, err?: unknown) => console.error(`[mcpwarden] ${m}`, err instanceof Error ? err.message : '')

  // Settings: short cache (<= 10 s) so that `ssrf.allow` is read promptly but not per request
  let cache: { at: number, allow: AllowList, stdio: boolean } | null = null
  const settings = async () => {
    if (cache && Date.now() - cache.at < SETTINGS_TTL_MS) return cache
    const entries = await repo.getSetting<string[]>('ssrf.allow', [])
    const { list, invalid } = AllowList.lenient(entries)
    if (invalid.length) log(`ssrf.allow: ${invalid.length} invalid entries are ignored`)
    return (cache = { at: Date.now(), allow: list, stdio: await repo.getSetting<boolean>('stdio.enabled', false) })
  }

  const imageTarget = process.env.IMAGE_TARGET === 'full' ? 'full' : 'slim'
  const stdioMode = process.env.STDIO_MODE === 'off' ? 'off' : 'auto'
  const supervisor = imageTarget === 'full' && stdioMode !== 'off' ? new SupervisorClient(process.env.SUP_SOCKET ?? '/run/mcpwarden/sup.sock') : null
  const sessions = new SessionCache<WorkerSession>()

  const cfg = getConfig()
  // Status mails (only with an active mailer): fire and forget, throttled per (upstream, state), opt-out per user
  const statusMail = createStatusNotifier({
    mailer: getMailer(),
    baseUrl: cfg.baseUrl,
    windowMs: cfg.statusMailWindowMin * 60_000,
    log: m => console.error(m),
    lookup: async (userId, upstreamId) => {
      const [owner, up] = await Promise.all([repo.getUserLite(userId), repo.getUpstream(userId, upstreamId)])
      if (!owner || owner.banned || !up) return null
      return { email: owner.email, name: up.name, notify: await repo.getNotifyStatusMail(userId) }
    },
  })

  const rtRef = {} as Runtime
  const gw = createGateway({
    store: repo,
    masterKey: getMasterKey(),
    oauth: { vault: new OAuthVault(repo, getMasterKey()), redirectUrl: new URL(UPSTREAM_OAUTH_CALLBACK_PATH, cfg.baseUrl).href },
    getAllow: async () => (await settings()).allow,
    statsWrite: rows => repo.writeStats(rows),
    statsRead: q => repo.statsSummary(q),
    notifyChanged: notifyToolsChanged,
    onUrlUpgraded: async (up, url) => {
      // Only if nobody changed the URL in the meantime
      const cur = await repo.getUpstream(up.userId, up.id)
      if (!cur || cur.url !== up.url) return
      await repo.updateUpstream(up.userId, up.id, { url })
      await audit(repo, { userId: up.userId, actor: 'system', action: 'upstream.update', targetType: 'upstream', targetId: up.id, targetLabel: up.name, meta: { change: 'https_upgrade' } }, log)
    },
    getToolMode: ctx => repo.getEffectiveToolMode(ctx.userId, clientKeyOf(ctx)),
    log,
    onOAuthRefreshFailed: async (ev) => {
      // Only the cause (OAuth error code, HTTP status) and the time: no token, no response body
      const aftermath = ev.failure.code === 'no_refresh_token' // a stale pooled connection finding the session gone: the real cause is stored and audited already
      await repo.setLastError(ev.userId, ev.upstreamId, refreshLastError(ev.failure, ev.at, ev.name ?? ev.slug ?? ev.upstreamId), aftermath)
      if (aftermath) return
      await audit(repo, {
        userId: ev.userId, actor: 'system', action: 'upstream.oauth_refresh_failed', targetType: 'upstream', targetId: ev.upstreamId, targetLabel: ev.name ?? ev.slug,
        meta: { error: ev.failure.code, httpStatus: ev.failure.status ?? null, transient: ev.failure.transient },
      }, log)
    },
    statusSink: {
      onChange: async (id, userId, s, prev) => {
        await repo.persistStatus(userId, id, s)
        const attention = (x: string) => x === 'open' || x === 'auth_expired'
        if (attention(s.status) || (attention(prev) && s.status === 'healthy')) {
          await audit(repo, { userId, actor: 'system', action: 'upstream.status', targetType: 'upstream', targetId: id, meta: { status: s.status, previous: prev } }, log)
          statusMail.notify({ upstreamId: id, userId, status: s.status, previous: prev, reason: s.reason })
        }
      },
    },
    stdioTransport: supervisor
      ? async (up: UpstreamRow, creds) => {
        const limits = await repo.getLimits(up.userId)
        // On every connection setup again: revoking the approval takes effect immediately (role and limits fresh from the DB)
        const owner = await repo.getUserLite(up.userId)
        const pol = await rtRef.stdioPolicyFor(owner?.role === 'admin' ? 'admin' : 'user', limits.stdioAllowed)
        if (!pol.allowed) throw Object.assign(new Error(`stdio not allowed (${pol.reason})`), { code: 'stdio_not_allowed' })
        // Concurrent first connections share one attach (otherwise the supervisor answers the second with `busy`)
        const s = await sessions.get(up.userId, () => supervisor.attach(up.userId, { maxProcs: limits.stdioMaxProcs, idleMin: limits.stdioIdleMin }))
        return new IpcTransport(s, { command: up.command!, args: up.args, env: { ...up.env, ...creds.env }, cwdRel: up.cwd ?? undefined })
      }
      : undefined,
  })
  registerGatewayLifecycle(gw, { stopWorker: async (u, o) => { sessions.close(u); await supervisor?.stopWorker(u, o.purge).catch(e => log('stopWorker', e)) } })

  registerLifecycleHandler({
    name: 'credentials',
    onUserBanned: async (u) => { await revokePatsOfUser(repo.db, u); await revokeOAuthGrantsOfUser(repo.db, u) },
  })

  const purge = setInterval(() => { void repo.purgeStats(STATS.retentionDays).catch(e => log('stats purge', e)) }, 24 * 3_600_000)
  purge.unref()
  // Latency check (spec P0-14): p95 of the last 15 minutes above 3x the 7-day baseline makes an upstream `degraded`.
  const slowCheck = setInterval(() => { void repo.slowUpstreams().then(m => gw.applySlow(m)).catch(e => log('slow check', e)) }, 60_000)
  slowCheck.unref()

  const rt: Runtime = Object.assign(rtRef, {
    repo, gw, supervisor, imageTarget, draining: false,
    allow: async () => (await settings()).allow,
    invalidateSettings: () => { cache = null },
    async stdioPolicyFor(role, stdioAllowed) {
      let caps: { canSwitchUser: boolean } | undefined
      if (supervisor) { try { const c = await supervisor.capabilities(); caps = { canSwitchUser: c.canSwitchUser } } catch { caps = undefined } }
      return stdioPolicy({ imageTarget, instanceEnabled: (await settings()).stdio, role, stdioAllowed, supervisor: caps })
    },
  } satisfies Runtime)
  g.__mcpwStatsDropped = () => gw.stats.dropped
  g.__mcpwSupervisorPing = supervisor ? () => supervisor.ping() : undefined
  g.__mcpwRuntimeStop = async () => {
    rt.draining = true
    clearInterval(purge)
    clearInterval(slowCheck)
    g.__mcpwSupervisorPing = undefined
    sessions.closeAll()
    await gw.shutdown(SHUTDOWN_DRAIN_MS)
  }
  return rt
}

export function getRuntime(): Promise<Runtime> {
  return (g.__mcpwRuntime ??= create())
}

/** Counter `stats_dropped`: measurement records dropped since start (P0-15); 0 without a runtime. */
export function statsDropped(): number {
  return g.__mcpwStatsDropped?.() ?? 0
}

/** Ping of the supervisor when stdio is active (target `full`, STDIO_MODE != off); otherwise `undefined` (then it does not count for /readyz). */
export function supervisorPing(): (() => Promise<boolean>) | undefined {
  return g.__mcpwSupervisorPing
}

/** Drain in progress (for /readyz); without a runtime: false. */
export function isDraining(): boolean {
  return runtimeDraining
}
let runtimeDraining = false

/** SIGTERM start: /readyz reports 503 immediately, new connections no longer arrive. */
export function markDraining(): void { runtimeDraining = true }

/** Graceful shutdown: let calls drain, close pool/workers, flush stats. Idempotent. */
export async function closeRuntime(): Promise<void> {
  runtimeDraining = true
  const p = g.__mcpwRuntime
  g.__mcpwRuntime = undefined
  if (!p) return
  await p.catch(() => undefined)
  await g.__mcpwRuntimeStop?.()
  g.__mcpwRuntimeStop = undefined
}
