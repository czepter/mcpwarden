/** Upstream restriction of OAuth connections and the ownership check shared with PAT creation. */
import { and, eq, inArray } from 'drizzle-orm'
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

/** Upsert the restriction or (ids = null) remove it, which opens the connection to all upstreams. */
export async function setConnectionAccess(db: Db, userId: string, clientId: string, ids: string[] | null): Promise<void> {
  if (ids === null) {
    await db.delete(oauthConnectionAccess).where(and(eq(oauthConnectionAccess.userId, userId), eq(oauthConnectionAccess.clientId, clientId)))
    return
  }
  await db.insert(oauthConnectionAccess).values({ userId, clientId, upstreamIds: ids, updatedAt: new Date() })
    .onConflictDoUpdate({ target: [oauthConnectionAccess.userId, oauthConnectionAccess.clientId], set: { upstreamIds: ids, updatedAt: new Date() } })
}

/** `null` = not restricted. */
export async function getConnectionAccess(db: Db, userId: string, clientId: string): Promise<string[] | null> {
  const [r] = await db.select({ ids: oauthConnectionAccess.upstreamIds }).from(oauthConnectionAccess).where(and(eq(oauthConnectionAccess.userId, userId), eq(oauthConnectionAccess.clientId, clientId)))
  return r?.ids ?? null
}
