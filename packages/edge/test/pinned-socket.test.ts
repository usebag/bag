import { createHash } from 'node:crypto'
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { pinnedSocket, setPinHooks } from '../src/adapters/pinned.ts'

// The subscription's WebSocket client on a connection to the checked address (RFC 6455), against a stand-in on
// 127.0.0.1 at port 0 that answers the upgrade and then writes the frames each test gives, byte for byte.

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const servers: Server[] = []
const sockets: Socket[] = []

afterEach(async () => {
  setPinHooks({})
  for (const s of sockets.splice(0)) s.destroy()
  for (const s of servers.splice(0)) await new Promise<void>((resolve) => s.close(() => resolve()))
})

/** A stand-in that accepts the upgrade, then writes each chunk of `chunks` with a pause between them. */
async function standIn(chunks: readonly Buffer[]): Promise<number> {
  const server = createServer((socket) => {
    sockets.push(socket)
    let head = ''
    socket.on('data', (d: Buffer) => {
      if (head.includes('\r\n\r\n')) return
      head += d.toString('latin1')
      if (!head.includes('\r\n\r\n')) return
      const key = /sec-websocket-key: (\S+)/i.exec(head)?.[1] ?? ''
      const accept = createHash('sha1')
        .update(key + GUID)
        .digest('base64')
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      void (async () => {
        for (const c of chunks) {
          await new Promise((r) => setTimeout(r, 10))
          if (!socket.destroyed) socket.write(c)
        }
      })()
    })
    socket.on('error', () => {})
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

/** What the client saw: its messages, and whether it closed, once it closed or `ms` passed. */
async function run(chunks: readonly Buffer[], ms = 400): Promise<{ messages: unknown[]; closed: boolean }> {
  const port = await standIn(chunks)
  setPinHooks({ dial: () => '127.0.0.1' })
  const socket = pinnedSocket(`ws://relay.test:${port}/v0/subscribe`, {
    host: 'relay.test',
    addresses: ['1.1.1.1'],
  })
  const seen = { messages: [] as unknown[], closed: false }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    socket.addEventListener('message', (e) => seen.messages.push(e.data))
    socket.addEventListener('close', () => {
      seen.closed = true
      clearTimeout(timer)
      resolve()
    })
  })
  // What it saw on its own, before this test's close.
  const saw = { messages: [...seen.messages], closed: seen.closed }
  socket.close()
  return saw
}

const frame = (first: number, payload: Buffer): Buffer => {
  const n = payload.length
  const head = n < 126 ? Buffer.from([first, n]) : Buffer.from([first, 126, n >> 8, n & 0xff])
  return Buffer.concat([head, payload])
}

describe('the WebSocket client on a checked connection reads frames as RFC 6455 says', () => {
  it('joins a text message sent in two frames whose bytes arrive across several reads', async () => {
    const first = frame(0x01, Buffer.from('{"t":"chal')) // text, not final
    const last = frame(0x80, Buffer.from('lenge"}')) // continuation, final
    const bytes = Buffer.concat([first, last])
    const chunks = [bytes.subarray(0, 1), bytes.subarray(1, 5), bytes.subarray(5, 13), bytes.subarray(13)]
    const seen = await run(chunks)
    expect(seen.messages).toEqual(['{"t":"challenge"}'])
  })

  it('answers a ping between the frames of one message, and still joins the message', async () => {
    const seen = await run([
      frame(0x01, Buffer.from('ab')),
      frame(0x89, Buffer.from('p')),
      frame(0x80, Buffer.from('cd')),
    ])
    expect(seen.messages).toEqual(['abcd'])
    expect(seen.closed).toBe(false)
  })

  it('ends the connection, keeping nothing, on a 64-bit length over its cap', async () => {
    const head = Buffer.alloc(10)
    head[0] = 0x81
    head[1] = 127
    head.writeBigUInt64BE(2n ** 40n, 2)
    const seen = await run([head, Buffer.from('x'.repeat(64))])
    expect(seen).toEqual({ messages: [], closed: true })
  })

  it('ends the connection on a control frame over 125 bytes', async () => {
    const seen = await run([frame(0x89, Buffer.alloc(126, 1)), frame(0x81, Buffer.from('after'))])
    expect(seen).toEqual({ messages: [], closed: true })
  })

  it('ends the connection on a control frame that is not final', async () => {
    const seen = await run([frame(0x09, Buffer.from('p')), frame(0x81, Buffer.from('after'))])
    expect(seen).toEqual({ messages: [], closed: true })
  })

  it('ends the connection on a masked frame from the server', async () => {
    const mask = Buffer.from([1, 2, 3, 4])
    const payload = Buffer.from('hello').map((b, i) => b ^ (mask[i % 4] as number))
    const seen = await run([Buffer.concat([Buffer.from([0x81, 0x80 | 5]), mask, payload])])
    expect(seen).toEqual({ messages: [], closed: true })
  })

  it('ends the connection on a continuation with no message begun, and on an unknown opcode', async () => {
    expect(await run([frame(0x80, Buffer.from('x'))])).toEqual({ messages: [], closed: true })
    expect(await run([frame(0x83, Buffer.from('x'))])).toEqual({ messages: [], closed: true })
  })

  it('closes on a close frame from the server', async () => {
    const seen = await run([frame(0x81, Buffer.from('one')), frame(0x88, Buffer.from([0x03, 0xe8]))])
    expect(seen).toEqual({ messages: ['one'], closed: true })
  })
})
