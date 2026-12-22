// Per-connection tool mode against the built artifact: PATCH of connections and tokens, effect on /mcp and cleanup.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ConnectionList, Dashboard, PatCreated, PatList } from '#shared/api-types'
import { authorizeAndConsent, fullFlow, pkce } from '../helpers/oauth-client'
import { api, createInstance, createUser, signUpFirstAdmin, startServer, type ApiClient, type TestInstance, type TestServer } from './harness'

let inst: TestInstance
let srv: TestServer
let admin: ApiClient
let other: ApiClient

beforeAll(async () => {
  inst = await createInstance()
  srv = await startServer(inst)
  admin = await signUpFirstAdmin(srv)
  await createUser(admin, { name: 'B', email: 'b@example.com', password: 'password-b-12345' })
  other = api(srv.url)
  expect((await other.request('/api/auth/sign-in/email', { body: { email: 'b@example.com', password: 'password-b-12345' } })).status).toBe(200)
})
afterAll(async () => {
  await srv.stop()
  await inst.cleanup()
})

async function toolNames(token: string) {
  const c = new Client({ name: 't', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
  const names = (await c.listTools()).tools.map(t => t.name)
  await c.close()
  return names
}
const patch = (c: ApiClient, path: string, body: unknown) => c.request(path, { method: 'PATCH', body })
const setDefault = (toolMode: string) => patch(admin, '/api/me/settings', { toolMode })

describe('tool mode per connection', () => {
  it('personal access token: validation, ownership, override, reset and delete', async () => {
    const pat = (await admin.request('/api/me/pats', { body: { name: 'bot', deviceName: 'NAS' } })).json as PatCreated
    expect(pat.toolMode).toBeNull()
    const path = `/api/me/pats/${pat.id}`
    const item = async () => ((await admin.request('/api/me/pats')).json as PatList).items.find(p => p.id === pat.id)!

    for (const bad of ['search', 1, '']) {
      const r = await patch(admin, path, { toolMode: bad })
      expect(r.status).toBe(422)
      expect(r.json.data).toMatchObject({ code: 'validation', field: 'toolMode' })
    }
    expect((await patch(other, path, { toolMode: 'meta' })).status).toBe(404)
    expect((await patch(admin, '/api/me/pats/00000000-0000-0000-0000-000000000000', { toolMode: 'meta' })).status).toBe(404)
    expect((await patch(admin, '/api/me/pats/nope', { toolMode: null })).status).toBe(404)
    expect((await item()).toolMode).toBeNull()

    expect((await patch(admin, path, { toolMode: 'meta' })).status).toBe(204)
    expect(await item()).toMatchObject({ toolMode: 'meta', deviceName: 'NAS' }) // only the mode changed
    expect(await toolNames(pat.token)).toEqual(expect.arrayContaining(['find_tools', 'list_connections']))
    const dash = (await admin.request('/api/dashboard')).json as Dashboard
    expect(dash.clients.find(c => c.id === pat.id)?.toolMode).toBe('meta')

    expect((await setDefault('meta')).status).toBe(200)
    expect((await patch(admin, path, { toolMode: 'direct' })).status).toBe(204)
    expect(await toolNames(pat.token)).not.toContain('find_tools')
    expect((await patch(admin, path, { toolMode: null })).status).toBe(204)
    expect((await item()).toolMode).toBeNull()
    expect(await toolNames(pat.token)).toContain('find_tools') // inherits the account default again
    expect((await setDefault('direct')).status).toBe(200)

    expect((await patch(admin, path, { toolMode: 'meta' })).status).toBe(204)
    expect((await admin.request(path, { method: 'DELETE' })).status).toBe(204)
    expect((await item()).toolMode).toBeNull()
    expect((await patch(admin, path, { toolMode: 'meta' })).status).toBe(404)
  })

  it('OAuth connection: validation, ownership, override and revoke', async () => {
    const f = await fullFlow(admin, srv.url)
    expect(f.tok.status, f.tok.text).toBe(200)
    const access = f.tok.json.access_token as string
    const path = `/api/me/connections/${f.clientId}`
    const item = async () => ((await admin.request('/api/me/connections')).json as ConnectionList).items.find(c => c.clientId === f.clientId)

    expect((await item())!.toolMode).toBeNull()
    const bad = await patch(admin, path, { toolMode: 'all' })
    expect(bad.status).toBe(422)
    expect(bad.json.data.field).toBe('toolMode')
    expect((await patch(other, path, { toolMode: 'meta' })).status).toBe(404)
    expect((await patch(admin, '/api/me/connections/unknown', { toolMode: 'meta' })).status).toBe(404)

    expect(await toolNames(access)).not.toContain('find_tools')
    expect((await patch(admin, path, { toolMode: 'meta' })).status).toBe(204)
    expect((await item())!.toolMode).toBe('meta')
    expect(await toolNames(access)).toContain('find_tools')
    expect((await patch(admin, path, { toolMode: null })).status).toBe(204)
    expect((await item())!.toolMode).toBeNull()

    expect((await patch(admin, path, { toolMode: 'meta' })).status).toBe(204)
    expect((await admin.request(path, { method: 'DELETE' })).status).toBe(204)
    // consent again for the same client: the old override is gone
    const again = await authorizeAndConsent(admin, srv.url, { clientId: f.clientId, challenge: pkce().challenge, resource: `${srv.url}/mcp` })
    expect(again.step).toBe('done')
    expect((await item())!.toolMode).toBeNull()
  })
})
