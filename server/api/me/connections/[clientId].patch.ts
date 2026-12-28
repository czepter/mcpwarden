import type { ConnectionPatchInput } from '#shared/api-types'
import { clientKey } from '../../../auth/auth-context'
import { readAllowedTools, readOwnUpstreamIds, readToolKinds, setConnectionAccess } from '../../../auth/connection-access'
import { ownsConnection, renameConnection, sanitizeDeviceName } from '../../../auth/device-name'
import { readToolMode } from '../../../auth/tool-mode'
import { getDb } from '../../../db'
import { GatewayRepo } from '../../../gateway/upstream/repo'
import { notifyToolsChanged } from '../../../mcp/notify'
import { apiError, noContent, noStore, readObject } from '../../../utils/api'
import { requireUser } from '../../../utils/session'

// Device label (`null` or empty clears it), tool mode (`null` = account default), upstream, tool-kind and per-tool restriction (`null` = all) of an own connection.
// Other users' connections yield 404.
export default defineEventHandler(async (event) => {
  const { user } = await requireUser(event)
  noStore(event)
  const body = await readObject(event) as ConnectionPatchInput
  const toolMode = readToolMode(body.toolMode)
  const name = sanitizeDeviceName(body.deviceName)
  if (name === undefined) throw apiError(400, 'invalid_device_name', 'deviceName must be at most 64 characters', 'deviceName')
  const db = await getDb()
  const clientId = getRouterParam(event, 'clientId') ?? ''
  if (!(await ownsConnection(db, user.id, clientId))) throw apiError(404, 'not_found', 'connection not found')
  const upstreamIds = body.upstreamIds === undefined ? undefined : await readOwnUpstreamIds(db, user.id, body.upstreamIds)
  const toolKinds = body.toolKinds === undefined ? undefined : readToolKinds(body.toolKinds)
  const allowedTools = body.allowedTools === undefined ? undefined : await readAllowedTools(db, user.id, body.allowedTools)
  const accessSent = toolMode !== undefined || upstreamIds !== undefined || toolKinds !== undefined || allowedTools !== undefined
  await db.transaction(async (tx) => {
    // A body with only access settings leaves the label alone.
    if (body.deviceName !== undefined || !accessSent) await renameConnection(tx, user.id, clientId, name)
    if (toolMode !== undefined) await new GatewayRepo(tx).setClientToolMode(user.id, clientKey('oauth', clientId), toolMode)
    await setConnectionAccess(tx, user.id, clientId, { upstreamIds, toolKinds, allowedTools })
  })
  if (accessSent) notifyToolsChanged(user.id)
  return noContent(event)
})
