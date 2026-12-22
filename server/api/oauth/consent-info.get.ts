import { verifyOAuthQueryParams } from '@better-auth/oauth-provider'
import { eq } from 'drizzle-orm'
import type { ConsentInfo } from '#shared/api-types'
import { clientKey } from '../../auth/auth-context'
import { getConnectionAccess } from '../../auth/connection-access'
import { guessDeviceName } from '../../auth/device-name'
import { buildConsentInfo } from '../../auth/consent'
import { listAllowlist } from '../../auth/dcr-store'
import { parseScopeString } from '../../auth/scopes'
import { getDb } from '../../db'
import { oauthClient } from '../../db/schema/auth'
import { upstream } from '../../db/schema/gateway'
import { oauthClientMeta } from '../../db/schema/mcp'
import { GatewayRepo } from '../../gateway/upstream/repo'
import { apiError, noStore } from '../../utils/api'
import { getConfig } from '../../utils/config'
import { requireUser } from '../../utils/session'

// Data for the consent page (frontend). Query = the signed query appended by the plugin, unchanged.
export default defineEventHandler(async (event): Promise<ConsentInfo> => {
  const { user } = await requireUser(event)
  noStore(event)
  const cfg = getConfig()
  const raw = getRequestURL(event).search.slice(1)
  if (!raw || !(await verifyOAuthQueryParams(raw, cfg.betterAuthSecret).catch(() => false))) {
    throw apiError(400, 'invalid_consent_query', 'the consent query is invalid or expired')
  }
  const q = new URLSearchParams(raw)
  const clientId = q.get('client_id') ?? ''
  const db = await getDb()
  const [client] = await db.select().from(oauthClient).where(eq(oauthClient.clientId, clientId))
  if (!client || client.disabled) throw apiError(404, 'client_not_found', 'client not found')
  const [meta] = await db.select().from(oauthClientMeta).where(eq(oauthClientMeta.clientId, clientId))
  const info = buildConsentInfo({
    client: {
      id: client.clientId,
      name: client.name,
      redirectUris: client.redirectUris,
      registeredAt: meta?.createdAt ?? client.createdAt ?? new Date(0),
      viaDcr: (meta?.registeredVia ?? 'admin') === 'dcr',
    },
    requestedScopes: parseScopeString(q.get('scope')),
    allowlist: await listAllowlist(db),
    baseUrl: cfg.baseUrl,
  })
  const repo = new GatewayRepo(db)
  const [upstreams, modes, defaultToolMode, upstreamIds] = await Promise.all([
    // Disabled upstreams are included (flagged): a selection made now also covers them once they are enabled again.
    db.select({ id: upstream.id, name: upstream.name, slug: upstream.slug, enabled: upstream.enabled }).from(upstream).where(eq(upstream.userId, user.id)),
    repo.listClientToolModes(user.id),
    repo.getToolMode(user.id),
    getConnectionAccess(db, user.id, clientId),
  ])
  return {
    ...info, suggestedDeviceName: guessDeviceName(getRequestHeader(event, 'user-agent')),
    upstreams: upstreams.sort((a, b) => a.name.localeCompare(b.name)),
    toolMode: modes.get(clientKey('oauth', clientId)) ?? null, upstreamIds, defaultToolMode,
  } satisfies ConsentInfo
})
