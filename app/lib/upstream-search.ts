import type { ToolKind, UpstreamToolNames } from '#shared/api-types'

export type UpstreamTool = UpstreamToolNames['items'][number]['tools'][number]

/** Search of the upstream picker: by upstream name and by tool names; `_` and `-` count as spaces. */
const normalize = (s: string) => s.toLowerCase().replace(/[_-]/g, ' ')

export const searchTerms = (query: string): string[] => normalize(query).split(/\s+/).filter(Boolean)

/**
 * Upstreams matching every term, either in their name or within one tool name, each with its matching tools.
 * Only tools of the allowed `kinds` (null = all) count. Without terms: all upstreams, without tools. Order is kept.
 */
export function searchUpstreams<T extends { id: string, name: string }>(upstreams: readonly T[], tools: ReadonlyMap<string, readonly UpstreamTool[]>, query: string, kinds: readonly ToolKind[] | null = null): Array<{ upstream: T, tools: UpstreamTool[] }> {
  const terms = searchTerms(query)
  if (!terms.length) return upstreams.map(upstream => ({ upstream, tools: [] }))
  const matches = (s: string) => { const n = normalize(s); return terms.every(t => n.includes(t)) }
  return upstreams.flatMap((upstream) => {
    const found = (tools.get(upstream.id) ?? []).filter(t => (!kinds || kinds.includes(t.kind)) && matches(t.name))
    return found.length || matches(upstream.name) ? [{ upstream, tools: found }] : []
  })
}
