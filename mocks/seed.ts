import type {
  AdminUser, AllowlistEntry, AuditItem, ConnectionSummary, InviteSummary, OAuthClientAdmin, PatSummary, RestTool, UpstreamDetail, UpstreamToolItem, UserLimits,
} from '#shared/api-types'

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
const ahead = (min: number) => new Date(Date.now() + min * 60_000).toISOString()

export const DEFAULT_LIMITS: UserLimits = { maxUpstreams: 50, callsPerMin: 120, maxConnections: 20, stdioMaxProcs: 5, stdioIdleMin: 10 }

const bars = (s: string) => s.split('').map(c => ({ g: 'ok', y: 'warn', r: 'err', n: 'none' } as const)[c as 'g'])
const SRC: Array<[string, string, string, 'http' | 'stdio' | 'rest', UpstreamDetail['status'], number, number, string | null, string, number | null]> = [
  ['github', 'GitHub', 'api.githubcopilot.com/mcp', 'http', 'healthy', 38, 42, null, 'gggggggggggggggggggggggg', 212],
  ['sentry', 'Sentry', 'mcp.sentry.dev/mcp', 'http', 'auth_expired', 14, 14, 'Refresh-Token abgelehnt. Neuer Link nötig.', 'ggggggggggggggggggnnnrrr', null],
  ['filesystem', 'Filesystem', 'npx @modelcontextprotocol/server-filesystem', 'stdio', 'healthy', 11, 11, null, 'gggggggggggggggggggggggg', 38],
  ['linear', 'Linear', 'mcp.linear.app/mcp', 'http', 'degraded', 24, 31, 'Mehrere Fehler in Folge, Verbindung eingeschränkt.', 'ggggggggggggyggyyggyyyyy', 1240],
  ['postgres-prod', 'Postgres (prod)', 'uvx mcp-server-postgres', 'stdio', 'open', 6, 6, 'Breaker offen, nächster Versuch gleich.', 'ggggggggggggggggrrrrrrrr', null],
  ['local', 'Lokale Tools', 'tools.internal.example/api', 'rest', 'healthy', 3, 3, null, 'ggggggggggggggggggggggng', 96],
  ['notion', 'Notion', 'mcp.notion.com/mcp', 'http', 'disabled', 0, 18, 'Vom Nutzer deaktiviert.', 'nnnnnnnnnnnnnnnnnnnnnnnn', null],
]

/** The three REST tools of the 'local' upstream (mockup: '3 REST-Tools'); names match the generated tool list. */
export function seedRestTools(slug: string): RestTool[] {
  const at = ago(60 * 24 * 3)
  const mk = (name: string, method: RestTool['method'], urlTemplate: string, description: string, props: Record<string, unknown>, required: string[]): RestTool => ({
    id: `rt_${slug}_${name}`, name, description, method, urlTemplate, headers: {}, bodyTemplate: null, enabled: true, createdAt: at, updatedAt: at,
    inputSchema: { type: 'object', properties: props, ...(required.length ? { required } : {}) },
  })
  return [
    mk('list_issues', 'GET', '/issues?state={state}', 'Issues nach Status auflisten.', { state: { type: 'string', enum: ['open', 'closed'], description: 'Status' } }, []),
    mk('get_issue', 'GET', '/issues/{id}', 'Ein Issue abrufen.', { id: { type: 'string', description: 'Issue-ID' } }, ['id']),
    mk('create_issue', 'POST', '/issues', 'Neues Issue anlegen.', { title: { type: 'string', description: 'Titel' }, body: { type: 'string', description: 'Beschreibung' } }, ['title']),
  ]
}

export function seedUpstreams(): UpstreamDetail[] {
  return SRC.map(([slug, name, sub, type, status, en, total, reason, b, p95], i) => ({
    id: `up_${i + 1}`, slug, name, description: null, type,
    url: type === 'stdio' ? null : `https://${sub}`, command: type === 'stdio' ? sub : null,
    ...(type === 'rest' ? { restTools: seedRestTools(slug) } : {}),
    enabled: status !== 'disabled', status, statusReason: reason, statusChangedAt: ago(30 + i), lastError: status === 'healthy' ? null : reason, lastOkAt: ago(5),
    setup: 'ready', toolsEnabled: en, toolsTotal: total, nextRetryAt: status === 'open' ? ahead(1) : null, rateLimitHits5m: status === 'degraded' ? 3 : 0,
    tags: slug === 'github' ? ['code', 'prod'] : slug === 'sentry' ? ['monitoring', 'prod'] : slug === 'postgres-prod' ? ['prod'] : slug === 'linear' ? ['planung'] : [], hasSecret: slug === 'github' || slug === 'sentry', p95Ms: p95, recent: bars(b),
    transport: 'auto', authType: slug === 'github' ? 'bearer' : slug === 'sentry' ? 'header' : 'none', authHeaderName: slug === 'sentry' ? 'X-Api-Key' : null,
    ratePerMin: 60, maxConcurrent: 5, timeouts: { connectMs: 10_000, listMs: 15_000, callMs: 60_000 },
    args: [], cwd: null, env: {}, secretNames: [], version: 1, createdAt: ago(60 * 24 * 10), updatedAt: ago(60),
  }))
}

const BASE = ['list_issues', 'get_issue', 'create_issue', 'update_issue', 'delete_issue', 'search_code', 'get_file', 'list_projects']
/** Names only one upstream has (they replace its last generated ones), so that the tool search can tell upstreams apart. */
const OWN: Record<string, string[]> = { 'filesystem': ['read_directory', 'move_file'], 'postgres-prod': ['run_query', 'list_invoices'] }
export function seedTools(u: UpstreamDetail): UpstreamToolItem[] {
  const own = OWN[u.slug] ?? []
  return Array.from({ length: u.toolsTotal }, (_, i) => {
    const base = BASE[i % BASE.length]!
    const name = own[i - (u.toolsTotal - own.length)] ?? (i < BASE.length ? base : `${base}_${Math.floor(i / BASE.length) + 1}`)
    const annotations = /^(list|get|search|read)/.test(name) ? { readOnlyHint: true } : /^delete/.test(name) ? { destructiveHint: true } : /^run/.test(name) ? undefined : { readOnlyHint: false }
    return { name, title: null, description: `Beschreibung für ${name} (Text vom Upstream, nicht vertrauenswürdig).`, enabled: i < u.toolsEnabled, gone: false, firstSeenAt: ago(5000), lastSeenAt: ago(5), annotations }
  })
}

export const seedUsers = (): AdminUser[] => [
  { id: 'usr_1', email: 'admin@example.test', name: 'Christian', role: 'admin', banned: false, banReason: null, createdAt: ago(60 * 24 * 40), upstreamCount: 7, lastActivityAt: ago(1), stdioAllowed: true, limits: { ...DEFAULT_LIMITS } },
  { id: 'usr_2', email: 'mara@example.test', name: 'Mara', role: 'user', banned: false, banReason: null, createdAt: ago(60 * 24 * 20), upstreamCount: 12, lastActivityAt: ago(95), stdioAllowed: false, limits: { ...DEFAULT_LIMITS } },
  { id: 'usr_3', email: 'jonas@example.test', name: 'Jonas', role: 'user', banned: false, banReason: null, createdAt: ago(60 * 24 * 5), upstreamCount: 3, lastActivityAt: null, stdioAllowed: false, limits: { ...DEFAULT_LIMITS } },
]

export const seedInvites = (): InviteSummary[] => [
  { id: 'inv_1', email: null, createdAt: ago(60 * 24), expiresAt: ahead(60 * 24 * 6), status: 'open', usedAt: null, usedByUserId: null, createdByUserId: 'usr_1' },
  { id: 'inv_2', email: 'new@example.test', createdAt: ago(60 * 24 * 2), expiresAt: ahead(60 * 24 * 5), status: 'open', usedAt: null, usedByUserId: null, createdByUserId: 'usr_1' },
]
/** Fixed test tokens of the invitation page (no secrets). */
export const SEED_INVITE_TOKENS: Record<string, string> = {
  'valid-token': 'inv_1', 'bound-token': 'inv_2', 'expired-token': 'expired', 'used-token': 'used',
}

export const seedPats = (): PatSummary[] => [
  { id: 'pat_1', name: 'nas-cron', deviceName: 'NAS', prefix: 'mcpw_pat_9f3c', createdAt: ago(60 * 24 * 30), lastUsedAt: ago(2), revokedAt: null, expiresAt: null, upstreamIds: null, toolMode: null },
  { id: 'pat_2', name: 'Laptop CLI', deviceName: 'MacBook Pro', prefix: 'mcpw_pat_a1b2', createdAt: ago(60 * 24 * 12), lastUsedAt: ago(60 * 5), revokedAt: null, expiresAt: null, upstreamIds: null, toolMode: null },
  { id: 'pat_3', name: 'Alt', prefix: 'mcpw_pat_77de', createdAt: ago(60 * 24 * 90), lastUsedAt: null, revokedAt: ago(60 * 24 * 60), expiresAt: null, upstreamIds: null, toolMode: null },
]

export const seedConnections = (): ConnectionSummary[] => [
  { clientId: 'claude-code', deviceName: 'MacBook Pro', name: 'Claude Code', scopes: ['mcp:tools'], redirectHost: 'localhost', allowlisted: true, grantedAt: ago(60 * 24 * 14), lastUsedAt: ago(1), active: true, toolMode: null, upstreamIds: null, toolKinds: null, allowedTools: null },
  { clientId: 'cursor', deviceName: 'MacBook Pro', name: 'Cursor', scopes: ['mcp:tools'], redirectHost: 'anysphere.cursor-retrieval', allowlisted: true, grantedAt: ago(60 * 24 * 9), lastUsedAt: ago(3), active: true, toolMode: null, upstreamIds: null, toolKinds: null, allowedTools: null },
  { clientId: 'claude-web', deviceName: 'Browser', name: 'Claude', scopes: ['mcp:tools', 'mcpwarden:admin'], redirectHost: 'claude.ai', allowlisted: true, grantedAt: ago(60 * 24 * 7), lastUsedAt: ago(40), active: false, toolMode: null, upstreamIds: null, toolKinds: null, allowedTools: null },
  { clientId: 'zed', name: 'Zed', scopes: ['mcp:tools'], redirectHost: 'zed', allowlisted: true, grantedAt: ago(60 * 24 * 3), lastUsedAt: ago(70), active: false, toolMode: null, upstreamIds: ['up_1', 'up_2', 'up_3'], toolKinds: null, allowedTools: null },
  { clientId: 'agent-x', name: 'agent.example.org', scopes: ['mcp:tools'], redirectHost: 'agent.example.org', allowlisted: false, grantedAt: ago(60 * 24), lastUsedAt: ago(2), active: true, toolMode: null, upstreamIds: null, toolKinds: null, allowedTools: null },
  { clientId: 'old', name: 'Alter Client', scopes: ['mcp:tools'], redirectHost: 'localhost', allowlisted: false, grantedAt: ago(60 * 24 * 40), lastUsedAt: null, active: false, toolMode: null, upstreamIds: null, toolKinds: null, allowedTools: null },
]

export const seedAllowlist = (): AllowlistEntry[] => [
  ['Claude Code', 'Claude Code*', ['http://localhost:*/callback', 'http://127.0.0.1:*/callback']],
  ['Claude (Web)', 'Claude', ['https://claude.ai/api/mcp/auth_callback']],
  ['Cursor', 'Cursor*', ['cursor://anysphere.cursor-retrieval/*']],
  ['VS Code', 'Visual Studio Code*', ['vscode://*', 'http://127.0.0.1:*/']],
  ['Zed', 'Zed*', ['zed://*']],
  ['Windsurf', 'Windsurf*', ['windsurf://*']],
  ['MCP Inspector', 'MCP Inspector*', ['http://localhost:6274/*']],
].map(([label, namePattern, redirectPatterns], i) => ({ id: `al_${i + 1}`, label: label as string, namePattern: namePattern as string, redirectPatterns: redirectPatterns as string[], builtin: true, createdAt: ago(60 * 24 * 40) }))

export const seedOAuthClients = (): OAuthClientAdmin[] => [
  { id: 'cl_1', name: 'Claude Code', redirectUris: ['http://localhost:33418/callback'], createdAt: ago(60 * 24 * 14), lastUsedAt: ago(1), userCount: 2, allowlisted: true, registeredVia: 'dcr', disabled: false, expiresAt: null },
  { id: 'cl_2', name: 'Cursor', redirectUris: ['cursor://anysphere.cursor-retrieval/oauth/callback'], createdAt: ago(60 * 24 * 9), lastUsedAt: ago(3), userCount: 1, allowlisted: true, registeredVia: 'dcr', disabled: false, expiresAt: null },
  { id: 'cl_3', name: 'agent.example.org', redirectUris: ['https://agent.example.org/cb'], createdAt: ago(60 * 24), lastUsedAt: ago(2), userCount: 1, allowlisted: false, registeredVia: 'dcr', disabled: false, expiresAt: null },
  { id: 'cl_4', name: 'Unbenutzt', redirectUris: ['http://localhost:9999/cb'], createdAt: ago(60 * 24 * 6), lastUsedAt: null, userCount: 0, allowlisted: false, registeredVia: 'dcr', disabled: false, expiresAt: ahead(60 * 24 * 24) },
]

export const seedAudit = (): AuditItem[] => {
  const mk = (i: number, min: number, action: string, cat: AuditItem['category'], result: AuditItem['result'], target: string | null, client: string | null, scope: 'user' | 'instance' = 'user'): AuditItem => ({
    id: 1000 - i, ts: ago(min), actorKind: scope === 'instance' ? 'admin' : 'user', actorIsSelf: true, clientId: null, clientName: client, action, category: cat, scope, targetType: target ? 'upstream' : 'settings', targetId: null, targetLabel: target, result,
  })
  return [
    mk(0, 3, 'upstream.created', 'management', 'success', 'sentry', 'Claude Code'),
    mk(1, 12, 'upstream.status_changed', 'status', 'status_change', 'postgres-prod', null),
    mk(2, 25, 'upstream.secret_replaced', 'management', 'success', 'github', null),
    mk(3, 60, 'upstream.stdio_requested', 'management', 'pending', 'duckdb', 'Claude Code'),
    mk(4, 120, 'tool.denied', 'denied', 'denied', 'github', 'Cursor'),
    mk(5, 200, 'user.banned', 'management', 'success', 'jonas', null, 'instance'),
    mk(6, 400, 'settings.changed', 'management', 'success', null, null, 'instance'),
    mk(7, 900, 'upstream.deleted', 'management', 'success', 'altes-tool', null),
  ]
}
