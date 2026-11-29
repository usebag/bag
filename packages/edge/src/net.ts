import { AsyncLocalStorage } from 'node:async_hooks'
import { lookup as dnsLookup, resolveTxt } from 'node:dns/promises'
import { isIPv4, isIPv6 } from 'node:net'
import { AcError, classifyIp, type NetCategory } from '@usebag/core'
import type { Dns, RelayClient } from './ports.ts'
import { testZoneLoopback } from './test-zone.ts'

// The private-address guard. A relay URL whose host is, or resolves to, an address outside the public range of the
// core's table (packages/core/src/net.ts, which follows the IANA IPv4 and IPv6 Special-Purpose Address Registries,
// an IPv4-mapped or NAT64 address read as the IPv4 it carries), or a name that does not resolve, is refused, unless it
// is one of the edge's own relays: those the operator configured, which the edge already talks to. One non-public
// answer refuses the name, as the core's judgeAddresses does. A guarded call connects only to an address the guard
// checked (`guarded`, below): the answers of the one lookup it judged, with the URL's name kept for TLS and Host. A
// relay URL with a query or a fragment is not used.

/** What kind of address an IP is, by the core's table; every address outside it is public. */
export type AddressClass = NetCategory

/** The four bytes of a dotted-quad IPv4 address, or null for any other text. */
export function ipv4Bytes(text: string): Uint8Array | null {
  return isIPv4(text) ? Uint8Array.from(text.split('.'), Number) : null
}

const groups = (part: string): number[] =>
  part === '' ? [] : part.split(':').map((g) => Number.parseInt(g, 16))

/**
 * The sixteen bytes of an IPv6 address, with `::`, an embedded IPv4 tail, and a zone id (`%en0`, as getaddrinfo
 * writes a link-local answer); null for any other text.
 */
export function ipv6Bytes(text: string): Uint8Array | null {
  const bare = text.replace(/%.*$/, '')
  if (!isIPv6(bare)) return null
  let head = bare
  const tail: number[] = []
  const cut = bare.lastIndexOf(':')
  const v4 = ipv4Bytes(bare.slice(cut + 1))
  if (v4 !== null) {
    tail.push(((v4[0] as number) << 8) | (v4[1] as number), ((v4[2] as number) << 8) | (v4[3] as number))
    head = bare.endsWith(`::${bare.slice(cut + 1)}`) ? bare.slice(0, cut + 1) : bare.slice(0, cut)
  }
  const [left, right] = head.includes('::') ? head.split('::') : [head, undefined]
  const l = groups(left as string)
  const r = right === undefined ? [] : groups(right)
  const words = [...l, ...new Array<number>(8 - l.length - r.length - tail.length).fill(0), ...r, ...tail]
  const out = new Uint8Array(16)
  for (const [i, w] of words.entries()) {
    out[2 * i] = w >> 8
    out[2 * i + 1] = w & 0xff
  }
  return out
}

/**
 * The class of an IP address, IPv4 or IPv6 (a zone id dropped), by the core's table; null for text that is not one
 * (a host name).
 */
export function classifyAddress(ip: string): AddressClass | null {
  const bare = ip.replace(/%.*$/, '')
  return isIPv4(bare) || isIPv6(bare) ? (classifyIp(bare) ?? 'reserved') : null
}

/** A URL's host as the guard reads it: lowercase, an IPv6 literal without its brackets, a name without a final dot. */
export function hostOf(url: string): string {
  const host = new URL(url).hostname
  return host.startsWith('[') ? host.slice(1, -1) : host.replace(/\.$/, '')
}

/** Every address a host name resolves to. */
export type Lookup = (host: string) => Promise<readonly string[]>

/** getaddrinfo through node:dns, every answer. */
export const systemLookup: Lookup = async (host) =>
  (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address)

let defaultLookup: Lookup | null = null

/**
 * Tests only: the lookup of every guard given none (null: getaddrinfo), so that a test whose relays are names no
 * resolver serves asks a stand-in and no real resolver.
 */
export function setDefaultLookup(lookup: Lookup | null): void {
  defaultLookup = lookup
}

/** A relay URL as the guard compares it: parsed and without a trailing slash, or as given when it does not parse. */
export function relayKey(url: string): string {
  try {
    return new URL(url).href.replace(/\/+$/, '')
  } catch {
    return url
  }
}

export interface RelayGuardOptions {
  /**
   * The edge's own relays, which the guard always allows: each matched as a whole base (scheme, host, port and path, as
   * relayKey reads them), whoever names it; never by its host or origin alone.
   */
  readonly own: readonly string[]
  /** Allows every relay URL, every other party's included: for tests, and a closed network of trusted relays. */
  readonly allowPrivate?: boolean
  readonly lookup?: Lookup
}

/**
 * Why the guard refuses a URL: the class of its address, `bad-url` for one that does not parse, `userinfo` for one
 * that carries a user name or password, `query` for one with a query or a fragment, and `unresolved` for a name the
 * guard's own lookup gives no address for.
 */
export interface Refusal {
  readonly range: Exclude<AddressClass, 'public'> | 'bad-url' | 'userinfo' | 'query' | 'unresolved'
  readonly detail: string
}

/** True for a relay URL with a query or a fragment, even an empty one (`?` or `#` anywhere in its text). */
export const hasQueryOrFragment = (url: string): boolean =>
  typeof url === 'string' && (url.includes('?') || url.includes('#'))

/** The words of an `unresolved` refusal. */
export const unresolvedDetail = (host: string): string =>
  `bag could not resolve ${host} itself: bag connects only to a relay address it has checked. If this relay is one of yours, name it as one of your relays.`

/** The line a run that passes --allow-private-relays writes to stderr, once. */
export const GUARD_OFF_LINE =
  "bag: --allow-private-relays: the relay address check is off for every relay this run calls, other people's included"

/** Why a relay URL the person gives is refused as usage: a query or a fragment; null when it has neither. */
export function relayInputRefusal(url: string): string | null {
  return hasQueryOrFragment(url) ? `${url}: a relay URL takes no query (?) and no fragment (#)` : null
}

/** Where a guarded call connects: the addresses the guard checked for `host`, in its lookup's order. */
export interface RelayPin {
  readonly host: string
  readonly addresses: readonly string[]
}

export class RelayGuard {
  readonly #own: ReadonlySet<string>
  readonly #o: RelayGuardOptions

  constructor(options: RelayGuardOptions) {
    this.#o = options
    this.#own = new Set(options.own.filter((u) => !hasQueryOrFragment(u)).map(relayKey))
  }

  /**
   * True for a URL the guard allows without looking at it: one of the edge's own relays, or any with allowPrivate; never
   * one with a query or a fragment.
   */
  allows(url: string): boolean {
    if (hasQueryOrFragment(url)) return false
    return this.#o.allowPrivate === true || this.#own.has(relayKey(url))
  }

  /**
   * Null when the edge may call `url`; else why not. A name with any non-public answer is refused, the range naming the
   * first, and so is a name with no answer (`unresolved`): there is then no checked address to connect to.
   */
  async refusal(url: string): Promise<Refusal | null> {
    return this.allows(url) ? null : (await this.#judge(url)).refusal
  }

  /**
   * Where a guarded call of `url` connects: null when the guard allows it outright (it goes by name, as configured);
   * else the URL's literal address, or every answer of the one lookup the guard judged. GuardRefused for a URL the
   * guard refuses.
   */
  async pin(url: string): Promise<RelayPin | null> {
    if (this.allows(url)) return null
    const { refusal, answers } = await this.#judge(url)
    if (refusal !== null) throw new GuardRefused(refusal, refusal.range === 'unresolved' ? [] : answers)
    return { host: hostOf(url), addresses: answers }
  }

  /**
   * The address a discovery fetch of `url` connects to (spec/SPEC.md §9 item 11, §12.1): null when the
   * guard allows the URL outright (any address may serve it); else the URL's literal address or the first public
   * answer of the one lookup the guard judged. GuardRefused for a URL the guard refuses; resolve-failed for a name with
   * no answer, since there is then no checked address to connect to.
   */
  async connectTo(url: string): Promise<string | null> {
    if (this.allows(url)) return null
    const { refusal, answers } = await this.#judge(url)
    if (refusal?.range === 'unresolved') {
      throw new AcError('resolve-failed', `${url}: ${hostOf(url)} does not resolve`)
    }
    if (refusal !== null) throw new GuardRefused(refusal, answers)
    return answers[0] as string
  }

  /**
   * The guard's verdict on a URL it does not allow outright, and the addresses it judged (the literal, or every answer
   * of the name's one lookup): every one of them public when the verdict is null.
   */
  async #judge(url: string): Promise<{ refusal: Refusal | null; answers: readonly string[] }> {
    const refuse = (refusal: Refusal, answers: readonly string[] = []) => ({ refusal, answers })
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return refuse({ range: 'bad-url', detail: `${JSON.stringify(url)} is not a URL` })
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return refuse({ range: 'userinfo', detail: 'a relay URL with a user name or password in it' })
    }
    if (hasQueryOrFragment(url)) {
      return refuse({ range: 'query', detail: `${url}: a relay URL with a query or a fragment is not used` })
    }
    const host = hostOf(url)
    const literal = classifyAddress(host)
    // The test zone switch (test-zone.ts) lets a loopback literal through, and nothing else.
    if (literal === 'loopback' && testZoneLoopback()) return { refusal: null, answers: [host] }
    if (literal !== null) {
      return literal === 'public'
        ? { refusal: null, answers: [host] }
        : refuse({ range: literal, detail: `${url}: ${host} is a ${literal} address` }, [host])
    }
    if (host === 'localhost' || host.endsWith('.localhost')) {
      return refuse({ range: 'loopback', detail: `${url}: ${host} is a loopback name (RFC 6761)` })
    }
    let answers: readonly string[]
    try {
      answers = await (this.#o.lookup ?? defaultLookup ?? systemLookup)(host)
    } catch {
      answers = []
    }
    if (answers.length === 0) return refuse({ range: 'unresolved', detail: unresolvedDetail(host) })
    // An answer that is not an address at all counts as reserved: only an address the table calls public passes.
    const classes = answers.map((a) => classifyAddress(a) ?? 'reserved')
    const inside = classes.filter((c): c is Exclude<AddressClass, 'public'> => c !== 'public')
    const first = inside[0]
    if (first === undefined) return { refusal: null, answers }
    const n = answers.length
    return refuse(
      {
        range: first,
        detail: `${url}: ${host} resolves to a non-public address (${[...new Set(inside)].join(', ')}) among ${n} answer${n === 1 ? '' : 's'}`,
      },
      answers,
    )
  }

  /** Throws resolve-failed for a URL the guard refuses. */
  async check(url: string): Promise<void> {
    const refused = await this.refusal(url)
    if (refused !== null) throw new AcError('resolve-failed', refused.detail)
  }
}

const pinned = new AsyncLocalStorage<RelayPin>()

/** The pin the current call runs under (`guarded`), or undefined for a call that goes by name. */
export const currentPin = (): RelayPin | undefined => pinned.getStore()

/**
 * Runs `call` with every relay connection it opens going to the addresses `pin` holds (the HTTP calls and the
 * subscription of createRelayClient read it), the name kept for TLS and Host; with a null pin, by name.
 */
export function withPin<T>(pin: RelayPin | null, call: () => T): T {
  return pin === null ? pinned.exit(call) : pinned.run(pin, call)
}

/** Where a call of `url` connects: null (by name) without a guard or for a URL it allows outright; see RelayGuard.pin. */
export function pinFor(guard: RelayGuard | undefined, url: string): Promise<RelayPin | null> {
  return guard === undefined ? Promise.resolve(null) : guard.pin(url)
}

/**
 * The one path of a guarded relay call: `url` judged once (GuardRefused, a resolve-failed, when refused), then `call`
 * run connected to the address that was checked. Without a guard, or for a URL it allows outright, `call` goes by
 * name, and starts in the same turn.
 */
export function guarded<T>(guard: RelayGuard | undefined, url: string, call: () => T): Promise<Awaited<T>> {
  if (guard === undefined || guard.allows(url)) {
    try {
      return Promise.resolve(withPin(null, call)) as Promise<Awaited<T>>
    } catch (e) {
      return Promise.reject(e)
    }
  }
  return guard.pin(url).then((pin) => withPin(pin, call)) as Promise<Awaited<T>>
}

/**
 * `client` with every call judged by `guard` and connected to the address it checked (`guarded`); a subscription goes
 * only to a URL the guard allows outright. Without a guard, `client` as it is.
 */
export function guardedClient(client: RelayClient, guard: RelayGuard | undefined): RelayClient {
  if (guard === undefined) return client
  const { pairOpen, pairClaim } = client
  return {
    publish: (url, bytes) => guarded(guard, url, () => client.publish(url, bytes)),
    fetch: (url, id, proof) => guarded(guard, url, () => client.fetch(url, id, proof)),
    fetchRecord: (url, address, kind) => guarded(guard, url, () => client.fetchRecord(url, address, kind)),
    subscribe: (url, ...rest) => {
      if (!guard.allows(url)) throw new AcError('resolve-failed', `${url}: not one of the edge's own relays`)
      return client.subscribe(url, ...rest)
    },
    ...(pairOpen === undefined
      ? {}
      : { pairOpen: (url, open) => guarded(guard, url, () => pairOpen.call(client, url, open)) }),
    ...(pairClaim === undefined
      ? {}
      : { pairClaim: (url, n) => guarded(guard, url, () => pairClaim.call(client, url, n)) }),
  }
}

/** A guard's refusal of a discovery fetch: resolve-failed, carrying the refusal (a lookup reports it as refused). */
export class GuardRefused extends AcError {
  readonly refusal: Refusal
  /** The addresses the guard judged: the URL's literal address, or every answer of its name's lookup; else none. */
  readonly addresses: readonly string[]

  constructor(refusal: Refusal, addresses: readonly string[] = []) {
    super('resolve-failed', refusal.detail)
    this.name = 'GuardRefused'
    this.refusal = refusal
    this.addresses = addresses
  }
}

/** A TXT lookup: the records at a name, each its character-strings (RFC 1035 §3.3.14), as node:dns answers them. */
export type ResolveTxt = (name: string) => Promise<string[][]>

/**
 * The Dns port over a TXT lookup (spec/SPEC.md §12.2 item 4): a name that does not exist (ENOTFOUND) or holds no TXT
 * record (ENODATA) has none; any other failure (a server failure, a timeout, a refused or unreadable answer) is
 * resolve-failed, naming the name and the error's code.
 */
export function txtDns(resolve: ResolveTxt = resolveTxt): Dns {
  return {
    async txt(name) {
      try {
        return await resolve(name)
      } catch (e) {
        const code = (e as { code?: unknown } | null)?.code
        if (code === 'ENOTFOUND' || code === 'ENODATA') return []
        throw new AcError('resolve-failed', `the TXT lookup of ${name} failed (${String(code ?? e)})`)
      }
    },
  }
}

/** The system's resolver through node:dns/promises resolveTxt (the system resolver at the edge). */
export const systemDns: Dns = txtDns()

/**
 * Checks `url` with the guard, when there is one and it does not allow the URL outright; synchronous for the edge's
 * own relays, so a call to one of them starts in the same turn as before the guard existed.
 */
export function guardCheck(guard: RelayGuard | undefined, url: string): Promise<void> | undefined {
  return guard === undefined || guard.allows(url) ? undefined : guard.check(url)
}

/** The guard's refusal of `url`, or null; synchronous (no await) for a URL it allows outright. */
export function guardRefusal(
  guard: RelayGuard | undefined,
  url: string,
): Refusal | null | Promise<Refusal | null> {
  return guard === undefined || guard.allows(url) ? null : guard.refusal(url)
}
