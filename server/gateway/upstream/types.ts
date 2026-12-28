import type { ToolKind } from '#shared/api-types'
import type { Timeouts } from '../config'
import type { HealthStatus, SetupState } from './status'

export type UpstreamRow = {
  id: string
  userId: string
  slug: string
  name: string
  type: 'http' | 'stdio' | 'rest'
  enabled: boolean
  version: number
  url: string | null
  transport: 'auto' | 'streamable' | 'sse'
  authType: 'none' | 'bearer' | 'header' | 'env' | 'oauth'
  authHeaderName: string | null
  command: string | null
  args: string[]
  env: Record<string, string>
  cwd: string | null
  ratePerMin: number
  maxConcurrent: number
  timeouts: Partial<Timeouts> | null
  status: HealthStatus
  setup: SetupState
  /** Cause of the last failed OAuth renewal (the store returns the full row; optional for fixtures). */
  lastError?: string | null
}

export type SecretRow = { upstreamId: string, kind: 'bearer' | 'header' | 'env', name: string, ciphertext: string }

export type UserLimits = {
  maxUpstreams: number
  callsPerMin: number
  maxConnections: number
  stdioAllowed: boolean
  stdioMaxProcs: number
  stdioIdleMin: number
}

/** `kind` null: not stored yet (rows from before kinds were recorded), counts as `unknown`. */
export type ToolState = { enabled: boolean, kind: ToolKind | null }

/** Persistence as an interface; the Drizzle implementation hangs off `getDb()` from 0a. All functions take `userId` first. */
export interface GatewayStore {
  listEnabledUpstreams(userId: string): Promise<UpstreamRow[]>
  getUpstreamBySlug(userId: string, slug: string): Promise<UpstreamRow | null>
  getUpstream(userId: string, id: string): Promise<UpstreamRow | null>
  getSecrets(userId: string, upstreamId: string): Promise<SecretRow[]>
  getLimits(userId: string): Promise<UserLimits>
  /** Upsert of the tools seen (`first_seen_at`, `last_seen_at`, `gone`, `kind`), returns the state per name. */
  syncTools(userId: string, upstreamId: string, tools: Array<{ name: string, kind: ToolKind }>): Promise<Map<string, ToolState>>
  toolFlags(userId: string, upstreamId: string): Promise<Map<string, ToolState>>
  /** Enabled tools per upstream of the user (of the given kinds and per-upstream allowlist only), in one query; no entry for an upstream whose tools were never listed. */
  toolCounts(userId: string, kinds?: readonly string[], allowedTools?: Record<string, string[]>): Promise<Map<string, number>>
  /** REST upstreams: the tool definitions (only the active ones are exposed). Optional for stores without REST support. */
  listRestTools?(userId: string, upstreamId: string): Promise<import('../rest/adapter').RestToolRow[]>
}
