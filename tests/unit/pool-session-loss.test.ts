// A pooled connection whose session the upstream forgot (404) is replaced instead of failing every later call.
import { SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client'
import { describe, expect, it } from 'vitest'
import { classifyError, isSessionLost, OAuthRefreshError } from '../../server/gateway/upstream/errors'
import { Pool } from '../../server/gateway/upstream/pool'
import type { UpstreamRow } from '../../server/gateway/upstream/types'

const up = { id: 'u1', userId: 'o', version: 1 } as UpstreamRow
const http = (status: number) => new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, `Error POSTing to endpoint: ${status}`, { status, statusText: '', text: '' })

function make() {
  const closed: number[] = []
  let n = 0
  const pool = new Pool({
    maxFor: () => 5,
    connect: async () => {
      const id = ++n
      return { client: { close: async () => { closed.push(id) }, transport: undefined } as never, transport: 'streamable' as const }
    },
  })
  return { pool, closed, connections: () => n }
}

describe('Pool.use', () => {
  it('retires a connection after 404 and runs the call once more on a fresh one', async () => {
    const { pool, closed, connections } = make()
    const seen: unknown[] = []
    const out = await pool.use(up, undefined, 'o', async (entry) => {
      seen.push(entry)
      if (seen.length === 1) throw http(404)
      return 'ok'
    })
    expect(out).toBe('ok')
    expect(connections()).toBe(2)
    expect(seen[0]).not.toBe(seen[1])
    expect(closed).toEqual([1])
    expect(pool.count()).toBe(1)
  })

  it('a second 404 is reported, not retried again; the dead connection is gone from the pool', async () => {
    const { pool, closed } = make()
    let runs = 0
    await expect(pool.use(up, undefined, 'o', async () => { runs++; throw http(404) })).rejects.toBeInstanceOf(SdkHttpError)
    expect(runs).toBe(2)
    expect(closed).toEqual([1, 2])
    expect(pool.count()).toBe(0)
  })

  it('other errors keep the connection and are not retried', async () => {
    const { pool, closed, connections } = make()
    let runs = 0
    await expect(pool.use(up, undefined, 'o', async () => { runs++; throw http(500) })).rejects.toBeInstanceOf(SdkHttpError)
    expect(runs).toBe(1)
    expect(connections()).toBe(1)
    expect(closed).toEqual([])
    expect(pool.count()).toBe(1)
  })

  it('does not cut off a call that is still running on the retired connection', async () => {
    const { pool, closed } = make()
    let release!: () => void
    let first: unknown
    const slow = pool.use(up, undefined, 'o', (entry) => {
      first = entry
      return new Promise<string>((res) => { release = () => res('slow') })
    })
    await new Promise(r => setTimeout(r, 0))
    const fresh = await pool.use(up, undefined, 'o', async (entry) => {
      if (entry === first) throw http(404)
      return 'fresh'
    })
    expect(fresh).toBe('fresh')
    expect(closed).toEqual([]) // the first connection still carries the slow call
    release()
    expect(await slow).toBe('slow')
    await new Promise(r => setTimeout(r, 0))
    expect(closed).toEqual([1])
  })
})

describe('error classification for the new paths', () => {
  it('404 means session lost, other statuses do not', () => {
    expect(isSessionLost(http(404))).toBe(true)
    expect(isSessionLost(new Error('x', { cause: http(404) }))).toBe(true)
    expect(isSessionLost(http(500))).toBe(false)
    expect(isSessionLost(new Error('nope'))).toBe(false)
  })
  it('a transient token refresh failure is not reported as an expired login', () => {
    expect(classifyError(new OAuthRefreshError(), { hasAuth: true })).toMatchObject({ code: 'connect_failed', auth: false })
  })
})
