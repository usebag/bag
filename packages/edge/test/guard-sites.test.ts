import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { serializeRecord } from '@usebag/core'
import { describe, expect, it } from 'vitest'
import { SqliteStore } from '../src/adapters/sqlite-store.ts'
import { Edge } from '../src/edge.ts'
import { currentPin, guardedClient, type Lookup, RelayGuard, type RelayPin } from '../src/net.ts'
import { claimRendezvous, openRendezvous } from '../src/pair-code.ts'
import type { FetchProof, PairOpen, RelayClient } from '../src/ports.ts'
import { addressRecord, FakeClock, MemoryAuditSink, P, seededRng } from './support/fixtures.ts'
import { MemoryRelay } from './support/relays.ts'

// Every relay call that a guard judges runs connected to the address it checked. The first part lists the relay
// calls in the edge's source itself, so a new call is a red line here until it is placed; the second shows, call by
// call, that each guarded one runs under the pin of the one lookup that judged it.

const SRC = join(import.meta.dirname, '..', 'src')
// The client's own adapters are where a pin is used; every other call of a relay method is listed below.
const ADAPTERS = new Set(['adapters/http-relay.ts', 'adapters/ws-relay.ts', 'adapters/pinned.ts'])
const CALL = /\.(publish|fetch|fetchRecord|subscribe|pairOpen|pairClaim|relayRecord)\(/

/**
 * Each relay call in the source, by file, and how it is reached: `pinned`, inside guarded or withPin at its site;
 * `ports`, through a client that guardedClient wrapped (pairing) or a pin its caller set; `own`, at the edge's own
 * relays only.
 */
const SITES: Readonly<Record<string, readonly (readonly [string, 'pinned' | 'ports' | 'own'])[]>> = {
  'adapters/well-known.ts': [
    [
      'relayRecord: (url: string, address: string, kind: RecordKind) => relay.fetchRecord(url, address, kind),',
      'ports',
    ],
  ],
  'edge.ts': [
    [
      'const answer = await guarded(this.guard, url, () => this.#o.relays.client.publish(url, bytes))',
      'pinned',
    ],
    [
      'return this.#o.relays.client.fetch(url, id, { signer: this.address, ts, sig, auth: this.#chain.hops })',
      'pinned',
    ],
  ],
  'net.ts': [
    ['publish: (url, bytes) => guarded(guard, url, () => client.publish(url, bytes)),', 'pinned'],
    ['fetch: (url, id, proof) => guarded(guard, url, () => client.fetch(url, id, proof)),', 'pinned'],
    [
      'fetchRecord: (url, address, kind) => guarded(guard, url, () => client.fetchRecord(url, address, kind)),',
      'pinned',
    ],
    ['return client.subscribe(url, ...rest)', 'own'],
  ],
  'offer.ts': [
    ['const bytes = await client.fetchRecord(url, own, record.kind)', 'own'],
    [
      'const offered = await offerRecord(record, behind, (url) => client.publish(url, bytes), { staleHolds: true })',
      'own',
    ],
  ],
  'pair-code.ts': [
    [
      'return guarded(guard, url, () => (client.pairOpen === undefined ? null : client.pairOpen(url, open)))',
      'pinned',
    ],
    [
      'return guarded(guard, url, () => (client.pairClaim === undefined ? null : client.pairClaim(url, nameplate)))',
      'pinned',
    ],
  ],
  'pairing.ts': [
    ['bytes = await client.fetchRecord(url, owner, kind)', 'ports'],
    ['const publish = (url: string) => p.client.publish(url, core.serializeRecord(r))', 'ports'],
    ['const publish = (url: string) => p.client.publish(url, core.serializeRecord(r))', 'ports'],
    ['await p.client.publish(at, core.serializeRecord(r)).catch(() => {})', 'ports'],
    ['const pub = (r: core.AcRecord) => p.client.publish(at, core.serializeRecord(r))', 'ports'],
    ['const sub = p.client.subscribe(at, v.i, i.signing, [], null)', 'ports'],
    ['await p.client.publish(v.relay, env.bytes)', 'ports'],
  ],
  'receiver.ts': [
    ['const sub = withPin(pin, () => relay.subscribe(url, mailbox, keys.signing, hops, null))', 'pinned'],
  ],
  'resolver.ts': [
    [
      'const bytes = await guarded(this.#o.guard, url, () => this.#o.source.relayRecord(url, address, kind))',
      'pinned',
    ],
    ['const bytes = await this.#o.source.relayRecord(url, address, kind)', 'ports'],
  ],
  'sender.ts': [
    ['outcome = await withPin(pin, () => relay.publish(t.relay, bytes))', 'pinned'],
    ['await withPin(pin, () => this.#o.relay.publish(url, own.bytes))', 'pinned'],
    ["const bytes = await records.relayRecord(url, this.#mailbox, 'address')", 'ports'],
  ],
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  )
}

describe('the relay calls of the edge, listed', () => {
  it('finds every relay call in the source in the list, and nothing the list does not hold', () => {
    const found: Record<string, string[]> = {}
    for (const file of sources(SRC)) {
      const name = relative(SRC, file)
      if (ADAPTERS.has(name)) continue
      const lines = readFileSync(file, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => CALL.test(l) && !l.startsWith('*') && !l.startsWith('//'))
      if (lines.length > 0) found[name] = lines
    }
    const listed = Object.fromEntries(Object.entries(SITES).map(([f, rows]) => [f, rows.map(([l]) => l)]))
    expect(found).toEqual(listed)
  })

  it('leaves no judge-only check in front of a call: guardCheck and guardRefusal are for callers outside', () => {
    for (const file of sources(SRC)) {
      if (relative(SRC, file) === 'net.ts') continue
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/guardCheck\(|guardRefusal\(/)
    }
  })
})

const PEER = 'https://peer.test'
const HOME = 'https://home.test'
const A = '1.1.1.1'

/** A relay stand-in that notes the pin each call runs under. */
class PinNotingRelay extends MemoryRelay {
  readonly pins: (RelayPin | undefined)[] = []

  override async publish(url: string, bytes: Uint8Array) {
    this.pins.push(currentPin())
    return super.publish(url, bytes)
  }

  override async fetch(url: string, id: string, proof: FetchProof) {
    this.pins.push(currentPin())
    return super.fetch(url, id, proof)
  }

  override async fetchRecord(url: string, address: string, kind: string) {
    this.pins.push(currentPin())
    return super.fetchRecord(url, address, kind)
  }

  override subscribe(...a: Parameters<MemoryRelay['subscribe']>) {
    this.pins.push(currentPin())
    return super.subscribe(...a)
  }

  async pairOpen(_url: string, _open: PairOpen): Promise<string | null> {
    this.pins.push(currentPin())
    return '7'
  }

  async pairClaim(): Promise<null> {
    this.pins.push(currentPin())
    return null
  }
}

function counting(answers: readonly string[]): Lookup & { calls: number } {
  const l = Object.assign(
    async () => {
      l.calls++
      return answers
    },
    { calls: 0 },
  )
  return l
}

const PINNED = { host: 'peer.test', addresses: [A] }

function carol(relay: PinNotingRelay, lookup: Lookup) {
  const store = new SqliteStore(':memory:')
  const edge = new Edge({
    keys: P.carol.keys,
    store,
    relays: { client: relay, urls: [HOME] },
    records: relay.recordSource(),
    policy: { roots: [], types: [] },
    clock: new FakeClock(),
    rng: seededRng('guard-sites'),
    audit: new MemoryAuditSink(),
    lookup,
  })
  return { edge, store }
}

describe('each guarded call runs connected to the address its one lookup checked', () => {
  it("send: the lookup of the bob's record, the records left first and the envelope", async () => {
    const relay = new PinNotingRelay()
    relay.records.set(
      `${HOME} ${P.bob.address} address`,
      serializeRecord(addressRecord(P.bob, { relays: [PEER] })),
    )
    const lookup = counting([A])
    const { edge, store } = carol(relay, lookup)
    try {
      const sent = await edge.send({ to: [P.bob.address], type: 'chat.v1', body: {} })
      expect(sent.targets.map((t) => t.state)).toEqual(['published'])
      const atPeer = relay.pins.filter((p) => p !== undefined)
      expect(atPeer.length).toBeGreaterThan(0)
      for (const p of atPeer) expect(p).toEqual(PINNED)
      // The envelope's POST, the last call, is pinned.
      expect(relay.pins.at(-1)).toEqual(PINNED)
      expect(lookup.calls).toBe(1)
    } finally {
      store.close()
    }
  })

  it('fetch by id and a record publish at a peer relay', async () => {
    const relay = new PinNotingRelay()
    const lookup = counting([A])
    const { edge, store } = carol(relay, lookup)
    try {
      await edge.fetch(PEER, 'x'.repeat(10)).catch(() => {})
      await edge.publishRecord(addressRecord(P.carol, { relays: [HOME] }), [PEER])
      expect(relay.pins).toEqual([PINNED, PINNED])
      expect(lookup.calls).toBe(2)
      // The edge's own relay goes by name, never looked up.
      await edge.publishRecord(addressRecord(P.carol, { relays: [HOME], iat: 1_800_000_001 }), [HOME])
      expect(relay.pins.at(-1)).toBeUndefined()
      expect(lookup.calls).toBe(2)
    } finally {
      store.close()
    }
  })

  it('subscribe: the subscription is opened under the pin, judged once', async () => {
    const relay = new PinNotingRelay()
    const lookup = counting([A])
    const { edge, store } = carol(relay, lookup)
    const abort = new AbortController()
    const running = edge.receiver.run(PEER, abort.signal).catch(() => {})
    await new Promise((r) => setTimeout(r, 20))
    abort.abort()
    await running
    store.close()
    expect(relay.pins[0]).toEqual(PINNED)
    expect(lookup.calls).toBe(1)
  })

  it('pairing: every call of a guarded client, a peer relay pinned and an own relay by name', async () => {
    const relay = new PinNotingRelay()
    const lookup = counting([A])
    const client = guardedClient(relay, new RelayGuard({ own: [HOME], lookup }))
    await client.fetchRecord(PEER, P.bob.address, 'address')
    await client.publish(PEER, serializeRecord(addressRecord(P.carol)))
    await client.fetchRecord(HOME, P.bob.address, 'address')
    expect(relay.pins).toEqual([PINNED, PINNED, undefined])
    expect(lookup.calls).toBe(2)
    expect(() => client.subscribe(PEER, P.bob.address, P.bob.signing, [], null)).toThrow(/own relays/)
  })

  it('a rendezvous open and claim', async () => {
    const relay = new PinNotingRelay()
    const lookup = counting([A])
    const guard = new RelayGuard({ own: [], lookup })
    const open = { inviter: '', invitation: '', relays: [], ttl: 1, sig: '' }
    await openRendezvous(relay as RelayClient, PEER, open, guard)
    await claimRendezvous(relay as RelayClient, PEER, '7', guard)
    expect(relay.pins).toEqual([PINNED, PINNED])
    expect(lookup.calls).toBe(2)
  })
})
