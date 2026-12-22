// Per-connection tool mode: effective mode = override of the connection ?? account default.
import { resolve } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { clientKey, clientKeyOf } from '../../server/auth/auth-context'
import type { Db } from '../../server/db'
import * as schema from '../../server/db/schema'
import { ToolNotFoundError } from '../../server/gateway/ports'
import { GatewayRepo } from '../../server/gateway/upstream/repo'
import { startFakeHttp, type FakeHttp } from '../fixtures/fake-upstream/http'
import { ctxFor, makeGateway, sig } from '../helpers/gateway'

let fake: FakeHttp
let client: PGlite
let repo: GatewayRepo
let h: ReturnType<typeof makeGateway>

beforeAll(async () => {
  fake = await startFakeHttp()
  client = new PGlite()
  const db = drizzle({ client, schema })
  await migrate(db, { migrationsFolder: resolve('server/db/migrations') })
  await db.insert(schema.user).values([{ id: 'A', name: 'A', email: 'a@example.com' }, { id: 'B', name: 'B', email: 'b@example.com' }])
  repo = new GatewayRepo(db as unknown as Db)
  h = makeGateway({ getToolMode: ctx => repo.getEffectiveToolMode(ctx.userId, clientKeyOf(ctx)) })
  h.store.addUpstream('A', { slug: 'one', url: fake.url })
})
afterAll(async () => { await h.gw.shutdown(500); await client.close(); await fake.close() })

const oauth = ctxFor('A', { tokenType: 'oauth', clientId: 'bot', tokenId: 'jti-1' })
const pat = ctxFor('A', { tokenId: 'bot' }) // same id as the OAuth client: the key prefix keeps them apart
const names = async (ctx: typeof oauth) => (await h.gw.toolSource.listTools(ctx)).map(t => t.name)
const META = ['find_tools', 'describe_tool', 'invoke_tool', 'list_connections', 'one_list_tools']

describe('per-connection tool mode', () => {
  it('derives a key that survives token renewal', () => {
    expect(clientKeyOf(oauth)).toBe('oauth:bot')
    expect(clientKeyOf({ ...oauth, tokenId: 'jti-2' })).toBe('oauth:bot')
    expect(clientKeyOf(pat)).toBe('pat:bot')
  })

  it('without an override the account default applies', async () => {
    expect(await names(oauth)).toContain('one__echo')
    await repo.setToolMode('A', 'meta')
    expect(await names(oauth)).toEqual(META)
    expect(await names(pat)).toEqual(META)
    await repo.setToolMode('A', 'direct')
  })

  it.each([['oauth', oauth, pat], ['pat', pat, oauth]] as const)('%s override meta while the default is direct', async (kind, ctx, other) => {
    await repo.setClientToolMode('A', clientKey(kind, 'bot'), 'meta')
    expect(await names(ctx)).toEqual(META)
    expect(await names(other)).toContain('one__echo')
    const res = await h.gw.toolSource.callTool(ctx, 'invoke_tool', { name: 'one__echo', arguments: { text: 'x' } }, { signal: sig() })
    expect(res.isError).toBeFalsy()
    // a direct-mode connection does not have the meta tools
    for (const n of META) await expect(h.gw.toolSource.callTool(other, n, { query: 'echo', name: 'one__echo' }, { signal: sig() })).rejects.toBeInstanceOf(ToolNotFoundError)
    await repo.setClientToolMode('A', clientKey(kind, 'bot'), null)
    expect(await names(ctx)).toContain('one__echo')
  })

  it('override direct while the default is meta; overrides belong to one user', async () => {
    await repo.setToolMode('A', 'meta')
    await repo.setClientToolMode('A', 'oauth:bot', 'direct')
    expect(await names(oauth)).toContain('one__echo')
    expect(await names(oauth)).not.toContain('find_tools')
    await expect(h.gw.toolSource.callTool(oauth, 'find_tools', { query: 'echo' }, { signal: sig() })).rejects.toBeInstanceOf(ToolNotFoundError)
    expect(await names(pat)).toEqual(META)
    expect(await repo.getEffectiveToolMode('B', 'oauth:bot')).toBe('direct')
    expect([...await repo.listClientToolModes('A')]).toEqual([['oauth:bot', 'direct']])
    expect((await repo.listClientToolModes('B')).size).toBe(0)
  })
})
