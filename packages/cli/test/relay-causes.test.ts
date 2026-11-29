import { createServer, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { Readable } from 'node:stream'
import { createHttpRelay, type RelayError } from '@usebag/edge'
import { afterAll, describe, expect, it } from 'vitest'
import { causeWords } from '../src/causes.ts'
import { run } from '../src/cli.ts'
import { type ProcessLike, processIo } from '../src/io.ts'

// Stand-in relays on 127.0.0.1, port 0, each showing one way a call gets no answer: one that refuses (a port closed
// again), one that resets the connection at the request, one that never answers.

const servers: Server[] = []
const sockets = new Set<Socket>()
afterAll(async () => {
  for (const s of sockets) s.destroy()
  await Promise.all(servers.map((s) => new Promise((done) => s.close(done))))
})

async function listen(server: Server): Promise<string> {
  servers.push(server)
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** A loopback URL whose port was just closed, so a connection to it is refused. */
async function refusing(): Promise<string> {
  const s = createServer()
  await new Promise<void>((done) => s.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`
  await new Promise((done) => s.close(done))
  return url
}

const resetting = (): Promise<string> => listen(createServer((req) => req.socket.resetAndDestroy()))
const silent = (): Promise<string> => listen(createServer(() => {}))

function proc(): ProcessLike & { err: string[] } {
  const err: string[] = []
  return {
    err,
    stdout: { write: () => true },
    stderr: { write: (t: string) => err.push(t) },
    stdin: Readable.from([]),
    env: { DO_NOT_TRACK: '1' },
    once() {},
  }
}

describe('a relay call with no answer says why, with the transport code', () => {
  it('a relay that refuses: unreachable, the transport code ECONNREFUSED and its words', async () => {
    const url = await refusing()
    const p = proc()
    expect(await run(['health', url], processIo(p))).toBe(1)
    expect(p.err).toEqual([
      `bag: unreachable: no response: ${url}/v0/health: fetch failed (ECONNREFUSED); the relay refused the connection\n`,
    ])
  })

  it('a relay that resets the connection: unreachable, ECONNRESET and its words', async () => {
    const url = await resetting()
    const p = proc()
    expect(await run(['health', url], processIo(p))).toBe(1)
    expect(p.err).toEqual([
      `bag: unreachable: no response: ${url}/v0/health: fetch failed (ECONNRESET); the connection was reset\n`,
    ])
  })

  it('a relay that never answers: the client names ETIMEDOUT, which the CLI words', async () => {
    const url = await silent()
    const e = (await createHttpRelay({ timeoutMs: 200 })
      .health(url)
      .catch((x: unknown) => x)) as RelayError
    expect(e.transport).toBe('ETIMEDOUT')
    expect(causeWords(e.transport as string)).toBe('no answer in time')
  })

  it('a relay that answers is read as before', async () => {
    const url = await listen(createServer((_, res) => res.writeHead(200).end()))
    expect(await processIo(proc()).relay({}).health(url)).toBe(true)
  })
})
