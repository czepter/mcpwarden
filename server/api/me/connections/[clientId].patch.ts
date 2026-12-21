import type { ClientPatchInput } from '#shared/api-types'
import { clientKey } from '../../../auth/auth-context'
import { ownsConnection, renameConnection, sanitizeDeviceName } from '../../../auth/device-name'
import { readToolMode } from '../../../auth/tool-mode'
import { getDb } from '../../../db'
import { GatewayRepo } from '../../../gateway/upstream/repo'
import { notifyToolsChanged } from '../../../mcp/notify'
import { apiError, noContent, noStore, readObject } from '../../../utils/api'
import { requireUser } from '../../../utils/session'

// Device label (`null` or empty clears it) and tool mode (`null` = account default) of an own connection. Other users' connections yield 404.
export default defineEventHandler(async (event) => {
  const { user } = await requireUser(event)
  noStore(event)
  const body = await readObject(event) as ClientPatchInput
  const toolMode = readToolMode(body.toolMode)
  const name = sanitizeDeviceName(body.deviceName)
  if (name === undefined) throw apiError(400, 'invalid_device_name', 'deviceName must be at most 64 characters', 'deviceName')
  const db = await getDb()
  const clientId = getRouterParam(event, 'clientId') ?? ''
  if (!(await ownsConnection(db, user.id, clientId))) throw apiError(404, 'not_found', 'connection not found')
  // A body with only `toolMode` leaves the label alone.
  if (body.deviceName !== undefined || toolMode === undefined) await renameConnection(db, user.id, clientId, name)
  if (toolMode !== undefined) {
    await new GatewayRepo(db).setClientToolMode(user.id, clientKey('oauth', clientId), toolMode)
    notifyToolsChanged(user.id)
  }
  return noContent(event)
})
