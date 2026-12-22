import type { PatCreated } from '#shared/api-types'
import { validatePatExpiry, validatePatName } from '../../auth/pat'
import { readOwnUpstreamIds } from '../../auth/connection-access'
import { sanitizeDeviceName } from '../../auth/device-name'
import { createPat } from '../../auth/pat-store'
import { getDb } from '../../db'
import { apiError, noStore, readObject } from '../../utils/api'
import { requireUser } from '../../utils/session'

export default defineEventHandler(async (event): Promise<PatCreated> => {
  const { user } = await requireUser(event)
  noStore(event)
  const body = await readObject(event)
  const name = validatePatName(body.name)
  if (!name.ok) throw apiError(400, 'invalid_name', 'name must be 1 to 64 characters', 'name')
  const exp = validatePatExpiry(body.expiresInDays)
  if (!exp.ok) throw apiError(400, 'invalid_expiry', 'expiresInDays must be an integer from 1 to 365 or null', 'expiresInDays')
  const deviceName = sanitizeDeviceName(body.deviceName)
  if (deviceName === undefined) throw apiError(400, 'invalid_device_name', 'deviceName must be at most 64 characters', 'deviceName')
  const db = await getDb()
  const upstreamIds = await readOwnUpstreamIds(db, user.id, body.upstreamIds)
  const created = await createPat(db, user.id, name.name, { expiresInDays: exp.days, upstreamIds, deviceName })
  if (!created) throw apiError(409, 'pat_limit_reached', 'the limit of active tokens is reached')
  setResponseStatus(event, 201)
  return created satisfies PatCreated
})
