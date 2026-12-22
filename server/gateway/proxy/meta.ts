/**
 * Meta-tool mode (effective mode 'meta': the override of the connection in `client_tool_mode`, otherwise the account default
 * `user_preference.tool_mode`): instead of the whole catalog the client sees only
 * `find_tools`, `describe_tool`, `invoke_tool` and `list_connections`, one `<slug>_list_tools` per ready upstream (plus the
 * always visible built-in tools such as `get_stats`). Slugs contain no `_`, so these single-underscore names can never collide
 * with a namespaced `<slug>__<tool>` or with a fixed built-in.
 * This is a thin layer in front of the real tool source: `invoke_tool` calls `inner.callTool`, so the checks that matter
 * (tool exists, belongs to the caller, enabled, upstream ready, token restriction, limits, breaker) run on EVERY call exactly
 * as for a direct call. A name taken from `find_tools` grants nothing; a guessed or invented name is rejected the same way.
 */
import type { CallToolResult } from '@modelcontextprotocol/server'
import type { ToolMode } from '#shared/api-types'
import type { AuthContext, ToolDef, ToolSource } from '../ports'
import { ToolNotFoundError } from '../ports'
import type { StatsBuffer, CallStatRow } from '../stats/buffer'
import { errorResult } from './errors'
import { ListRateLimitedError } from './handlers'
import { DEFAULT_LIMIT, MAX_LIMIT, rankTools } from './search'
import { namespaced, SLUG_RE } from '../upstream/slug'
import type { HealthStatus, SetupState } from '../upstream/status'

export const FIND_TOOLS = 'find_tools'
export const DESCRIBE_TOOL = 'describe_tool'
export const INVOKE_TOOL = 'invoke_tool'
export const LIST_CONNECTIONS = 'list_connections'
export const META_TOOL_NAMES: readonly string[] = [FIND_TOOLS, DESCRIBE_TOOL, INVOKE_TOOL, LIST_CONNECTIONS]
export const DEFAULT_PAGE = 100
export const MAX_PAGE = 500
const MAX_NAME = 60

const LIST_SUFFIX = '_list_tools'
export const listToolName = (slug: string) => `${slug}${LIST_SUFFIX}`
/** The slug if `name` has the shape of a per-connection list tool (whether that connection exists is a separate check). */
const listToolSlug = (name: string) => {
  const slug = name.endsWith(LIST_SUFFIX) ? name.slice(0, -LIST_SUFFIX.length) : ''
  return SLUG_RE.test(slug) ? slug : null
}
/** Fixed and per-connection meta names: never a valid target of describe_tool / invoke_tool. */
export const isMetaName = (name: string) => META_TOOL_NAMES.includes(name) || listToolSlug(name) !== null

/** One enabled upstream as this connection may see it; `tools` = enabled tools known so far, `null` = never listed yet. */
export type MetaConnection = { id: string, slug: string, name: string, status: HealthStatus, setup: SetupState, tools: number | null }

// eslint-disable-next-line no-control-regex
const UNSAFE_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+/g
const short = (s: string | undefined, n = 240) => {
  const t = (s ?? '').replace(UNSAFE_RE, ' ')
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}
/** Upstream names are foreign text: no control or bidi characters, bounded length. */
const label = (c: Pick<MetaConnection, 'slug' | 'name'>) => short(c.name, MAX_NAME).trim() || c.slug

export const listToolDef = (c: Pick<MetaConnection, 'slug' | 'name' | 'tools'>): ToolDef => ({
  name: listToolName(c.slug),
  description: `List the tools of upstream ${JSON.stringify(label(c))}${c.tools === null ? '' : ` (${c.tools} tools)`}. Call describe_tool for the full input schema, then invoke_tool.`,
  inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Keep only tools whose name or description contains all these words' }, offset: { type: 'integer', minimum: 0, description: 'Skip this many tools, default 0' }, limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE, description: `Maximum number of tools, default ${DEFAULT_PAGE}` } } },
})

export const META_DEFS: ToolDef[] = [
  {
    name: FIND_TOOLS,
    description: 'Search the tools available to you by intent or keywords (for example "search issues about login"). Returns ranked candidates with name and short description. Call describe_tool for the full input schema, then invoke_tool.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'What you want to do, in a few words' }, connection: { type: 'string', description: 'Search only this connection (slug from list_connections)' }, limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `Maximum number of candidates, default ${DEFAULT_LIMIT}` } }, required: ['query'] },
  },
  {
    name: DESCRIBE_TOOL,
    description: 'Return the full definition (description and input schema) of one tool found with find_tools.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Tool name as returned by find_tools, e.g. linear__list_issues' } }, required: ['name'] },
  },
  {
    name: INVOKE_TOOL,
    description: 'Call a tool by name with arguments that match its input schema. The tool must be available to you; unknown or disabled tools are rejected.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Tool name' }, arguments: { type: 'object', description: 'Arguments for the tool' } }, required: ['name'] },
  },
  {
    name: LIST_CONNECTIONS,
    description: 'List the connections (upstream servers) behind this gateway with their state, number of tools and the name of the tool that lists their tools.',
    inputSchema: { type: 'object', properties: {} },
  },
]

/** Rough context cost of the meta surface, same estimate as the dashboard uses for the full list (bytes / 4). */
export const metaContextTokens = (extra: ToolDef[] = []) => Math.round(JSON.stringify([...META_DEFS, ...extra]).length / 4)

export type MetaDeps = {
  inner: ToolSource
  /** Effective mode of the calling connection. */
  getMode: (ctx: AuthContext) => Promise<ToolMode>
  /** Tools that stay directly visible in meta mode (built-in management/statistics tools). */
  alwaysVisible?: () => ToolDef[]
  /** The caller's enabled upstreams, narrowed by the token restriction. No upstream is contacted for it. */
  connections: (ctx: AuthContext) => Promise<MetaConnection[]>
  stats?: StatsBuffer
}

const text = (v: unknown, max: number) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined)
const json = (body: Record<string, unknown>): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body })

export class MetaToolSource implements ToolSource {
  constructor(private d: MetaDeps) {}

  /** Routing steps are measurement rows of kind `list` (they never count as upstream calls in the statistics). */
  private record(ctx: AuthContext, tool: string | null, status: CallStatRow['status'], t0: number, resBytes: number, reqBytes = 0) {
    this.d.stats?.push({
      ts: new Date(), userId: ctx.userId, clientId: ctx.clientId, tokenId: ctx.tokenId, upstreamId: null, upstreamSlug: 'mcpwarden', tool, kind: 'list', status,
      totalMs: Math.round(performance.now() - t0), upstreamMs: null, overheadMs: null, retries: 0, reqBytes, resBytes, cacheHit: false,
    })
  }

  async listTools(ctx: AuthContext): Promise<ToolDef[]> {
    if (await this.d.getMode(ctx) !== 'meta') return this.d.inner.listTools(ctx)
    const t0 = performance.now()
    const own = (await this.connections(ctx)).filter(c => c.setup === 'ready').map(listToolDef)
    const out = [...META_DEFS, ...own, ...(this.d.alwaysVisible?.() ?? [])]
    this.record(ctx, null, 'ok', t0, JSON.stringify(out).length)
    return out
  }

  private async connections(ctx: AuthContext) {
    return (await this.d.connections(ctx)).sort((a, b) => a.slug.localeCompare(b.slug))
  }

  /** The inner catalog narrowed to one connection: asking with a token restricted to it contacts only that upstream. */
  private async toolsOf(ctx: AuthContext, c: MetaConnection) {
    const prefix = namespaced(c.slug, '')
    return (await this.d.inner.listTools({ ...ctx, upstreamIds: [c.id] })).filter(t => t.name.startsWith(prefix))
  }

  async callTool(ctx: AuthContext, name: string, args: Record<string, unknown>, opts: { signal: AbortSignal }): Promise<CallToolResult> {
    // In direct mode the meta tools do not exist: the inner source rejects the name like any unknown tool.
    if (!isMetaName(name) || await this.d.getMode(ctx) !== 'meta') return this.d.inner.callTool(ctx, name, args, opts)
    const slug = listToolSlug(name)
    const own = slug ? (await this.connections(ctx)).find(c => c.slug === slug && c.setup === 'ready') : undefined
    // A list tool of a foreign, disabled, restricted or not yet ready connection does not exist.
    if (slug && !own) return this.d.inner.callTool(ctx, name, args, opts)
    const t0 = performance.now()
    const reqBytes = JSON.stringify(args ?? {}).length
    const done = (res: CallToolResult, status: CallStatRow['status'] = res.isError ? 'tool_error' : 'ok') => {
      this.record(ctx, name, status, t0, JSON.stringify(res).length, reqBytes)
      return res
    }
    try {
      return await this.meta(ctx, name, args, opts, own, t0, reqBytes, done)
    } catch (e) {
      // Searching and browsing draw on the user's list budget: a tool error the model can act on, not a JSON-RPC error.
      if (!(e instanceof ListRateLimitedError)) throw e
      return done(errorResult('rate_limited', e.message, { retry_after: e.retryAfterSec }), 'rate_limited')
    }
  }

  private async meta(ctx: AuthContext, name: string, args: Record<string, unknown>, opts: { signal: AbortSignal }, own: MetaConnection | undefined, t0: number, reqBytes: number, done: (res: CallToolResult, status?: CallStatRow['status']) => CallToolResult): Promise<CallToolResult> {
    if (name === LIST_CONNECTIONS) {
      const connections = (await this.connections(ctx)).map(c => ({ slug: c.slug, name: label(c), status: c.status, setup: c.setup, tools: c.tools, listTool: c.setup === 'ready' ? listToolName(c.slug) : null }))
      return done(json({ connections, total: connections.length }))
    }
    if (own) {
      // A plain all-words filter, not the BM25 ranking: it keeps every match in a stable order, so paging stays complete
      // (ranking with a small top-N is what find_tools with `connection` does).
      // Numbers are coerced like find_tools does, and an empty query is no filter: small models send both.
      const query = args.query === undefined || args.query === '' ? '' : text(args.query, 512)
      const offset = args.offset === undefined ? 0 : Number(args.offset)
      const limit = args.limit === undefined ? DEFAULT_PAGE : Number(args.limit)
      if (query === undefined || !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
        return done(errorResult('invalid_arguments', `Ungültige Argumente: query (Text, höchstens 512 Zeichen), offset (ab 0), limit (1 bis ${MAX_PAGE})`))
      }
      const words = query.toLowerCase().split(/\s+/).filter(Boolean)
      const prefix = namespaced(own.slug, '')
      const all = (await this.toolsOf(ctx, own))
        .filter((t) => { const hay = `${t.name.slice(prefix.length)} ${t.description ?? ''}`.toLowerCase(); return words.every(w => hay.includes(w)) })
        .sort((a, b) => a.name.localeCompare(b.name))
      const tools = all.slice(offset, offset + limit).map(t => ({ name: t.name, description: short(t.description) }))
      return done(json({ connection: own.slug, total: all.length, offset, tools }))
    }
    if (name === FIND_TOOLS) {
      const query = text(args.query, 512)
      const limit = args.limit === undefined ? DEFAULT_LIMIT : Number(args.limit)
      if (!query || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) return done(errorResult('invalid_arguments', `Ungültige Argumente: query (Text, höchstens 512 Zeichen), limit (1 bis ${MAX_LIMIT})`))
      const only = args.connection === undefined ? null : text(args.connection, 32)
      if (only !== null && (!only || !SLUG_RE.test(only))) return done(errorResult('invalid_arguments', 'Ungültige Argumente: connection (Slug)'))
      // An unknown or invisible connection simply yields no candidates.
      const one = only === null ? undefined : (await this.connections(ctx)).find(c => c.slug === only)
      const pool = only === null ? await this.d.inner.listTools(ctx) : one ? await this.toolsOf(ctx, one) : []
      const ranked = rankTools(query, pool, limit)
      const candidates = ranked.map(r => ({ name: r.tool.name, description: short(r.tool.description), score: Math.round(r.score * 100) / 100 }))
      return done(json({ candidates, total: candidates.length }))
    }
    const target = text(args.name, 256)
    if (!target) return done(errorResult('invalid_arguments', 'Ungültige Argumente: name (Text)'))
    if (name === DESCRIBE_TOOL) {
      // Looked up in the caller's own, already filtered catalog: foreign, disabled or restricted tools simply do not appear.
      const def = (await this.d.inner.listTools(ctx)).find(t => t.name === target && !isMetaName(t.name))
      if (!def) return done(errorResult('not_found', `Tool nicht gefunden: ${target}`), 'denied')
      return done({ content: [{ type: 'text', text: JSON.stringify(def) }], structuredContent: def as unknown as Record<string, unknown> })
    }
    // invoke_tool: no shortcut. The inner source repeats owner, enabled flag, token restriction, readiness, limits and breaker.
    const rawArgs = args.arguments ?? {}
    if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) return done(errorResult('invalid_arguments', 'Ungültige Argumente: arguments muss ein Objekt sein'))
    if (isMetaName(target)) { this.record(ctx, name, 'denied', t0, 0, reqBytes); throw new ToolNotFoundError(target) }
    try {
      const res = await this.d.inner.callTool(ctx, target, rawArgs as Record<string, unknown>, opts)
      this.record(ctx, name, res.isError ? 'tool_error' : 'ok', t0, 0, reqBytes)
      return res
    } catch (e) {
      this.record(ctx, name, 'denied', t0, 0, reqBytes)
      throw e
    }
  }
}
