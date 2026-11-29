import { describe, expect, it } from 'vitest'
import { classifyAddress, type Lookup, RelayGuard, setDefaultLookup } from '../src/net.ts'

// The guard's address classes, read through a relay URL as bag parses it: one row per special-purpose range (the
// IANA IPv4 and IPv6 Special-Purpose Address Registries, by the core's table), each with addresses inside it and a
// public address on either side of its boundary wherever the space there is public. The registries' Last Updated:
// 2025-10-09.

const noLookup: Lookup = async () => {
  throw new Error('a literal is never looked up')
}
const guard = new RelayGuard({ own: [], lookup: noLookup })
const url = (ip: string): string => (ip.includes(':') ? `https://[${ip}]/` : `https://${ip}/`)

/** The guard's range for a literal relay URL: `public` when it passes. */
async function rangeOf(ip: string): Promise<string> {
  return (await guard.refusal(url(ip)))?.range ?? 'public'
}

interface Row {
  readonly range: string
  readonly inside: readonly string[]
  /** Public addresses just outside the range. */
  readonly beside: readonly string[]
}

const V4: readonly Row[] = [
  { range: '0.0.0.0/32 (RFC 1122)', inside: ['0.0.0.0'], beside: [] },
  {
    range:
      '192.0.0.0/29, 192.0.0.8, .9, .10, .170 and .171 (RFC 7335, 7600, 7723, 8155, 8880), in 192.0.0.0/24',
    inside: ['192.0.0.1', '192.0.0.8', '192.0.0.9', '192.0.0.10', '192.0.0.170', '192.0.0.171'],
    beside: [],
  },
  {
    range: '192.31.196.0/24 (RFC 7535), anycast',
    inside: ['192.31.196.0', '192.31.196.255'],
    beside: ['192.31.195.255', '192.31.197.0'],
  },
  {
    range: '192.52.193.0/24 (RFC 7450), anycast',
    inside: ['192.52.193.0', '192.52.193.255'],
    beside: ['192.52.192.255', '192.52.194.0'],
  },
  { range: '192.88.99.2/32 (RFC 6751), in 192.88.99.0/24', inside: ['192.88.99.2'], beside: [] },
  {
    range: '192.175.48.0/24 (RFC 7534), anycast',
    inside: ['192.175.48.0', '192.175.48.255'],
    beside: ['192.175.47.255', '192.175.49.0'],
  },
  { range: '0.0.0.0/8 (RFC 791)', inside: ['0.0.0.0', '0.255.255.255'], beside: ['1.0.0.0'] },
  {
    range: '10.0.0.0/8 (RFC 1918)',
    inside: ['10.0.0.0', '10.255.255.255'],
    beside: ['9.255.255.255', '11.0.0.0'],
  },
  {
    range: '100.64.0.0/10 (RFC 6598)',
    inside: ['100.64.0.0', '100.100.1.1', '100.127.255.255'],
    beside: ['100.63.255.255', '100.128.0.0'],
  },
  {
    range: '127.0.0.0/8 (RFC 1122)',
    inside: ['127.0.0.0', '127.0.0.1', '127.255.255.255'],
    beside: ['126.255.255.255', '128.0.0.0'],
  },
  {
    range: '169.254.0.0/16 (RFC 3927)',
    inside: ['169.254.0.0', '169.254.169.254', '169.254.255.255'],
    beside: ['169.253.255.255', '169.255.0.0'],
  },
  {
    range: '172.16.0.0/12 (RFC 1918)',
    inside: ['172.16.0.0', '172.31.255.255'],
    beside: ['172.15.255.255', '172.32.0.0'],
  },
  {
    range: '192.0.0.0/24 (RFC 6890)',
    inside: ['192.0.0.0', '192.0.0.255'],
    beside: ['191.255.255.255', '192.0.1.0'],
  },
  {
    range: '192.0.2.0/24 (RFC 5737)',
    inside: ['192.0.2.0', '192.0.2.255'],
    beside: ['192.0.1.255', '192.0.3.0'],
  },
  {
    range: '192.88.99.0/24 (RFC 7526)',
    inside: ['192.88.99.0', '192.88.99.255'],
    beside: ['192.88.98.255', '192.88.100.0'],
  },
  {
    range: '192.168.0.0/16 (RFC 1918)',
    inside: ['192.168.0.0', '192.168.255.255'],
    beside: ['192.167.255.255', '192.169.0.0'],
  },
  {
    range: '198.18.0.0/15 (RFC 2544)',
    inside: ['198.18.0.0', '198.19.255.255'],
    beside: ['198.17.255.255', '198.20.0.0'],
  },
  {
    range: '198.51.100.0/24 (RFC 5737)',
    inside: ['198.51.100.0', '198.51.100.255'],
    beside: ['198.51.99.255', '198.51.101.0'],
  },
  {
    range: '203.0.113.0/24 (RFC 5737)',
    inside: ['203.0.113.0', '203.0.113.255'],
    beside: ['203.0.112.255', '203.0.114.0'],
  },
  { range: '224.0.0.0/4 (RFC 5771)', inside: ['224.0.0.0', '239.255.255.255'], beside: ['223.255.255.255'] },
  { range: '240.0.0.0/4 (RFC 1112)', inside: ['240.0.0.0', '254.255.255.255'], beside: [] },
  { range: '255.255.255.255/32 (RFC 919)', inside: ['255.255.255.255'], beside: [] },
]

const V6: readonly Row[] = [
  { range: '::/128 (RFC 4291)', inside: ['::'], beside: [] },
  { range: '::1/128 (RFC 4291)', inside: ['::1'], beside: [] },
  {
    range: '::ffff:0:0/96 (RFC 4291), as the IPv4 it carries',
    inside: ['::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:100.64.0.1', '::ffff:192.0.2.1'],
    beside: ['::ffff:8.8.8.8', '::ffff:100.128.0.0'],
  },
  {
    range: '64:ff9b::/96 (RFC 6052), as the IPv4 it carries',
    inside: ['64:ff9b::10.0.0.1', '64:ff9b::7f00:1', '64:ff9b::100.64.0.1', '64:ff9b::198.18.0.1'],
    beside: ['64:ff9b::8.8.8.8', '64:ff9b::100.128.0.0'],
  },
  {
    range: '64:ff9b:1::/48 (RFC 8215)',
    inside: ['64:ff9b:1::', '64:ff9b:1:ffff::1', '64:ff9b:1::8.8.8.8'],
    beside: [],
  },
  { range: '100::/64 (RFC 6666)', inside: ['100::', '100::ffff:ffff:ffff:ffff'], beside: [] },
  {
    range: '2001::/23 (RFC 2928), Teredo 2001::/32 (RFC 4380) in it',
    inside: ['2001::', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:1ff:ffff::1'],
    beside: ['2000:ffff:ffff:ffff::1', '2001:200::'],
  },
  { range: '100:0:0:1::/64 (RFC 9780)', inside: ['100:0:0:1::', '100:0:0:1:ffff::1'], beside: [] },
  {
    range:
      'the blocks inside 2001::/23: 2001:1::1 to ::3, 2001:2::/48, 2001:3::/32, 2001:4:112::/48, 2001:10::/28, 2001:20::/28, 2001:30::/28',
    inside: [
      '2001:1::1',
      '2001:1::2',
      '2001:1::3',
      '2001:2::1',
      '2001:3::1',
      '2001:4:112::1',
      '2001:10::1',
      '2001:20::1',
      '2001:30::1',
    ],
    beside: [],
  },
  {
    range: '2620:4f:8000::/48 (RFC 7534), anycast',
    inside: ['2620:4f:8000::', '2620:4f:8000:ffff::1'],
    beside: ['2620:4f:7fff:ffff::1', '2620:4f:8001::'],
  },
  {
    range: '2001:db8::/32 (RFC 3849)',
    inside: ['2001:db8::', '2001:db8:ffff:ffff::1'],
    beside: ['2001:db7:ffff:ffff::1', '2001:db9::'],
  },
  {
    range: '2002::/16 (RFC 3056), whatever IPv4 it carries',
    inside: ['2002::', '2002:a00:1::1', '2002:808:808::1', '2002:ffff:ffff::1'],
    beside: ['2001:ffff:ffff::1', '2003::'],
  },
  {
    range: '3fff::/20 (RFC 9637)',
    inside: ['3fff::', '3fff:fff:ffff::1'],
    beside: ['3ffe:ffff::1', '3fff:1000::'],
  },
  { range: '5f00::/16 (RFC 9602), outside 2000::/3', inside: ['5f00::1'], beside: [] },
  { range: 'fc00::/7 (RFC 4193)', inside: ['fc00::', 'fdff:ffff::1'], beside: [] },
  { range: 'fe80::/10 (RFC 4291)', inside: ['fe80::', 'febf:ffff::1'], beside: [] },
  { range: 'fec0::/10 (RFC 3879)', inside: ['fec0::1', 'feff:ffff::1'], beside: [] },
  { range: 'ff00::/8 (RFC 4291)', inside: ['ff02::1', 'ffff::1'], beside: [] },
  {
    range: '::a.b.c.d, the deprecated compatible form (RFC 4291)',
    inside: ['::127.0.0.1', '::8.8.8.8'],
    beside: [],
  },
  {
    range: 'the public unicast space 2000::/3',
    inside: [],
    beside: ['2000::', '2606:4700:4700::1111', '3ffe::1'],
  },
]

describe('the guard refuses every special-purpose address and passes the public space beside it', () => {
  for (const row of [...V4, ...V6]) {
    it(`${row.range}: refused inside, public beside`, async () => {
      for (const ip of row.inside) expect(await rangeOf(ip), ip).not.toBe('public')
      for (const ip of row.beside) expect(await rangeOf(ip), ip).toBe('public')
    })
  }

  it('names the class of each range as the core names it', async () => {
    const named: [string, string][] = [
      ['100.64.0.1', 'shared'],
      ['192.0.2.1', 'documentation'],
      ['198.18.0.1', 'benchmarking'],
      ['192.0.0.1', 'special'],
      ['240.0.0.1', 'reserved'],
      ['2001:db8::1', 'documentation'],
      ['fec0::1', 'reserved'],
      ['::ffff:10.0.0.1', 'private'],
    ]
    for (const [ip, range] of named) expect(await rangeOf(ip), ip).toBe(range)
  })
})

describe('every literal form a URL accepts is classified as the address it means', () => {
  const forms: [string, string][] = [
    ['http://2130706433/', 'loopback'],
    ['http://0x7f000001/', 'loopback'],
    ['http://0x7F.1/', 'loopback'],
    ['http://127.1/', 'loopback'],
    ['http://0177.0.0.1/', 'loopback'],
    ['http://017700000001/', 'loopback'],
    ['http://10.1/', 'private'],
    ['http://0xa.0.0.1/', 'private'],
    ['http://1681915905/', 'shared'],
    ['http://[::ffff:127.0.0.1]/', 'loopback'],
    ['http://[0:0:0:0:0:ffff:7f00:1]/', 'loopback'],
    ['http://[64:ff9b::a00:1]/', 'private'],
    ['http://[FE80::1]/', 'link-local'],
    ['http://[fe80::1%25en0]/', 'bad-url'],
    ['http://127.0.0.1./', 'loopback'],
    ['http://134744072/', 'public'],
    ['http://0x8.0x8.0x8.0x8/', 'public'],
  ]
  for (const [text, range] of forms) {
    it(`${text} is ${range}`, async () => {
      expect((await guard.refusal(text))?.range ?? 'public').toBe(range)
    })
  }

  it('reads a lookup answer with a zone id as its address, and refuses an answer that is not an address', async () => {
    expect(classifyAddress('fe80::1%en0')).toBe('link-local')
    const odd = new RelayGuard({ own: [], lookup: async () => ['8.8.8.8', 'not-an-address'] })
    expect((await odd.refusal('https://relay.test/'))?.range).toBe('reserved')
  })
})

describe('the default lookup seam (tests only)', () => {
  it('answers for a guard given no lookup, and getaddrinfo again once reset', async () => {
    setDefaultLookup(async () => ['10.0.0.1'])
    try {
      expect((await new RelayGuard({ own: [] }).refusal('https://seam.test/'))?.range).toBe('private')
    } finally {
      setDefaultLookup(null)
    }
    expect(
      await new RelayGuard({ own: [], lookup: async () => ['1.1.1.1'] }).refusal('https://seam.test/'),
    ).toBeNull()
  })
})
