import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { tempDir, testIo } from './support/io.ts'
import { MemoryRelay } from './support/relay.ts'
import { cli } from './support/run.ts'

// Several --relay given: each is one of the identity's own relays for that run, matched by its whole base. The relays
// here are in memory (MemoryRelay): no address is called on any network.

const tmp = tempDir('given-relays')
afterAll(() => tmp.cleanup())
const RELAY = 'http://127.0.0.1:9'
const [P1, P2] = ['http://10.0.0.7:4000', 'http://10.0.0.8:4000/bag']
let n = 0

/** Alice and bob in one home; bob's address record names `bobs`. */
async function world(...bobs: string[]) {
  const relay = new MemoryRelay()
  const io = testIo(relay)
  const dir = join(tmp.dir, `home-${n++}`)
  await cli(io, 'keygen', '--new', 'alice', '--dir', dir)
  const bob = (await cli(io, 'keygen', '--new', 'bob', '--dir', dir)).out[0] as string
  const file = join(dir, 'bob.address.json')
  const relays = bobs.flatMap((u) => ['--relay', u])
  await cli(io, 'record', 'address', 'bob', ...relays, '--sealing-key', '--out', file, '--dir', dir)
  await cli(io, 'publish', RELAY, file, '--dir', dir)
  const send = (...given: string[]) =>
    cli(
      io,
      'send',
      '--as',
      'alice',
      '--to',
      bob,
      ...given.flatMap((u) => ['--relay', u]),
      '--type',
      'chat.v1',
      '--body',
      '{}',
      '--dir',
      dir,
    )
  return { relay, io, dir, bob, file, send }
}

/** Every file of a home with its bytes, so a run that writes nothing about relays leaves them as they were. */
function snapshot(dir: string, skip: RegExp): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string): void => {
    for (const e of readdirSync(d)) {
      const f = join(d, e)
      if (statSync(f).isDirectory()) walk(f)
      else if (!skip.test(f)) out[f] = readFileSync(f, 'base64')
    }
  }
  walk(dir)
  return out
}

describe('--relay given more than once', () => {
  it('two given private relays are both own: a peer whose record names the second is reached with no flag', async () => {
    const w = await world(P2)
    const sent = await w.send(RELAY, P1, P2)
    expect([sent.code, sent.out[1], sent.err]).toEqual([0, `published ${P2} tries=1`, []])
    const first = await w.send(P1, P2)
    expect([first.code, first.out[1], first.err]).toEqual([0, `published ${P2} tries=1`, []])
  })

  it('the same host on another port or another path is not own: refused resolve-failed', async () => {
    for (const other of ['http://10.0.0.8:4001/bag', 'http://10.0.0.8:4000/other']) {
      const w = await world(other)
      const sent = await w.send(RELAY, P2)
      expect([sent.code, sent.out[1]], other).toEqual([1, `failed ${other} tries=1 reason=resolve-failed`])
    }
  })

  it('a given relay with a query or a fragment is usage, and two spellings of one relay count once', async () => {
    const w = await world(P2)
    const bad = await w.send(RELAY, `${P2}?x=1`)
    expect([bad.code, bad.err[0]]).toEqual([
      1,
      `bag: usage: ${P2}?x=1: a relay URL takes no query (?) and no fragment (#)`,
    ])
    const many = await w.send(...Array.from({ length: 65 }, (_, i) => `http://127.0.0.1:${i + 1}`))
    expect([many.code, many.err[0]]).toEqual([1, 'bag: usage: at most 64 --relay, not 65'])
    const twice = await w.send(RELAY, `${RELAY}/`, P2, `${P2}/`)
    expect([twice.code, twice.out[1]]).toEqual([0, `published ${P2} tries=1`])
  })

  it('a given relay is own for that run only: the home keeps nothing of it, and the next run without it refuses', async () => {
    const w = await world(P2)
    const before = snapshot(w.dir, /\.sqlite|audit\.jsonl|\/state\//)
    expect((await w.send(RELAY, P2)).code).toBe(0)
    expect(snapshot(w.dir, /\.sqlite|audit\.jsonl|\/state\//)).toEqual(before)
    const later = await w.send(RELAY)
    expect([later.code, later.out[1]]).toEqual([1, `failed ${P2} tries=1 reason=resolve-failed`])
  })

  it('a record an own relay serves is still checked: a record with a bad signature there is refused', async () => {
    const w = await world(P2)
    const key = `${w.bob} address`
    const good = new TextDecoder().decode(w.relay.records.get(key) as Uint8Array)
    const sig = (JSON.parse(good) as { sig: string }).sig
    const bad = good.replace(sig, `${sig.slice(0, -1)}${sig.endsWith('0') ? '1' : '0'}`)
    w.relay.records.set(key, new TextEncoder().encode(bad))
    const looked = await cli(
      w.io,
      'lookup',
      w.bob,
      '--as',
      'alice',
      '--relay',
      RELAY,
      '--relay',
      P2,
      '--dir',
      w.dir,
    )
    expect(looked.out.filter((l) => l.startsWith(`${P2} `) && l.includes('kind=address'))).toEqual([
      `${P2} error kind=address bad-record-sig: sig is not the signature of the record key`,
    ])
  })
})
