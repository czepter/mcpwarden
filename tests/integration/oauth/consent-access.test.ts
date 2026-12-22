// Tool mode and upstream restriction of OAuth connections: consent route, effect on /mcp (direct and meta mode), PATCH and cleanup.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ConnectionList, ConsentInfo } from '#shared/api-types'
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
