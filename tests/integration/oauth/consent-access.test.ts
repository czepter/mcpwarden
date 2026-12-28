// Tool mode and upstream restriction of OAuth connections: consent route, effect on /mcp (direct and meta mode), PATCH and cleanup.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ConnectionList, ConsentInfo, UpstreamToolList, UpstreamToolNames } from '#shared/api-types'
import { startFakeHttp, type FakeHttp } from '../../fixtures/fake-upstream/http'
import { authorizeAndConsent, authorizeUrl, exchangeCode, getRaw, pkce, registerClient } from '../../helpers/oauth-client'
import { api, createInstance, createUser, signUpFirstAdmin, startServer, type ApiClient, type TestInstance, type TestServer } from '../harness'

let inst: TestInstance
let srv: TestServer
let admin: ApiClient
let other: ApiClient
let fake: FakeHttp
let one: string
let two: string
let foreign: string

async function addUpstream(c: ApiClient, slug: string) {
  const r = await c.request('/api/upstreams', { body: { name: slug.toUpperCase(), slug, type: 'http', url: fake.url, authType: 'none' } })
  expect(r.status, r.text).toBeLessThan(300)
  return (r.json as { id: string }).id
}

beforeAll(async () => {
  fake = await startFakeHttp()
  inst = await createInstance()
  srv = await startServer(inst)
  admin = await signUpFirstAdmin(srv)
  expect((await admin.request('/api/admin/settings', { method: 'PUT', body: { 'ssrf.allow': ['127.0.0.0/8'] } })).status).toBe(200)
  await createUser(admin, { name: 'B', email: 'b@example.com', password: 'password-b-12345' })
  other = api(srv.url)
  expect((await other.request('/api/auth/sign-in/email', { body: { email: 'b@example.com', password: 'password-b-12345' } })).status).toBe(200)
  one = await addUpstream(admin, 'one')
  two = await addUpstream(admin, 'two')
  foreign = await addUpstream(other, 'theirs')
})
afterAll(async () => {
  await srv.stop()
  await inst.cleanup()
  await fake.close()
})

/** Authorize up to the consent page: the signed query the page works with. */
async function consentQuery(clientId: string, challenge: string) {
  const a = await getRaw(admin, authorizeUrl(srv.url, { clientId, challenge, resource: `${srv.url}/mcp` }) + '&prompt=consent')
  const loc = new URL(a.location!, srv.url)
  expect(loc.pathname).toBe('/consent')
  return loc.search.slice(1)
}
const newClient = async () => (await registerClient(srv.url)).json.client_id as string
const store = (body: Record<string, unknown>, c = admin) => c.request('/api/oauth/consent-device', { body })
const info = async (q: string) => (await admin.request(`/api/oauth/consent-info?${q}`)).json as ConsentInfo

/** What the consent page does on "allow": save the choices, then accept, then exchange the code. */
async function connect(clientId: string, choices: Record<string, unknown>) {
  const { verifier, challenge } = pkce()
  const q = await consentQuery(clientId, challenge)
  const s = await store({ oauth_query: q, ...choices })
  expect(s.status, s.text).toBe(204)
  const c = await admin.request('/api/auth/oauth2/consent', { body: { accept: true, oauth_query: q } })
  const code = new URL(c.json.url, srv.url).searchParams.get('code')!
  const tok = await exchangeCode(srv.url, { clientId, code, verifier, resource: `${srv.url}/mcp` })
  expect(tok.status, tok.text).toBe(200)
  return tok.json.access_token as string
}

async function mcp<T>(token: string, fn: (c: Client) => Promise<T>) {
  const c = new Client({ name: 't', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
  try { return await fn(c) } finally { await c.close() }
}
const names = (token: string) => mcp(token, async c => (await c.listTools()).tools.map(t => t.name))
const call = (token: string, name: string, args: Record<string, unknown> = { text: 'x' }) =>
  mcp(token, c => c.callTool({ name, arguments: args })).then(r => (r.isError ? 'error' : 'ok'), () => 'error')
// 'dummy' is the test-only tool source next to the gateway (MCPW_DUMMY_UPSTREAM), not an upstream of the user.
const slugsIn = (list: string[]) => [...new Set(list.filter(n => n.includes('__')).map(n => n.split('__')[0]!))].filter(s => s !== 'dummy').sort()
const connection = async (clientId: string) => ((await admin.request('/api/me/connections')).json as ConnectionList).items.find(c => c.clientId === clientId)
const patch = (clientId: string, body: unknown, c = admin) => c.request(`/api/me/connections/${clientId}`, { method: 'PATCH', body })

describe('consent route', () => {
  it('requires a session and a valid signature', async () => {
    const q = await consentQuery(await newClient(), pkce().challenge)
    for (const oauth_query of [undefined, '', q.replace('client_id=', 'client_id=x')]) {
      const r = await store({ oauth_query, upstreamIds: [one] })
      expect(r.status).toBe(400)
      expect(r.json.data.code).toBe('invalid_consent_query')
    }
    expect((await store({ oauth_query: q, upstreamIds: [one] }, api(srv.url))).status).toBe(401)
  })
  it('rejects foreign, unknown and empty upstream lists and saves nothing then', async () => {
    const clientId = await newClient()
    const q = await consentQuery(clientId, pkce().challenge)
    for (const upstreamIds of [[foreign], [one, foreign], [], ['nope'], 'all', ['00000000-0000-0000-0000-000000000000']]) {
      const r = await store({ oauth_query: q, deviceName: 'Box', toolMode: 'meta', upstreamIds })
      expect(r.status, JSON.stringify(upstreamIds)).toBe(400)
      expect(r.json.data.code).toBe('invalid_upstreams')
    }
    expect((await store({ oauth_query: q, toolMode: 'all' })).status).toBe(422)
    expect(await info(q)).toMatchObject({ toolMode: null, upstreamIds: null })
  })
  it('consent-info offers only own upstreams, sorted, with the account default', async () => {
    const j = await info(await consentQuery(await newClient(), pkce().challenge))
    expect(j.upstreams.map(u => [u.id, u.slug, u.enabled])).toEqual([[one, 'one', true], [two, 'two', true]])
    expect(j).toMatchObject({ defaultToolMode: 'direct', toolMode: null, upstreamIds: null })
  })
  it('a body with only deviceName keeps the settings', async () => {
    const clientId = await newClient()
    const q = await consentQuery(clientId, pkce().challenge)
    expect((await store({ oauth_query: q, toolMode: 'meta', upstreamIds: [two] })).status).toBe(204)
    expect((await store({ oauth_query: q, deviceName: 'Box' })).status).toBe(204)
    expect(await info(q)).toMatchObject({ toolMode: 'meta', upstreamIds: [two] })
    expect((await store({ oauth_query: q, toolMode: null, upstreamIds: null })).status).toBe(204)
    expect(await info(q)).toMatchObject({ toolMode: null, upstreamIds: null })
  })
})

describe('restriction of an OAuth connection', () => {
  it('is enforced on tools/list and tools/call in direct and meta mode, editable and removed on revoke', async () => {
    const clientId = await newClient()
    const token = await connect(clientId, { deviceName: 'Box', toolMode: null, upstreamIds: [one] })

    expect(slugsIn(await names(token))).toEqual(['one'])
    expect(await call(token, 'one__echo')).toBe('ok')
    expect(await call(token, 'two__echo')).toBe('error')
    expect(await connection(clientId)).toMatchObject({ upstreamIds: [one], toolMode: null, deviceName: 'Box' })

    expect((await patch(clientId, { toolMode: 'meta' })).status).toBe(204)
    const meta = await names(token)
    expect(meta).toContain('one_list_tools')
    expect(meta).not.toContain('two_list_tools')
    expect(await call(token, 'invoke_tool', { name: 'one__echo', arguments: { text: 'x' } })).toBe('ok')
    expect(await call(token, 'invoke_tool', { name: 'two__echo', arguments: { text: 'x' } })).toBe('error')
    expect(await call(token, 'two__echo')).toBe('error')
    expect(await call(token, 'two_list_tools', {})).toBe('error')

    // PATCH: validation, ownership, untouched fields
    for (const upstreamIds of [[], [foreign]]) expect((await patch(clientId, { upstreamIds })).status).toBe(400)
    expect((await patch(clientId, { upstreamIds: [two] }, other)).status).toBe(404)
    expect((await patch(clientId, { upstreamIds: [two], toolMode: null })).status).toBe(204)
    expect(await connection(clientId)).toMatchObject({ upstreamIds: [two], toolMode: null, deviceName: 'Box' })
    expect(slugsIn(await names(token))).toEqual(['two']) // the running token follows at once
    expect((await patch(clientId, { deviceName: 'Kiste' })).status).toBe(204)
    expect((await connection(clientId))!.upstreamIds).toEqual([two])
    expect((await patch(clientId, { upstreamIds: null })).status).toBe(204)
    expect(slugsIn(await names(token))).toEqual(['one', 'two'])

    // revoke removes the restriction; a reconnect starts unrestricted
    expect((await patch(clientId, { upstreamIds: [one] })).status).toBe(204)
    expect((await admin.request(`/api/me/connections/${clientId}`, { method: 'DELETE' })).status).toBe(204)
    expect(await call(token, 'one__echo')).toBe('error')
    const again = await authorizeAndConsent(admin, srv.url, { clientId, challenge: pkce().challenge, resource: `${srv.url}/mcp` })
    expect(again.step).toBe('done')
    expect((await connection(clientId))!.upstreamIds).toBeNull()
  })
  it('deleting every selected upstream leaves no access, never all', async () => {
    const gone = await addUpstream(admin, 'gone')
    const clientId = await newClient()
    const token = await connect(clientId, { upstreamIds: [gone] })
    expect(slugsIn(await names(token))).toEqual(['gone'])
    expect((await admin.request(`/api/upstreams/${gone}`, { method: 'DELETE' })).status).toBeLessThan(300)
    expect(slugsIn(await names(token))).toEqual([])
    expect(await call(token, 'one__echo')).toBe('error')
    expect((await connection(clientId))!.upstreamIds).toEqual([gone])
    // a later upstream is not included either
    const later = await addUpstream(admin, 'later')
    expect(slugsIn(await names(token))).toEqual([])
    expect((await admin.request(`/api/upstreams/${later}`, { method: 'DELETE' })).status).toBeLessThan(300)
  })
})

describe('tool-kind restriction of an OAuth connection', () => {
  let slugOne: string
  beforeAll(async () => {
    fake.state.extraTools = [{ name: 'flip', annotations: { readOnlyHint: true } }, { name: 'wipe', annotations: { destructiveHint: true } }]
    slugOne = 'kinds'
    const id = await addUpstream(admin, slugOne)
    expect((await admin.request(`/api/upstreams/${id}/test`, { method: 'POST', body: {} })).status).toBe(200)
  })
  const own = (list: string[]) => list.filter(n => n.startsWith('kinds__')).sort()
  const upstreamIdOf = async () => ((await admin.request('/api/upstreams')).json as { items: Array<{ id: string, slug: string }> }).items.find(u => u.slug === slugOne)!.id

  it('rejects invalid values with 422 and saves nothing', async () => {
    const clientId = await newClient()
    const q = await consentQuery(clientId, pkce().challenge)
    for (const toolKinds of [[], ['admin'], 'read', [1]]) {
      const r = await store({ oauth_query: q, upstreamIds: [one], toolKinds })
      expect(r.status, JSON.stringify(toolKinds)).toBe(422)
      expect(r.json.data).toMatchObject({ code: 'validation', field: 'toolKinds' })
    }
    expect(await info(q)).toMatchObject({ toolKinds: null, upstreamIds: null })
  })

  it('is enforced on /mcp in direct and meta mode, keeps the other dimension and is removed on revoke', async () => {
    const id = await upstreamIdOf()
    const clientId = await newClient()
    const token = await connect(clientId, { toolKinds: ['read'], upstreamIds: [id] })
    expect(own(await names(token))).toEqual(['kinds__echo', 'kinds__flip'])
    expect(await call(token, 'kinds__echo')).toBe('ok')
    expect(await call(token, 'kinds__wipe', {})).toBe('error')
    expect(await call(token, 'kinds__add', { a: 1, b: 2 })).toBe('error')
    expect(fake.state.calls.wipe ?? 0).toBe(0)
    expect(await connection(clientId)).toMatchObject({ toolKinds: ['read'], upstreamIds: [id] })

    const listed = (await admin.request(`/api/upstreams/${id}/tools`)).json as UpstreamToolList
    expect(Object.fromEntries(listed.items.map(t => [t.name, t.kind]))).toMatchObject({ echo: 'read', wipe: 'delete', add: 'unknown' })
    const named = (await admin.request('/api/me/tool-names')).json as UpstreamToolNames
    expect(named.items.find(i => i.upstreamId === id)!.tools).toContainEqual({ name: 'wipe', kind: 'delete' })

    expect((await patch(clientId, { toolMode: 'meta' })).status).toBe(204)
    expect(await call(token, 'describe_tool', { name: 'kinds__wipe' })).toBe('error')
    expect(await call(token, 'describe_tool', { name: 'kinds__echo' })).toBe('ok')
    expect(await call(token, 'invoke_tool', { name: 'kinds__wipe', arguments: {} })).toBe('error')
    expect(await call(token, 'invoke_tool', { name: 'kinds__echo', arguments: { text: 'x' } })).toBe('ok')
    const found = await mcp(token, c => c.callTool({ name: 'find_tools', arguments: { query: 'wipe flip', connection: slugOne } }))
    expect((found.structuredContent as { candidates: Array<{ name: string }> }).candidates.map(c => c.name)).toEqual(['kinds__flip'])
    const conns = await mcp(token, c => c.callTool({ name: 'list_connections', arguments: {} }))
    expect((conns.structuredContent as { connections: Array<{ slug: string, tools: number }> }).connections).toEqual([expect.objectContaining({ slug: slugOne, tools: 2 })])
    expect(fake.state.calls.wipe ?? 0).toBe(0)
    expect((await patch(clientId, { toolMode: null })).status).toBe(204)

    // one dimension never resets the other
    expect((await patch(clientId, { upstreamIds: null })).status).toBe(204)
    expect(await connection(clientId)).toMatchObject({ toolKinds: ['read'], upstreamIds: null })
    expect((await patch(clientId, { upstreamIds: [id] })).status).toBe(204)
    expect((await patch(clientId, { toolKinds: null })).status).toBe(204)
    expect(await connection(clientId)).toMatchObject({ toolKinds: null, upstreamIds: [id] })
    expect(own(await names(token))).toContain('kinds__wipe')
    expect((await patch(clientId, { toolKinds: ['delete', 'read'] })).status).toBe(204)
    expect((await patch(clientId, { toolKinds: ['admin'] })).status).toBe(422)
    expect((await connection(clientId))!.toolKinds).toEqual(['read', 'delete'])

    // a kind that changes from read to delete is refused after the next sync
    expect((await patch(clientId, { toolKinds: ['read'] })).status).toBe(204)
    expect(await call(token, 'kinds__flip', {})).toBe('ok')
    fake.state.extraTools[0]!.annotations = { destructiveHint: true }
    expect((await admin.request(`/api/upstreams/${id}/test`, { method: 'POST', body: {} })).status).toBe(200)
    const before = fake.state.calls.flip
    expect(await call(token, 'kinds__flip', {})).toBe('error')
    expect(fake.state.calls.flip).toBe(before)

    expect((await admin.request(`/api/me/connections/${clientId}`, { method: 'DELETE' })).status).toBe(204)
    const again = await authorizeAndConsent(admin, srv.url, { clientId, challenge: pkce().challenge, resource: `${srv.url}/mcp` })
    expect(again.step).toBe('done')
    expect(await connection(clientId)).toMatchObject({ toolKinds: null, upstreamIds: null })
  })
})

describe('per-tool allowlist of an OAuth connection', () => {
  it('validates ownership and shape and saves nothing on error', async () => {
    const clientId = await newClient()
    const q = await consentQuery(clientId, pkce().challenge)
    for (const allowedTools of [{ [foreign]: ['echo'] }, { nope: ['echo'] }, { '00000000-0000-0000-0000-000000000000': ['echo'] }]) {
      const r = await store({ oauth_query: q, allowedTools })
      expect(r.status, JSON.stringify(allowedTools)).toBe(400)
      expect(r.json.data).toMatchObject({ code: 'invalid_upstreams', field: 'allowedTools' })
    }
    for (const allowedTools of [['echo'], 'echo', { [one]: 'echo' }, { [one]: [''] }, { [one]: [1] }, { [one]: ['a\nb'] }]) {
      const r = await store({ oauth_query: q, allowedTools })
      expect(r.status, JSON.stringify(allowedTools)).toBe(422)
      expect(r.json.data).toMatchObject({ code: 'validation', field: 'allowedTools' })
    }
    expect(await info(q)).toMatchObject({ allowedTools: null })
  })

  it('enforces allowedTools on /mcp (direct and meta), edits independently via PATCH and clears on revoke', async () => {
    const clientId = await newClient()
    const token = await connect(clientId, { upstreamIds: null, allowedTools: { [one]: ['echo'] } })

    const direct = await names(token)
    expect(direct.filter(n => n.startsWith('one__'))).toEqual(['one__echo'])
    expect(direct.filter(n => n.startsWith('two__'))).toContain('two__add')
    expect(await call(token, 'one__echo')).toBe('ok')
    expect(await call(token, 'one__add', { a: 1, b: 2 })).toBe('error')
    expect(await call(token, 'two__add', { a: 1, b: 2 })).toBe('ok')
    expect(await connection(clientId)).toMatchObject({ upstreamIds: null, toolKinds: null, allowedTools: { [one]: ['echo'] } })

    // meta mode: counts, list_tools, describe_tool, invoke_tool
    expect((await patch(clientId, { toolMode: 'meta' })).status).toBe(204)
    const conns = await mcp(token, c => c.callTool({ name: 'list_connections', arguments: {} }))
    expect((conns.structuredContent as { connections: Array<{ slug: string, tools: number }> }).connections.find(c => c.slug === 'one')?.tools).toBe(1)
    expect(await call(token, 'describe_tool', { name: 'one__add' })).toBe('error')
    expect(await call(token, 'describe_tool', { name: 'one__echo' })).toBe('ok')
    expect(await call(token, 'invoke_tool', { name: 'one__add', arguments: { a: 1, b: 2 } })).toBe('error')
    expect(await call(token, 'invoke_tool', { name: 'one__echo', arguments: { text: 'x' } })).toBe('ok')

    // PATCH validation & independence of dimensions
    expect((await patch(clientId, { allowedTools: { [foreign]: ['echo'] } })).status).toBe(400)
    expect((await patch(clientId, { allowedTools: { [one]: [''] } })).status).toBe(422)
    expect((await patch(clientId, { toolMode: null, allowedTools: { [one]: ['add', 'echo', 'add'] } })).status).toBe(204)
    expect((await connection(clientId))!.allowedTools).toEqual({ [one]: ['add', 'echo'] })
    expect(await call(token, 'one__add', { a: 1, b: 2 })).toBe('ok')

    // patching deviceName or toolKinds leaves allowedTools intact
    expect((await patch(clientId, { deviceName: 'Laptop' })).status).toBe(204)
    expect((await connection(clientId))!.allowedTools).toEqual({ [one]: ['add', 'echo'] })

    // empty list blocks all tools of that upstream while leaving other upstreams untouched
    expect((await patch(clientId, { allowedTools: { [one]: [] } })).status).toBe(204)
    expect((await names(token)).filter(n => n.startsWith('one__'))).toEqual([])
    expect(await call(token, 'one__echo')).toBe('error')
    expect(await call(token, 'two__echo')).toBe('ok')

    // empty object or null clears the restriction
    expect((await patch(clientId, { allowedTools: {} })).status).toBe(204)
    expect((await connection(clientId))!.allowedTools).toBeNull()
    expect((await names(token)).filter(n => n.startsWith('one__'))).toContain('one__echo')

    // revoke clears allowedTools
    expect((await patch(clientId, { allowedTools: { [one]: ['echo'] } })).status).toBe(204)
    expect((await admin.request(`/api/me/connections/${clientId}`, { method: 'DELETE' })).status).toBe(204)
    const again = await authorizeAndConsent(admin, srv.url, { clientId, challenge: pkce().challenge, resource: `${srv.url}/mcp` })
    expect(again.step).toBe('done')
    expect((await connection(clientId))!.allowedTools).toBeNull()
  })
})
