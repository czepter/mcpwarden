import type { Tool } from '@modelcontextprotocol/client'
import { classifyToolKind } from '#shared/tool-kind'
import { CATALOG_LIMITS, CATALOG_TTL_MS, mergeTimeouts } from '../config'
import type { Clock } from './limiter'
import type { Pool } from './pool'
import type { GatewayStore, UpstreamRow } from './types'

/** An upstream exceeds the limits of the tool list (pages, count, size, time): aborts instead of collecting without bounds. */
export class CatalogLimitError extends Error {
  constructor(what: string) { super(`Upstream tool list too large: ${what}`) }
}

export type CatalogResult = { tools: Tool[], fetchedAt: number, stale: boolean }

/** tools/list cache per upstream; invalidation by `version`, toggle, upstream list_changed. */
export class Catalog {
  private cache = new Map<string, { tools: Tool[], fetchedAt: number, version: number }>()
  private inflight = new Map<string, Promise<CatalogResult>>()
  constructor(private o: { pool: Pool, store: GatewayStore, ttlMs?: number, now?: Clock, limits?: Partial<typeof CATALOG_LIMITS>, onToolsChanged?: (userId: string) => void }) {}
  private now() { return (this.o.now ?? Date.now)() }
  private key = (up: { userId: string, id: string }) => `${up.userId}:${up.id}`

  invalidate(userId: string, upstreamId: string) { this.cache.delete(`${userId}:${upstreamId}`) }
  forgetUser(userId: string) { for (const k of [...this.cache.keys()]) if (k.startsWith(`${userId}:`)) this.cache.delete(k) }
  /** true if `list()` would be served from the cache (no upstream access, no breaker admission needed). */
  isFresh(up: UpstreamRow): boolean {
    const c = this.cache.get(this.key(up))
    return !!c && c.version === up.version && this.now() - c.fetchedAt < (this.o.ttlMs ?? CATALOG_TTL_MS)
  }
  cached(up: UpstreamRow): CatalogResult | null {
    const c = this.cache.get(this.key(up))
    return c ? { tools: c.tools, fetchedAt: c.fetchedAt, stale: true } : null
  }

  /** Fresh from the cache or via the upstream. On error the method throws; the caller takes `cached()` as stale. */
  async list(up: UpstreamRow, signal?: AbortSignal, onClientError?: (e: unknown) => void, owner: string = up.userId): Promise<CatalogResult & { cacheHit: boolean }> {
    const k = this.key(up)
    const c = this.cache.get(k)
    if (c && c.version === up.version && this.now() - c.fetchedAt < (this.o.ttlMs ?? CATALOG_TTL_MS)) return { tools: c.tools, fetchedAt: c.fetchedAt, stale: false, cacheHit: true }
    let p = this.inflight.get(k)
    if (!p) {
      p = (async () => {
        try {
          const t = mergeTimeouts(up.timeouts)
          const lim = { ...CATALOG_LIMITS, ...this.o.limits }
          const tools = await this.o.pool.use(up, signal, owner, async (entry) => {
            // One time budget for the whole list (not per page), otherwise an endlessly paginating upstream holds the request arbitrarily long
            const budget = AbortSignal.any([AbortSignal.timeout(t.listMs), ...(signal ? [signal] : [])])
            const list: Tool[] = []
            const seen = new Set<string>()
            let bytes = 0
            let pages = 0
            let cursor: string | undefined
            do {
              if (++pages > lim.maxPages) throw new CatalogLimitError(`more than ${lim.maxPages} pages`)
              const page = await entry.client.listTools(cursor ? { cursor } : undefined, { signal: budget, timeout: t.listMs })
              list.push(...page.tools)
              if (list.length > lim.maxTools) throw new CatalogLimitError(`more than ${lim.maxTools} tools`)
              bytes += JSON.stringify(page.tools).length
              if (bytes > lim.maxBytes) throw new CatalogLimitError(`more than ${lim.maxBytes} bytes`)
              cursor = page.nextCursor
              if (cursor) { if (seen.has(cursor)) throw new CatalogLimitError('cursor repeats'); seen.add(cursor) }
            } while (cursor)
            return list
          })
          const before = this.o.onToolsChanged ? await this.o.store.toolFlags(up.userId, up.id) : null
          const after = await this.o.store.syncTools(up.userId, up.id, tools.map(x => ({ name: x.name, kind: classifyToolKind(x.annotations) })))
          // The upstream added or removed tools or changed a kind: clients refetch (tool list, counts in the meta descriptions)
          if (before && (before.size !== after.size || [...after].some(([n, s]) => !before.has(n) || (before.get(n)!.kind ?? 'unknown') !== (s.kind ?? 'unknown')))) this.o.onToolsChanged!(up.userId)
          const fetchedAt = this.now()
          this.cache.set(k, { tools, fetchedAt, version: up.version })
          return { tools, fetchedAt, stale: false }
        } catch (e) { onClientError?.(e); throw e }
      })().finally(() => this.inflight.delete(k))
      this.inflight.set(k, p)
    }
    return { ...(await p), cacheHit: false }
  }
}
