/** Classification of a tool by the annotations of its upstream; used for the "kind" column and for enforcing restrictions. */
import { TOOL_KINDS, type ToolKind } from './api-types'

export function classifyToolKind(a?: { readOnlyHint?: boolean, destructiveHint?: boolean } | null): ToolKind {
  if (!a) return 'unknown'
  if (a.destructiveHint === true) return 'delete'
  if (a.readOnlyHint === true) return 'read'
  return a.readOnlyHint === false ? 'write' : 'unknown'
}

/** Stored value -> kind; missing or unexpected values count as `unknown`. */
export const toToolKind = (v: string | null | undefined): ToolKind => TOOL_KINDS.find(k => k === v) ?? 'unknown'
