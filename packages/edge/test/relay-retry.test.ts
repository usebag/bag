import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { serializeRecord } from '@usebag/core'
import { afterEach, describe, expect, it } from 'vitest'
import { createRelayClient } from '../src/adapters/http-relay.ts'
import { setPinHooks } from '../src/adapters/pinned.ts'
import { guarded, RelayGuard } from '../src/net.ts'
import { RelayError } from '../src/ports.ts'
import { setTestZone } from '../src/test-zone.ts'
import { addressRecord, P } from './support/fixtures.ts'
import { closedPort } from './support/http.ts'

// A relay call that gets no answer names the connection's code, and a publish is sent once more, and only once, when
// a connection kept from an earlier call is closed before it answers. Every server is a stand-in on 127.0.0.1 at port
// 0; a guarded call's checked address is dialled there.

const A = '1.1.1.1'
const servers: Server[] = []
const ENVELOPE = new TextEncoder().encode('{"v":1}')

afterEach(async () => {
  setPinHooks({})
  for (const s of servers.splice(0)) {
    s.closeAllConnections()
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
})

/**
 * A relay stand-in: `answer(n)` for the n-th request overall (from 1), or 'reset' to close its connection unanswered;
 * it counts the requests and the connections.
 */
async function relay(answer: (n: number, reused: boolean) => [number, string] | 'reset') {
  const seen = { requests: 0, connections: 0 }
  const uses = new WeakMap<Socket, number>()
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume()
    req.on('end', () => {
      seen.requests++
      const used = uses.get(req.socket) ?? 0
      uses.set(req.socket, used + 1)
      const a = answer(seen.requests, used > 0)
      if (a === 'reset') req.socket.destroy()
      else res.writeHead(a[0], { 'content-type': 'application/json' }).end(a[1])
    })
  })
  server.on('connection', () => seen.connections++)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  setPinHooks({ dial: () => '127.0.0.1' })
  return { url: `http://relay.test:${port}`, seen }
}

const OK = '{"ok":true,"id":"x","duplicate":false,"delivered":1}'
const guard = (): RelayGuard => new RelayGuard({ own: [], lookup: async () => [A] })

describe('a publish is sent once more on a reset of a kept connection, and only then', () => {
  it('sends it again on a new connection when a kept one closes unanswered, and it is held', async () => {
    const r = await relay((n) => (n === 2 ? 'reset' : [200, OK]))
    const client = createRelayClient()
    const g = guard()
    await guarded(g, r.url, () => client.publish(r.url, ENVELOPE))
    const second = await guarded(g, r.url, () => client.publish(r.url, ENVELOPE))
    expect(second).toEqual({ id: 'x', duplicate: false, delivered: 1 })
    expect(r.seen).toEqual({ requests: 3, connections: 2 })
  })

  it('sends it once more, never twice', async () => {
    const r = await relay((n) => (n === 1 ? [200, OK] : 'reset'))
    const client = createRelayClient()
    const g = guard()
    await guarded(g, r.url, () => client.publish(r.url, ENVELOPE))
    const failed = await guarded(g, r.url, () => client.publish(r.url, ENVELOPE)).catch((e: unknown) => e)
    expect(failed).toBeInstanceOf(RelayError)
    expect(failed).toMatchObject({ status: 0, transport: 'ECONNRESET' })
    expect(r.seen.requests).toBe(3)
  })

  it('reports a fresh connection closed unanswered, and sends nothing again', async () => {
    const r = await relay(() => 'reset')
    const failed = await guarded(guard(), r.url, () => createRelayClient().publish(r.url, ENVELOPE)).catch(
      (e: unknown) => e,
    )
    expect(failed).toMatchObject({ status: 0, code: null, transport: 'ECONNRESET' })
    expect((failed as Error).message).toMatch(/ECONNRESET/)
    expect(r.seen.requests).toBe(1)
  })

  it('sends a read (a record fetch) once more too, and a read on a fresh connection never', async () => {
    const r = await relay((n) => (n === 2 ? 'reset' : [404, '']))
    const client = createRelayClient()
    const g = guard()
    const read = () => guarded(g, r.url, () => client.fetchRecord(r.url, P.bob.address, 'address'))
    expect(await read()).toBeNull()
    expect(await read()).toBeNull()
    expect(r.seen).toEqual({ requests: 3, connections: 2 })
    const fresh = await relay(() => 'reset')
    await expect(
      guarded(g, fresh.url, () => client.fetchRecord(fresh.url, P.bob.address, 'address')),
    ).rejects.toMatchObject({ transport: 'ECONNRESET' })
    expect(fresh.seen.requests).toBe(1)
  })

  it('asks a rendezvous open, which is neither a publish nor a read, never again', async () => {
    const r = await relay((n) => (n === 2 ? 'reset' : [200, '{"nameplate":"7"}']))
    const client = createRelayClient()
    const g = guard()
    const open = { inviter: '', invitation: '', relays: [], ttl: 1, sig: '' }
    const pairOpen = client.pairOpen?.bind(client)
    if (pairOpen === undefined) throw new Error('the relay client opens a rendezvous')
    expect(await guarded(g, r.url, () => pairOpen(r.url, open))).toBe('7')
    await expect(guarded(g, r.url, () => pairOpen(r.url, open))).rejects.toMatchObject({
      transport: 'ECONNRESET',
    })
    expect(r.seen.requests).toBe(2)
  })

  it('counts a record the first send stored, answered stale-record the second time, as held', async () => {
    const stale = '{"error":"stale-record"}'
    const answer = '{"ok":true,"kind":"address","signer":"s","iat":1,"valid_until":null}'
    const r = await relay((n) => (n === 2 ? 'reset' : n >= 3 ? [409, stale] : [200, answer]))
    const client = createRelayClient()
    const g = guard()
    const bytes = serializeRecord(addressRecord(P.bob))
    await guarded(g, r.url, () => client.publish(r.url, bytes))
    expect(await guarded(g, r.url, () => client.publish(r.url, bytes))).toEqual({
      id: '',
      duplicate: true,
      delivered: 0,
    })
    // Without a reset first, stale-record is the relay's answer, as before.
    await expect(guarded(g, r.url, () => client.publish(r.url, bytes))).rejects.toMatchObject({
      code: 'stale-record',
    })
  })
})

describe("a call with no answer names the connection's code", () => {
  it('ECONNREFUSED by name, through the fetch client', async () => {
    const port = await closedPort()
    const failed = await createRelayClient()
      .fetchRecord(`http://127.0.0.1:${port}`, P.bob.address, 'address')
      .catch((e: unknown) => e)
    expect(failed).toMatchObject({ status: 0, code: null, transport: 'ECONNREFUSED' })
    expect((failed as Error).message).toMatch(/ECONNREFUSED/)
  })

  it('ECONNREFUSED at a checked address', async () => {
    const port = await closedPort()
    setPinHooks({ dial: () => '127.0.0.1' })
    const url = `http://relay.test:${port}`
    const failed = await guarded(guard(), url, () =>
      createRelayClient().fetchRecord(url, P.bob.address, 'address'),
    ).catch((e: unknown) => e)
    expect(failed).toMatchObject({ status: 0, transport: 'ECONNREFUSED' })
  })

  it('ETIMEDOUT for a relay that does not answer in time', async () => {
    const server = createServer(() => {})
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const failed = await createRelayClient({ timeoutMs: 50 })
      .fetchRecord(`http://127.0.0.1:${port}`, P.bob.address, 'address')
      .catch((e: unknown) => e)
    expect(failed).toMatchObject({ status: 0, transport: 'ETIMEDOUT' })
  })
})

describe("a publish to one of the edge's own relays, by name, is sent once more on a reset of a kept connection", () => {
  /** The same stand-in at its loopback address, an own relay: the guard allows it outright, so it goes by name. */
  const own = async (answer: (n: number, reused: boolean) => [number, string] | 'reset') => {
    const r = await relay(answer)
    const url = `http://127.0.0.1:${new URL(r.url).port}`
    return { ...r, url, guard: new RelayGuard({ own: [url] }) }
  }

  it('sends it again on a new connection when a kept one closes unanswered', async () => {
    const r = await own((n) => (n === 2 ? 'reset' : [200, OK]))
    const client = createRelayClient()
    await guarded(r.guard, r.url, () => client.publish(r.url, ENVELOPE))
    expect(await guarded(r.guard, r.url, () => client.publish(r.url, ENVELOPE))).toEqual({
      id: 'x',
      duplicate: false,
      delivered: 1,
    })
    expect(r.seen).toEqual({ requests: 3, connections: 2 })
  })

  it('reports a fresh connection closed unanswered, and sends nothing again', async () => {
    const r = await own(() => 'reset')
    const failed = await guarded(r.guard, r.url, () => createRelayClient().publish(r.url, ENVELOPE)).catch(
      (e: unknown) => e,
    )
    expect(failed).toMatchObject({ status: 0, transport: 'ECONNRESET' })
    expect(r.seen.requests).toBe(1)
  })

  it('sends a read (a record fetch) once more too', async () => {
    const r = await own((n) => (n === 2 ? 'reset' : [404, '']))
    const client = createRelayClient()
    const read = () => guarded(r.guard, r.url, () => client.fetchRecord(r.url, P.bob.address, 'address'))
    expect(await read()).toBeNull()
    expect(await read()).toBeNull()
    expect(r.seen).toEqual({ requests: 3, connections: 2 })
  })
})

describe('the by-name pool and the pinned pool never share a connection', () => {
  it('a pinned call to the same origin opens its own connection beside a kept by-name one, and each reuses only its own', async () => {
    const r = await relay(() => [404, ''])
    const url = `http://127.0.0.1:${new URL(r.url).port}`
    const client = createRelayClient()
    // The same URL two ways: allowed outright as an own relay (by name), and judged with the test zone's loopback
    // switch on (pinned to 127.0.0.1).
    const byName = new RelayGuard({ own: [url] })
    const pinned = new RelayGuard({ own: [] })
    setTestZone({ file: '/dev/null', origins: new Map() })
    try {
      const read = (g: RelayGuard) => guarded(g, url, () => client.fetchRecord(url, P.bob.address, 'address'))
      await read(byName)
      expect(r.seen.connections).toBe(1)
      await read(pinned)
      expect(r.seen.connections).toBe(2)
      await read(byName)
      await read(pinned)
      expect(r.seen).toEqual({ requests: 4, connections: 2 })
    } finally {
      setTestZone(null)
    }
  })
})

describe('a kept connection idle past the pool idle time is closed, and a call in flight is not cut', () => {
  // The pool closes a connection idle for IDLE_MS (4 s), set here to 300 ms through the test hook, so the test runs
  // in a second; each wait is judged by the time measured, not by a widened limit.
  const IDLE = 300
  const wait = async (ms: number): Promise<number> => {
    const t = Date.now()
    await new Promise((resolve) => setTimeout(resolve, ms))
    return Date.now() - t
  }

  for (const kind of ['by name', 'pinned'] as const) {
    it(`${kind}: two calls past the idle time use two connections; two within it use one`, async () => {
      const r = await relay(() => [404, ''])
      setPinHooks({ dial: () => '127.0.0.1', idleMs: IDLE })
      const url = kind === 'pinned' ? r.url : `http://127.0.0.1:${new URL(r.url).port}`
      const g = kind === 'pinned' ? guard() : new RelayGuard({ own: [url] })
      const client = createRelayClient()
      const read = () => guarded(g, url, () => client.fetchRecord(url, P.bob.address, 'address'))
      await read()
      const quick = await wait(IDLE / 3)
      await read()
      expect([quick < IDLE, r.seen.connections]).toEqual([true, 1])
      const slow = await wait(IDLE + 200)
      await read()
      expect([slow > IDLE, r.seen.connections]).toEqual([true, 2])
    })
  }

  it('an answer slower than the idle time, on a connection in use, still completes', async () => {
    const r = await relay(() => [404, ''])
    const slow = createServer((_req, res) => {
      setTimeout(() => res.writeHead(404).end(), IDLE * 3)
    })
    servers.push(slow)
    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve))
    void r
    setPinHooks({ dial: () => '127.0.0.1', idleMs: IDLE })
    const url = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`
    const started = Date.now()
    const answer = await guarded(new RelayGuard({ own: [url] }), url, () =>
      createRelayClient().fetchRecord(url, P.bob.address, 'address'),
    )
    expect([answer, Date.now() - started >= IDLE * 3]).toEqual([null, true])
  })
})
