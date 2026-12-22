import type { ToolMode } from '#shared/api-types'
import { apiError } from '../utils/api'

/** `toolMode` of a connection PATCH: `undefined` = not sent, `null` = account default. Anything else is a 422. */
export function readToolMode(v: unknown): ToolMode | null | undefined {
  if (v === undefined || v === null || v === 'direct' || v === 'meta') return v
  throw apiError(422, 'validation', 'toolMode muss direct, meta oder null sein', 'toolMode')
}
