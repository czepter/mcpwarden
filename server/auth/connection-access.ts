/** Upstream and tool-kind restriction of OAuth connections and the ownership check shared with PAT creation. */
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { TOOL_KINDS, type ToolKind } from '#shared/api-types'
import { toToolKind } from '#shared/tool-kind'
import type { Db } from '../db'
import { upstream } from '../db/schema/gateway'
import { oauthConnectionAccess } from '../db/schema/mcp'
import { apiError } from '../utils/api'
import { UUID_RE } from './dcr-store'
import { validatePatUpstreams } from './pat'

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

const rowOf = (userId: string, clientId: string) => and(eq(oauthConnectionAccess.userId, userId), eq(oauthConnectionAccess.clientId, clientId))

/**
 * Writes only the dimensions given (absent = untouched, null = all) and drops the row once nothing is restricted.
 * Call inside a transaction.
 */
export async function setConnectionAccess(db: Db, userId: string, clientId: string, change: { upstreamIds?: string[] | null, toolKinds?: ToolKind[] | null }): Promise<void> {
  const set = {
    ...(change.upstreamIds !== undefined ? { upstreamIds: change.upstreamIds } : {}),
    ...(change.toolKinds !== undefined ? { toolKinds: change.toolKinds } : {}),
  }
  if (!Object.keys(set).length) return
  await db.insert(oauthConnectionAccess).values({ userId, clientId, ...set, updatedAt: new Date() })
    .onConflictDoUpdate({ target: [oauthConnectionAccess.userId, oauthConnectionAccess.clientId], set: { ...set, updatedAt: new Date() } })
  await db.delete(oauthConnectionAccess).where(and(rowOf(userId, clientId), isNull(oauthConnectionAccess.upstreamIds), isNull(oauthConnectionAccess.toolKinds)))
}

export async function clearConnectionAccess(db: Db, userId: string, clientId: string): Promise<void> {
  await db.delete(oauthConnectionAccess).where(rowOf(userId, clientId))
}

/** `null` = not restricted. */
export async function getConnectionAccess(db: Db, userId: string, clientId: string): Promise<{ upstreamIds: string[] | null, toolKinds: ToolKind[] | null }> {
  const [r] = await db.select().from(oauthConnectionAccess).where(rowOf(userId, clientId))
  return { upstreamIds: r?.upstreamIds ?? null, toolKinds: r?.toolKinds ? r.toolKinds.map(toToolKind) : null }
}
