import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer as createHttp, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttps } from 'node:https'
import { type AddressInfo, connect } from 'node:net'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createRelayClient } from '../src/adapters/http-relay.ts'
import { setPinHooks } from '../src/adapters/pinned.ts'
import { GuardRefused, guarded, type Lookup, RelayGuard, unresolvedDetail } from '../src/net.ts'
import { RelayError, type SubscriptionLink } from '../src/ports.ts'
import { P, tempDir } from './support/fixtures.ts'
import { startWsServer } from './support/ws-server.ts'

// A guarded relay call connects to the address the guard checked, with the URL's name for TLS and Host. Every server
// here is a stand-in on loopback at port 0. The dial hook maps each checked address to loopback and refuses any other,
// so no connection leaves the machine; through a proxy stand-in, the stand-in itself connects to loopback.

const A = '1.1.1.1'
const B = '8.8.4.4'
const ADDRESS = `ed25519:${'ab'.repeat(32)}`
const temp = tempDir('guard-pinned')
const dir = temp.dir
const servers: Server[] = []
/** Sockets a proxy stand-in tunnels, which a server's close does not end. */
const tunnels: Duplex[] = []
let cert = ''
let key = ''

/** A dial hook from checked addresses to loopback; any other address throws, so nothing is dialled outside. */
function dial(map: Record<string, string>): (address: string) => string {
  return (address) => {
    const to = map[address]
    if (to === undefined) throw new Error(`no stand-in for ${address}`)
    return to
  }
}

/** A lookup stand-in: the answers of each call in turn (the last repeats), counting the calls. */
function lookups(...answers: (readonly string[])[]): Lookup & { calls: number } {
  const l = Object.assign(
    async () => {
      const a = answers[Math.min(l.calls, answers.length - 1)] as readonly string[]
      l.calls++
      return a
    },
    { calls: 0 },
  )
  return l
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void

async function listen(server: Server, host = '127.0.0.1', port = 0): Promise<number> {
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  return (server.address() as AddressInfo).port
}

const tls = (handle: Handler): Server => createHttps({ cert, key }, handle)
const record =
  (body: string): Handler =>
  (_req, res) =>
    res.writeHead(200).end(body)

beforeAll(() => {
  const k = join(dir, 'key.pem')
  const c = join(dir, 'cert.pem')
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-keyout',
    k,
    '-out',
    c,
    '-days',
    '2',
    '-subj',
    '/CN=relay.test',
    '-addext',
    'subjectAltName=DNS:relay.test',
  ])
  cert = readFileSync(c, 'utf8')
  key = readFileSync(k, 'utf8')
})

afterEach(async () => {
  setPinHooks({})
  for (const t of tunnels.splice(0)) t.destroy()
  for (const s of servers.splice(0)) {
    s.closeAllConnections?.()
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
})

afterAll(() => {
  setPinHooks({})
  temp.cleanup()
})

describe('a guarded call connects to the address the guard checked', () => {
  it('asks one lookup, connects to its public answer, and verifies TLS against the name', async () => {
    const hosts: string[] = []
    const port = await listen(
      tls((req, res) => {
        hosts.push(req.headers.host ?? '')
        res.writeHead(200).end('A')
      }),
    )
    const dialled: string[] = []
    const to = dial({ [A]: '127.0.0.1' })
    setPinHooks({
      ca: cert,
      dial: (a) => {
        dialled.push(a)
        return to(a)
      },
    })
    // The stand-in's second answer is private; the call asks one lookup only.
    const lookup = lookups([A], ['10.0.0.1'])
    const guard = new RelayGuard({ own: [], lookup })
    const url = `https://relay.test:${port}`
    const client = createRelayClient()
    const bytes = await guarded(guard, url, () => client.fetchRecord(url, ADDRESS, 'address'))
    expect(Buffer.from(bytes as Uint8Array).toString()).toBe('A')
    expect(lookup.calls).toBe(1)
    expect(dialled).toEqual([A])
    expect(hosts).toEqual([`relay.test:${port}`])
  })

  it('refuses a name with a public and a private answer, and connects nowhere', async () => {
    let hits = 0
    const port = await listen(tls(() => hits++))
    setPinHooks({ ca: cert, dial: dial({ [A]: '127.0.0.1' }) })
    const guard = new RelayGuard({ own: [], lookup: lookups([A, '10.0.0.1']) })
    const url = `https://relay.test:${port}`
    const call = guarded(guard, url, () => createRelayClient().fetchRecord(url, ADDRESS, 'address'))
    await expect(call).rejects.toBeInstanceOf(GuardRefused)
    expect(hits).toBe(0)
  })

  it('fails a server whose certificate is not for the name', async () => {
    const port = await listen(tls(record('A')))
    setPinHooks({ ca: cert, dial: dial({ [A]: '127.0.0.1' }) })
    const guard = new RelayGuard({ own: [], lookup: lookups([A]) })
    const url = `https://other.test:${port}`
    const call = guarded(guard, url, () => createRelayClient().fetchRecord(url, ADDRESS, 'address'))
    await expect(call).rejects.toMatchObject({ status: 0 })
  })

  it('follows no redirect: a 3xx is the relay answer, and its Location is never asked', async () => {
    let elsewhere = 0
    const other = await listen(
      createHttp((_req, res) => {
        elsewhere++
        res.writeHead(200).end('elsewhere')
      }),
    )
    const port = await listen(
      tls((_req, res) => res.writeHead(302, { location: `http://127.0.0.1:${other}/` }).end()),
    )
    setPinHooks({ ca: cert, dial: dial({ [A]: '127.0.0.1' }) })
    const guard = new RelayGuard({ own: [], lookup: lookups([A]) })
    const url = `https://relay.test:${port}`
    const call = guarded(guard, url, () => createRelayClient().fetchRecord(url, ADDRESS, 'address'))
    await expect(call).rejects.toBeInstanceOf(RelayError)
    await expect(call).rejects.toMatchObject({ status: 302 })
    expect(elsewhere).toBe(0)
  })

  it('reuses a kept-alive connection only for the same name and the same checked address', async () => {
    const port = await listen(tls(record('A')))
    try {
      await listen(tls(record('B')), '::1', port)
    } catch {
      return expect.fail(`::1 port ${port} is taken; run again`)
    }
    setPinHooks({ ca: cert, dial: dial({ [A]: '127.0.0.1', [B]: '::1' }) })
    const url = `https://relay.test:${port}`
    const client = createRelayClient()
    const lookup = lookups([A], [B])
    const guard = new RelayGuard({ own: [], lookup })
    const read = () => guarded(guard, url, () => client.fetchRecord(url, ADDRESS, 'address'))
    const first = Buffer.from((await read()) as Uint8Array).toString()
    const second = Buffer.from((await read()) as Uint8Array).toString()
    expect([first, second]).toEqual(['A', 'B'])
    expect(lookup.calls).toBe(2)
  })

  it('tries the next checked answer when the first one cannot be connected', async () => {
    const port = await listen(tls(record('A')))
    // B is dialled at a loopback port nothing listens on: the same port on ::1 is closed in this test.
    setPinHooks({ ca: cert, dial: dial({ [B]: '::1', [A]: '127.0.0.1' }) })
    const guard = new RelayGuard({ own: [], lookup: lookups([B, A]) })
    const url = `https://relay.test:${port}`
    const bytes = await guarded(guard, url, () => createRelayClient().fetchRecord(url, ADDRESS, 'address'))
    expect(Buffer.from(bytes as Uint8Array).toString()).toBe('A')
  })
})

/** A proxy stand-in: records each CONNECT authority and absolute request line; tunnels a CONNECT to loopback. */
async function proxyStandIn(to: number): Promise<{ url: string; lines: string[]; hosts: string[] }> {
  const lines: string[] = []
  const hosts: string[] = []
  const proxy = createHttp((req, res) => {
    lines.push(`${req.method} ${req.url}`)
    hosts.push(req.headers.host ?? '')
    res.writeHead(200).end('via')
  })
  proxy.on('connect', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    lines.push(`CONNECT ${req.url}`)
    const upstream = connect(to, '127.0.0.1', () => {
      tunnels.push(socket, upstream)
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })
  const port = await listen(proxy)
  return { url: `http://127.0.0.1:${port}`, lines, hosts }
}

describe('under an environment proxy, a guarded call asks the proxy for the checked address', () => {
  it('https: CONNECT carries the checked address, and TLS is verified against the name', async () => {
    const hosts: string[] = []
    const port = await listen(
      tls((req, res) => {
        hosts.push(req.headers.host ?? '')
        res.writeHead(200).end('A')
      }),
    )
    const proxy = await proxyStandIn(port)
    setPinHooks({ ca: cert, env: { HTTPS_PROXY: proxy.url }, dial: dial({}) })
    const guard = new RelayGuard({ own: [], lookup: lookups([A]) })
    const url = `https://relay.test:${port}`
    const bytes = await guarded(guard, url, () => createRelayClient().fetchRecord(url, ADDRESS, 'address'))
    expect(Buffer.from(bytes as Uint8Array).toString()).toBe('A')
    expect(proxy.lines).toEqual([`CONNECT ${A}:${port}`])
    expect(hosts).toEqual([`relay.test:${port}`])
  })

  it('http: the absolute request line names the checked address, and Host the name', async () => {
    const proxy = await proxyStandIn(0)
    setPinHooks({ env: { HTTP_PROXY: proxy.url }, dial: dial({}) })
    const guard = new RelayGuard({ own: [], lookup: lookups([A]) })
    const url = 'http://relay.test:8080'
    const bytes = await guarded(guard, url, () => createRelayClient().fetchRecord(url, ADDRESS, 'address'))
    expect(Buffer.from(bytes as Uint8Array).toString()).toBe('via')
    expect(proxy.lines).toEqual([`GET http://${A}:8080/v0/fetch/record/${ADDRESS}/address`])
    expect(proxy.hosts).toEqual(['relay.test:8080'])
  })

  it('refuses a name its own lookup cannot answer, before any line goes to the proxy', async () => {
    const proxy = await proxyStandIn(0)
    setPinHooks({ env: { HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url }, dial: dial({}) })
    const lookup: Lookup = async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
    }
    const guard = new RelayGuard({ own: [], lookup })
    const url = 'https://inside.test'
    const call = guarded(guard, url, () => createRelayClient().fetchRecord(url, ADDRESS, 'address'))
    await expect(call).rejects.toMatchObject({
      code: 'resolve-failed',
      refusal: { range: 'unresolved', detail: unresolvedDetail('inside.test') },
    })
    expect(proxy.lines).toEqual([])
  })

  it('reports a proxy that refuses the checked address, and asks nothing by name', async () => {
    const lines: string[] = []
    const proxy = createHttp()
    proxy.on('connect', (req: IncomingMessage, socket: Duplex) => {
      lines.push(`CONNECT ${req.url}`)
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    })
    const port = await listen(proxy)
    setPinHooks({ env: { HTTPS_PROXY: `http://127.0.0.1:${port}` }, dial: dial({}) })
    const guard = new RelayGuard({ own: [], lookup: lookups([A]) })
    const url = 'https://relay.test'
    const call = guarded(guard, url, () => createRelayClient().fetchRecord(url, ADDRESS, 'address'))
    await expect(call).rejects.toThrow(/refused CONNECT to 1\.1\.1\.1:443: 403/)
    expect(lines).toEqual([`CONNECT ${A}:443`])
  })
})

describe('a guarded subscription connects to the checked address, its reconnects too', () => {
  it('opens the upgrade at the checked address, naming the host, and is admitted', async () => {
    const ws = await startWsServer((peer) => {
      peer.onMessage(() => peer.send(JSON.stringify({ t: 'ok', cursor: 0 })))
      peer.send(JSON.stringify({ t: 'challenge', nonce: 'ab'.repeat(32), ts: 1 }))
    })
    const port = Number(new URL(ws.url).port)
    setPinHooks({ dial: dial({ [A]: '127.0.0.1' }) })
    const lookup = lookups([A], ['10.0.0.1'])
    const guard = new RelayGuard({ own: [], lookup })
    const url = `http://relay.test:${port}`
    const links: SubscriptionLink[] = []
    const admitted = new Promise<void>((resolve) => {
      void guarded(guard, url, () =>
        createRelayClient().subscribe(url, P.bob.address, P.bob.signing, [], null, (link) => {
          links.push(link)
          if (link.admitted) resolve()
        }),
      ).then((sub) => admittedSub.push(sub))
    })
    const admittedSub: { close(): void }[] = []
    await admitted
    for (const s of admittedSub) s.close()
    await ws.close()
    expect(links[0]).toEqual({ admitted: true })
    expect(ws.peers.map((p) => [p.host, p.path])).toEqual([[`relay.test:${port}`, '/v0/subscribe']])
    expect(lookup.calls).toBe(1)
  })
})

describe('a relay client with an injected fetch or socket goes by name only', () => {
  it('refuses a guarded call through an injected fetch, and sends nothing', async () => {
    let calls = 0
    const own = (async () => {
      calls++
      return new Response('{}')
    }) as typeof fetch
    const client = createRelayClient({ fetch: own })
    const guard = new RelayGuard({ own: ['https://home.test'], lookup: lookups([A]) })
    const url = 'https://peer.test'
    await expect(guarded(guard, url, () => client.fetchRecord(url, ADDRESS, 'address'))).rejects.toThrow(
      /own fetch or socket cannot connect to the address bag checked/,
    )
    expect(calls).toBe(0)
    // A call the guard allows outright goes by name through it, as before.
    await guarded(guard, 'https://home.test', () =>
      client.fetchRecord('https://home.test', ADDRESS, 'address'),
    )
    expect(calls).toBe(1)
  })

  it('fails a guarded subscription through an injected socket at once', async () => {
    let made = 0
    const client = createRelayClient({
      socketFactory: () => {
        made++
        throw new Error('not reached')
      },
      maxReconnects: 0,
    })
    const guard = new RelayGuard({ own: [], lookup: lookups([A]) })
    const sub = await guarded(guard, 'https://peer.test', () =>
      client.subscribe('https://peer.test', P.bob.address, P.bob.signing, [], null),
    )
    await expect(sub[Symbol.asyncIterator]().next()).rejects.toThrow(/own socket cannot connect/)
    expect(made).toBe(0)
  })
})

describe('discovery still connects to the address the guard checked, from answers of the form getaddrinfo gives', () => {
  it('answers the first of IPv4 and IPv6 answers, and refuses one with a link-local zone answer', async () => {
    const both = new RelayGuard({
      own: [],
      lookup: async () => ['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c'],
    })
    expect(await both.connectTo('https://acme.test/.well-known/bag/address.json')).toBe('93.184.215.14')
    const v6 = new RelayGuard({ own: [], lookup: async () => ['2606:4700:4700::1111'] })
    expect(await v6.connectTo('https://acme.test/')).toBe('2606:4700:4700::1111')
    const lan = new RelayGuard({ own: [], lookup: async () => ['93.184.215.14', 'fe80::1%en0'] })
    await expect(lan.connectTo('https://acme.test/')).rejects.toMatchObject({
      refusal: { range: 'link-local' },
    })
  })
})
