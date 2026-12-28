import { verifyOAuthQueryParams } from '@better-auth/oauth-provider'
import { eq } from 'drizzle-orm'
import type { ConsentDeviceInput } from '#shared/api-types'
import { clientKey } from '../../auth/auth-context'
import { readAllowedTools, readOwnUpstreamIds, readToolKinds, setConnectionAccess } from '../../auth/connection-access'
import { sanitizeDeviceName, setConnectionDevice } from '../../auth/device-name'
import { readToolMode } from '../../auth/tool-mode'
import { getDb } from '../../db'
import { oauthClient } from '../../db/schema/auth'
import { GatewayRepo } from '../../gateway/upstream/repo'
import { notifyToolsChanged } from '../../mcp/notify'
import { apiError, noContent, noStore, readObject } from '../../utils/api'
import { getConfig } from '../../utils/config'
import { requireUser } from '../../utils/session'

// The consent page stores the user's choices for the connection (device label, tool mode, restrictions) just before it accepts.
// The client comes from the signed consent query (same verification as consent-info), never from the body; the rows belong to the session user.
export default defineEventHandler(async (event) => {
  const { user } = await requireUser(event)
  noStore(event)
  const body = await readObject(event) as Partial<ConsentDeviceInput>
  const raw = typeof body.oauth_query === 'string' ? body.oauth_query.replace(/^\?/, '') : ''
  if (!raw || !(await verifyOAuthQueryParams(raw, getConfig().betterAuthSecret).catch(() => false))) throw apiError(400, 'invalid_consent_query', 'the consent query is invalid or expired')
  const name = sanitizeDeviceName(body.deviceName)
  if (name === undefined) throw apiError(400, 'invalid_device_name', 'deviceName must be at most 64 characters', 'deviceName')
  const toolMode = readToolMode(body.toolMode)
  const clientId = new URLSearchParams(raw).get('client_id') ?? ''
  const db = await getDb()
  const [client] = await db.select({ id: oauthClient.clientId }).from(oauthClient).where(eq(oauthClient.clientId, clientId))
  if (!client) throw apiError(404, 'client_not_found', 'client not found')
  const upstreamIds = body.upstreamIds === undefined ? undefined : await readOwnUpstreamIds(db, user.id, body.upstreamIds)
  const toolKinds = body.toolKinds === undefined ? undefined : readToolKinds(body.toolKinds)
  const allowedTools = body.allowedTools === undefined ? undefined : await readAllowedTools(db, user.id, body.allowedTools)
  const accessSent = toolMode !== undefined || upstreamIds !== undefined || toolKinds !== undefined || allowedTools !== undefined
  // All or nothing: the page only grants access after a success, so no half-saved settings.
  await db.transaction(async (tx) => {
    // A body without the access settings keeps the old contract: the label is set or cleared.
    if (body.deviceName !== undefined || !accessSent) await setConnectionDevice(tx, user.id, clientId, name)
    if (toolMode !== undefined) await new GatewayRepo(tx).setClientToolMode(user.id, clientKey('oauth', clientId), toolMode)
    await setConnectionAccess(tx, user.id, clientId, { upstreamIds, toolKinds, allowedTools })
  })
  if (accessSent) notifyToolsChanged(user.id)
  return noContent(event)
})
