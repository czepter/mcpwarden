import { sql } from 'drizzle-orm'
import { bigint, bigserial, boolean, check, foreignKey, index, integer, jsonb, pgTable, smallint, text, timestamp, unique, uniqueIndex, uuid, primaryKey } from 'drizzle-orm/pg-core'
import { user } from './auth'

const userFk = () => text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' })

export const upstream = pgTable('upstream', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: userFk(),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  type: text('type').notNull(),
  /** Free-form labels for filtering the list (lowercase, max 10 of 32 characters; validated in the API). */
  tags: text('tags').array().notNull().default(sql`'{}'::text[]`),
  enabled: boolean('enabled').notNull().default(true),
  version: integer('version').notNull().default(1),
  url: text('url'),
  transport: text('transport').notNull().default('auto'),
  authType: text('auth_type').notNull().default('none'),
  authHeaderName: text('auth_header_name'),
  command: text('command'),
  args: jsonb('args').notNull().default(sql`'[]'::jsonb`),
  env: jsonb('env').notNull().default(sql`'{}'::jsonb`),
  cwd: text('cwd'),
  ratePerMin: integer('rate_per_min').notNull().default(60),
  maxConcurrent: integer('max_concurrent').notNull().default(5),
  timeouts: jsonb('timeouts'),
  status: text('status').notNull().default('unknown'),
  statusReason: text('status_reason'),
  statusChangedAt: timestamp('status_changed_at', { withTimezone: true }),
  lastError: text('last_error'),
  lastOkAt: timestamp('last_ok_at', { withTimezone: true }),
  setup: text('setup').notNull().default('ready'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  unique('upstream_user_slug_uq').on(t.userId, t.slug),
  // Target of the composite foreign keys of upstream_secret/upstream_tool: a row can never belong to another user's upstream
  unique('upstream_user_id_id_uq').on(t.userId, t.id),
  check('upstream_type_ck', sql`${t.type} in ('http','stdio','rest')`),
  check('upstream_transport_ck', sql`${t.transport} in ('auto','streamable','sse')`),
  check('upstream_auth_type_ck', sql`${t.authType} in ('none','bearer','header','env','oauth')`),
  check('upstream_status_ck', sql`${t.status} in ('unknown','healthy','degraded','open','auth_expired','disabled')`),
  check('upstream_setup_ck', sql`${t.setup} in ('ready','awaiting_auth','awaiting_approval')`),
  check('upstream_slug_ck', sql`${t.slug} ~ '^[a-z0-9][a-z0-9-]{0,31}$'`),
  check('upstream_http_url_ck', sql`${t.type} <> 'http' or ${t.url} is not null`),
  // REST upstreams: `url` is an optional base URL; each tool carries its own URL template (upstream_rest_tool)
  check('upstream_stdio_cmd_ck', sql`${t.type} <> 'stdio' or ${t.command} is not null`),
])

export const upstreamSecret = pgTable('upstream_secret', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: userFk(),
  upstreamId: uuid('upstream_id').notNull(),
  kind: text('kind').notNull(),
  name: text('name').notNull().default(''),
  ciphertext: text('ciphertext').notNull(),
  keyVersion: smallint('key_version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  unique('upstream_secret_uq').on(t.upstreamId, t.kind, t.name),
  foreignKey({ name: 'upstream_secret_user_upstream_fk', columns: [t.userId, t.upstreamId], foreignColumns: [upstream.userId, upstream.id] }).onDelete('cascade'),
  check('upstream_secret_kind_ck', sql`${t.kind} in ('bearer','header','env')`),
])

/**
 * OAuth session of one upstream (`authType = 'oauth'`). `data` is one encrypted JSON document (client registration, tokens,
 * discovery state, PKCE verifier); only the hash of the pending `state` and its expiry are readable so that the callback can
 * find the row. `connectedAt` is set while tokens are stored (drives `hasSecret` without decrypting).
 */
export const upstreamOauth = pgTable('upstream_oauth', {
  upstreamId: uuid('upstream_id').primaryKey(),
  userId: userFk(),
  data: text('data'),
  stateHash: text('state_hash'),
  stateExpiresAt: timestamp('state_expires_at', { withTimezone: true }),
  connectedAt: timestamp('connected_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  foreignKey({ name: 'upstream_oauth_user_upstream_fk', columns: [t.userId, t.upstreamId], foreignColumns: [upstream.userId, upstream.id] }).onDelete('cascade'),
  uniqueIndex('upstream_oauth_state_uq').on(t.stateHash),
])

export const upstreamTool = pgTable('upstream_tool', {
  upstreamId: uuid('upstream_id').notNull(),
  name: text('name').notNull(),
  userId: userFk(),
  enabled: boolean('enabled').notNull().default(true),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  gone: boolean('gone').notNull().default(false),
  /** Kind by the annotations of the last catalog sync; null (never synced) counts as `unknown`. */
  kind: text('kind'),
}, t => [
  primaryKey({ columns: [t.upstreamId, t.name] }),
  foreignKey({ name: 'upstream_tool_user_upstream_fk', columns: [t.userId, t.upstreamId], foreignColumns: [upstream.userId, upstream.id] }).onDelete('cascade'),
])

/**
 * Own REST tool of a `type = 'rest'` upstream (spec P0-8): an HTTP API call exposed as an MCP tool. `urlTemplate` / `bodyTemplate` /
 * `headers` values may contain `{param}` placeholders filled from the tool arguments; `inputSchema` is the JSON Schema of those arguments.
 */
export const upstreamRestTool = pgTable('upstream_rest_tool', {
  id: uuid('id').primaryKey().defaultRandom(),
  upstreamId: uuid('upstream_id').notNull(),
  userId: userFk(),
  name: text('name').notNull(),
  description: text('description'),
  method: text('method').notNull().default('GET'),
  urlTemplate: text('url_template').notNull(),
  inputSchema: jsonb('input_schema').notNull().default(sql`'{"type":"object","properties":{}}'::jsonb`),
  headers: jsonb('headers').notNull().default(sql`'{}'::jsonb`),
  bodyTemplate: text('body_template'),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  unique('upstream_rest_tool_uq').on(t.upstreamId, t.name),
  foreignKey({ name: 'upstream_rest_tool_user_upstream_fk', columns: [t.userId, t.upstreamId], foreignColumns: [upstream.userId, upstream.id] }).onDelete('cascade'),
  check('upstream_rest_tool_method_ck', sql`${t.method} in ('GET','POST','PUT','PATCH','DELETE')`),
  check('upstream_rest_tool_name_ck', sql`${t.name} ~ '^[a-zA-Z0-9_-]{1,64}$'`),
])

export const userGatewayLimits = pgTable('user_gateway_limits', {
  userId: text('user_id').primaryKey().references(() => user.id, { onDelete: 'cascade' }),
  maxUpstreams: integer('max_upstreams').notNull().default(50),
  callsPerMin: integer('calls_per_min').notNull().default(120),
  maxConnections: integer('max_connections').notNull().default(20),
  stdioAllowed: boolean('stdio_allowed').notNull().default(false),
  stdioMaxProcs: integer('stdio_max_procs').notNull().default(5),
  stdioIdleMin: integer('stdio_idle_min').notNull().default(10),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/** Personal settings per user. If the row is missing, the defaults apply (notification on). */
export const userPreference = pgTable('user_preference', {
  userId: text('user_id').primaryKey().references(() => user.id, { onDelete: 'cascade' }),
  notifyStatusMail: boolean('notify_status_mail').notNull().default(true),
  /** Mail when a client connects for the first time (default on). */
  notifyNewClient: boolean('notify_new_client').notNull().default(true),
  /** Weekly summary mail (default off). */
  notifyWeekly: boolean('notify_weekly').notNull().default(false),
  /** When the last weekly summary went out (idempotency marker for the digest job). */
  weeklyLastSentAt: timestamp('weekly_last_sent_at', { withTimezone: true }),
  /** Tool exposure to clients: 'direct' = every active tool, 'meta' = find_tools / describe_tool / invoke_tool. */
  toolMode: text('tool_mode').notNull().default('direct'),
  /** Appearance: 'system' | 'light' | 'dark'. */
  theme: text('theme').notNull().default('system'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  check('user_preference_tool_mode_ck', sql`${t.toolMode} in ('direct','meta')`),
  check('user_preference_theme_ck', sql`${t.theme} in ('system','light','dark')`),
])

/**
 * Tool mode override of one connection (`client_key` = 'oauth:<clientId>' or 'pat:<patId>'). No row = the account default
 * (`user_preference.tool_mode`) applies.
 */
export const clientToolMode = pgTable('client_tool_mode', {
  userId: userFk(),
  clientKey: text('client_key').notNull(),
  toolMode: text('tool_mode').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.userId, t.clientKey] }),
  check('client_tool_mode_ck', sql`${t.toolMode} in ('direct','meta')`),
])

export const userInvite = pgTable('user_invite', {
  id: uuid('id').primaryKey().defaultRandom(),
  tokenHash: text('token_hash').notNull().unique(),
  email: text('email'),
  createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  usedBy: text('used_by').references(() => user.id, { onDelete: 'set null' }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
})

export const auditLog = pgTable('audit_log', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
  // deliberately without FK: entries survive deleting the user
  userId: text('user_id'),
  actor: text('actor').notNull(),
  clientId: text('client_id'),
  action: text('action').notNull(),
  targetType: text('target_type').notNull(),
  targetId: text('target_id'),
  targetLabel: text('target_label'),
  scope: text('scope').notNull(),
  category: text('category').notNull(),
  result: text('result').notNull().default('success'),
  meta: jsonb('meta'),
}, t => [
  index('audit_log_user_idx').on(t.userId, t.id),
  index('audit_log_scope_idx').on(t.scope, t.id),
  check('audit_scope_ck', sql`${t.scope} in ('user','instance')`),
  check('audit_category_ck', sql`${t.category} in ('management','auth','status','denied')`),
  check('audit_result_ck', sql`${t.result} in ('success','denied','pending','status_change')`),
])

export const callStat = pgTable('call_stat', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
  userId: userFk(),
  clientId: text('client_id'),
  tokenId: text('token_id'),
  upstreamId: uuid('upstream_id').references(() => upstream.id, { onDelete: 'set null' }),
  upstreamSlug: text('upstream_slug').notNull(),
  tool: text('tool'),
  kind: text('kind').notNull(),
  status: text('status').notNull(),
  totalMs: integer('total_ms').notNull(),
  upstreamMs: integer('upstream_ms'),
  overheadMs: integer('overhead_ms'),
  retries: smallint('retries').notNull().default(0),
  reqBytes: integer('req_bytes').notNull().default(0),
  resBytes: integer('res_bytes').notNull().default(0),
  cacheHit: boolean('cache_hit').notNull().default(false),
}, t => [
  index('call_stat_user_upstream_ts_idx').on(t.userId, t.upstreamId, t.ts),
  index('call_stat_ts_idx').on(t.ts),
  check('call_stat_kind_ck', sql`${t.kind} in ('list','call')`),
])

/**
 * Hourly rollup of `call_stat` (spec P0-15): written when raw rows age out (14 days), kept for 13 months.
 * `hist` holds the call count per duration bucket (upper bounds in `ROLLUP_BUCKETS_MS`, the last bucket is open),
 * so percentiles stay approximately reconstructible after the raw data is gone.
 */
export const callStatHourly = pgTable('call_stat_hourly', {
  hour: timestamp('hour', { withTimezone: true }).notNull(),
  userId: userFk(),
  upstreamSlug: text('upstream_slug').notNull(),
  tool: text('tool').notNull().default(''),
  status: text('status').notNull(),
  calls: integer('calls').notNull(),
  totalMsSum: bigint('total_ms_sum', { mode: 'number' }).notNull(),
  maxMs: integer('max_ms').notNull(),
  overheadMsSum: bigint('overhead_ms_sum', { mode: 'number' }).notNull().default(0),
  overheadCalls: integer('overhead_calls').notNull().default(0),
  hist: jsonb('hist').$type<number[]>().notNull(),
}, t => [
  primaryKey({ columns: [t.hour, t.userId, t.upstreamSlug, t.tool, t.status] }),
  index('call_stat_hourly_hour_idx').on(t.hour),
])
