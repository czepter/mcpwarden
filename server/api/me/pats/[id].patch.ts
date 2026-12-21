import type { ClientPatchInput } from '#shared/api-types'
import { clientKey } from '../../../auth/auth-context'
import { renamePat, sanitizeDeviceName } from '../../../auth/device-name'
import { ownsActivePat } from '../../../auth/pat-store'
import { readToolMode } from '../../../auth/tool-mode'
import { getDb } from '../../../db'
import { GatewayRepo } from '../../../gateway/upstream/repo'
import { notifyToolsChanged } from '../../../mcp/notify'
import { apiError, noContent, noStore, readObject } from '../../../utils/api'
import { requireUser } from '../../../utils/session'

// Device label (`null` or empty clears it) and tool mode (`null` = account default) of an own token.
export default defineEventHandler(async (event) => {
  const { user } = await requireUser(event)
  noStore(event)
  const body = await readObject(event) as ClientPatchInput
  const toolMode = readToolMode(body.toolMode)
  const name = sanitizeDeviceName(body.deviceName)
  if (name === undefined) throw apiError(400, 'invalid_device_name', 'deviceName must be at most 64 characters', 'deviceName')
  const db = await getDb()
  const id = getRouterParam(event, 'id') ?? ''
  // The tool mode exists for active tokens only; checked before anything is written.
  if (toolMode !== undefined && !(await ownsActivePat(db, user.id, id))) throw apiError(404, 'not_found', 'token not found')
  // A body with only `toolMode` leaves the label alone.
  if ((body.deviceName !== undefined || toolMode === undefined) && !(await renamePat(db, user.id, id, name))) throw apiError(404, 'not_found', 'token not found')
  if (toolMode !== undefined) {
    await new GatewayRepo(db).setClientToolMode(user.id, clientKey('pat', id), toolMode)
    notifyToolsChanged(user.id)
  }
  return noContent(event)
})
