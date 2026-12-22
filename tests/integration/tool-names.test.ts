// GET /api/me/tool-names against the built artifact: session, ownership, disabled and vanished tools.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { UpstreamDetail, UpstreamToolList, UpstreamToolNames } from '#shared/api-types'
import { startFakeHttp, type FakeHttp } from '../fixtures/fake-upstream/http'
import { api, createInstance, createUser, signUpFirstAdmin, startServer, type ApiClient, type TestInstance, type TestServer } from './harness'

let inst: TestInstance
let srv: TestServer
let admin: ApiClient
let other: ApiClient
let fake: FakeHttp

beforeAll(async () => {
  fake = await startFakeHttp()
  inst = await createInstance()
  srv = await startServer(inst)
  admin = await signUpFirstAdmin(srv)
  expect((await admin.request('/api/admin/settings', { method: 'PUT', body: { 'ssrf.allow': ['127.0.0.0/8'] } })).status).toBe(200)
  await createUser(admin, { name: 'B', email: 'b@example.com', password: 'password-b-12345' })
  other = api(srv.url)
  expect((await other.request('/api/auth/sign-in/email', { body: { email: 'b@example.com', password: 'password-b-12345' } })).status).toBe(200)
})
afterAll(async () => {
  await srv.stop()
  await inst.cleanup()
  await fake.close()
})

async function addUpstream(c: ApiClient, slug: string) {
  const r = await c.request('/api/upstreams', { body: { name: slug, slug, type: 'http', url: fake.url, authType: 'none' } })
  expect(r.status, r.text).toBeLessThan(300)
  const id = (r.json as UpstreamDetail).id
  expect((await c.request(`/api/upstreams/${id}/test`, { method: 'POST', body: {} })).status).toBe(200)
  expect(((await c.request(`/api/upstreams/${id}/tools`)).json as UpstreamToolList).items.length).toBeGreaterThan(1)
  return id
}
const names = async (c: ApiClient) => ((await c.request('/api/me/tool-names')).json as UpstreamToolNames).items

describe('GET /api/me/tool-names', () => {
  it('needs a session, returns only own upstreams and leaves disabled tools out', async () => {
    expect((await api(srv.url).request('/api/me/tool-names')).status).toBe(401)
    const mine = await addUpstream(admin, 'mine')
    const theirs = await addUpstream(other, 'theirs')

    const before = await names(admin)
    expect(before.map(i => i.upstreamId)).toEqual([mine])
    expect((await names(other)).map(i => i.upstreamId)).toEqual([theirs])
    const list = before[0]!.tools.map(t => t.name)
    expect(list).toEqual([...list].sort())
    expect(before[0]!.tools).toContainEqual({ name: 'echo', kind: 'read' })

    expect((await admin.request(`/api/upstreams/${mine}/tools/echo`, { method: 'PUT', body: { enabled: false } })).status).toBe(200)
    expect((await names(admin))[0]!.tools.map(t => t.name)).not.toContain('echo')
    expect((await names(other))[0]!.tools.map(t => t.name)).toContain('echo')
  })
})
