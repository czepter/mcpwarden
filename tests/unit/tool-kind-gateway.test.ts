// Kinds in the gateway: stored on every catalog sync, enforced on list and call, decided on the current catalog.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ToolNotFoundError } from '../../server/gateway/ports'
import { startFakeHttp, type FakeHttp } from '../fixtures/fake-upstream/http'
import { ctxFor, makeGateway, sig } from '../helpers/gateway'

let fake: FakeHttp
beforeAll(async () => { fake = await startFakeHttp() })
afterAll(async () => { await fake.close() })

describe('tool kinds', () => {
  let h: ReturnType<typeof makeGateway>
  let changed = 0
  beforeEach(() => {
    changed = 0
    fake.state.mode = 'ok'
    fake.state.extraTools = [{ name: 'flip', annotations: { readOnlyHint: true } }, { name: 'wipe', annotations: { destructiveHint: true } }]
    h = makeGateway({ notifyChanged: () => { changed++ } })
  })
  afterEach(async () => { await h.gw.shutdown(500) })
  const reader = ctxFor('A', { toolKinds: ['read'] })
  const call = (name: string, ctx = reader) => h.gw.toolSource.callTool(ctx, name, { text: 'x' }, { signal: sig() })
  const add = () => h.store.addUpstream('A', { slug: 'one', url: fake.url })
  const stored = async (id: string) => Object.fromEntries([...await h.store.toolFlags('A', id)].map(([n, s]) => [n, s.kind]))

  it('stores kinds, updates them and reports a change only when something changed', async () => {
    const up = add()
    await h.gw.catalog.list(up)
    expect(await stored(up.id)).toMatchObject({ echo: 'read', add: 'unknown', wipe: 'delete', flip: 'read' })
    changed = 0
    h.gw.catalog.invalidate('A', up.id)
    await h.gw.catalog.list(up)
    expect(changed).toBe(0)
    fake.state.extraTools[0]!.annotations = { destructiveHint: true }
    h.gw.catalog.invalidate('A', up.id)
    await h.gw.catalog.list(up)
    expect((await stored(up.id)).flip).toBe('delete')
    expect(changed).toBe(1)
  })

  it('lists and calls only the allowed kinds; an empty restriction allows nothing', async () => {
    add()
    expect((await h.gw.toolSource.listTools(reader)).map(t => t.name).sort()).toEqual(['one__echo', 'one__flip'])
    await expect(call('one__echo')).resolves.not.toHaveProperty('isError', true)
    for (const name of ['one__wipe', 'one__add', 'one__nope']) await expect(call(name)).rejects.toBeInstanceOf(ToolNotFoundError)
    expect(await h.gw.toolSource.listTools(ctxFor('A', { toolKinds: [] }))).toEqual([])
    await expect(call('one__echo', ctxFor('A', { toolKinds: [] }))).rejects.toBeInstanceOf(ToolNotFoundError)
    expect((await h.gw.toolSource.listTools(ctxFor('A', { toolKinds: ['unknown'] }))).map(t => t.name)).toContain('one__add')
    await expect(call('one__wipe', ctxFor('A'))).resolves.toBeTruthy()
  })

  it('refuses a tool that turned from read to delete once the catalog is renewed', async () => {
    const up = add()
    await call('one__flip')
    fake.state.extraTools[0]!.annotations = { destructiveHint: true }
    up.version++ // any change of the upstream invalidates the cached catalog
    await expect(call('one__flip')).rejects.toBeInstanceOf(ToolNotFoundError)
    expect(fake.state.calls.flip).toBeGreaterThan(0)
  })

  it('rows without a kind are synchronized first; unrestricted connections do not care', async () => {
    const up = add()
    h.store.tools.set(`A:${up.id}`, new Map([['echo', { enabled: true, kind: null }]]))
    await expect(call('one__echo')).resolves.toBeTruthy()
    expect((await stored(up.id)).echo).toBe('read')
  })

  it('fails closed when the catalog cannot be renewed', async () => {
    const up = add()
    await call('one__echo')
    up.version++
    await h.gw.pool.closeAll()
    fake.state.mode = 'status500'
    await expect(call('one__echo')).rejects.toBeInstanceOf(ToolNotFoundError)
    h.store.tools.set(`A:${up.id}`, new Map([['echo', { enabled: true, kind: null }]]))
    await expect(call('one__echo')).rejects.toBeInstanceOf(ToolNotFoundError)
  })

  it('counts in meta mode follow the restriction', async () => {
    await h.gw.shutdown(500)
    h = makeGateway({ getToolMode: async () => 'meta' })
    const up = add()
    await h.gw.catalog.list(up)
    const res = await call('list_connections')
    expect((res.structuredContent as { connections: Array<{ tools: number }> }).connections[0]!.tools).toBe(2)
    expect((await h.gw.toolSource.listTools(reader)).find(t => t.name === 'one_list_tools')!.description).toContain('(2 tools)')
    for (const name of ['one__wipe', 'one__add']) {
      expect((await h.gw.toolSource.callTool(reader, 'describe_tool', { name }, { signal: sig() })).isError).toBe(true)
      await expect(h.gw.toolSource.callTool(reader, 'invoke_tool', { name, arguments: {} }, { signal: sig() })).rejects.toBeInstanceOf(ToolNotFoundError)
    }
    const found = await h.gw.toolSource.callTool(reader, 'find_tools', { query: 'wipe add echo' }, { signal: sig() })
    expect((found.structuredContent as { candidates: Array<{ name: string }> }).candidates.map(c => c.name)).toEqual(['one__echo'])
  })

  it('per-upstream allowedTools restricts list, call and meta counts, composes with toolKinds, empty list allows none', async () => {
    const one = add()
    h.store.addUpstream('A', { slug: 'two', url: fake.url })
    const restricted = ctxFor('A', { allowedTools: { [one.id]: ['echo'] } })
    const listed = (await h.gw.toolSource.listTools(restricted)).map(t => t.name).sort()
    expect(listed.filter(n => n.startsWith('one__'))).toEqual(['one__echo'])
    // upstream 'two' has no entry in allowedTools -> all its tools remain available
    expect(listed.filter(n => n.startsWith('two__'))).toEqual(expect.arrayContaining(['two__add', 'two__echo', 'two__flip', 'two__wipe']))
    await expect(call('one__echo', restricted)).resolves.not.toHaveProperty('isError', true)
    await expect(call('one__flip', restricted)).rejects.toBeInstanceOf(ToolNotFoundError)
    await expect(call('two__wipe', restricted)).resolves.not.toHaveProperty('isError', true)

    // empty list for an upstream allows zero tools from it
    const noneOnOne = ctxFor('A', { allowedTools: { [one.id]: [] } })
    expect((await h.gw.toolSource.listTools(noneOnOne)).filter(t => t.name.startsWith('one__'))).toEqual([])
    await expect(call('one__echo', noneOnOne)).rejects.toBeInstanceOf(ToolNotFoundError)

    // composes with toolKinds (AND): wipe is allowed by name but blocked by read-only kind
    const both = ctxFor('A', { toolKinds: ['read'], allowedTools: { [one.id]: ['echo', 'wipe'] } })
    expect((await h.gw.toolSource.listTools(both)).filter(t => t.name.startsWith('one__')).map(t => t.name)).toEqual(['one__echo'])
    await expect(call('one__wipe', both)).rejects.toBeInstanceOf(ToolNotFoundError)

    // meta mode respects allowedTools for counts, list_tools, find_tools, describe_tool, invoke_tool
    await h.gw.shutdown(500)
    h = makeGateway({ getToolMode: async () => 'meta' })
    const mOne = h.store.addUpstream('A', { slug: 'one', url: fake.url })
    await h.gw.catalog.list(mOne)
    const metaCtx = ctxFor('A', { allowedTools: { [mOne.id]: ['echo'] } })
    const conns = await call('list_connections', metaCtx)
    expect((conns.structuredContent as { connections: Array<{ tools: number }> }).connections[0]!.tools).toBe(1)
    expect((await h.gw.toolSource.listTools(metaCtx)).find(t => t.name === 'one_list_tools')!.description).toContain('(1 tools)')
    expect((await h.gw.toolSource.callTool(metaCtx, 'describe_tool', { name: 'one__flip' }, { signal: sig() })).isError).toBe(true)
    await expect(h.gw.toolSource.callTool(metaCtx, 'invoke_tool', { name: 'one__flip', arguments: {} }, { signal: sig() })).rejects.toBeInstanceOf(ToolNotFoundError)
    await expect(h.gw.toolSource.callTool(metaCtx, 'invoke_tool', { name: 'one__echo', arguments: { text: 'ok' } }, { signal: sig() })).resolves.not.toHaveProperty('isError', true)
  })
})
