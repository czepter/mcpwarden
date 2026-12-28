// Shared contract schemas (strict: missing AND unknown fields stand out).
// `satisfies z.ZodType<T>` binds each schema to the contract type in shared/api-types.ts.
// The same schemas check (1) the MSW mocks (tests/ui/contract) and (2) the REAL backend responses
// of the built server (tests/integration/contract.test.ts). If one side drifts, the test fails.
import { z } from 'zod'
import type {
  AdminStats, HealthHistory, StatsSummary, UpstreamStats,
  AdminSettingsResult, AdminUserList, AllowlistList, AuditList, AuthSession, Capabilities, ConnectionList, ConsentInfo, Dashboard, DcrPolicy,
  InviteCreated, InviteInfo, InviteList, MeSettings, OAuthClientAdminList, PatCreated, PatList, PublicConfig, RestToolList, UpstreamDetail, UpstreamList, UpstreamTestResult, UpstreamToolList, UpstreamToolNames,
} from '#shared/api-types'

const { string: str, number: num, boolean: bool } = z
const nstr = z.string().nullable()
const health = z.enum(['healthy', 'degraded', 'open', 'auth_expired', 'disabled', 'unknown'])
const setup = z.enum(['ready', 'awaiting_auth', 'awaiting_approval'])
const hour = z.enum(['ok', 'warn', 'err', 'none'])
const outcome = z.enum(['ok', 'tool_error', 'timeout', 'upstream_error', 'rate_limited', 'breaker_open', 'denied'])
const timeouts = z.strictObject({ connectMs: num(), listMs: num(), callMs: num() })
const limits = z.strictObject({ maxUpstreams: num(), callsPerMin: num(), maxConnections: num(), stdioMaxProcs: num(), stdioIdleMin: num() })
const summaryShape = {
  id: str(), slug: str(), name: str(), description: nstr, type: z.enum(['http', 'stdio', 'rest']), url: nstr, command: nstr, enabled: bool(),
  status: health, statusReason: nstr, statusChangedAt: nstr, lastError: nstr, lastOkAt: nstr, setup, toolsEnabled: num(), toolsTotal: num(),
  nextRetryAt: nstr, rateLimitHits5m: num(), hasSecret: bool(), tags: z.array(str()).optional(),
  p95Ms: num().nullable().optional(), recent: z.array(hour).optional(), hourly: z.array(hour).optional(),
}
const annotations = z.strictObject({ readOnlyHint: bool().optional(), destructiveHint: bool().optional(), idempotentHint: bool().optional() })
const restTool = z.strictObject({
  id: str(), name: str(), description: nstr, method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']), urlTemplate: str(), inputSchema: z.record(str(), z.unknown()),
  headers: z.record(str(), str()), bodyTemplate: nstr, enabled: bool(), createdAt: str(), updatedAt: str(),
})
const patSummary = { id: str(), name: str(), deviceName: nstr.optional(), prefix: str(), createdAt: str(), lastUsedAt: nstr, revokedAt: nstr, expiresAt: nstr, upstreamIds: z.array(str()).nullable(), toolMode: z.enum(['direct', 'meta']).nullable() }

export const schemas = {
  session: z.union([z.null(), z.strictObject({ user: z.strictObject({ id: str(), name: str(), email: str(), role: z.enum(['admin', 'user']), banned: bool() }), session: z.strictObject({ id: str(), expiresAt: str() }) })]) satisfies z.ZodType<AuthSession>,
  upstreamList: z.strictObject({ items: z.array(z.strictObject(summaryShape)) }) satisfies z.ZodType<UpstreamList>,
  upstreamDetail: z.strictObject({
    ...summaryShape, transport: z.enum(['auto', 'streamable', 'sse']), authType: z.enum(['none', 'bearer', 'header', 'env', 'oauth']), authHeaderName: nstr,
    ratePerMin: num(), maxConcurrent: num(), timeouts, args: z.array(str()), cwd: nstr, env: z.record(str(), str()), secretNames: z.array(str()),
    version: num(), createdAt: str(), updatedAt: str(), restTools: z.array(restTool).optional(),
  }) satisfies z.ZodType<UpstreamDetail>,
  restToolList: z.strictObject({ items: z.array(restTool) }) satisfies z.ZodType<RestToolList>,
  tools: z.strictObject({
    items: z.array(z.strictObject({ name: str(), title: nstr, description: nstr, enabled: bool(), gone: bool(), firstSeenAt: str(), lastSeenAt: str(), annotations: annotations.optional(), kind: z.enum(['read', 'write', 'delete', 'unknown']).optional() })),
    fetchedAt: nstr, stale: bool(),
  }) satisfies z.ZodType<UpstreamToolList>,
  testResult: z.union([
    z.strictObject({ ok: z.literal(true), tools: z.array(z.strictObject({ name: str(), description: str().optional() })), latencyMs: num() }),
    z.strictObject({
      ok: z.literal(false),
      errorCode: z.enum(['ssrf_blocked', 'redirect', 'timeout', 'connect_failed', 'unauthorized', 'upstream_error', 'protocol', 'awaiting_auth', 'stdio_not_allowed']),
      message: str(), latencyMs: num().optional(),
    }),
  ]) satisfies z.ZodType<UpstreamTestResult>,
  pats: z.strictObject({ items: z.array(z.strictObject(patSummary)), limit: z.strictObject({ max: num(), active: num() }) }) satisfies z.ZodType<PatList>,
  patCreated: z.strictObject({ ...patSummary, token: str() }) satisfies z.ZodType<PatCreated>,
  toolNames: z.strictObject({ items: z.array(z.strictObject({ upstreamId: str(), tools: z.array(z.strictObject({ name: str(), kind: z.enum(['read', 'write', 'delete', 'unknown']) })) })) }) satisfies z.ZodType<UpstreamToolNames>,
  connections: z.strictObject({ items: z.array(z.strictObject({ clientId: str(), name: str(), deviceName: nstr.optional(), scopes: z.array(str()), redirectHost: str(), allowlisted: bool(), grantedAt: str(), lastUsedAt: nstr, active: bool(), toolMode: z.enum(['direct', 'meta']).nullable(), upstreamIds: z.array(str()).nullable(), toolKinds: z.array(z.enum(['read', 'write', 'delete', 'unknown'])).nullable(), allowedTools: z.record(str(), z.array(str())).nullable() })) }) satisfies z.ZodType<ConnectionList>,
  capabilities: z.strictObject({
    mcpUrl: str(), role: z.enum(['admin', 'user']),
    stdio: z.strictObject({ allowed: bool(), reason: z.enum(['instance_disabled', 'not_granted', 'no_capabilities', 'supervisor_unreachable', 'image_slim']).optional() }),
    limits: z.strictObject({ maxUpstreams: num(), upstreamsUsed: num(), maxConnections: num(), callsPerMin: num() }),
    defaults: z.strictObject({ ratePerMin: num(), maxConcurrent: num(), timeouts }),
    features: z.strictObject({ toolMode: bool().optional(), callLog: bool().optional(), healthHistory: bool().optional() }).optional(),
  }) satisfies z.ZodType<Capabilities>,
  users: z.strictObject({
    items: z.array(z.strictObject({ id: str(), email: str(), name: str(), role: z.enum(['admin', 'user']), banned: bool(), banReason: nstr, createdAt: str(), upstreamCount: num(), lastActivityAt: nstr, stdioAllowed: bool(), limits })),
    defaults: limits,
  }) satisfies z.ZodType<AdminUserList>,
  invites: z.strictObject({
    items: z.array(z.strictObject({ id: str(), email: nstr, createdAt: str(), expiresAt: str(), status: z.enum(['open', 'used', 'expired', 'revoked']), usedAt: nstr, usedByUserId: nstr, createdByUserId: nstr })),
  }) satisfies z.ZodType<InviteList>,
  inviteCreated: z.strictObject({ id: str(), email: nstr, createdAt: str(), expiresAt: str(), link: str(), mailQueued: bool().optional() }) satisfies z.ZodType<InviteCreated>,
  inviteCheck: z.union([
    z.strictObject({ valid: z.literal(true), email: nstr, expiresAt: str() }),
    z.strictObject({ valid: z.literal(false), reason: z.enum(['expired', 'used', 'revoked', 'unknown']) }),
  ]) satisfies z.ZodType<InviteInfo>,
  /** GET and PUT /api/admin/settings return the same shape (incl. warnings). */
  settings: z.strictObject({
    'stdio.enabled': bool(), 'ssrf.allow': z.array(str()),
    warnings: z.array(z.strictObject({ key: str(), entry: str(), code: z.literal('covers_metadata_ip') })),
  }) satisfies z.ZodType<AdminSettingsResult>,
  policy: z.strictObject({ mode: z.enum(['off', 'allowlist', 'open']) }) satisfies z.ZodType<DcrPolicy>,
  allowlist: z.strictObject({ items: z.array(z.strictObject({ id: str(), label: str(), namePattern: str(), redirectPatterns: z.array(str()), builtin: bool(), createdAt: str() })) }) satisfies z.ZodType<AllowlistList>,
  oauthClients: z.strictObject({
    items: z.array(z.strictObject({ id: str(), name: str(), redirectUris: z.array(str()), createdAt: str(), lastUsedAt: nstr, userCount: num(), allowlisted: bool(), registeredVia: z.enum(['dcr', 'admin']), disabled: bool(), expiresAt: nstr })),
  }) satisfies z.ZodType<OAuthClientAdminList>,
  consent: z.strictObject({
    client: z.strictObject({ id: str(), name: str(), redirects: z.array(z.strictObject({ uri: str(), host: str(), kind: z.enum(['web', 'loopback', 'app']), loopback: bool() })), allowlisted: bool(), registeredAt: str(), viaDcr: bool() }),
    scopes: z.array(z.strictObject({ name: str(), required: bool() })), resource: str(), loopback: bool(), suggestedDeviceName: nstr.optional(),
    upstreams: z.array(z.strictObject({ id: str(), name: str(), slug: str(), enabled: bool() })), toolMode: z.enum(['direct', 'meta']).nullable(), upstreamIds: z.array(str()).nullable(), toolKinds: z.array(z.enum(['read', 'write', 'delete', 'unknown'])).nullable(), allowedTools: z.record(str(), z.array(str())).nullable(), defaultToolMode: z.enum(['direct', 'meta']),
  }) satisfies z.ZodType<ConsentInfo>,
  dashboard: z.strictObject({
    clients: z.array(z.strictObject({ kind: z.enum(['oauth', 'pat']), id: str(), name: str(), deviceName: nstr.optional(), allowlisted: z.boolean().nullable(), active: bool(), lastActiveAt: nstr, callsPerMin: num(), contextTokensEstimate: num().nullable(), toolMode: z.enum(['direct', 'meta']).optional() })),
    attention: z.array(z.strictObject({ upstreamId: str(), slug: str(), name: str(), status: health, setup: z.enum(['ready', 'awaiting_auth', 'awaiting_approval']), statusReason: nstr, nextRetryAt: nstr })),
    attentionCount: num(),
    kpis: z.strictObject({ clientsActive: num(), clientsTotal: num(), callsPerMin: num(), successRate: num(), overheadP95Ms: num() }).optional(),
    series: z.array(z.strictObject({ t: str(), calls: num() })).optional(),
  }) satisfies z.ZodType<Dashboard>,
  audit: z.strictObject({
    items: z.array(z.strictObject({
      id: num(), ts: str(), actorKind: z.enum(['user', 'admin', 'system']), actorIsSelf: bool(), clientId: nstr, clientName: nstr, action: str(), category: z.enum(['management', 'auth', 'status', 'denied']),
      scope: z.enum(['user', 'instance']), targetType: str(), targetId: nstr, targetLabel: nstr, result: z.enum(['success', 'pending', 'denied', 'status_change']),
    })),
    nextCursor: nstr,
  }) satisfies z.ZodType<AuditList>,
  stats: z.strictObject({
    window: z.enum(['5m', '1h', '24h', '7d']), calls: num(), callsPerMin: num(), okRate: num(), peakConcurrent: num(), activeClients: num(), avgMs: num(), maxMs: num(), overheadP95Ms: num(),
    perHour: z.array(z.strictObject({ t: str(), calls: num() })),
    outcomes: z.array(z.strictObject({ outcome: z.enum(['ok', 'tool_error', 'timeout', 'upstream_error', 'rate_limited', 'breaker_open', 'denied']), count: num() })),
    rows: z.array(z.strictObject({ upstream: str(), calls: num(), okRate: num(), p5Ms: num(), p50Ms: num(), p75Ms: num(), p95Ms: num(), p99Ms: num(), overheadP95Ms: num() })),
    tools: z.array(z.strictObject({ upstream: str(), tool: str(), calls: num(), okRate: num(), p50Ms: num(), p95Ms: num(), p99Ms: num(), avgMs: num(), maxMs: num() })),
  }) satisfies z.ZodType<StatsSummary>,
  upstreamStats: z.strictObject({
    window: z.enum(['5m', '1h', '24h', '7d']), calls: num(), errorCount: num(), errorRate: num(), callsPerMin: num(), p50Ms: num(), p95Ms: num(), p99Ms: num(), overheadP95Ms: num(),
    baseline: z.strictObject({ p50Ms: num(), p95Ms: num() }),
    series: z.array(z.strictObject({ t: str(), p50Ms: num().nullable(), p95Ms: num().nullable(), p99Ms: num().nullable() })),
    errors: z.array(z.strictObject({ outcome, count: num(), avgMs: num() })),
    tools: z.array(z.strictObject({ name: str(), calls: num(), errorRate: num(), p95Ms: num() })),
  }) satisfies z.ZodType<UpstreamStats>,
  healthHistory: z.strictObject({ start: str(), hours: z.array(hour), availability: num().nullable() }) satisfies z.ZodType<HealthHistory>,
  adminStats: z.strictObject({
    window: z.enum(['5m', '1h', '24h', '7d']), users: num(), activeUsers: num(), upstreams: num(), calls: num(), okRate: num(), callsPerMin: num(), p95Ms: num(), overheadP95Ms: num(),
    outcomes: z.array(z.strictObject({ outcome, count: num() })), statsDropped: num(),
  }) satisfies z.ZodType<AdminStats>,
  meSettings: z.strictObject({ notifyStatusMail: bool(), notifyNewClient: bool(), notifyWeekly: bool(), toolMode: z.enum(['direct', 'meta']), theme: z.enum(['system', 'light', 'dark']) }) satisfies z.ZodType<MeSettings>,
  publicConfig: z.strictObject({ mail: bool(), registrationOpen: bool() }) satisfies z.ZodType<PublicConfig>,
  /** Nitro error shape (`ApiErrorBody`), not `/api/auth/*`. */
  apiError: z.looseObject({ statusCode: num(), statusMessage: str(), data: z.looseObject({ code: str().optional(), field: str().optional(), message: str().optional() }).optional() }),
}
