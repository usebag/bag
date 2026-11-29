import { describe, expect, it } from 'vitest'
import {
  classifyIp,
  isIpLiteralHost,
  isPublicIp,
  judgeAddresses,
  NET_CATEGORIES,
  type NetCategory,
  parseIp,
} from '../src/net.ts'
import { readVectors } from './support/vectors.ts'

// The shared case file, which crates/ac-core/src/net/tests.rs reads too: the two cores cannot hold different rows.
const CASES = readVectors('net.json') as {
  classified: [string, NetCategory][]
  unparsed: string[]
  registry: { block: string; inside: string[]; public: string[] }[]
}
const CLASSIFIED: readonly (readonly [string, NetCategory])[] = CASES.classified
const UNPARSED: readonly string[] = CASES.unparsed

describe('net: the private-address guard', () => {
  it.each(CLASSIFIED)('classifies %s as %s', (text, category) => {
    expect(parseIp(text)).not.toBeNull()
    expect(classifyIp(text)).toBe(category)
    expect(isPublicIp(text)).toBe(category === 'public')
  })

  it('has every category in the table, with these counts (a dropped row fails)', () => {
    const counts = Object.fromEntries(NET_CATEGORIES.map((c) => [c, 0])) as Record<NetCategory, number>
    for (const [, category] of CLASSIFIED) counts[category]++
    expect(counts).toEqual({
      public: 32,
      unspecified: 3,
      loopback: 5,
      'link-local': 6,
      private: 8,
      shared: 2,
      ula: 3,
      multicast: 4,
      documentation: 5,
      benchmarking: 2,
      special: 8,
      reserved: 10,
    })
    expect(CLASSIFIED.length).toBe(88)
    expect(new Set(CLASSIFIED.map(([text]) => text)).size).toBe(88)
    expect(UNPARSED.length).toBe(21)
  })

  it('counts every block of the special-purpose registries as not public, and the space beside it as public', () => {
    expect(CASES.registry).toHaveLength(50)
    for (const { block, inside, public: beside } of CASES.registry) {
      for (const text of inside) expect(isPublicIp(text), `${block}: ${text}`).toBe(false)
      for (const text of beside) expect(isPublicIp(text), `${block}: ${text}`).toBe(true)
    }
  })

  it.each(UNPARSED.map((t) => [t]))('reads %j as no address', (text) => {
    expect(parseIp(text)).toBeNull()
    expect(classifyIp(text)).toBeNull()
    expect(isPublicIp(text)).toBe(false)
  })

  it('reads IPv4 into 4 bytes and IPv6 into 16, with an IPv4 tail and "::" in place', () => {
    expect(parseIp('192.0.2.1')).toEqual(Uint8Array.from([192, 0, 2, 1]))
    expect(parseIp('::ffff:1.2.3.4')).toEqual(Uint8Array.from([...Array(10).fill(0), 0xff, 0xff, 1, 2, 3, 4]))
    expect(parseIp('1::')).toEqual(Uint8Array.from([0, 1, ...Array(14).fill(0)]))
    expect(parseIp('1:2:3:4:5:6:7::')).toEqual(
      Uint8Array.from([0, 1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0, 7, 0, 0]),
    )
    expect(parseIp('::2:3:4:5:6:7:8')).toEqual(
      Uint8Array.from([0, 0, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0, 7, 0, 8]),
    )
    expect(parseIp('1:2:3:4:5:6:1.2.3.4')).toEqual(
      Uint8Array.from([0, 1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 1, 2, 3, 4]),
    )
    expect(parseIp('ABCD:ef01::')?.slice(0, 4)).toEqual(Uint8Array.from([0xab, 0xcd, 0xef, 0x01]))
    // "::" stands for one group at least, and an IPv4 tail needs room for two groups.
    expect(parseIp('1:2:3:4:5:6:7:8::')).toBeNull()
    expect(parseIp('1:2:3:4:5:6::1.2.3.4')).toBeNull()
    expect(parseIp('1:2:3:4:5:6:7')).toBeNull()
  })

  it('judges a host by every address it resolved to: public only when all are, and there is one', () => {
    expect(judgeAddresses([])).toEqual({ allPublic: false, verdicts: [] })
    expect(judgeAddresses(['8.8.8.8', '2606:4700:4700::1111']).allPublic).toBe(true)
    expect(judgeAddresses(['8.8.8.8', '127.0.0.1', 'nope'])).toEqual({
      allPublic: false,
      verdicts: [
        { address: '8.8.8.8', category: 'public' },
        { address: '127.0.0.1', category: 'loopback' },
        { address: 'nope', category: 'not-an-address' },
      ],
    })
  })

  it.each([
    ['1.2.3.4', true],
    ['127.1', true],
    ['0177.0.0.1', true],
    ['0x7f.1', true],
    ['1.0x7f', true],
    ['1.0X7F', true],
    ['example.0x', true],
    ['2130706433', true],
    ['1.2.3.4.', true],
    ['::1', true],
    ['[::1]', true],
    ['[fe80::1]', true],
    ['acme.example', false],
    ['acme.example.', false],
    ['0x7f.example', false],
    ['a1.b2', false],
    ['1a.2b', false],
    ['.', false],
    ['', false],
    ['[acme.example]', false],
  ] as const)('isIpLiteralHost(%j) is %s', (host, literal) => {
    expect(isIpLiteralHost(host)).toBe(literal)
  })
})
