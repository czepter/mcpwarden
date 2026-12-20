// Upstream OAuth runtime with rotating refresh tokens: one renewal per (user, upstream) however many calls hit an expired
// access token, a session someone else stored is never deleted or overwritten by an older copy, and a database hiccup
// while storing the rotated token is retried instead of losing it.
import { createHash, randomBytes } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { startFakeHttp, type FakeHttp } from '../fixtures/fake-upstream/http'
import type { FakeOAuth } from '../fixtures/fake-upstream/oauth'
import { connectUpstream, type ConnectDeps } from '../../server/gateway/upstream/connect'
import { OAuthVault, resetRefreshActivity, UpstreamOAuthProvider, type OAuthData } from '../../server/gateway/upstream/oauth'
import { Pool } from '../../server/gateway/upstream/pool'
import type { UpstreamRow } from '../../server/gateway/upstream/types'

const USER = 'user-race'
const UP = 'up-race'
const REDIRECT = 'http://localhost/api/upstream-oauth/callback'

let fake: FakeHttp
let oauth: FakeOAuth
const rows = new Map<string, { data: string | null }>()
/** Database failures to inject: the next `n` writes throw. */
const db = { failWrites: 0, writes: 0 }
const vault = new OAuthVault({
  getOAuth: async (u, id) => rows.get(`${u}:${id}`) ?? null,
  saveOAuth: async (u, id, p) => {
    db.writes++
    if (db.failWrites > 0) { db.failWrites--; throw new Error('db down') }
    rows.set(`${u}:${id}`, { data: p.data })
  },
  deleteOAuth: async (u, id) => { rows.delete(`${u}:${id}`) },
}, randomBytes(32))

const row = () => ({ id: UP, userId: USER, slug: 'race', name: 'Race', type: 'http', url: fake.url, transport: 'streamable', authType: 'oauth', authHeaderName: null, timeouts: null, version: 1 }) as UpstreamRow
const grants = () => oauth.stats.tokenGrants.filter(g => g === 'refresh_token').length
const newProvider = (extra: Partial<ConstructorParameters<typeof UpstreamOAuthProvider>[0]> = {}) =>
  new UpstreamOAuthProvider({ vault, userId: USER, upstreamId: UP, redirectUrl: REDIRECT, interactive: false, log: () => {}, ...extra })
const origin = () => new URL(fake.url).origin

async function connectSession() {
  db.failWrites = 0
  const reg = await (await fetch(`${origin()}/register`, { method: 'POST', body: JSON.stringify({ redirect_uris: [REDIRECT] }) })).json() as { client_id: string }
  const verifier = randomBytes(32).toString('base64url')
  const auth = await fetch(`${origin()}/authorize?${new URLSearchParams({ redirect_uri: REDIRECT, state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url') })}`, { redirect: 'manual' })
  const code = new URL(auth.headers.get('location')!).searchParams.get('code')!
  const tokens = await (await fetch(`${origin()}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: REDIRECT }) })).json() as OAuthData['tokens']
  rows.delete(`${USER}:${UP}`)
  await vault.save(USER, UP, { clientInfo: reg as never, tokens })
}

/** Another connection (or instance) renews the session behind our back, the way a refresh does: new tokens, stored. */
async function renewElsewhere() {
  const d = await vault.load(USER, UP)
  const tokens = await (await fetch(`${origin()}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: d.tokens!.refresh_token!, client_id: (d.clientInfo as { client_id: string }).client_id }) })).json() as OAuthData['tokens']
  await vault.update(USER, UP, (x) => { x.tokens = { ...x.tokens!, ...tokens } })
  return tokens!
}

const pools: Pool[] = []
function makePool(safeFetch: ConnectDeps['safeFetch'] = fetch as never, provider = () => newProvider()) {
  const deps: ConnectDeps = { safeFetch, credentials: async () => ({}), oauthProvider: () => provider() }
  const pool = new Pool({ maxFor: () => 5, connect: (up, signal, owner) => connectUpstream(up, deps, signal, owner) })
  pools.push(pool)
  return { pool, call: () => pool.use(row(), undefined, USER, e => e.client.callTool({ name: 'echo', arguments: { text: 'x' } })) }
}

beforeAll(async () => {
  fake = await startFakeHttp()
  oauth = fake.enableOAuth()
})
afterEach(async () => { await Promise.all(pools.splice(0).map(p => p.closeAll())); resetRefreshActivity() })
afterAll(async () => { await fake.close() })

describe('one renewal per (user, upstream)', () => {
  it('two parallel calls on an expired access token renew exactly once and both succeed', async () => {
    await connectSession()
    const { call } = makePool()
    await call()
    const before = grants()
    oauth.expireAccess()
    const res = await Promise.allSettled([call(), call()])
    expect(res.map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(grants() - before).toBe(1)
    expect((await vault.load(USER, UP)).tokens).toBeDefined()
  })

  it('a 401 that arrives after the renewal finished (its request carried the replaced token) renews nothing more', async () => {
    await connectSession()
    // Holds back every 401 but the first, so the second call hears about its expired token only after the renewal is done
    let late = 0
    const slow: ConnectDeps['safeFetch'] = async (url, init) => {
      const res = await fetch(url, init)
      if (res.status === 401 && String(url).endsWith('/mcp') && late++ > 0) await new Promise(r => setTimeout(r, 300))
      return res
    }
    const { call } = makePool(slow as never)
    await call()
    const before = grants()
    late = 0
    oauth.expireAccess()
    const res = await Promise.allSettled([call(), call(), call()])
    expect(res.map(r => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled'])
    expect(late).toBeGreaterThan(1) // the late 401s really happened
    expect(grants() - before).toBe(1)
  })

  it('a second connection with an older copy of the session adopts the stored one instead of renewing again', async () => {
    await connectSession()
    const a = makePool()
    const b = makePool()
    await a.call() // both load the session now
    await b.call()
    const before = grants()
    oauth.expireAccess()
    // Connection A renews, B still has the replaced tokens in its cache and sends the old access token
    await a.call()
    expect(grants() - before).toBe(1)
    await b.call()
    expect(grants() - before).toBe(1)
    expect((await vault.load(USER, UP)).tokens).toBeDefined()
  })

  it('a session renewed by someone else (another instance, a connect flow) is used, not renewed again', async () => {
    await connectSession()
    const { call } = makePool()
    await call() // this connection caches the session
    const before = grants()
    await renewElsewhere() // invalidates the cached access token at the server, rotates the refresh token
    expect(grants() - before).toBe(1)
    await call()
    expect(grants() - before).toBe(1) // its own renewal would have used the rotated-away refresh token
    expect((await vault.load(USER, UP)).tokens).toBeDefined()
  })
})

describe('a stored session is never deleted by an older failure', () => {
  it('invalid_grant of a stale refresh token keeps the newer session, even when the new one lands at the same moment', async () => {
    await connectSession()
    const stale = newProvider()
    await stale.tokens() // caches refresh token 1
    // The failed renewal reports invalid_grant while another writer stores refresh token 2: whichever step comes first, 2 survives
    await Promise.all([
      stale.invalidateCredentials('tokens'),
      vault.update(USER, UP, (d) => { d.tokens = { ...d.tokens!, refresh_token: 'rt-newer' } }),
    ])
    expect((await vault.load(USER, UP)).tokens?.refresh_token).toBe('rt-newer')
  })

  it('invalid_grant of the stored refresh token deletes the session and nothing else', async () => {
    await connectSession()
    const p = newProvider()
    await p.tokens()
    await p.invalidateCredentials('tokens')
    const d = await vault.load(USER, UP)
    expect(d.tokens).toBeUndefined()
    expect(d.clientInfo).toBeDefined()
  })

  it('writing one field (discovery state) never puts an older refresh token back', async () => {
    await connectSession()
    const old = newProvider()
    await old.tokens() // caches refresh token 1
    await vault.update(USER, UP, (d) => { d.tokens = { ...d.tokens!, refresh_token: 'rt-newer' } })
    await old.saveDiscoveryState({ authorizationServerUrl: 'http://auth.example' } as never)
    const d = await vault.load(USER, UP)
    expect(d.tokens?.refresh_token).toBe('rt-newer')
    expect(d.discovery).toBeDefined()
  })
})

describe('storing the rotated token', () => {
  it('a database error while storing is retried and the rotated token ends up stored', async () => {
    await connectSession()
    const p = newProvider({ saveRetry: { attempts: 4, delayMs: 1, laterMs: [] } })
    await p.tokens()
    const writes = db.writes
    db.failWrites = 2
    await p.saveTokens({ access_token: 'at-new', refresh_token: 'rt-new', token_type: 'Bearer' } as never)
    expect(db.writes - writes).toBe(3) // two failures, then the write that counts
    expect((await vault.load(USER, UP)).tokens?.refresh_token).toBe('rt-new')
  })

  it('a renewal during a database hiccup still succeeds and the session survives the next renewal', async () => {
    await connectSession()
    const { call } = makePool()
    await call()
    const old = (await vault.load(USER, UP)).tokens!.refresh_token
    const before = grants()
    oauth.expireAccess()
    db.failWrites = 2
    await call()
    expect(grants() - before).toBe(1)
    const stored = (await vault.load(USER, UP)).tokens!.refresh_token
    expect(stored).not.toBe(old) // the rotated token, not the dead one

    oauth.expireAccess()
    await call() // would be invalid_grant (and a deleted session) if the old token had stayed in the database
    expect(grants() - before).toBe(2)
    expect((await vault.load(USER, UP)).tokens).toBeDefined()
  })

  it('a database that stays down keeps the session in memory and stores it as soon as it is back', async () => {
    await connectSession()
    const lines: string[] = []
    const p = newProvider({ saveRetry: { attempts: 2, delayMs: 1, laterMs: [15, 15, 15, 15, 15] }, log: (m) => { lines.push(m) } })
    const old = (await p.tokens())!.refresh_token
    db.failWrites = 4 // both immediate attempts and the first two later ones
    await p.saveTokens({ access_token: 'at-new', refresh_token: 'rt-new', token_type: 'Bearer' } as never)
    expect((await p.tokens())?.refresh_token).toBe('rt-new') // the process keeps working with it
    expect((await vault.load(USER, UP)).tokens?.refresh_token).toBe(old) // not stored yet
    await expect.poll(async () => (await vault.load(USER, UP)).tokens?.refresh_token, { timeout: 2_000 }).toBe('rt-new')
    expect(lines.some(l => /could not be stored/.test(l))).toBe(true)
    expect(lines.some(l => /is stored now/.test(l))).toBe(true)
  })
})
