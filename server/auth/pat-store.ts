/** DB access for PATs and a user's clients (consents) (plan 0b, task 5). Every query filters by `userId`. */
import { and, count, eq, isNull, like } from 'drizzle-orm'
import type { ConnectionSummary, PatList, PatSummary, ToolMode } from '../../shared/api-types'
import type { Db } from '../db'
import { clientToolMode } from '../db/schema/gateway'
import { GatewayRepo } from '../gateway/upstream/repo'
import { toToolKind } from '#shared/tool-kind'
import { clientKey } from './auth-context'
import { oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken } from '../db/schema/auth'
import { oauthConnectionAccess, oauthConnectionDevice, oauthConnectionUse, personalAccessToken } from '../db/schema/mcp'
import { isActive } from './client-meta'
import { isAllowlisted, redirectHost, sanitizeClientName } from './dcr-policy'
import { listAllowlist, UUID_RE } from './dcr-store'
import { generatePat, PAT_LIMIT } from './pat'
import { clearConnectionAccess } from './connection-access'

const toSummary = (r: typeof personalAccessToken.$inferSelect, toolMode: ToolMode | null = null): PatSummary => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  deviceName: r.deviceName ?? null,
  createdAt: r.createdAt.toISOString(),
  lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
  revokedAt: r.revokedAt?.toISOString() ?? null,
  expiresAt: r.expiresAt?.toISOString() ?? null,
  upstreamIds: r.upstreamIds ?? null,
  toolMode,
})

export async function listPats(db: Db, userId: string): Promise<PatList> {
  const rows = await db.select().from(personalAccessToken).where(eq(personalAccessToken.userId, userId)).orderBy(personalAccessToken.createdAt)
  const modes = await new GatewayRepo(db).listClientToolModes(userId)
  return { items: rows.map(r => toSummary(r, modes.get(clientKey('pat', r.id)) ?? null)), limit: { max: PAT_LIMIT, active: rows.filter(r => !r.revokedAt).length } }
}

/** `null` when the limit is reached. The plaintext leaves this function only in the return value. */
export async function createPat(db: Db, userId: string, name: string, opts: { expiresInDays?: number | null, upstreamIds?: string[] | null, deviceName?: string | null } = {}, now = new Date()): Promise<(PatSummary & { token: string }) | null> {
  const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(personalAccessToken).where(and(eq(personalAccessToken.userId, userId), isNull(personalAccessToken.revokedAt)))
  if (n >= PAT_LIMIT) return null
  const g = generatePat()
  const [row] = await db.insert(personalAccessToken).values({ userId, name, tokenHash: g.hash, prefix: g.prefix, expiresAt: opts.expiresInDays ? new Date(now.getTime() + opts.expiresInDays * 86_400_000) : null, upstreamIds: opts.upstreamIds ?? null, deviceName: opts.deviceName ?? null }).returning()
  return { ...toSummary(row!), token: g.token }
}

/** `false` = PAT does not belong to this user / does not exist. Idempotent for already revoked ones. */
export async function revokePat(db: Db, userId: string, id: string): Promise<boolean> {
  if (!UUID_RE.test(id)) return false
  const owned = await db.select({ id: personalAccessToken.id }).from(personalAccessToken).where(and(eq(personalAccessToken.id, id), eq(personalAccessToken.userId, userId)))
  if (owned.length === 0) return false
  await db.update(personalAccessToken).set({ revokedAt: new Date() }).where(and(eq(personalAccessToken.id, id), eq(personalAccessToken.userId, userId), isNull(personalAccessToken.revokedAt)))
  await new GatewayRepo(db).setClientToolMode(userId, clientKey('pat', id), null)
  return true
}

/** `false` = not an active (not revoked) PAT of this user. */
export async function ownsActivePat(db: Db, userId: string, id: string): Promise<boolean> {
  if (!UUID_RE.test(id)) return false
  return (await db.select({ id: personalAccessToken.id }).from(personalAccessToken).where(and(eq(personalAccessToken.id, id), eq(personalAccessToken.userId, userId), isNull(personalAccessToken.revokedAt)))).length > 0
}

/** Ban/delete (P0-4): revoke all of the user's PATs; unbanning does not revive them. Idempotent. */
export async function revokePatsOfUser(db: Db, userId: string): Promise<void> {
  await db.update(personalAccessToken).set({ revokedAt: new Date() }).where(and(eq(personalAccessToken.userId, userId), isNull(personalAccessToken.revokedAt)))
  await db.delete(clientToolMode).where(and(eq(clientToolMode.userId, userId), like(clientToolMode.clientKey, 'pat:%')))
}

/** Ban/delete (P0-4): remove all consents as well as access and refresh tokens of the user. Idempotent. */
export async function revokeOAuthGrantsOfUser(db: Db, userId: string): Promise<void> {
  await db.delete(oauthConsent).where(eq(oauthConsent.userId, userId))
  await db.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId))
  await db.delete(oauthRefreshToken).where(eq(oauthRefreshToken.userId, userId))
  await db.delete(oauthConnectionUse).where(eq(oauthConnectionUse.userId, userId))
  await db.delete(oauthConnectionDevice).where(eq(oauthConnectionDevice.userId, userId))
  // Only after consents and tokens are gone: lifting the restriction must never widen a still valid connection.
  await db.delete(oauthConnectionAccess).where(eq(oauthConnectionAccess.userId, userId))
  await db.delete(clientToolMode).where(and(eq(clientToolMode.userId, userId), like(clientToolMode.clientKey, 'oauth:%')))
}

export async function listConnections(db: Db, userId: string, now: Date): Promise<ConnectionSummary[]> {
  const [consents, uses, allowlist, devices, modes, access] = await Promise.all([
    db.select({ consent: oauthConsent, client: oauthClient }).from(oauthConsent).innerJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId)).where(eq(oauthConsent.userId, userId)),
    db.select().from(oauthConnectionUse).where(eq(oauthConnectionUse.userId, userId)),
    listAllowlist(db),
    db.select().from(oauthConnectionDevice).where(eq(oauthConnectionDevice.userId, userId)),
    new GatewayRepo(db).listClientToolModes(userId),
    db.select().from(oauthConnectionAccess).where(eq(oauthConnectionAccess.userId, userId)),
  ])
  const accessBy = new Map(access.map(a => [a.clientId, a]))
  const deviceBy = new Map(devices.map(d => [d.clientId, d.deviceName]))
  const useBy = new Map(uses.map(u => [u.clientId, u.lastUsedAt]))
  return consents
    .map(({ consent, client }) => {
      const name = sanitizeClientName(client.name)
      const last = useBy.get(client.clientId) ?? null
      return {
        clientId: client.clientId,
        name,
        scopes: consent.scopes,
        deviceName: deviceBy.get(client.clientId) ?? null,
        redirectHost: redirectHost(client.redirectUris[0] ?? ''),
        allowlisted: isAllowlisted(allowlist, name, client.redirectUris),
        grantedAt: consent.createdAt.toISOString(),
        lastUsedAt: last?.toISOString() ?? null,
        active: isActive(last, now),
        toolMode: modes.get(clientKey('oauth', client.clientId)) ?? null,
        upstreamIds: accessBy.get(client.clientId)?.upstreamIds ?? null,
        toolKinds: accessBy.get(client.clientId)?.toolKinds?.map(toToolKind) ?? null,
        allowedTools: accessBy.get(client.clientId)?.allowedTools ?? null,
      } satisfies ConnectionSummary
    })
    .sort((a, b) => b.grantedAt.localeCompare(a.grantedAt))
}

/** Consent plus refresh/access tokens of this client for this user. `false` = no consent from this user. */
export async function revokeConnection(db: Db, userId: string, clientId: string): Promise<boolean> {
  const deleted = await db.delete(oauthConsent).where(and(eq(oauthConsent.userId, userId), eq(oauthConsent.clientId, clientId))).returning({ id: oauthConsent.id })
  if (deleted.length === 0) return false
  await db.delete(oauthAccessToken).where(and(eq(oauthAccessToken.userId, userId), eq(oauthAccessToken.clientId, clientId)))
  await db.delete(oauthRefreshToken).where(and(eq(oauthRefreshToken.userId, userId), eq(oauthRefreshToken.clientId, clientId)))
  await db.delete(oauthConnectionUse).where(and(eq(oauthConnectionUse.userId, userId), eq(oauthConnectionUse.clientId, clientId)))
  await db.delete(oauthConnectionDevice).where(and(eq(oauthConnectionDevice.userId, userId), eq(oauthConnectionDevice.clientId, clientId)))
  await clearConnectionAccess(db, userId, clientId) // after consent and tokens: never widen a still valid connection
  await new GatewayRepo(db).setClientToolMode(userId, clientKey('oauth', clientId), null)
  return true
}
