import { serializeRecord } from '@usebag/core'
import { describe, expect, it } from 'vitest'
import { SqliteStore } from '../src/adapters/sqlite-store.ts'
import { keepAddressCopy, ownRelays } from '../src/custody/key-records.ts'
import { Edge } from '../src/edge.ts'
import { type Lookup, RelayGuard, relayInputRefusal } from '../src/net.ts'
import type { OutboxTarget } from '../src/ports.ts'
import { addressRecord, FakeClock, MemoryAuditSink, P, seededRng, tempDir } from './support/fixtures.ts'
import { MemoryRelay } from './support/relays.ts'

// One's own relays: each passes the guard as a whole base (scheme, host, port and path), whoever names it, on
// several private addresses at once; any other base a record names is judged, and a record received from a relay never
// adds to the own set. And a relay URL with a query or a fragment is not used, while the record's other relays are.

const HOME = 'http://10.0.0.5:8080/bag'
const SECOND = 'http://10.0.0.6/'
const PUBLIC: Lookup = async () => ['1.1.1.1']

function carol(relay: MemoryRelay, o: { own?: readonly string[]; allowPrivate?: boolean } = {}) {
  const store = new SqliteStore(':memory:')
  const edge = new Edge({
    keys: P.carol.keys,
    store,
    relays: { client: relay, urls: [HOME] },
    records: relay.recordSource(),
    policy: { roots: [], types: [] },
    clock: new FakeClock(),
    rng: seededRng('guard-own'),
    audit: new MemoryAuditSink(),
    lookup: PUBLIC,
    ...(o.own === undefined ? {} : { ownRelays: o.own }),
    ...(o.allowPrivate === undefined ? {} : { allowPrivateRelays: o.allowPrivate }),
  })
  return { edge, store }
}

/** Sends from carol to bob, whose record (held at carol's HOME) names `relays`: each target as it ended. */
async function send(relays: readonly string[], o: { own?: readonly string[]; allowPrivate?: boolean } = {}) {
  const relay = new MemoryRelay()
  relay.records.set(`${HOME} ${P.bob.address} address`, serializeRecord(addressRecord(P.bob, { relays })))
  const { edge, store } = carol(relay, o)
  try {
    const sent = await edge.send({ to: [P.bob.address], type: 'chat.v1', body: {} })
    const by = (url: string) => sent.targets.find((t) => t.relay === url) as OutboxTarget
    return { edge, relay, by, targets: sent.targets }
  } finally {
    store.close()
  }
}

const posted = (relay: MemoryRelay, url: string): number =>
  [...relay.ids.keys()].filter((k) => k.startsWith(`${url} `)).length

describe("one's own relays pass the guard as whole bases, whoever names them", () => {
  it("reaches a peer's relay that is one of several own private relays, with the guard on", async () => {
    const { relay, by } = await send([SECOND], { own: [SECOND, 'http://10.0.0.7/'] })
    expect(by(SECOND)).toMatchObject({ state: 'published' })
    expect(posted(relay, SECOND)).toBe(1)
  })

  it('refuses the same host with another path', async () => {
    const other = 'http://10.0.0.5:8080/admin'
    const { relay, by } = await send([other])
    expect(by(other)).toMatchObject({ state: 'failed', reason: 'resolve-failed' })
    expect(posted(relay, other)).toBe(0)
  })

  it('refuses the same host with another port', async () => {
    const other = 'http://10.0.0.5:9090/bag'
    const { relay, by } = await send([other])
    expect(by(other)).toMatchObject({ state: 'failed', reason: 'resolve-failed' })
    expect(posted(relay, other)).toBe(0)
  })

  it('matches a base as the edge normalizes it: case, the default port and a trailing slash', () => {
    const guard = new RelayGuard({ own: ['HTTP://Relay.Internal:80/bag/'] })
    expect(guard.allows('http://relay.internal/bag')).toBe(true)
    expect(guard.allows('http://relay.internal/bag/x')).toBe(false)
    expect(guard.allows('http://relay.internal/')).toBe(false)
  })

  it('a record received from a relay, naming a new private relay, is refused and adds nothing to the own set', async () => {
    const fresh = 'http://10.0.0.9/'
    const { edge, relay, by } = await send([fresh, SECOND], { own: [SECOND] })
    expect(by(fresh)).toMatchObject({ state: 'failed', reason: 'resolve-failed' })
    expect(posted(relay, fresh)).toBe(0)
    expect(edge.guard.allows(fresh)).toBe(false)
    // A second send, after the record was read and cached, is judged the same way.
    expect(await edge.guard.refusal(fresh)).toMatchObject({ range: 'private' })
  })

  it("refuses a peer's private relay with no flag, and the default install still reaches a public one", async () => {
    const { by } = await send(['http://192.168.1.4/', 'https://relay.public.test/'])
    expect(by('http://192.168.1.4/')).toMatchObject({ state: 'failed', reason: 'resolve-failed' })
    expect(by('https://relay.public.test/')).toMatchObject({ state: 'published' })
  })

  it('--allow-private-relays turns the check off for every relay, peers included', async () => {
    const { by } = await send(['http://192.168.1.4/'], { allowPrivate: true })
    expect(by('http://192.168.1.4/')).toMatchObject({ state: 'published' })
  })
})

describe("ownRelays: the relays given and the identity's own address record as its home holds it", () => {
  it('reads the home copy of its own record, never a record of anyone else', () => {
    const t = tempDir('guard-own')
    try {
      keepAddressCopy(t.dir, 'carol', addressRecord(P.carol, { relays: [HOME, SECOND] }))
      // A peer's record kept under another name in the same home is not carol's.
      keepAddressCopy(t.dir, 'bob', addressRecord(P.bob, { relays: ['http://10.0.0.9/'] }))
      expect(ownRelays(t.dir, 'carol', P.carol.address, ['http://10.1.1.1/'])).toEqual([
        'http://10.1.1.1/',
        HOME,
        SECOND,
      ])
      // Under the wrong address the copy is not read at all.
      expect(ownRelays(t.dir, 'carol', P.bob.address)).toEqual([])
      expect(ownRelays(t.dir, 'nobody', P.carol.address)).toEqual([])
    } finally {
      t.cleanup()
    }
  })
})

describe('a relay URL with a query or a fragment is not used', () => {
  it("skips such a relay, names it, and still uses the record's others", async () => {
    const query = 'https://r1.test/?x=1'
    const { relay, by } = await send([query, 'https://r2.test/'])
    expect(by(query)).toMatchObject({ state: 'failed', reason: 'resolve-failed' })
    expect(posted(relay, query)).toBe(0)
    expect(by('https://r2.test/')).toMatchObject({ state: 'published' })
  })

  it('fails resolve-failed when none is left', async () => {
    const { by, targets } = await send(['https://r1.test/#f', 'https://r3.test/?'])
    expect(targets.map((t) => t.state)).toEqual(['failed', 'failed'])
    expect(by('https://r1.test/#f')).toMatchObject({ reason: 'resolve-failed' })
  })

  it('names the reason in the refusal, as an own relay too', async () => {
    const guard = new RelayGuard({ own: ['http://10.0.0.5/?a=1'], lookup: PUBLIC })
    expect(guard.allows('http://10.0.0.5/?a=1')).toBe(false)
    expect(await guard.refusal('https://r1.test/x#y')).toMatchObject({ range: 'query' })
    expect(await new RelayGuard({ own: [], allowPrivate: true }).refusal('http://10.0.0.5/?')).toMatchObject({
      range: 'query',
    })
  })

  it('uses a relay with a path prefix', async () => {
    const { relay, by } = await send(['https://example.com/bag'])
    expect(by('https://example.com/bag')).toMatchObject({ state: 'published' })
    expect(posted(relay, 'https://example.com/bag')).toBe(1)
  })

  it('refuses an edge whose own relay has a query or a fragment, as usage, before anything opens', () => {
    for (const own of [{ urls: ['https://r.test/?x'] }, { urls: [HOME], ownRelays: ['https://r.test/#f'] }]) {
      const store = new SqliteStore(':memory:')
      try {
        expect(
          () =>
            new Edge({
              keys: P.carol.keys,
              store,
              relays: { client: new MemoryRelay(), urls: own.urls },
              ...(own.ownRelays === undefined ? {} : { ownRelays: own.ownRelays }),
              policy: { roots: [], types: [] },
              clock: new FakeClock(),
              rng: seededRng('guard-own'),
              audit: new MemoryAuditSink(),
            }),
        ).toThrow(/^usage: .* takes no query/)
      } finally {
        store.close()
      }
    }
  })

  it('refuses a ? or a # in a relay the person gives, as usage', () => {
    expect(relayInputRefusal('https://r.test/?a')).toMatch(/takes no query \(\?\) and no fragment \(#\)/)
    expect(relayInputRefusal('https://r.test/#')).not.toBeNull()
    expect(relayInputRefusal('https://r.test/bag')).toBeNull()
  })
})
