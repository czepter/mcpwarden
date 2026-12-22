// Meta mode: list_connections, the per-connection `<slug>_list_tools` and the `connection` filter of find_tools.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { ToolMode } from '../../shared/api-types'
import { ToolNotFoundError } from '../../server/gateway/ports'
import { isMetaName, listToolName, META_TOOL_NAMES } from '../../server/gateway/proxy/meta'
import { parseToolName } from '../../server/gateway/upstream/slug'
import { startFakeHttp, type FakeHttp } from '../fixtures/fake-upstream/http'
import { ctxFor, makeGateway, sig } from '../helpers/gateway'

let a: FakeHttp, b: FakeHttp
beforeAll(async () => { a = await startFakeHttp(); b = await startFakeHttp({ toolNames: ['only_b'] }) })
afterAll(async () => { await a.close(); await b.close() })

describe('meta names', () => {
  it('never collide with namespaced upstream tools or fixed built-ins, hyphenated slugs included', () => {
    for (const slug of ['a', 'my-server', 'list', 'find', 'x-', 'a'.repeat(32)]) {
      const name = listToolName(slug)
      expect(parseToolName(name)).toBeNull()
      expect([...META_TOOL_NAMES, 'get_stats']).not.toContain(name)
      expect(isMetaName(name)).toBe(true)
    }
    for (const n of [...META_TOOL_NAMES, 'get_stats']) expect(n.endsWith('_list_tools')).toBe(false)
    for (const n of ['one__list_tools', 'one__x_list_tools', '_list_tools', 'a_b_list_tools']) expect(isMetaName(n)).toBe(false)
  })
})

describe('connections in meta mode', () => {
  let h: ReturnType<typeof makeGateway>
  const modes = new Map<string, ToolMode>()
  const changed: string[] = []
  afterEach(async () => { modes.clear(); await h.gw.shutdown(500) })
  function mk() {
    changed.length = 0
    h = makeGateway({ getToolMode: async c => modes.get(c.userId) ?? 'direct', notifyChanged: id => changed.push(id) })
    const one = h.store.addUpstream('A', { slug: 'one', url: a.url, name: 'One\u202E\n"Server" ' + 'x'.repeat(80) })
    const two = h.store.addUpstream('A', { slug: 'my-two', url: b.url })
    h.store.addUpstream('A', { slug: 'pending', url: a.url, setup: 'awaiting_auth' })
    h.store.addUpstream('A', { slug: 'off', url: a.url, enabled: false })
    h.store.addUpstream('B', { slug: 'foreign', url: a.url })
    modes.set('A', 'meta')
    return { one, two }
  }
  const ctx = ctxFor('A')
  const call = (name: string, args: Record<string, unknown> = {}, c = ctx) => h.gw.toolSource.callTool(c, name, args, { signal: sig() })
  const body = async (name: string, args: Record<string, unknown> = {}, c = ctx) => (await call(name, args, c)).structuredContent as any // eslint-disable-line @typescript-eslint/no-explicit-any
  const names = (tools: Array<{ name: string }>) => tools.map(t => t.name)

  it('direct mode: none of the names exist', async () => {
    mk(); modes.delete('A')
    const listed = names(await h.gw.toolSource.listTools(ctx))
    for (const n of ['list_connections', 'one_list_tools']) {
      expect(listed).not.toContain(n)
      await expect(call(n)).rejects.toBeInstanceOf(ToolNotFoundError)
    }
  })

  it('list_connections shows the own enabled upstreams; only ready ones get a list tool', async () => {
    mk()
    const listed = await h.gw.toolSource.listTools(ctx)
    expect(names(listed)).toEqual(['find_tools', 'describe_tool', 'invoke_tool', 'list_connections', 'my-two_list_tools', 'one_list_tools'])
    expect(h.gw.pool.count()).toBe(0)
    const d = listed.find(t => t.name === 'one_list_tools')!.description!
    expect(d).not.toMatch(/[\u202E\n]/)
    expect(d).not.toContain('x'.repeat(61))
    const res = await body('list_connections')
    expect(res.connections.map((c: any) => [c.slug, c.setup, c.tools, c.listTool])).toEqual([ // eslint-disable-line @typescript-eslint/no-explicit-any
      ['my-two', 'ready', null, 'my-two_list_tools'], ['one', 'ready', null, 'one_list_tools'], ['pending', 'awaiting_auth', null, null],
    ])
    expect(res.connections[1].name.length).toBeLessThanOrEqual(60)
    for (const n of ['pending_list_tools', 'off_list_tools', 'foreign_list_tools', 'nope_list_tools']) await expect(call(n)).rejects.toBeInstanceOf(ToolNotFoundError)
  })

  it('list tool: names, filter, paging, enabled flags, tool counts', async () => {
    const { one } = mk()
    const all = await body('one_list_tools')
    expect(all).toMatchObject({ connection: 'one', offset: 0, total: all.tools.length })
    expect(names(all.tools)).toContain('one__echo')
    expect(all.tools.every((t: { name: string }) => t.name.startsWith('one__'))).toBe(true)
    const page = await body('one_list_tools', { offset: 1, limit: 1 })
    expect(page).toMatchObject({ offset: 1, total: all.total })
    expect(page.tools).toEqual([all.tools[1]])
    expect((await body('one_list_tools', { offset: all.total })).tools).toEqual([])
    expect(names((await body('one_list_tools', { query: 'ECHO' })).tools)).toContain('one__echo')
    expect((await body('one_list_tools', { query: 'echo zzz' })).total).toBe(0)
    h.store.setToolEnabled('A', one.id, 'echo', false)
    expect(names((await body('one_list_tools')).tools)).not.toContain('one__echo')
    expect((await body('list_connections')).connections[1].tools).toBe(all.total - 1)
    expect((await h.gw.toolSource.listTools(ctx)).find(t => t.name === 'one_list_tools')!.description).toContain(`(${all.total - 1} tools)`)
  })

  it('reports list_changed once when a fetch reveals the tools, so the counts get refetched', async () => {
    mk()
    await body('one_list_tools')
    expect(changed).toEqual(['A'])
    await body('one_list_tools')
    expect(changed).toEqual(['A'])
  })

  it('list tool rejects invalid arguments', async () => {
    mk()
    for (const args of [{ limit: 0 }, { limit: 501 }, { limit: 1.5 }, { limit: 'many' }, { offset: -1 }, { offset: 'x' }, { query: 3 }, { query: 'x'.repeat(513) }]) {
      const res = await call('one_list_tools', args)
      expect(res.isError, JSON.stringify(args)).toBe(true)
      expect((res.content as Array<{ text: string }>)[0]!.text).toContain('Ungültige Argumente')
    }
    expect((await call('one_list_tools', { limit: 500 })).isError).toBeFalsy()
    const lax = await body('one_list_tools', { query: '', offset: '1', limit: '1' })
    expect(lax).toMatchObject({ offset: 1, tools: [expect.anything()] })
    expect(lax.total).toBeGreaterThan(1)
  })

  it('an exhausted list budget is a tool error, not a JSON-RPC error', async () => {
    mk()
    let res = await call('one_list_tools')
    for (let i = 0; i < 100 && !res.isError; i++) res = await call('one_list_tools')
    expect((res.content as Array<{ text: string }>)[0]!.text).toContain('Rate-Limit')
    for (const [name, args] of [['find_tools', { query: 'echo' }], ['describe_tool', { name: 'one__echo' }]] as const) expect((await call(name, args)).isError).toBe(true)
  })

  it('respects the upstream restriction of a token', async () => {
    const { two } = mk()
    const c = ctxFor('A', { upstreamIds: [two.id] })
    expect(names(await h.gw.toolSource.listTools(c))).toEqual(['find_tools', 'describe_tool', 'invoke_tool', 'list_connections', 'my-two_list_tools'])
    expect((await body('list_connections', {}, c)).connections.map((x: { slug: string }) => x.slug)).toEqual(['my-two'])
    await expect(call('one_list_tools', {}, c)).rejects.toBeInstanceOf(ToolNotFoundError)
    expect((await body('find_tools', { query: 'echo', connection: 'one' }, c)).candidates).toEqual([])
  })

  it('find_tools narrows to one connection', async () => {
    mk()
    const found = names((await body('find_tools', { query: 'only echo', connection: 'my-two' })).candidates)
    expect(found).toContain('my-two__only_b')
    expect(found.every(n => n.startsWith('my-two__'))).toBe(true)
    expect((await body('find_tools', { query: 'echo', connection: 'foreign' })).candidates).toEqual([])
    for (const connection of ['Not_A Slug', '', 5]) expect((await call('find_tools', { query: 'echo', connection })).isError).toBe(true)
  })

  it('describe_tool and invoke_tool refuse meta names', async () => {
    mk()
    for (const name of ['list_connections', 'one_list_tools']) {
      expect((await call('describe_tool', { name })).isError).toBe(true)
      await expect(call('invoke_tool', { name })).rejects.toBeInstanceOf(ToolNotFoundError)
    }
  })
})
