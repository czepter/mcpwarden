/**
 * Application logic for upstreams, tools, capabilities, dashboard and admin. The routes under server/api/** are
 * thin wrappers; validation, authorization, audit and coordination with pool/catalog/status live here.
 */
import { listToolDef, metaContextTokens } from './proxy/meta'
import { GET_STATS_DEF } from './proxy/handlers'
import { createError } from 'h3'
import type {
  AdminSettings, AdminSettingsResult, AdminUser, AdminUserList, AdminUserLimitsInput, AuditItem, AdminStats, Capabilities, Dashboard, HealthHistory, InviteSummary, StatsSummary, UpstreamStats,
  UpstreamAuthProbe, UpstreamDetail, UpstreamOAuthStart, UpstreamSummary, UpstreamTestResult, UpstreamToolList, UserLimits,
} from '#shared/api-types'
import { apiError } from '../utils/api'
import { trySendMail, type Mailer } from '../mail'
import { inviteMail } from '../mail/templates'
import { audit, type AuditAction } from '../utils/audit'
import { isValidSlug, SLUG_RE } from './upstream/slug'
import { isStatsWindow } from './stats/query'
import { ACTIVE_WINDOW_MS, DEFAULT_LIMITS, TIMEOUTS, mergeTimeouts, type Timeouts } from './config'
import { assertUrlAllowed, SsrfBlockedError, validateAllowEntry, AllowList } from './net/ssrf'
import { encryptSecret } from './crypto/secrets'
import { classifyError } from './upstream/errors'
import { hashState, UpstreamOAuthProvider } from './upstream/oauth'
import { auth as sdkAuth, discoverOAuthServerInfo } from '@modelcontextprotocol/client'
import { LimitReached, SlugTaken, type NewUpstream } from './upstream/repo'
import type { Runtime } from './runtime'
import { getMasterKey } from '../utils/master-key'
import { toToolKind } from '#shared/tool-kind'
import { notifyToolsChanged, closeUserStreams } from '../mcp/notify'
import { clientKey } from '../auth/auth-context'
import { UUID_RE } from '../auth/dcr-store'
import { runUserBanned, runUserDeleted, runUserDisabled } from '../utils/user-lifecycle'
import type { upstream as upstreamTable } from '../db/schema'
import { guardRestFields, prepareRestTools, probeRest, syncRestCatalog, withRestTools } from './rest/service'

type Who = { id: string, role: 'admin' | 'user' }
type DbUpstream = typeof upstreamTable.$inferSelect & { toolsEnabled?: number, toolsTotal?: number, secretNames?: string[] }

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null)
const bad = (field: string, message: string) => apiError(422, 'validation', message, field)
const HEADER_RE = /^[A-Za-z0-9-]{1,64}$/
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

// ---------- Validation ----------

type Checked = Omit<NewUpstream, 'slug' | 'type' | 'name'> & { name?: string }

export const MAX_TAGS = 10
const TAG_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.:/-]{0,31}$/u
/** Tags: trimmed, lowercase, de-duplicated, at most 10 of 32 characters. */
export function checkTags(v: unknown): string[] {
  if (!Array.isArray(v)) throw bad('tags', 'tags muss eine Liste von Texten sein')
  const out: string[] = []
  for (const raw of v) {
    if (typeof raw !== 'string') throw bad('tags', 'tags muss eine Liste von Texten sein')
    const t = raw.trim().toLowerCase().replace(/\s+/g, ' ')
    if (!t) continue
    if (!TAG_RE.test(t)) throw bad('tags', `Tag „${raw.slice(0, 40)}“ ist ungültig (höchstens 32 Zeichen: Buchstaben, Ziffern, Leerzeichen und _ . : / -)`)
    if (!out.includes(t)) out.push(t)
  }
  if (out.length > MAX_TAGS) throw bad('tags', `Höchstens ${MAX_TAGS} Tags je Upstream`)
  return out
}

function checkCommon(b: Record<string, unknown>, partial: boolean): Checked {
  const out: Checked = {}
  const str = (k: string, max: number) => {
    if (b[k] === undefined) return undefined
    if (typeof b[k] !== 'string') throw bad(k, `${k} muss ein Text sein`)
    const v = (b[k] as string).trim()
    if (v.length > max) throw bad(k, `${k} ist zu lang`)
    return v
  }
  const int = (k: string, min: number, max: number) => {
    if (b[k] === undefined) return undefined
    const v = b[k]
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw bad(k, `${k} muss eine ganze Zahl von ${min} bis ${max} sein`)
    return v
  }
  const name = str('name', 80)
  if (name !== undefined) { if (!name) throw bad('name', 'name darf nicht leer sein'); out.name = name }
  else if (!partial) throw bad('name', 'name fehlt')
  if (b.description !== undefined) out.description = b.description === null ? null : str('description', 500)
  const url = str('url', 2048)
  if (url !== undefined) {
    let u: URL
    try { u = new URL(url) } catch { throw bad('url', 'url ist keine gültige Adresse') }
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw bad('url', 'url muss http(s) ohne Zugangsdaten sein')
    out.url = url
  }
  if (b.transport !== undefined) { if (!['auto', 'streamable', 'sse'].includes(b.transport as string)) throw bad('transport', 'transport ungültig'); out.transport = b.transport as string }
  if (b.authType !== undefined) { if (!['none', 'bearer', 'header', 'env', 'oauth'].includes(b.authType as string)) throw bad('authType', 'authType ungültig'); out.authType = b.authType as string }
  if (b.authHeaderName !== undefined) {
    if (b.authHeaderName !== null && !(typeof b.authHeaderName === 'string' && HEADER_RE.test(b.authHeaderName))) throw bad('authHeaderName', 'Headername ungültig')
    out.authHeaderName = b.authHeaderName as string | null
  }
  const rate = int('ratePerMin', 1, 100_000); if (rate !== undefined) out.ratePerMin = rate
  const conc = int('maxConcurrent', 1, 1000); if (conc !== undefined) out.maxConcurrent = conc
  if (b.timeouts !== undefined) {
    if (b.timeouts === null) out.timeouts = null
    else if (typeof b.timeouts === 'object' && !Array.isArray(b.timeouts)) {
      const t: Partial<Timeouts> = {}
      for (const k of ['connectMs', 'listMs', 'callMs'] as const) {
        const v = (b.timeouts as Record<string, unknown>)[k]
        if (v === undefined) continue
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 100 || v > 600_000) throw bad(`timeouts.${k}`, `${k} muss 100 bis 600000 sein`)
        t[k] = v
      }
      out.timeouts = t
    } else throw bad('timeouts', 'timeouts ungültig')
  }
  if (b.tags !== undefined) out.tags = checkTags(b.tags)
  const command = str('command', 512); if (command !== undefined) { if (!command) throw bad('command', 'command darf nicht leer sein'); out.command = command }
  if (b.args !== undefined) {
    if (!Array.isArray(b.args) || b.args.length > 50 || b.args.some(a => typeof a !== 'string' || a.length > 1024)) throw bad('args', 'args muss eine Liste von höchstens 50 Texten sein')
    out.args = b.args as string[]
  }
  if (b.env !== undefined) {
    const e = b.env
    if (!e || typeof e !== 'object' || Array.isArray(e) || Object.keys(e).length > 50) throw bad('env', 'env ungültig')
    for (const [k, v] of Object.entries(e)) if (!ENV_RE.test(k) || typeof v !== 'string' || v.length > 4096) throw bad(`env.${k}`, 'env-Eintrag ungültig')
    out.env = e as Record<string, string>
  }
  if (b.cwd !== undefined) {
    if (b.cwd !== null) {
      const c = str('cwd', 256)!
      if (c.startsWith('/') || c.split('/').includes('..') || c.includes('\0')) throw bad('cwd', 'cwd muss relativ zum Nutzerverzeichnis sein (ohne ..)')
      out.cwd = c
    } else out.cwd = null
  }
  return out
}

// ---------- Mapping ----------

export function toSummary(rt: Runtime, r: DbUpstream): UpstreamSummary {
  const h = rt.gw.healthFor({ id: r.id, userId: r.userId, enabled: r.enabled, setup: r.setup as UpstreamSummary['setup'], status: r.status as UpstreamSummary['status'] } as never)
  const next = h.breaker.nextRetryAt
  return {
    id: r.id, slug: r.slug, name: r.name, description: r.description, type: r.type as UpstreamSummary['type'], url: r.url, command: r.command, enabled: r.enabled,
    status: r.status as UpstreamSummary['status'], statusReason: r.statusReason, statusChangedAt: iso(r.statusChangedAt), lastError: r.lastError, lastOkAt: iso(r.lastOkAt),
    setup: r.setup as UpstreamSummary['setup'], tags: r.tags ?? [], toolsEnabled: r.toolsEnabled ?? 0, toolsTotal: r.toolsTotal ?? 0,
    nextRetryAt: r.status === 'open' && next ? new Date(next).toISOString() : null,
    rateLimitHits5m: rt.gw.limiter.hitsLast5m(r.id), hasSecret: (r.secretNames?.length ?? 0) > 0,
  }
}

export function toDetail(rt: Runtime, r: DbUpstream): UpstreamDetail {
  const t = mergeTimeouts(r.timeouts as Partial<Timeouts> | null)
  return {
    ...toSummary(rt, r),
    transport: r.transport as UpstreamDetail['transport'], authType: r.authType as UpstreamDetail['authType'], authHeaderName: r.authHeaderName,
    ratePerMin: r.ratePerMin, maxConcurrent: r.maxConcurrent, timeouts: t, args: (r.args as string[]) ?? [], cwd: r.cwd, env: (r.env as Record<string, string>) ?? {},
    secretNames: r.secretNames ?? [], version: r.version, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
  }
}

const evict = async (rt: Runtime, userId: string, id: string) => {
  await rt.gw.pool.invalidate(userId, id)
  rt.gw.catalog.invalidate(userId, id)
  notifyToolsChanged(userId)
}
const rec = (rt: Runtime, who: Who, action: AuditAction, targetType: 'upstream' | 'secret' | 'tool', id: string, label: string | null, meta?: Record<string, unknown>) =>
  audit(rt.repo, { userId: who.id, actor: `user:${who.id}`, action, targetType, targetId: id, targetLabel: label, meta })

/** Early feedback (convenience, never protection): literal addresses against the current exception list. */
async function precheckUrl(rt: Runtime, url: string | null | undefined) {
  if (!url) return
  try { assertUrlAllowed(url, await rt.allow()) } catch (e) {
    if (e instanceof SsrfBlockedError) throw apiError(422, 'ssrf_blocked', 'Dieses Ziel ist nicht erlaubt (SSRF-Schutz)', 'url')
    throw e
  }
}

async function requireStdio(rt: Runtime, who: Who) {
  const limits = await rt.repo.getLimits(who.id)
  const pol = await rt.stdioPolicyFor(who.role, limits.stdioAllowed)
  if (!pol.allowed) throw createError({ statusCode: 403, statusMessage: 'Forbidden', data: { code: 'stdio_not_allowed', message: 'stdio ist für dich nicht freigegeben', reason: pol.reason } })
}

async function load(rt: Runtime, who: Who, id: string): Promise<DbUpstream> {
  const r = await rt.repo.getUpstreamDetail(who.id, id)
  if (!r) throw apiError(404, 'not_found', 'Upstream nicht gefunden')
  return r
}

// ---------- Upstreams ----------

/** `window` (default 7d) only steers the p95 column; `recent` and `hourly` are always the last 24 calls / hours. */
export async function listUpstreams(rt: Runtime, who: Who, q: { window?: unknown } = {}) {
  const window = q.window ?? '7d'
  if (!isStatsWindow(window)) throw bad('window', 'window ungültig (5m, 1h, 24h, 7d)')
  const [rows, overview] = await Promise.all([rt.repo.listUpstreams(who.id), rt.repo.upstreamOverview({ userId: who.id, window })])
  return {
    items: rows.map((r) => {
      const o = overview.get(r.slug)
      return { ...toSummary(rt, r), p95Ms: o?.p95Ms ?? null, recent: o?.recent ?? Array.from({ length: 24 }, () => 'none' as const), hourly: o?.hourly ?? Array.from({ length: 24 }, () => 'none' as const) }
    }),
  }
}
/** Distinct tags of the user's upstreams (filter options), alphabetical. */
export async function listTags(rt: Runtime, userId: string): Promise<{ items: string[] }> {
  const rows = await rt.repo.listUpstreams(userId)
  return { items: [...new Set(rows.flatMap(r => r.tags ?? []))].sort((a, b) => a.localeCompare(b)) }
}
export async function getUpstream(rt: Runtime, who: Who, id: string) {
  return await withRestTools(rt, who, toDetail(rt, await load(rt, who, id)))
}

export async function createUpstream(rt: Runtime, who: Who, body: Record<string, unknown>): Promise<UpstreamDetail> {
  const slug = typeof body.slug === 'string' ? body.slug : ''
  if (!isValidSlug(slug)) throw bad('slug', 'slug muss ^[a-z0-9][a-z0-9-]{0,31}$ entsprechen')
  if (body.type !== 'http' && body.type !== 'stdio' && body.type !== 'rest') throw bad('type', 'type muss http, stdio oder rest sein')
  const c = checkCommon(body, false)
  if (body.type === 'http' && !c.url) throw bad('url', 'url fehlt')
  await precheckUrl(rt, c.url)
  if (body.type === 'stdio') { if (!c.command) throw bad('command', 'command fehlt'); await requireStdio(rt, who) }
  if ((c.authType ?? 'none') === 'header' && !c.authHeaderName) throw bad('authHeaderName', 'authHeaderName fehlt')
  if (body.type === 'stdio' && ['bearer', 'header', 'oauth'].includes(c.authType ?? '')) throw bad('authType', 'stdio kennt nur env')
  if (body.type === 'http' && c.authType === 'env') throw bad('authType', 'http kennt kein env')
  if (body.type === 'rest') guardRestFields(c)
  else if (body.restTools !== undefined) throw bad('restTools', 'restTools gehört nur zu REST-Upstreams')
  const restTools = body.type === 'rest' ? await prepareRestTools(rt, body.restTools, !!c.url) : undefined
  const limits = await rt.repo.getLimits(who.id)
  const setup = (c.authType ?? 'none') === 'none' ? 'ready' : 'awaiting_auth'
  try {
    const row = await rt.repo.createUpstream(who.id, { ...c, slug, type: body.type, name: c.name! }, setup, limits.maxUpstreams)
    if (restTools?.length) await rt.repo.replaceRestTools(who.id, row.id, restTools)
    if (restTools?.length) await syncRestCatalog(rt, who, row.id)
    await rec(rt, who, 'upstream.create', 'upstream', row.id, row.slug)
    notifyToolsChanged(who.id)
    return await withRestTools(rt, who, toDetail(rt, (await rt.repo.getUpstreamDetail(who.id, row.id))!))
  } catch (e) {
    if (e instanceof SlugTaken) throw apiError(409, 'slug_taken', 'Dieser Kurzname ist schon vergeben', 'slug')
    if (e instanceof LimitReached) throw apiError(409, 'limit_reached', 'Das Upstream-Limit ist erreicht')
    throw e
  }
}

export async function patchUpstream(rt: Runtime, who: Who, id: string, body: Record<string, unknown>): Promise<UpstreamDetail> {
  if (body.slug !== undefined || body.type !== undefined) throw apiError(422, 'slug_immutable', 'Kurzname und Typ sind nicht änderbar', body.slug !== undefined ? 'slug' : 'type')
  const cur = await load(rt, who, id)
  const c = checkCommon(body, true)
  await precheckUrl(rt, c.url)
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw bad('enabled', 'enabled muss boolean sein')
  if (cur.type === 'rest') guardRestFields(c)
  else if (body.restTools !== undefined) throw bad('restTools', 'restTools gehört nur zu REST-Upstreams')
  const restTools = cur.type === 'rest' ? await prepareRestTools(rt, body.restTools, !!(c.url ?? cur.url)) : undefined
  if (cur.type === 'http' && (c.command !== undefined || c.args !== undefined || c.cwd !== undefined || c.env !== undefined)) throw bad('command', 'Feld gehört zu stdio')
  if (cur.type === 'stdio' && (c.url !== undefined || c.transport !== undefined)) throw bad('url', 'Feld gehört zu http')
  if (cur.type === 'stdio' && body.enabled === true) await requireStdio(rt, who)
  const authType = c.authType ?? cur.authType
  if (c.authType !== undefined && cur.type === 'stdio' && ['bearer', 'header', 'oauth'].includes(authType)) throw bad('authType', 'stdio kennt nur env')
  if (c.authType !== undefined && cur.type === 'http' && authType === 'env') throw bad('authType', 'http kennt kein env')
  if (authType === 'header' && !(c.authHeaderName ?? cur.authHeaderName)) throw bad('authHeaderName', 'authHeaderName fehlt')
  const patch: Parameters<typeof rt.repo.updateUpstream>[2] = { ...c, ...(body.enabled !== undefined ? { enabled: body.enabled as boolean } : {}) }
  const headerRenamed = authType === 'header' && c.authHeaderName !== undefined && c.authHeaderName !== cur.authHeaderName
  if ((c.authType !== undefined && c.authType !== cur.authType) || headerRenamed) {
    // Auth kind or header name changed: the old secret no longer fits (it is bound to kind and name and would otherwise be sent
    // without a header, silently); the user enters it again
    for (const s of await rt.repo.getSecrets(who.id, id)) await rt.repo.deleteSecret(who.id, id, s.kind, s.name)
    patch.setup = authType === 'none' ? 'ready' : 'awaiting_auth'
  }
  // The OAuth session belongs to one server and one auth kind: switching either away discards it (reconnecting is required)
  const urlChanged = c.url !== undefined && c.url !== cur.url
  if (cur.authType === 'oauth' && (authType !== 'oauth' || urlChanged)) {
    await rt.repo.deleteOAuth(who.id, id)
    if (authType === 'oauth') patch.setup = 'awaiting_auth'
  }
  if (restTools) await rt.repo.replaceRestTools(who.id, id, restTools)
  const row = await rt.repo.updateUpstream(who.id, id, patch)
  if (!row) throw apiError(404, 'not_found', 'Upstream nicht gefunden')
  await evict(rt, who.id, id)
  const action: AuditAction = body.enabled === true && !cur.enabled ? 'upstream.enable' : body.enabled === false && cur.enabled ? 'upstream.disable' : 'upstream.update'
  await rec(rt, who, action, 'upstream', id, row.slug)
  if (restTools) await syncRestCatalog(rt, who, id)
  const h = rt.gw.healthFor(toRowForHealth(row))
  h.configure({ enabled: row.enabled, setup: row.setup as 'ready' })
  return await withRestTools(rt, who, toDetail(rt, (await rt.repo.getUpstreamDetail(who.id, id))!))
}
const toRowForHealth = (r: DbUpstream) => ({ id: r.id, userId: r.userId, enabled: r.enabled, setup: r.setup, status: r.status }) as never

export async function deleteUpstream(rt: Runtime, who: Who, id: string) {
  const cur = await load(rt, who, id)
  await rt.gw.pool.invalidate(who.id, id)
  if (!(await rt.repo.deleteUpstream(who.id, id))) throw apiError(404, 'not_found', 'Upstream nicht gefunden')
  rt.gw.catalog.invalidate(who.id, id)
  rt.gw.forgetUpstream(id) // drop the in-memory health entry (otherwise create/delete churn leaks one per cycle)
  notifyToolsChanged(who.id)
  await rec(rt, who, 'upstream.delete', 'upstream', id, cur.slug)
}

// ---------- Secrets ----------

export async function putSecret(rt: Runtime, who: Who, id: string, body: Record<string, unknown>) {
  const cur = await load(rt, who, id)
  const kind = body.kind
  if (kind !== 'bearer' && kind !== 'header' && kind !== 'env') throw bad('kind', 'kind ungültig')
  const value = body.value
  if (typeof value !== 'string' || !value || value.length > 8192 || /[\r\n\0]/.test(value)) throw bad('value', 'value ungültig')
  if (kind !== cur.authType) throw bad('kind', `kind passt nicht zu authType ${cur.authType}`)
  let name = ''
  if (kind === 'header') name = cur.authHeaderName ?? ''
  if (kind === 'env') {
    name = typeof body.name === 'string' ? body.name : ''
    if (!ENV_RE.test(name)) throw bad('name', 'Name der Umgebungsvariable ungültig')
  }
  const ciphertext = encryptSecret(getMasterKey(), who.id, { upstreamId: id, kind, name }, value)
  await rt.repo.putSecret(who.id, id, { kind, name, ciphertext })
  const wasAwaiting = cur.setup === 'awaiting_auth'
  await rt.repo.updateUpstream(who.id, id, wasAwaiting ? { setup: 'ready' } : {})
  await evict(rt, who.id, id)
  rt.gw.healthFor(toRowForHealth(cur)).configure({ enabled: cur.enabled, setup: 'ready' })
  await rec(rt, who, 'secret.replace', 'secret', id, cur.slug)
  return { hasSecret: true as const, setup: 'ready' as const }
}

export async function deleteSecret(rt: Runtime, who: Who, id: string, kind: string, name: string) {
  const cur = await load(rt, who, id)
  if (!(await rt.repo.deleteSecret(who.id, id, kind, name))) throw apiError(404, 'not_found', 'Secret nicht gefunden')
  const left = await rt.repo.secretCount(who.id, id)
  await rt.repo.updateUpstream(who.id, id, left === 0 && cur.authType !== 'none' ? { setup: 'awaiting_auth' } : {})
  await evict(rt, who.id, id)
  await rec(rt, who, 'secret.delete', 'secret', id, cur.slug)
}

// ---------- OAuth against the upstream ----------

const oauthProvider = (rt: Runtime, userId: string, upstreamId: string, slug?: string) => new UpstreamOAuthProvider({
  vault: rt.gw.oauth!.vault, userId, upstreamId, slug, redirectUrl: rt.gw.oauth!.redirectUrl, interactive: true,
})

/** Starts the connect flow: discovery, client registration and the authorization URL the browser is sent to. */
export async function startUpstreamOAuth(rt: Runtime, who: Who, id: string): Promise<UpstreamOAuthStart> {
  const cur = await load(rt, who, id)
  if (cur.type !== 'http' || cur.authType !== 'oauth' || !cur.url) throw bad('authType', 'Dieser Upstream nutzt keine OAuth-Anmeldung')
  await precheckUrl(rt, cur.url)
  const provider = oauthProvider(rt, who.id, id, cur.slug)
  // Always a fresh flow (also for "reconnect"): drop the old session and client registration so nothing stale is refreshed
  await provider.invalidateCredentials('all')
  await rt.repo.updateUpstream(who.id, id, { setup: 'awaiting_auth' })
  await evict(rt, who.id, id)
  rt.gw.healthFor(toRowForHealth(cur)).configure({ enabled: cur.enabled, setup: 'awaiting_auth' })
  try {
    const result = await sdkAuth(provider, { serverUrl: cur.url, fetchFn: rt.gw.safeFetch })
    if (result === 'AUTHORIZED' || !provider.authorizationUrl) return { authorizationUrl: null, connected: true }
  } catch (e) {
    const c = classifyError(e)
    if (c.code === 'ssrf_blocked') throw apiError(422, 'ssrf_blocked', 'Dieses Ziel ist nicht erlaubt (SSRF-Schutz)', 'url')
    throw apiError(502, 'oauth_discovery_failed', 'Der Upstream bietet keine passende OAuth-Anmeldung an (Discovery oder Registrierung fehlgeschlagen)')
  }
  const url = provider.authorizationUrl
  if (!['https:', 'http:'].includes(url.protocol)) throw apiError(502, 'oauth_discovery_failed', 'Der Upstream lieferte eine ungültige Anmeldeadresse')
  return { authorizationUrl: url.href, connected: false }
}

/** Looks for OAuth metadata (RFC 9728 / 8414) at the entered URL so the form can offer the right sign-in before anything is saved. */
export async function probeUpstreamAuth(rt: Runtime, url: unknown): Promise<UpstreamAuthProbe> {
  if (typeof url !== 'string') throw bad('url', 'url fehlt')
  const c = checkCommon({ url }, true)
  if (!c.url) throw bad('url', 'url fehlt')
  await precheckUrl(rt, c.url)
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 8000)
  try {
    const f: typeof rt.gw.safeFetch = (u, init) => rt.gw.safeFetch(u, { ...init, signal: ac.signal })
    const info = await discoverOAuthServerInfo(c.url, { fetchFn: f })
    const m = info.authorizationServerMetadata
    if (!m?.authorization_endpoint) return { oauth: 'none' }
    return { oauth: m.registration_endpoint ? 'dcr' : 'no_dcr' }
  } catch (e) {
    if (classifyError(e).code === 'ssrf_blocked') throw apiError(422, 'ssrf_blocked', 'Dieses Ziel ist nicht erlaubt (SSRF-Schutz)', 'url')
    return { oauth: 'none' }
  } finally { clearTimeout(timer) }
}

export type OAuthCallbackResult = { upstreamId: string | null, result: 'ok' | 'denied' | 'error' }

/**
 * Completes the flow with the parameters of the browser redirect. `state` is single use and bound to the user that started the
 * flow: a callback from another session never redeems the code.
 */
export async function completeUpstreamOAuth(rt: Runtime, who: Who, q: { state?: string, code?: string, iss?: string, error?: string }): Promise<OAuthCallbackResult> {
  if (!q.state) return { upstreamId: null, result: 'error' }
  const row = await rt.repo.consumeOAuthState(hashState(q.state))
  if (!row || row.userId !== who.id) return { upstreamId: null, result: 'error' }
  const cur = await rt.repo.getUpstream(who.id, row.upstreamId)
  if (!cur || cur.authType !== 'oauth' || !cur.url) return { upstreamId: null, result: 'error' }
  if (q.error) return { upstreamId: cur.id, result: q.error === 'access_denied' ? 'denied' : 'error' }
  if (!q.code) return { upstreamId: cur.id, result: 'error' }
  try {
    const result = await sdkAuth(oauthProvider(rt, who.id, cur.id, cur.slug), { serverUrl: cur.url, authorizationCode: q.code, iss: q.iss, fetchFn: rt.gw.safeFetch })
    if (result !== 'AUTHORIZED') return { upstreamId: cur.id, result: 'error' }
  } catch { return { upstreamId: cur.id, result: 'error' } }
  await rt.repo.updateUpstream(who.id, cur.id, { setup: 'ready' })
  await evict(rt, who.id, cur.id)
  rt.gw.healthFor(({ id: cur.id, userId: cur.userId, enabled: cur.enabled, setup: 'ready', status: cur.status }) as never).configure({ enabled: cur.enabled, setup: 'ready' })
  await rec(rt, who, 'upstream.oauth_connect', 'upstream', cur.id, cur.slug)
  return { upstreamId: cur.id, result: 'ok' }
}

export async function disconnectUpstreamOAuth(rt: Runtime, who: Who, id: string) {
  const cur = await load(rt, who, id)
  if (cur.authType !== 'oauth') throw bad('authType', 'Dieser Upstream nutzt keine OAuth-Anmeldung')
  await rt.repo.deleteOAuth(who.id, id)
  await rt.repo.updateUpstream(who.id, id, { setup: 'awaiting_auth' })
  await evict(rt, who.id, id)
  rt.gw.healthFor(toRowForHealth(cur)).configure({ enabled: cur.enabled, setup: 'awaiting_auth' })
  await rec(rt, who, 'upstream.oauth_disconnect', 'upstream', id, cur.slug)
}

// ---------- Test and tools ----------

export async function testUpstream(rt: Runtime, who: Who, id: string): Promise<UpstreamTestResult> {
  const cur = await load(rt, who, id)
  if (cur.setup !== 'ready') return { ok: false, errorCode: 'awaiting_auth', message: 'Zugangsdaten fehlen noch' }
  if (cur.type === 'stdio') {
    const limits = await rt.repo.getLimits(who.id)
    const pol = await rt.stdioPolicyFor(who.role, limits.stdioAllowed)
    if (!pol.allowed) return { ok: false, errorCode: 'stdio_not_allowed', message: 'stdio ist nicht freigegeben' }
  }
  const row = (await rt.repo.getUpstream(who.id, id))!
  const h = rt.gw.healthFor(row)
  const t0 = performance.now()
  try {
    rt.gw.catalog.invalidate(who.id, id)
    const r = await rt.gw.catalog.list(row, undefined, undefined, who.id)
    if (row.type === 'rest') await probeRest(rt, row, who.id)
    h.success()
    notifyToolsChanged(who.id)
    return { ok: true, tools: r.tools.map(t => ({ name: t.name, ...(t.description ? { description: t.description } : {}) })), latencyMs: Math.round(performance.now() - t0) }
  } catch (e) {
    const c = classifyError(e, { hasAuth: row.authType !== 'none', upstream: { name: row.name, lastError: row.lastError } })
    if (c.auth) h.failure('auth', c.reason); else if (c.counts) h.failure(c.code === 'timeout' ? 'timeout' : c.status && c.status >= 500 ? 'http5xx' : 'connect')
    const code = c.code === 'cancelled' ? 'upstream_error' : c.code
    return { ok: false, errorCode: code, message: c.message, latencyMs: Math.round(performance.now() - t0) }
  }
}

export async function listUpstreamTools(rt: Runtime, who: Who, id: string): Promise<UpstreamToolList> {
  await load(rt, who, id)
  const rows = await rt.repo.listToolRows(who.id, id)
  const cached = rt.gw.catalog.cached((await rt.repo.getUpstream(who.id, id))!)
  const meta = new Map((cached?.tools ?? []).map(t => [t.name, t]))
  return {
    items: rows.map((r) => {
      const t = r.gone ? undefined : meta.get(r.name)
      const a = t?.annotations
      return {
        name: r.name, title: t?.title ?? null, description: t?.description ?? null, enabled: r.enabled, gone: r.gone, kind: toToolKind(r.kind),
        firstSeenAt: r.firstSeenAt.toISOString(), lastSeenAt: r.lastSeenAt.toISOString(),
        ...(a ? { annotations: { readOnlyHint: a.readOnlyHint, destructiveHint: a.destructiveHint, idempotentHint: a.idempotentHint } } : {}),
      }
    }),
    fetchedAt: cached ? new Date(cached.fetchedAt).toISOString() : null,
    stale: !cached || !rt.gw.catalog.isFresh((await rt.repo.getUpstream(who.id, id))!),
  }
}

export async function setToolEnabled(rt: Runtime, who: Who, id: string, name: string, enabled: unknown) {
  if (typeof enabled !== 'boolean') throw bad('enabled', 'enabled muss boolean sein')
  const cur = await load(rt, who, id)
  const row = await rt.repo.setToolEnabled(who.id, id, name, enabled)
  if (!row) throw apiError(404, 'not_found', 'Tool nicht gefunden')
  notifyToolsChanged(who.id)
  await rec(rt, who, enabled ? 'tool.enable' : 'tool.disable', 'tool', id, `${cur.slug}__${name}`)
  const t = rt.gw.catalog.cached((await rt.repo.getUpstream(who.id, id))!)?.tools.find(x => x.name === name)
  return {
    name: row.name, title: t?.title ?? null, description: t?.description ?? null, enabled: row.enabled, gone: row.gone, kind: toToolKind(row.kind),
    firstSeenAt: row.firstSeenAt.toISOString(), lastSeenAt: row.lastSeenAt.toISOString(),
  }
}

// ---------- Capabilities, Dashboard ----------

export async function capabilities(rt: Runtime, who: Who, baseUrl: URL): Promise<Capabilities> {
  const limits = await rt.repo.getLimits(who.id)
  const pol = await rt.stdioPolicyFor(who.role, limits.stdioAllowed)
  return {
    mcpUrl: new URL('/mcp', baseUrl).toString(), role: who.role,
    stdio: pol.allowed ? { allowed: true } : { allowed: false, reason: pol.reason },
    limits: { maxUpstreams: limits.maxUpstreams, upstreamsUsed: await rt.repo.countUpstreams(who.id), maxConnections: limits.maxConnections, callsPerMin: limits.callsPerMin },
    defaults: { ratePerMin: DEFAULT_LIMITS.ratePerMin, maxConcurrent: DEFAULT_LIMITS.maxConcurrent, timeouts: { connectMs: TIMEOUTS.connectMs, listMs: TIMEOUTS.listMs, callMs: TIMEOUTS.callMs } },
    features: { healthHistory: true, toolMode: true },
  }
}

export async function dashboard(rt: Runtime, who: Who, deps: { connections: Array<{ clientId: string, name: string, allowlisted: boolean, lastUsedAt: string | null, deviceName?: string | null }>, window?: unknown }, now = new Date()): Promise<Dashboard> {
  const window = deps.window ?? '1h'
  if (!isStatsWindow(window)) throw bad('window', 'window ungültig (5m, 1h, 24h, 7d)')
  const usage = await rt.repo.dashboardUsage(who.id, now)
  const pats = await rt.repo.patNames(who.id)
  const accountMode = await rt.repo.getToolMode(who.id)
  const overrides = await rt.repo.listClientToolModes(who.id)
  // Rough: one list tool per enabled, ready upstream; a token restricted to some upstreams sees fewer.
  const listDefs = (await rt.repo.listUpstreams(who.id)).filter(u => u.enabled && u.setup === 'ready').map(u => listToolDef({ slug: u.slug, name: u.name, tools: u.toolsEnabled }))
  const metaTokens = metaContextTokens([...listDefs, GET_STATS_DEF])
  const clients: Dashboard['clients'] = []
  const mk = (kind: 'oauth' | 'pat', id: string, name: string, allowlisted: boolean | null, key: string, lastUsed: Date | null, deviceName: string | null = null) => {
    const u = usage.get(key)
    const toolMode = overrides.get(clientKey(kind, id)) ?? accountMode
    const last = u?.lastTs && (!lastUsed || u.lastTs > lastUsed) ? u.lastTs : lastUsed
    clients.push({
      kind, id, name, deviceName, allowlisted, active: !!last && now.getTime() - last.getTime() < ACTIVE_WINDOW_MS, lastActiveAt: iso(last),
      callsPerMin: Math.round(((u?.calls5m ?? 0) / 5) * 100) / 100, contextTokensEstimate: u?.listBytes == null ? null : toolMode === 'meta' ? metaTokens : Math.round(u.listBytes / 4), toolMode,
    })
  }
  for (const c of deps.connections) mk('oauth', c.clientId, c.name, c.allowlisted, c.clientId, c.lastUsedAt ? new Date(c.lastUsedAt) : null, c.deviceName ?? null)
  for (const p of pats) mk('pat', p.id, p.name, null, `pat:${p.id}`, p.lastUsedAt, p.deviceName ?? null)
  const att = await rt.repo.attention(who.id)
  const attention = att.map((r) => {
    const s = toSummary(rt, r)
    // Waiting upstreams have no health reason yet: the waiting reason is the hint (P0-16: each with a statusReason)
    const waiting = s.setup === 'awaiting_auth' ? 'Zugangsdaten fehlen noch' : s.setup === 'awaiting_approval' ? 'Wartet auf Freigabe' : null
    return { upstreamId: r.id, slug: r.slug, name: r.name, status: s.status, setup: s.setup, statusReason: s.statusReason ?? waiting, nextRetryAt: s.nextRetryAt }
  })
  const sum = await rt.repo.statsSummary({ userId: who.id, window }, now)
  // Series: calls per minute per bucket (the bucket is window / 24 wide), so the chart reads "Aufrufe pro Minute" for every window.
  const bucketMin = STATS_WINDOW_MIN[window] / sum.perHour.length
  return {
    clients, attention, attentionCount: attention.length,
    kpis: { clientsActive: clients.filter(c => c.active).length, clientsTotal: clients.length, callsPerMin: sum.callsPerMin, successRate: sum.calls ? sum.okRate : 1, overheadP95Ms: sum.overheadP95Ms },
    series: sum.perHour.map(p => ({ t: p.t, calls: Math.round((p.calls / bucketMin) * 10) / 10 })),
  }
}
const STATS_WINDOW_MIN = { '5m': 5, '1h': 60, '24h': 1440, '7d': 10080 } as const

// ---------- Statistics ----------

/** Own figures only (spec P0-15): the user ID comes from the session, never from the query. `upstream` and `tool` narrow the view. */
export async function statsSummary(rt: Runtime, who: Who, q: { window?: unknown, upstream?: unknown, tool?: unknown }, opts: { upstreamIds?: string[] | null } = {}): Promise<StatsSummary> {
  const window = q.window ?? '24h'
  if (!isStatsWindow(window)) throw bad('window', 'window ungültig (5m, 1h, 24h, 7d)')
  const text = (k: 'upstream' | 'tool', max: number) => {
    const v = q[k]
    if (v === undefined || v === null || v === '') return undefined
    if (typeof v !== 'string' || v.length > max) throw bad(k, `${k} ungültig`)
    return v
  }
  const upstream = text('upstream', 32)
  if (upstream && !SLUG_RE.test(upstream)) throw bad('upstream', 'upstream ungültig')
  return await rt.repo.statsSummary({ userId: who.id, window, upstream, tool: text('tool', 256), upstreamIds: opts.upstreamIds })
}

export async function upstreamStats(rt: Runtime, who: Who, id: string, q: { window?: unknown }): Promise<UpstreamStats> {
  const window = q.window ?? '24h'
  if (!isStatsWindow(window)) throw bad('window', 'window ungültig (5m, 1h, 24h, 7d)')
  const up = await load(rt, who, id)
  return await rt.repo.upstreamStats({ userId: who.id, slug: up.slug, window })
}

export async function healthHistory(rt: Runtime, who: Who, id: string): Promise<HealthHistory> {
  const up = await load(rt, who, id)
  return await rt.repo.healthHistory({ userId: who.id, slug: up.slug })
}

/** Instance figures for the admin: aggregated counters, never contents of other users (spec P0-15). */
export async function adminStats(rt: Runtime, q: { window?: unknown }, statsDropped = 0): Promise<AdminStats> {
  const window = q.window ?? '24h'
  if (!isStatsWindow(window)) throw bad('window', 'window ungültig (5m, 1h, 24h, 7d)')
  return { ...(await rt.repo.adminStats(window)), statsDropped }
}

// ---------- Audit ----------

export async function listAudit(rt: Runtime, who: Who, q: { category?: string, result?: string, from?: string, to?: string, cursor?: string, limit?: string }) {
  const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 200)
  const cats = ['management', 'auth', 'status', 'denied']
  const results = ['success', 'denied', 'pending', 'status_change']
  if (q.category && !cats.includes(q.category)) throw bad('category', 'category ungültig')
  if (q.result && !results.includes(q.result)) throw bad('result', 'result ungültig')
  const date = (k: 'from' | 'to') => { if (!q[k]) return undefined; const d = new Date(q[k]!); if (Number.isNaN(d.getTime())) throw bad(k, `${k} ungültig`); return d }
  const cursor = q.cursor === undefined ? undefined : Number(q.cursor)
  if (cursor !== undefined && (!Number.isInteger(cursor) || cursor < 1)) throw bad('cursor', 'cursor ungültig')
  const rows = await rt.repo.listAudit({ id: who.id, isAdmin: who.role === 'admin' }, { category: q.category, result: q.result, from: date('from'), to: date('to'), cursor, limit })
  const page = rows.slice(0, limit)
  const items: AuditItem[] = page.map(r => ({
    id: r.id, ts: r.ts.toISOString(), actorKind: r.actor.startsWith('admin:') ? 'admin' : r.actor.startsWith('user:') ? 'user' : 'system',
    actorIsSelf: r.actor.endsWith(`:${who.id}`), clientId: r.clientId, clientName: null, action: r.action, category: r.category as AuditItem['category'],
    scope: r.scope as AuditItem['scope'], targetType: r.targetType, targetId: r.targetId, targetLabel: r.targetLabel, result: r.result as AuditItem['result'],
  }))
  return { items, nextCursor: rows.length > limit ? String(page.at(-1)!.id) : null }
}

// ---------- Admin ----------

const limitsOf = (l: { maxUpstreams?: number, callsPerMin?: number, maxConnections?: number, stdioMaxProcs?: number, stdioIdleMin?: number } | null): UserLimits => ({
  maxUpstreams: l?.maxUpstreams ?? DEFAULT_LIMITS.maxUpstreams, callsPerMin: l?.callsPerMin ?? DEFAULT_LIMITS.callsPerMin, maxConnections: l?.maxConnections ?? DEFAULT_LIMITS.maxConnections,
  stdioMaxProcs: l?.stdioMaxProcs ?? DEFAULT_LIMITS.stdioMaxProcs, stdioIdleMin: l?.stdioIdleMin ?? DEFAULT_LIMITS.stdioIdleMin,
})
const adminUserOf = (x: Awaited<ReturnType<Runtime['repo']['listUsers']>>[number]): AdminUser => ({
  id: x.u.id, email: x.u.email, name: x.u.name, role: x.u.role === 'admin' ? 'admin' : 'user', banned: !!x.u.banned, banReason: x.u.banReason ?? null,
  createdAt: x.u.createdAt.toISOString(), upstreamCount: x.upstreamCount, lastActivityAt: iso(x.lastActivityAt), stdioAllowed: x.limits?.stdioAllowed ?? false, limits: limitsOf(x.limits),
})

export async function adminListUsers(rt: Runtime): Promise<AdminUserList> {
  return { items: (await rt.repo.listUsers()).map(adminUserOf), defaults: limitsOf(null) }
}

export async function adminSetLimits(rt: Runtime, admin: Who, targetId: string, body: Record<string, unknown>): Promise<AdminUser> {
  const set: AdminUserLimitsInput = {}
  for (const k of ['maxUpstreams', 'callsPerMin', 'maxConnections', 'stdioMaxProcs', 'stdioIdleMin'] as const) {
    if (body[k] === undefined) continue
    const v = body[k]
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 1_000_000) throw bad(k, `${k} muss eine ganze Zahl ≥ 1 sein`)
    set[k] = v
  }
  if (body.stdioAllowed !== undefined) { if (typeof body.stdioAllowed !== 'boolean') throw bad('stdioAllowed', 'stdioAllowed muss boolean sein'); set.stdioAllowed = body.stdioAllowed }
  if (!Object.keys(set).length) throw bad('limits', 'keine Änderung angegeben')
  if (!(await rt.repo.getUserLite(targetId))) throw apiError(404, 'not_found', 'Nutzer nicht gefunden')
  const before = await rt.repo.getLimits(targetId)
  await rt.repo.setLimits(targetId, set)
  rt.gw.limiter.forgetUser(targetId) // new quotas apply immediately
  if (set.stdioAllowed === false && before.stdioAllowed) await runUserDisabled(targetId) // revoking stops the worker
  await audit(rt.repo, { userId: targetId, actor: `admin:${admin.id}`, action: 'user.limits', targetType: 'limits', targetId, meta: { ...set } })
  return adminUserOf((await rt.repo.listUsers()).find(x => x.u.id === targetId)!)
}

export type AuthAdminApi = {
  banUser: (o: { userId: string, banReason?: string }) => Promise<unknown>
  unbanUser: (o: { userId: string }) => Promise<unknown>
  removeUser: (o: { userId: string }) => Promise<unknown>
}

/**
 * Admin actions that remove privileges run one after another: otherwise two admins lock each other out at the same time (check and action are separate).
 * This includes the caller's own sign-in: banning revokes the target's sessions. Whoever arrived at the same time must therefore still count as the admin
 * they were on arrival (and then get `last_admin`), instead of being thrown out of the session with a 401 by the winner. The handlers register their sign-in
 * with `admitAdminAction` before awaiting anything else; before changing anything, each action waits for all sign-ins that have arrived by then.
 */
let adminTail: Promise<unknown> = Promise.resolve()
const admitting = new Set<Promise<unknown>>()
export function admitAdminAction<T>(auth: Promise<T>): Promise<T> {
  const settled = auth.then(() => {}, () => {})
  admitting.add(settled)
  void settled.then(() => admitting.delete(settled))
  return auth
}
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = adminTail.then(() => Promise.all([...admitting])).then(fn)
  adminTail = run.catch(() => {})
  return run
}

async function guardTarget(rt: Runtime, admin: Who, targetId: string, op: 'ban' | 'delete') {
  const t = await rt.repo.getUserLite(targetId)
  if (!t) throw apiError(404, 'not_found', 'Nutzer nicht gefunden')
  if (t.id === admin.id) throw apiError(409, 'self_target', 'Das eigene Konto kann nicht gesperrt oder gelöscht werden')
  if (t.role === 'admin' && !t.banned && (await rt.repo.activeAdminCount(t.id)) === 0) throw apiError(409, 'last_admin', `Der letzte aktive Admin kann nicht ${op === 'ban' ? 'gesperrt' : 'gelöscht'} werden`)
  return t
}

export async function adminBan(rt: Runtime, admin: Who, api: AuthAdminApi, targetId: string, reason?: unknown) {
  const banReason = typeof reason === 'string' ? reason.slice(0, 200) : undefined
  await serialized(async () => {
    await guardTarget(rt, admin, targetId, 'ban')
    await api.banUser({ userId: targetId, banReason })
  })
  await runUserBanned(targetId)
  await closeUserStreams(targetId)
  await audit(rt.repo, { userId: targetId, actor: `admin:${admin.id}`, action: 'user.ban', targetType: 'user', targetId })
}
export async function adminUnban(rt: Runtime, admin: Who, api: AuthAdminApi, targetId: string) {
  if (!(await rt.repo.getUserLite(targetId))) throw apiError(404, 'not_found', 'Nutzer nicht gefunden')
  await api.unbanUser({ userId: targetId })
  await audit(rt.repo, { userId: targetId, actor: `admin:${admin.id}`, action: 'user.unban', targetType: 'user', targetId })
}
export async function adminDelete(rt: Runtime, admin: Who, api: AuthAdminApi, targetId: string) {
  await serialized(async () => {
    await guardTarget(rt, admin, targetId, 'delete')
    await runUserBanned(targetId)
    await closeUserStreams(targetId)
    await api.removeUser({ userId: targetId })
  })
  await runUserDeleted(targetId)
  await audit(rt.repo, { userId: targetId, actor: `admin:${admin.id}`, action: 'user.delete', targetType: 'user', targetId })
}

/**
 * Self-deletion (GDPR erasure). Confirmed by the literal e-mail address and the current password (`verifyPassword` is injected: it
 * checks the credential account without creating a session). Serialized with the admin actions so that the last active admin cannot
 * remove themselves while another admin demotes/bans at the same time. All user data goes with the FK cascade; the only trace is an
 * anonymized instance audit entry (no id, no address).
 */
export async function selfDelete(rt: Runtime, me: Who & { email: string }, input: Record<string, unknown>, verifyPassword: (password: string) => Promise<boolean>) {
  if (typeof input.password !== 'string' || !input.password) throw bad('password', 'Passwort fehlt')
  if (typeof input.confirmEmail !== 'string' || input.confirmEmail.trim().toLowerCase() !== me.email.toLowerCase()) throw bad('confirmEmail', 'Die E-Mail-Adresse stimmt nicht überein')
  if (!(await verifyPassword(input.password))) throw apiError(403, 'invalid_password', 'Das Passwort ist falsch', 'password')
  await serialized(async () => {
    const t = await rt.repo.getUserLite(me.id)
    if (!t) throw apiError(404, 'not_found', 'Nutzer nicht gefunden')
    if (t.role === 'admin' && !t.banned && (await rt.repo.activeAdminCount(t.id)) === 0) throw apiError(409, 'last_admin', 'Der letzte aktive Admin kann sein Konto nicht löschen')
    await runUserBanned(me.id)
    await closeUserStreams(me.id)
    await rt.repo.eraseUser(me.id)
  })
  await runUserDeleted(me.id)
  await audit(rt.repo, { userId: null, actor: 'system', action: 'user.self_delete', targetType: 'user' })
}

export async function adminListInvites(rt: Runtime): Promise<{ items: InviteSummary[] }> {
  const now = new Date()
  return {
    items: (await rt.repo.listInvites()).map(r => ({
      id: r.id, email: r.email, createdAt: r.createdAt.toISOString(), expiresAt: r.expiresAt.toISOString(), status: rt.repo.inviteStatus(r, now),
      usedAt: iso(r.usedAt), usedByUserId: r.usedBy, createdByUserId: r.createdBy,
    })),
  }
}
export async function adminCreateInvite(rt: Runtime, admin: Who, baseUrl: URL, email: unknown, opts: { sendMail?: unknown, mailer?: Mailer } = {}) {
  let mail: string | null = null
  if (email !== undefined && email !== null && email !== '') {
    if (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('email', 'E-Mail-Adresse ungültig')
    mail = email.toLowerCase()
  }
  const wantMail = opts.sendMail === true
  if (opts.sendMail !== undefined && typeof opts.sendMail !== 'boolean') throw bad('sendMail', 'sendMail muss true oder false sein')
  if (wantMail && !mail) throw bad('sendMail', 'Für den Versand per E-Mail ist eine E-Mail-Adresse nötig')
  if (wantMail && !opts.mailer?.enabled) throw bad('sendMail', 'E-Mail-Versand ist nicht eingerichtet')
  const { token, row } = await rt.repo.createInvite(admin.id, mail)
  await audit(rt.repo, { userId: null, actor: `admin:${admin.id}`, action: 'invite.create', targetType: 'invite', targetId: row.id })
  const link = new URL(`/invite/${token}`, baseUrl).toString()
  // Fire-and-forget: send failures (including the recipient limit) never abort creation; the admin still sees the link.
  if (wantMail && mail) void trySendMail(opts.mailer!, inviteMail(mail, link), 'invite')
  return { id: row.id, email: row.email, createdAt: row.createdAt.toISOString(), expiresAt: row.expiresAt.toISOString(), link, mailQueued: wantMail }
}
export async function adminRevokeInvite(rt: Runtime, admin: Who, id: string) {
  if (!UUID_RE.test(id)) throw apiError(404, 'not_found', 'Einladung nicht gefunden') // otherwise Postgres throws "invalid input syntax for uuid" (500)
  if (!(await rt.repo.revokeInvite(id))) throw apiError(409, 'invite_not_open', 'Die Einladung ist nicht mehr offen')
  await audit(rt.repo, { userId: null, actor: `admin:${admin.id}`, action: 'invite.revoke', targetType: 'invite', targetId: id })
}
export async function inviteInfo(rt: Runtime, token: string) {
  const inv = token.length >= 20 && token.length <= 100 ? await rt.repo.inviteByToken(token) : null
  if (!inv) return { valid: false as const, reason: 'unknown' as const }
  const st = rt.repo.inviteStatus(inv)
  return st === 'open' ? { valid: true as const, email: inv.email, expiresAt: inv.expiresAt.toISOString() } : { valid: false as const, reason: st }
}

// ---------- Settings ----------

const METADATA_IPS = ['169.254.169.254', '100.100.100.200', 'fd00:ec2::254', '192.0.0.192']
function warningsFor(entries: string[]): AdminSettingsResult['warnings'] {
  const w: AdminSettingsResult['warnings'] = []
  for (const entry of entries) {
    const list = new AllowList([entry])
    if (METADATA_IPS.some(ip => list.allowsAddress(ip))) w.push({ key: 'ssrf.allow', entry, code: 'covers_metadata_ip' })
  }
  return w
}
export async function getSettings(rt: Runtime): Promise<AdminSettingsResult> {
  const allow = await rt.repo.getSetting<string[]>('ssrf.allow', [])
  return { 'stdio.enabled': await rt.repo.getSetting<boolean>('stdio.enabled', false), 'ssrf.allow': allow, warnings: warningsFor(allow) }
}
export async function putSettings(rt: Runtime, admin: Who, body: Record<string, unknown>): Promise<AdminSettingsResult> {
  const patch: Partial<AdminSettings> = {}
  if (body['stdio.enabled'] !== undefined) {
    if (typeof body['stdio.enabled'] !== 'boolean') throw bad('stdio.enabled', 'muss boolean sein')
    patch['stdio.enabled'] = body['stdio.enabled']
  }
  if (body['ssrf.allow'] !== undefined) {
    const a = body['ssrf.allow']
    if (!Array.isArray(a) || a.length > 100) throw bad('ssrf.allow', 'muss eine Liste mit höchstens 100 Einträgen sein')
    const norm: string[] = []
    a.forEach((e, i) => {
      const err = typeof e === 'string' ? validateAllowEntry(e) : 'kein Text'
      if (err) throw bad(`ssrf.allow[${i}]`, err)
      norm.push((e as string).trim().toLowerCase())
    })
    patch['ssrf.allow'] = [...new Set(norm)]
  }
  for (const [k, v] of Object.entries(patch)) {
    await rt.repo.setSetting(k, v)
    await audit(rt.repo, { userId: null, actor: `admin:${admin.id}`, action: 'setting.change', targetType: 'setting', targetId: k, meta: { key: k } })
  }
  rt.invalidateSettings()
  // Full revocation (pool close AND worker stop with kill of remaining children), same as revoking a single user's stdioAllowed;
  // pool close alone only sends SIGTERM to the direct child and would leave a SIGTERM-resistant process running.
  if (patch['stdio.enabled'] === false) for (const u of await rt.repo.listUsers()) await runUserDisabled(u.u.id)
  return await getSettings(rt)
}
