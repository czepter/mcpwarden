import { describe, expect, it } from 'vitest'
import { classifyToolKind, toToolKind } from '../../shared/tool-kind'

describe('tool kind', () => {
  it('follows the precedence destructive, read only, not read only, unknown', () => {
    expect(classifyToolKind({ destructiveHint: true, readOnlyHint: true })).toBe('delete')
    expect(classifyToolKind({ destructiveHint: true })).toBe('delete')
    expect(classifyToolKind({ readOnlyHint: true, destructiveHint: false })).toBe('read')
    expect(classifyToolKind({ readOnlyHint: false })).toBe('write')
    expect(classifyToolKind({ destructiveHint: false })).toBe('unknown')
    expect(classifyToolKind({})).toBe('unknown')
    expect(classifyToolKind(undefined)).toBe('unknown')
  })
  it('treats missing or unexpected stored values as unknown', () => {
    expect([toToolKind('delete'), toToolKind(null), toToolKind('admin')]).toEqual(['delete', 'unknown', 'unknown'])
  })
})
