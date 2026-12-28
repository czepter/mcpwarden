/** Upstream, tool-kind and per-tool restriction of OAuth connections and the ownership check shared with PAT creation. */
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { TOOL_KINDS, type ToolKind } from '#shared/api-types'
import { toToolKind } from '#shared/tool-kind'
import type { Db } from '../db'
import { upstream } from '../db/schema/gateway'
import { oauthConnectionAccess } from '../db/schema/mcp'
import { apiError } from '../utils/api'
import { UUID_RE } from './dcr-store'
import { validatePatUpstreams } from './pat'

const MAX_ALLOWED_TOOL_UPSTREAMS = 200
const MAX_ALLOWED_TOOLS_PER_UPSTREAM = 2000
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]/

/** `upstreamIds` of a request body: `null` (or absent) = all, otherwise a non-empty list of the user's OWN upstreams. Anything else is a 400. */
export async function readOwnUpstreamIds(db: Db, userId: string, v: unknown): Promise<string[] | null> {
  const ups = validatePatUpstreams(v)
  if (!ups.ok) throw apiError(400, 'invalid_upstreams', 'upstreamIds must be a non-empty list of upstream IDs or null', 'upstreamIds')
  if (ups.ids) {
    const own = await db.select({ id: upstream.id }).from(upstream).where(and(eq(upstream.userId, userId), inArray(upstream.id, ups.ids.filter(i => UUID_RE.test(i)))))
    if (own.length !== ups.ids.length) throw apiError(400, 'invalid_upstreams', 'unknown upstream', 'upstreamIds')
  }
  return ups.ids
}

/** `toolKinds` of a request body: `null` = all, otherwise a non-empty list of known kinds. Anything else is a 422. */
export function readToolKinds(v: unknown): ToolKind[] | null {
  if (v === null) return null
  if (!Array.isArray(v) || !v.length || v.some(k => !TOOL_KINDS.includes(k as ToolKind))) throw apiError(422, 'validation', `toolKinds must be null or a non-empty list of ${TOOL_KINDS.join(', ')}`, 'toolKinds')
  return TOOL_KINDS.filter(k => v.includes(k))
}

/**
 * `allowedTools` of a request body: `null` (or `{}`) = no per-tool restriction, otherwise a map of own upstream ID -> list of tool names
 * (possibly empty = no tools for that upstream). Structural errors yield 422; unknown/foreign upstream IDs yield 400.
 */
export async function readAllowedTools(db: Db, userId: string, v: unknown): Promise<Record<string, string[]> | null> {
  if (v === null) return null
  if (typeof v !== 'object' || Array.isArray(v)) throw apiError(422, 'validation', 'allowedTools must be null or an object mapping upstream IDs to tool name lists', 'allowedTools')
  const entries = Object.entries(v as Record<string, unknown>)
  if (!entries.length) return null
  if (entries.length > MAX_ALLOWED_TOOL_UPSTREAMS) throw apiError(422, 'validation', `allowedTools may list at most ${MAX_ALLOWED_TOOL_UPSTREAMS} upstreams`, 'allowedTools')
  const ids: string[] = []
  const out: Record<string, string[]> = {}
  for (const [id, rawList] of entries) {
    if (!UUID_RE.test(id)) throw apiError(400, 'invalid_upstreams', 'unknown upstream', 'allowedTools')
    if (!Array.isArray(rawList) || rawList.length > MAX_ALLOWED_TOOLS_PER_UPSTREAM) throw apiError(422, 'validation', 'each allowedTools entry must be a list of tool names', 'allowedTools')
    const names = new Set<string>()
    for (const item of rawList) {
      if (typeof item !== 'string' || !item.length || item.length > 256 || CTRL_RE.test(item)) throw apiError(422, 'validation', 'invalid tool name in allowedTools', 'allowedTools')
      names.add(item)
    }
    ids.push(id)
    out[id] = [...names].sort((a, b) => a.localeCompare(b))
  }
  const own = await db.select({ id: upstream.id }).from(upstream).where(and(eq(upstream.userId, userId), inArray(upstream.id, ids)))
  if (own.length !== ids.length) throw apiError(400, 'invalid_upstreams', 'unknown upstream', 'allowedTools')
  return out
}

const rowOf = (userId: string, clientId: string) => and(eq(oauthConnectionAccess.userId, userId), eq(oauthConnectionAccess.clientId, clientId))

/**
 * Writes only the dimensions given (absent = untouched, null = all) and drops the row once nothing is restricted.
 * Call inside a transaction.
 */
export async function setConnectionAccess(db: Db, userId: string, clientId: string, change: { upstreamIds?: string[] | null, toolKinds?: ToolKind[] | null, allowedTools?: Record<string, string[]> | null }): Promise<void> {
  const set = {
    ...(change.upstreamIds !== undefined ? { upstreamIds: change.upstreamIds } : {}),
    ...(change.toolKinds !== undefined ? { toolKinds: change.toolKinds } : {}),
    ...(change.allowedTools !== undefined ? { allowedTools: change.allowedTools } : {}),
  }
  if (!Object.keys(set).length) return
  await db.insert(oauthConnectionAccess).values({ userId, clientId, ...set, updatedAt: new Date() })
    .onConflictDoUpdate({ target: [oauthConnectionAccess.userId, oauthConnectionAccess.clientId], set: { ...set, updatedAt: new Date() } })
  await db.delete(oauthConnectionAccess).where(and(
    rowOf(userId, clientId),
    isNull(oauthConnectionAccess.upstreamIds),
    isNull(oauthConnectionAccess.toolKinds),
    isNull(oauthConnectionAccess.allowedTools),
  ))
}

export async function clearConnectionAccess(db: Db, userId: string, clientId: string): Promise<void> {
  await db.delete(oauthConnectionAccess).where(rowOf(userId, clientId))
}

/** `null` = not restricted. */
export async function getConnectionAccess(db: Db, userId: string, clientId: string): Promise<{ upstreamIds: string[] | null, toolKinds: ToolKind[] | null, allowedTools: Record<string, string[]> | null }> {
  const [r] = await db.select().from(oauthConnectionAccess).where(rowOf(userId, clientId))
  return { upstreamIds: r?.upstreamIds ?? null, toolKinds: r?.toolKinds ? r.toolKinds.map(toToolKind) : null, allowedTools: r?.allowedTools ?? null }
}
