import { randomUUID } from 'node:crypto'
import type { ToolKind } from '../../shared/api-types'
import type { GatewayStore, SecretRow, ToolState, UpstreamRow, UserLimits } from '../../server/gateway/upstream/types'
import type { RestToolRow } from '../../server/gateway/rest/adapter'
import { DEFAULT_LIMITS } from '../../server/gateway/config'

/** In-memory replacement for the Drizzle repository (waits for 0a/0b). userId first everywhere, like in the real repo. */
export class MemoryStore implements GatewayStore {
  upstreams: UpstreamRow[] = []
  secrets: Array<SecretRow & { userId: string }> = []
  tools = new Map<string, Map<string, ToolState>>() // `${userId}:${upstreamId}` -> name -> state
  limits = new Map<string, Partial<UserLimits>>()
  restTools = new Map<string, RestToolRow[]>() // `${userId}:${upstreamId}` -> definitions

  addUpstream(userId: string, p: Partial<UpstreamRow> & Pick<UpstreamRow, 'slug' | 'url'>): UpstreamRow {
    const up: UpstreamRow = {
      id: randomUUID(), userId, name: p.slug, type: 'http', enabled: true, version: 1, transport: 'streamable', authType: 'none', authHeaderName: null,
      command: null, args: [], env: {}, cwd: null, ratePerMin: 60, maxConcurrent: 5, timeouts: null, status: 'unknown', setup: 'ready', ...p,
    }
    this.upstreams.push(up)
    return up
  }
  async listEnabledUpstreams(userId: string) { return this.upstreams.filter(u => u.userId === userId && u.enabled) }
  async getUpstreamBySlug(userId: string, slug: string) { return this.upstreams.find(u => u.userId === userId && u.slug === slug) ?? null }
  async getUpstream(userId: string, id: string) { return this.upstreams.find(u => u.userId === userId && u.id === id) ?? null }
  async getSecrets(userId: string, upstreamId: string) { return this.secrets.filter(s => s.userId === userId && s.upstreamId === upstreamId) }
  async getLimits(userId: string): Promise<UserLimits> {
    return { maxUpstreams: 50, callsPerMin: DEFAULT_LIMITS.callsPerMin, maxConnections: 20, stdioAllowed: false, stdioMaxProcs: 5, stdioIdleMin: 10, ...this.limits.get(userId) }
  }
  async syncTools(userId: string, upstreamId: string, tools: Array<{ name: string, kind: ToolKind }>) {
    const k = `${userId}:${upstreamId}`
    const m = this.tools.get(k) ?? new Map<string, ToolState>()
    for (const t of tools) m.set(t.name, { enabled: m.get(t.name)?.enabled ?? true, kind: t.kind })
    this.tools.set(k, m)
    return new Map(m)
  }
  async listRestTools(userId: string, upstreamId: string) { return this.restTools.get(`${userId}:${upstreamId}`) ?? [] }
  async toolFlags(userId: string, upstreamId: string) { return new Map(this.tools.get(`${userId}:${upstreamId}`) ?? []) }
  async toolCounts(userId: string, kinds?: readonly string[], allowedTools?: Record<string, string[]>) {
    return new Map([...this.tools].filter(([k, m]) => k.startsWith(`${userId}:`) && m.size)
      .map(([k, m]) => {
        const upId = k.slice(userId.length + 1)
        const list = allowedTools?.[upId]
        return [upId, [...m.entries()].filter(([name, s]) => s.enabled && (!kinds || kinds.includes(s.kind ?? 'unknown')) && (list === undefined || list.includes(name))).length]
      }))
  }
  setToolEnabled(userId: string, upstreamId: string, name: string, enabled: boolean) {
    const m = this.tools.get(`${userId}:${upstreamId}`)!
    m.set(name, { kind: m.get(name)?.kind ?? null, enabled })
  }
}
