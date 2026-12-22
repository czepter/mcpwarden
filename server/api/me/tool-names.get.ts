import type { UpstreamToolNames } from '#shared/api-types'
import { getRuntime } from '../../gateway/runtime'
import { noStore } from '../../utils/api'
import { requireUser } from '../../utils/session'

export default defineEventHandler(async (event): Promise<UpstreamToolNames> => {
  const { user } = await requireUser(event)
  noStore(event)
  return { items: await (await getRuntime()).repo.toolNames(user.id) } satisfies UpstreamToolNames
})
