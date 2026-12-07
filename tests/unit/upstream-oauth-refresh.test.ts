// Upstream OAuth at runtime: parallel calls share one token renewal (rotating refresh tokens), a stale refresh never deletes a
// session someone else already renewed, and a token endpoint hiccup is not reported as "login expired".
import { createHash, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startFakeHttp, type FakeHttp } from '../fixtures/fake-upstream/http'
import type { FakeOAuth } from '../fixtures/fake-upstream/oauth'
import { connectUpstream, type ConnectDeps } from '../../server/gateway/upstream/connect'
import { OAuthReauthError, OAuthRefreshError } from '../../server/gateway/upstream/errors'
import { OAuthVault, UpstreamOAuthProvider, type OAuthData } from '../../server/gateway/upstream/oauth'
import { Pool } from '../../server/gateway/upstream/pool'
import type { UpstreamRow } from '../../server/gateway/upstream/types'

const USER = 'user-1'
const UP = 'up-1'
const REDIRECT = 'http://localhost/api/upstream-oauth/callback'

let fake: FakeHttp
let oauth: FakeOAuth
const rows = new Map<string, { data: string | null }>()
const vault = new OAuthVault({
  getOAuth: async (u, id) => rows.get(`${u}:${id}`) ?? null,
  saveOAuth: async (u, id, p) => { rows.set(`${u}:${id}`, { data: p.data }) },
  deleteOAuth: async (u, id) => { rows.delete(`${u}:${id}`) },
}, randomBytes(32))

const row = () => ({ id: UP, userId: USER, type: 'http', url: fake.url, transport: 'streamable', authType: 'oauth', authHeaderName: null, timeouts: null, version: 1 }) as UpstreamRow
const provider = (interactive = false) => new UpstreamOAuthProvider({ vault, userId: USER, upstreamId: UP, redirectUrl: REDIRECT, interactive })
const refreshGrants = () => oauth.stats.tokenGrants.filter(g => g === 'refresh_token').length

/** Runs the authorization code flow against the fake authorization server by hand and stores the result like the connect flow does. */
async function connectSession() {
  const origin = new URL(fake.url).origin
  const reg = await (await fetch(`${origin}/register`, { method: 'POST', body: JSON.stringify({ redirect_uris: [REDIRECT] }) })).json() as { client_id: string }
  const verifier = randomBytes(32).toString('base64url')
  const auth = await fetch(`${origin}/authorize?${new URLSearchParams({ redirect_uri: REDIRECT, state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url') })}`, { redirect: 'manual' })
  const code = new URL(auth.headers.get('location')!).searchParams.get('code')!
  const tokens = await (await fetch(`${origin}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: REDIRECT }) })).json() as OAuthData['tokens']
  await vault.save(USER, UP, { clientInfo: reg as never, tokens })
}

beforeAll(async () => {
  fake = await startFakeHttp()
  oauth = fake.enableOAuth()
})
afterAll(async () => { await fake.close() })

describe('runtime token renewal', () => {
  it('parallel calls with an expired access token share one refresh and all succeed', async () => {
    await connectSession()
    const deps: ConnectDeps = { safeFetch: fetch as never, credentials: async () => ({}), oauthProvider: (_up, owner) => new UpstreamOAuthProvider({ vault, userId: owner, upstreamId: UP, redirectUrl: REDIRECT, interactive: false }) }
    const pool = new Pool({ maxFor: () => 5, connect: (up, signal, owner) => connectUpstream(up, deps, signal, owner) })
    const call = () => pool.use(row(), undefined, USER, e => e.client.callTool({ name: 'echo', arguments: { text: 'x' } }))
    await call()

    const before = refreshGrants()
    oauth.expireAccess()
    const res = await Promise.allSettled(Array.from({ length: 8 }, call))
    expect(res.map(r => r.status)).toEqual(Array(8).fill('fulfilled'))
    // Without sharing it is one refresh per call (and all but one fail with invalid_grant); a late 401 may add one more
    expect(refreshGrants() - before).toBeLessThanOrEqual(3)
    expect((await vault.load(USER, UP)).tokens).toBeDefined()
    await pool.closeAll()
  })

  it('a refresh that lost the race for a rotated token keeps the newer session instead of deleting it', async () => {
    await connectSession()
    const stale = provider()
    const staleTokens = await stale.tokens()
    // Someone else renews the session (new refresh token) after `stale` loaded its copy
    const data = await vault.load(USER, UP)
    await vault.save(USER, UP, { ...data, tokens: { ...data.tokens!, access_token: 'newer-at', refresh_token: 'newer-rt' } })

    await stale.invalidateCredentials('tokens') // what the SDK does after invalid_grant
    expect((await vault.load(USER, UP)).tokens?.refresh_token).toBe('newer-rt')
    expect((await stale.tokens())?.refresh_token).toBe('newer-rt')
    expect(staleTokens?.refresh_token).not.toBe('newer-rt')
  })

  it('names the upstream and user when a login is deleted or a race is survived', async () => {
    const lines: Array<{ msg: string, f: Record<string, unknown> }> = []
    const logged = () => new UpstreamOAuthProvider({ vault, userId: USER, upstreamId: UP, slug: 'design', redirectUrl: REDIRECT, interactive: false, log: (msg, f) => lines.push({ msg, f }) })

    await connectSession()
    const gone = logged()
    await gone.tokens()
    await gone.invalidateCredentials('tokens')
    expect(lines).toHaveLength(1)
    expect(lines[0]!.msg).toMatch(/deleted/)
    expect(lines[0]!.f).toMatchObject({ upstream: 'design', upstreamId: UP, userId: USER, mode: 'runtime', hadRefresh: true })

    await connectSession()
    const stale = logged()
    await stale.tokens()
    const data = await vault.load(USER, UP)
    await vault.save(USER, UP, { ...data, tokens: { ...data.tokens!, refresh_token: 'newer-rt' } })
    await stale.invalidateCredentials('tokens')
    expect(lines).toHaveLength(2)
    expect(lines[1]!.msg).toMatch(/race/)
    expect(JSON.stringify(lines)).not.toContain('newer-rt')
  })

  it('invalid_grant on the current refresh token still deletes the session', async () => {
    await connectSession()
    const p = provider()
    await p.tokens()
    await p.invalidateCredentials('tokens')
    expect((await vault.load(USER, UP)).tokens).toBeUndefined()
  })

  it('runtime mode never stores a pending flow (it would overwrite the state of a connect flow the user has open)', async () => {
    await connectSession()
    const before = rows.get(`${USER}:${UP}`)!.data
    const p = provider()
    await p.state()
    await p.saveCodeVerifier('v')
    expect(rows.get(`${USER}:${UP}`)!.data).toBe(before)
  })

  it('a redirect request means "retry" while a refresh token exists, and "reconnect" without one', async () => {
    await connectSession()
    const withRefresh = provider()
    await withRefresh.tokens()
    expect(() => withRefresh.redirectToAuthorization(new URL('http://auth.example/authorize'))).toThrow(OAuthRefreshError)

    const data = await vault.load(USER, UP)
    await vault.save(USER, UP, { ...data, tokens: { ...data.tokens!, refresh_token: undefined } })
    const without = provider()
    await without.tokens()
    expect(() => without.redirectToAuthorization(new URL('http://auth.example/authorize'))).toThrow(OAuthReauthError)
  })
})
