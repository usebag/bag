import { createHash, randomBytes } from 'node:crypto'
import {
  type ClientRequest,
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingMessage,
} from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { type Duplex, Readable } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'
import { AcError } from '@usebag/core'
import { hostOf, type RelayPin } from '../net.ts'
import { proxyAuth, proxyFor, tunnel } from '../proxy.ts'
import type { SocketLike } from './ws-relay.ts'

// A guarded relay call, connected to the address the guard checked (net.ts, `guarded`): node:http and node:https with
// a lookup that answers that address, so the TLS server name, the certificate check and the Host header stay the
// URL's name, and no other DNS answer is used. A connection kept alive is pooled under the origin AND the address, so
// it is reused only for both. No redirect is followed: a 3xx is the relay's answer. Under the environment's proxy
// (HTTPS_PROXY or HTTP_PROXY, NO_PROXY honoured: proxy.ts), https and the subscription go through a CONNECT tunnel to
// the checked address, and an http call sends its absolute request line to the checked address with Host the name. A
// proxy that refuses that fails the call with its own answer; nothing is tried by name. The subscription speaks the
// WebSocket protocol (RFC 6455) itself on that connection: text frames, ping and close.

type Env = Readonly<Record<string, string | undefined>>

/** Tests only: where a checked address is dialled (a loopback stand-in), the proxy environment, an extra trust root. */
export interface PinHooks {
  readonly dial?: (address: string) => string
  readonly env?: Env
  readonly ca?: string
  /** How long a kept connection may sit idle before it is closed, in place of IDLE_MS. */
  readonly idleMs?: number
}

let hooks: PinHooks = {}

/** Tests only: sets the hooks ({} for none). */
export function setPinHooks(h: PinHooks): void {
  hooks = h
}

const secure = (u: URL): boolean => u.protocol === 'https:' || u.protocol === 'wss:'
const portOf = (u: URL): number => Number(u.port || (secure(u) ? 443 : 80))
const authority = (address: string, port: number): string =>
  `${isIP(address) === 6 ? `[${address}]` : address}:${port}`
const trust = (): { ca?: string } => (hooks.ca === undefined ? {} : { ca: hooks.ca })

/**
 * How long a kept connection may sit idle before the pool closes it: 4 s, the fetch client's own figure, under the
 * idle limit of a relay's front end, so that a connection the front end has already closed is not reused. The agent's
 * `timeout` sets it on each socket, and the agent destroys a free one when it fires; on a socket in use it only marks
 * the request, which bag's own time limit governs.
 */
export const IDLE_MS = 4000
const idle = (): { timeout: number } => ({ timeout: hooks.idleMs ?? IDLE_MS })

const agents = new Map<string, HttpAgent>()
/** The by-name connections, a pool apart: no by-name connection ever serves a pinned call, nor the reverse. */
const named = new Map<string, HttpAgent>()

/** The kept-alive connections of `u`'s origin by name, through the system's resolver: the edge's own relays. */
export function namedAgent(u: URL): HttpAgent {
  const key = `${u.protocol}//${u.host}`
  const kept = named.get(key)
  if (kept !== undefined) return kept
  const options = { keepAlive: true, ...idle(), ...trust() }
  const agent = secure(u) ? new HttpsAgent(options) : new HttpAgent(options)
  named.set(key, agent)
  return agent
}

/** The kept-alive connections of `u`'s origin at one checked address: the pool's key holds both. */
export function pinnedAgent(u: URL, address: string): HttpAgent {
  const key = `${u.protocol}//${u.host} ${address}`
  const kept = agents.get(key)
  if (kept !== undefined) return kept
  // With autoSelectFamily off, net asks the lookup for one address, and this one answers the checked address.
  const lookup: LookupFunction = (_host, _options, done) => {
    const dialled = hooks.dial?.(address) ?? address
    done(null, dialled, isIP(dialled))
  }
  const options = { keepAlive: true, lookup, autoSelectFamily: false, ...idle(), ...trust() }
  const agent = secure(u) ? new HttpsAgent(options) : new HttpAgent(options)
  agents.set(key, agent)
  return agent
}

interface Sent {
  readonly method: string
  readonly headers: Record<string, string>
  readonly signal?: AbortSignal | undefined
  /** An upgrade: under an http proxy it goes through a tunnel too, since an upgrade is not forwarded. */
  readonly upgrade?: boolean
}

/**
 * One request of `u` connected to `address`, or by name for null (the system's resolver, or the proxy's), directly or
 * through the environment's proxy; not yet ended.
 */
async function open(u: URL, address: string | null, s: Sent): Promise<ClientRequest> {
  const proxy = proxyFor(hooks.env ?? process.env, u.href)
  const base = {
    method: s.method,
    headers: s.headers,
    ...(s.signal === undefined ? {} : { signal: s.signal }),
  }
  const request = secure(u) ? httpsRequest : httpRequest
  if (proxy === null) {
    return request(u, { ...base, agent: address === null ? namedAgent(u) : pinnedAgent(u, address) })
  }
  // By name, the proxy is asked for the name (u.hostname keeps an IPv6 literal's brackets).
  const at = address === null ? `${u.hostname}:${portOf(u)}` : authority(address, portOf(u))
  // By name, http goes through a CONNECT tunnel too, as Node's own proxy agent sends it; a pinned http call sends the
  // absolute request line to the checked address.
  if (secure(u) || s.upgrade === true || address === null) {
    const socket = await tunnel(proxy, at, s.signal ?? new AbortController().signal)
    // The name for the certificate check; a server name (SNI) only for a name, never for an address literal.
    const host = u.hostname.replace(/^\[(.*)\]$/, '$1')
    const sni = isIP(host) === 0 ? { servername: host } : {}
    const tls = secure(u) ? tlsConnect({ socket, host, ...sni, ...trust() }) : socket
    return request(u, { ...base, createConnection: () => tls })
  }
  const via = proxy.protocol === 'https:' ? httpsRequest : httpRequest
  return via({
    ...base,
    host: proxy.hostname,
    port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
    path: `http://${at}${u.pathname}${u.search}`,
    headers: { ...s.headers, host: u.host, ...proxyAuth(proxy) },
  })
}

/** Tries each checked address in order while none was connected; past a connection, the first failure stands. */
async function each<T>(pin: RelayPin, url: string, one: (address: string) => Promise<T>): Promise<T> {
  if (hostOf(url) !== pin.host) {
    throw new AcError('resolve-failed', `${url}: not ${pin.host}, the host bag checked for this call`)
  }
  let last: unknown = new AcError('resolve-failed', `${pin.host}: no address was checked`)
  for (const address of pin.addresses) {
    try {
      return await one(address)
    } catch (e) {
      last = e
      if ((e as { unconnected?: boolean }).unconnected !== true) throw e
    }
  }
  throw last
}

/** Marks an error of `req` that came before its socket connected, so the next checked address may be tried. */
function watch(req: ClientRequest, reject: (e: unknown) => void): void {
  let connected = false
  req.on('socket', (socket) => {
    if (!socket.connecting) connected = true
    else socket.once('connect', () => (connected = true))
  })
  // `reused`: the connection was kept from an earlier call (a publish may be sent once more on its reset). The error
  // reads as the fetch client's ("fetch failed", its cause the socket's), so a caller sees one form whichever carried it.
  req.on('error', (e) =>
    reject(
      Object.assign(new TypeError('fetch failed', { cause: e }), {
        unconnected: !connected,
        reused: req.reusedSocket,
      }),
    ),
  )
}

/** A response of node:http as a fetch Response, its url the one asked. */
function toResponse(url: string, method: string, res: IncomingMessage): Response {
  const status = res.statusCode ?? 0
  const headers = new Headers()
  for (const [k, v] of Object.entries(res.headers)) for (const x of [v ?? []].flat()) headers.append(k, x)
  const empty = method === 'HEAD' || status === 204 || status === 205 || status === 304
  if (empty) res.resume()
  const body = empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>)
  const response = new Response(body, { status, headers })
  Object.defineProperty(response, 'url', { value: url })
  return response
}

/** One request of `url` by `init`, connected to `address` (null: by name), as a fetch Response. */
async function one(url: string, init: RequestInit, address: string | null): Promise<Response> {
  const u = new URL(url)
  const method = init.method ?? 'GET'
  const headers = Object.fromEntries(new Headers(init.headers ?? {}))
  const raw = init.body
  const body = raw === undefined || raw === null ? null : Buffer.from(raw as Uint8Array | string)
  if (body !== null) headers['content-length'] = String(body.length)
  const req = await open(u, address, { method, headers, signal: init.signal ?? undefined })
  return new Promise<Response>((resolve, reject) => {
    watch(req, reject)
    req.on('response', (res) => {
      try {
        resolve(toResponse(url, method, res))
      } catch (e) {
        res.destroy()
        reject(e)
      }
    })
    req.end(body ?? undefined)
  })
}

/** A fetch whose every request connects to `pin`'s addresses: the relay client's HTTP calls under `guarded`. */
export function pinnedFetch(pin: RelayPin): (url: string, init?: RequestInit) => Promise<Response> {
  return (url, init = {}) => each(pin, url, (address) => one(url, init, address))
}

/**
 * The fetch of a call that goes by name (one of the edge's own relays, or a client with no guard): the system's
 * resolver, the by-name pool, the environment's proxy asked for the name; no redirect followed.
 */
export const namedFetch = (url: string, init: RequestInit = {}): Promise<Response> => one(url, init, null)

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
/** The largest message the subscription buffers: frames carry an envelope of at most 196,608 bytes, escaped. */
const MAX_MESSAGE = 1_048_576

type Listener = ((event: { readonly data: unknown }) => void) | (() => void)

/** A WebSocket client on a connection to the checked address (RFC 6455): the part of a WebSocket the subscription uses. */
class PinnedSocket implements SocketLike {
  readonly #listeners = { message: [] as Listener[], close: [] as Listener[] }
  #socket: Duplex | null = null
  #buffer = Buffer.alloc(0)
  #parts: Buffer[] = []
  #size = 0
  #binary = false
  #done = false

  constructor(url: string, pin: RelayPin) {
    this.#open(url, pin).catch(() => this.#end())
  }

  addEventListener(type: 'message' | 'close', listener: Listener): void {
    this.#listeners[type].push(listener)
  }

  send(data: string): void {
    this.#frame(0x1, Buffer.from(data))
  }

  close(): void {
    this.#frame(0x8, Buffer.alloc(0))
    this.#end()
  }

  async #open(url: string, pin: RelayPin): Promise<void> {
    const u = new URL(url.replace(/^ws/, 'http'))
    const key = randomBytes(16).toString('base64')
    const accept = createHash('sha1')
      .update(key + GUID)
      .digest('base64')
    const headers = {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': key,
    }
    await each(pin, u.href, async (address) => {
      const req = await open(u, address, { method: 'GET', headers, upgrade: true })
      return new Promise<void>((resolve, reject) => {
        watch(req, reject)
        req.on('response', (res) => {
          res.resume()
          reject(new Error(`the upgrade answered ${res.statusCode}`))
        })
        req.on('upgrade', (res, socket, head) => {
          if (this.#done || res.statusCode !== 101 || res.headers['sec-websocket-accept'] !== accept) {
            socket.destroy()
            reject(new Error('the upgrade was not accepted'))
            return
          }
          this.#socket = socket
          socket.on('data', (d: Buffer) => this.#data(d))
          socket.on('close', () => this.#end())
          socket.on('error', () => this.#end())
          if (head.length > 0) this.#data(head)
          resolve()
        })
        req.end()
      })
    })
  }

  /** Reads every whole frame buffered: text messages to the listeners, a ping answered, a close returned. */
  #data(chunk: Buffer): void {
    if (this.#done) return
    this.#buffer = Buffer.concat([this.#buffer, chunk])
    for (;;) {
      const b = this.#buffer
      if (b.length < 2) return
      const op = (b[0] as number) & 0x0f
      let length = (b[1] as number) & 0x7f
      let at = 2
      if (length === 126) {
        if (b.length < 4) return
        length = b.readUInt16BE(2)
        at = 4
      } else if (length === 127) {
        if (b.length < 10) return
        const big = b.readBigUInt64BE(2)
        length = big > BigInt(MAX_MESSAGE) ? MAX_MESSAGE + 1 : Number(big)
        at = 10
      }
      const fin = ((b[0] as number) & 0x80) !== 0
      const control = op >= 0x8
      // A server never masks (RFC 6455 §5.1); a control frame is whole and at most 125 bytes (§5.5); a data frame is
      // text, binary or a continuation of one begun (§5.2, §5.4); nothing past the cap is kept. Any other frame ends
      // the connection.
      const bad =
        ((b[1] as number) & 0x80) !== 0 ||
        (control && (length > 125 || !fin || ![0x8, 0x9, 0xa].includes(op))) ||
        (!control && ![0x0, 0x1, 0x2].includes(op)) ||
        (op === 0x0 && this.#parts.length === 0) ||
        ((op === 0x1 || op === 0x2) && this.#parts.length > 0) ||
        (!control && this.#size + length > MAX_MESSAGE)
      if (bad) {
        this.#end()
        return
      }
      if (b.length < at + length) return
      const payload = b.subarray(at, at + length)
      this.#buffer = b.subarray(at + length)
      if (op === 0x8) {
        this.close()
        return
      }
      if (op === 0x9) this.#frame(0xa, payload)
      if (!control) {
        if (op !== 0x0) this.#binary = op === 0x2
        this.#parts.push(Buffer.from(payload))
        this.#size += length
        if (fin) this.#deliver(this.#binary)
      }
    }
  }

  #deliver(binary: boolean): void {
    const whole = Buffer.concat(this.#parts)
    this.#parts = []
    this.#size = 0
    const data = binary ? new Uint8Array(whole) : whole.toString('utf8')
    for (const l of this.#listeners.message) (l as (event: { readonly data: unknown }) => void)({ data })
  }

  /** One frame of the client's, masked (RFC 6455 §5.3); nothing once the socket is done. */
  #frame(op: number, payload: Buffer): void {
    const socket = this.#socket
    if (socket === null || this.#done) return
    const n = payload.length
    const head = Buffer.alloc(n < 126 ? 2 : n < 65_536 ? 4 : 10)
    head[0] = 0x80 | op
    if (n < 126) head[1] = 0x80 | n
    else if (n < 65_536) {
      head[1] = 0x80 | 126
      head.writeUInt16BE(n, 2)
    } else {
      head[1] = 0x80 | 127
      head.writeBigUInt64BE(BigInt(n), 2)
    }
    const mask = randomBytes(4)
    const masked = Buffer.alloc(n)
    for (let i = 0; i < n; i++) masked[i] = (payload[i] as number) ^ (mask[i & 3] as number)
    socket.write(Buffer.concat([head, mask, masked]))
  }

  #end(): void {
    if (this.#done) return
    this.#done = true
    const socket = this.#socket
    socket?.end()
    if (socket !== null) setTimeout(() => socket.destroy(), 1000).unref()
    for (const l of this.#listeners.close) (l as () => void)()
  }
}

/** A subscription's socket to `url` (ws or wss), connected to `pin`'s addresses: the subscription under `guarded`. */
export function pinnedSocket(url: string, pin: RelayPin): SocketLike {
  return new PinnedSocket(url, pin)
}
