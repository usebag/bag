// The shim as a process, between a fake MCP host on its stdio and a fake service on a real unix socket.
//
// These tests start node processes and wait on them in real time, so a busy machine slows them with nothing wrong.
// Each test runs in a Hold. Every wait has a limit: the whole test's 20 s, or a shorter one of the wait's own. A wait
// that runs out is judged against the lateness measured in the same test: under half the limit it fails at once; at
// or over half it cannot be judged, and every limit in the test doubles, up to MOST_SCALE times; a test still starved
// at that scale fails and says the machine starved it. A wait never passes because a limit ran out.
// The lateness: the worst a timer of this test process woke after its due time and, for a wait on a child process,
// how long a reference child takes now (bag-shim --bogus, which exits at once), once for each node process the test
// has started when the whole test's limit ran out.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { frame, Lines, type Message } from '../src/frames.ts'
import { dropHome, FakeService, shortHome } from './fake-service.ts'

const MAIN = join(import.meta.dirname, '..', 'src', 'main.ts')

/** The limit of a whole test at scale 1 (vitest.config.ts's testTimeout until the Hold judged it). */
const TEST_MS = 20_000
/** The most a Hold multiplies its limits by. */
const MOST_SCALE = 8
/** How many starved limits a test may meet before it fails as starved. */
const ATTEMPTS = 8
/** How often the Hold's watch looks at the clock. */
const TICK_MS = 2
// vitest's own timeout only stops a test that the Hold did not end: the most a test waits is TEST_MS at MOST_SCALE,
// plus a reference child of at most half that.
vi.setConfig({ testTimeout: TEST_MS * MOST_SCALE * 1.5 + 30_000 })

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** How long a node process of the shim takes now to start and exit at once, at most `cap` ms (then it is stopped). */
function referenceMs(cap: number): Promise<number> {
  const t0 = performance.now()
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [MAIN, '--bogus'], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      stdio: 'ignore',
    })
    const timer = setTimeout(() => c.kill('SIGKILL'), cap)
    c.on('exit', () => {
      clearTimeout(timer)
      resolve(Math.min(performance.now() - t0, cap))
    })
  })
}

const ms = (n: number): string => `${Math.round(n)} ms`

/** What a judged wait on this test process measured, for a failure's message. */
const measuredOwn = (worst: number): string =>
  `this test process's timers ran at most ${ms(worst)} late: a delay in the product cannot be told from a stall of this process`

/** What a judged wait on a child process measured, for a failure's message. */
function measuredChild(took: number, ref: number, n: number, worst: number): string {
  const each = n > 1 ? ` for each of ${n} node processes` : ''
  return (
    `the child took ${ms(took)} against a reference start of ${ms(ref)}${each} ` +
    `(this test process's timers at most ${ms(worst)} late): a delay in the product cannot be told from a stall of the child`
  )
}

/** One test's limits, its scale, and the lateness it measured; see the top of the file. */
class Hold {
  scale = 1
  /** The node processes the test has started (FakeHost and runHook count them). */
  starts = 0
  readonly #began = performance.now()
  #worst = 0
  #timer: NodeJS.Timeout | undefined
  readonly #starved: string[] = []

  constructor() {
    const tick = (): void => {
      const due = performance.now() + TICK_MS
      this.#timer = setTimeout(() => {
        this.#worst = Math.max(this.#worst, performance.now() - due)
        tick()
      }, TICK_MS)
    }
    tick()
  }

  stop(): void {
    clearTimeout(this.#timer)
  }

  /** The worst a timer of this process woke after its due time, in ms, since the test began. */
  get worst(): number {
    return this.#worst
  }

  /**
   * Judges a limit that ran out: under half of it late, `what` fails at once; otherwise the limit could not be judged
   * and the scale doubles, until the test has met ATTEMPTS starved limits or (`again` false: a wait that goes on, not
   * one the test runs again) the scale is already MOST_SCALE: then it fails as starved. `measured` says what the
   * lateness was measured from, for the failure's message.
   */
  judge(
    what: string,
    limitMs: number,
    lateMs: number,
    again = false,
    measured = measuredOwn(this.#worst),
  ): void {
    const at = `${what}: not within ${Math.round(limitMs)} ms at scale ${this.scale}`
    if (lateMs < limitMs / 2) throw new Error(`${at}: ${measured}`)
    this.#starved.push(`${at}, ${Math.round(lateMs)} ms late`)
    if (this.#starved.length >= ATTEMPTS || (!again && this.scale >= MOST_SCALE))
      throw new Error(`the machine starved this test, so it cannot be judged: ${this.#starved.join('; ')}`)
    this.scale = Math.min(this.scale * 2, MOST_SCALE)
    console.error(`MEASURE starved, scale now ${this.scale}: ${at}, ${Math.round(lateMs)} ms late`)
  }

  /**
   * Waits for `p` within the test's limit and, when given, `ownMs`, the wait's own limit at scale 1. `on` says what
   * the wait depends on: 'child' a child process, 'this' only this test process.
   */
  async wait<T>(what: string, p: Promise<T>, ownMs?: number, on: 'child' | 'this' = 'child'): Promise<T> {
    const from = performance.now()
    for (;;) {
      const testAt = this.#began + TEST_MS * this.scale
      const ownAt = ownMs === undefined ? Number.POSITIVE_INFINITY : from + ownMs * this.scale
      const at = Math.min(testAt, ownAt)
      let timer: NodeJS.Timeout | undefined
      const out = await Promise.race([
        p.then((v) => ({ v })),
        new Promise<null>((r) => {
          timer = setTimeout(() => r(null), Math.max(0, at - performance.now()))
        }),
      ])
      clearTimeout(timer)
      if (out !== null) return out.v
      const whole = at === testAt
      const limit = whole ? TEST_MS * this.scale : (ownMs as number) * this.scale
      const took = performance.now() - (whole ? this.#began : from)
      let late = this.#worst
      let measured = measuredOwn(this.#worst)
      if (on === 'child') {
        const ref = await referenceMs(limit / 2)
        const n = whole ? Math.max(1, this.starts) : 1
        late = Math.max(late, ref * n)
        measured = measuredChild(took, ref, n, this.#worst)
      }
      this.judge(whole ? `${what} (the whole test)` : what, limit, late, false, measured)
    }
  }

  /** Waits until `cond()` holds, as wait. */
  async until(
    what: string,
    cond: () => boolean,
    ownMs?: number,
    on: 'child' | 'this' = 'child',
  ): Promise<void> {
    let done = false
    const p = (async () => {
      while (!done && !cond()) await sleep(5)
    })()
    try {
      await this.wait(what, p, ownMs, on)
    } finally {
      done = true
    }
  }
}

let hold: Hold

class FakeHost {
  readonly child: ChildProcessWithoutNullStreams
  readonly got: Message[] = []
  stderr = ''
  readonly exited: Promise<number | null>
  #waiters: { test: (m: Message) => boolean; resolve: (m: Message) => void }[] = []

  constructor(home: string, env: Record<string, string>, args: string[] = []) {
    hold.starts++
    this.child = spawn(process.execPath, [MAIN, '--dir', home, ...args], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, ...env },
      stdio: 'pipe',
    })
    const lines = new Lines()
    this.child.stdout.on('data', (c: Buffer) => {
      for (const m of lines.push(c).messages) {
        this.got.push(m)
        for (const w of [...this.#waiters]) {
          if (w.test(m)) {
            this.#waiters.splice(this.#waiters.indexOf(w), 1)
            w.resolve(m)
          }
        }
      }
    })
    this.child.stderr.on('data', (c: Buffer) => {
      this.stderr += c.toString()
    })
    this.exited = new Promise((resolve) => this.child.on('exit', (code) => resolve(code)))
  }

  send(m: Message): void {
    this.child.stdin.write(frame(m))
  }

  next(what: string, test: (m: Message) => boolean): Promise<Message> {
    const had = this.got.find(test)
    if (had !== undefined) return Promise.resolve(had)
    return hold.wait(what, new Promise((resolve) => this.#waiters.push({ test, resolve })))
  }

  byId(id: unknown): Promise<Message> {
    return this.next(`the answer to request ${String(id)}`, (m) => m.id === id && m.method === undefined)
  }

  exit(): Promise<number | null> {
    return hold.wait("the shim's exit", this.exited)
  }

  async initialize(): Promise<Message> {
    this.send({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: { elicitation: { form: {} } },
        clientInfo: { name: 'claude-code', version: '2.1.0' },
      },
    })
    const r = await this.byId(0)
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    return r
  }
}

function runHook(home: string, input: string): Promise<{ code: number | null; out: string }> {
  hold.starts++
  const ran = new Promise<{ code: number | null; out: string }>((resolve) => {
    const c = spawn(process.execPath, [MAIN, 'hook', '--dir', home], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home },
    })
    let out = ''
    c.stdout.on('data', (d: Buffer) => {
      out += d.toString()
    })
    c.on('exit', (code) => resolve({ code, out }))
    c.stdin.end(input)
  })
  return hold.wait('the hook process', ran)
}

/** The first message from the shim to the service that passes `test`, waited for as Hold.wait. */
const heard = (what: string, test: (m: Message) => boolean): Promise<Message> =>
  hold.wait(what, svc.next(test))

let home: string
let svc: FakeService
let host: FakeHost | null = null

beforeEach(async () => {
  hold = new Hold()
  home = shortHome()
  svc = new FakeService(home)
  await svc.start()
})

afterEach(async () => {
  hold.stop()
  if (host !== null && host.child.exitCode === null) host.child.kill('SIGKILL')
  host = null
  await svc.close()
  dropHome(home)
})

describe('bag-shim between a host and the service', () => {
  it('initializes through the proxy, round-trips a tool call, a dialog with its handle and a ring', async () => {
    host = new FakeHost(home, { CLAUDECODE: '1' })
    const init = await host.initialize()
    expect(init.result).toMatchObject({ serverInfo: { name: 'bag' } })
    expect(svc.hellos[0]).toMatchObject({
      contract: 1,
      host: 'claude-code',
      token: svc.token,
      input_hook: false,
    })

    host.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'echo', arguments: { text: 'hi' } },
    })
    expect((await host.byId(1)).result).toEqual({ content: [{ type: 'text', text: 'echo hi' }] })

    const asked = svc.ask('elicitation/create', {
      message: 'pair with qrfolk?',
      requestedSchema: { type: 'object', properties: {} },
      _meta: { 'bag.dev/dialog': 'cd'.repeat(16) },
    })
    const shown = await host.next('the dialog', (m) => m.method === 'elicitation/create')
    expect(shown.params?._meta).toBeUndefined()
    host.send({ jsonrpc: '2.0', id: shown.id as string, result: { action: 'accept', content: {} } })
    expect((await hold.wait("the dialog's answer", asked)).result).toEqual({
      action: 'accept',
      content: {},
      _meta: { 'bag.dev/dialog': 'cd'.repeat(16) },
    })

    const ringFile = join(home, 'run', 'shim', `${process.pid}.ring`)
    svc.notify('service/ring', { as: 'omp', unread: 1, speaking: true, at: '2026-11-12T12:45:10Z' })
    await hold.until('the ring file', () => existsSync(ringFile), 1000)
    expect(statSync(ringFile).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(ringFile, 'utf8'))).toEqual({
      v: 1,
      n: 1,
      as: 'omp',
      unread: 1,
      speaking: true,
      at: '2026-11-12T12:45:10Z',
      shim: host.child.pid,
    })
    svc.notify('service/ring', { as: 'omp', unread: 2, speaking: false, at: '2026-11-12T12:45:11Z' })
    await hold.until('the second ring', () => JSON.parse(readFileSync(ringFile, 'utf8')).n === 2, 1000)
    expect(JSON.parse(readFileSync(ringFile, 'utf8'))).toMatchObject({ n: 2, speaking: false, unread: 2 })
    expect(existsSync(join(home, 'state', 'omp', 'doorbell'))).toBe(false)

    host.child.stdin.end()
    expect(await host.exit()).toBe(0)
    await hold.until(
      'the service sees every connection close',
      () => svc.conns.every((c) => c.closed),
      50,
      'this',
    )
    expect(svc.conns.every((c) => c.closed)).toBe(true)
    expect(existsSync(ringFile)).toBe(false)
  })

  it('answers a server/discover sent before initialize within 250 ms, then initializes (Codex, opencode)', async () => {
    host = new FakeHost(home, { CLAUDECODE: '1' })
    const h = host
    const timed = async (id: string, method: string): Promise<[Message, number]> => {
      const t0 = performance.now()
      h.send({ jsonrpc: '2.0', id, method, params: {} })
      const r = await h.byId(id)
      return [r, performance.now() - t0]
    }
    await timed('warm', 'ping')
    // The 250 ms is the shim's answer time. A ping just before and just after takes the same path (answered by the
    // shim before initialize), so the slower of the two is how late the shim ran in this hold; a hold over 250 ms is
    // run again at twice the limit only when that lateness is at least half of it.
    for (let n = 0; ; n++) {
      const limit = 250 * hold.scale
      const [, before] = await timed(`ping-${n}`, 'ping')
      const [d, took] = await timed(`d-${n}`, 'server/discover')
      const [, after] = await timed(`pong-${n}`, 'ping')
      expect(d.error?.code).toBe(-32601)
      console.error(
        `MEASURE discover: ${took.toFixed(1)} ms, pings ${before.toFixed(1)} and ${after.toFixed(1)} ms`,
      )
      if (took < limit) break
      const measured = `the answer took ${ms(took)} against pings of ${ms(before)} and ${ms(after)} on the same path: a delay in the product cannot be told from a stall of the child`
      hold.judge('the server/discover answer', limit, Math.max(before, after, hold.worst), true, measured)
    }
    expect((await host.initialize()).result).toMatchObject({ serverInfo: { name: 'bag' } })
    expect(svc.conns.flatMap((c) => c.got).some((m) => m.method === 'server/discover')).toBe(false)
  })

  it('fails a call in flight when the service restarts, and reconnects with the new token', async () => {
    host = new FakeHost(home, { CLAUDECODE: '1' })
    await host.initialize()
    svc.tools.set('send', () => undefined)
    host.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'send', arguments: { to: 'x' } },
    })
    await heard('the tools/call', (m) => m.id === 2)
    await svc.restart()
    const r = await host.byId(2)
    expect(r.error?.message).toContain('was not sent again')
    await host.next('the tools list_changed', (m) => m.method === 'notifications/tools/list_changed')
    expect(svc.hellos.at(-1)?.token).toBe(svc.token)
    // restart() starts a new connection list: the call reached the old service once and the new one never.
    expect(svc.conns.flatMap((c) => c.got).filter((m) => m.id === 2)).toHaveLength(0)
    host.child.kill('SIGTERM')
    expect(await host.exit()).toBe(0)
  })

  it('closes cleanly on SIGTERM and on SIGHUP: the service sees the connection close', async () => {
    for (const sig of ['SIGTERM', 'SIGHUP'] as const) {
      host = new FakeHost(home, { CLAUDECODE: '1' })
      await host.initialize()
      const c = svc.conn
      host.child.kill(sig)
      expect(await host.exit()).toBe(0)
      await hold.until('the service sees the connection close', () => c.closed, 50, 'this')
      expect(c.closed).toBe(true)
      expect(host.stderr).toContain(`"reason":"${sig}"`)
    }
  })

  it('never writes the token to stderr or stdout', async () => {
    host = new FakeHost(home, { CLAUDECODE: '1' })
    await host.initialize()
    host.child.kill('SIGTERM')
    await host.exit()
    expect(host.stderr).not.toContain(svc.token)
    expect(JSON.stringify(host.got)).not.toContain(svc.token)
  })

  it('carries the typed word from the hook to its own shim, which binds via typed; other prompts pass', async () => {
    host = new FakeHost(home, { CLAUDECODE: '1' }, ['--input-hook'])
    await host.initialize()
    expect(svc.hellos[0]).toMatchObject({ input_hook: true })
    const index = join(home, 'run', 'shim', `${process.pid}.json`)
    expect(statSync(index).mode & 0o777).toBe(0o600)
    expect(statSync(join(home, 'run', 'shim')).mode & 0o777).toBe(0o700)

    const bound = await runHook(
      home,
      JSON.stringify({ prompt: 'use omp-3', session_id: 's', source: 'user' }),
    )
    expect(bound.code).toBe(0)
    expect(JSON.parse(bound.out)).toEqual({
      decision: 'block',
      reason: 'bag: this session now acts as omp-3.',
    })
    expect((await heard('the service/use', (m) => m.method === 'service/use')).params).toEqual({
      label: 'omp-3',
      via: 'typed',
    })

    expect(await runHook(home, JSON.stringify({ prompt: 'please use omp-3', source: 'user' }))).toEqual({
      code: 0,
      out: '',
    })
    expect(await runHook(home, 'not json')).toEqual({ code: 0, out: '' })
    svc.useAnswer = () => ({ code: 'unknown-identity' })
    expect(await runHook(home, JSON.stringify({ prompt: 'use pandas', source: 'user' }))).toEqual({
      code: 0,
      out: '',
    })
    svc.useAnswer = () => ({ code: 'busy' })
    const busy = await runHook(home, JSON.stringify({ prompt: 'USE omp', source: 'user' }))
    expect(JSON.parse(busy.out).reason).toBe('bag: this session was not bound to omp (busy).')

    host.child.stdin.end()
    expect(await host.exit()).toBe(0)
    expect(readdirSync(join(home, 'run', 'shim'))).toEqual([])
    expect(await runHook(home, JSON.stringify({ prompt: 'use omp', source: 'user' }))).toEqual({
      code: 0,
      out: '',
    })
  })

  it('an unproven `use` (no source, as Claude Code sends, or a non-user one) binds nothing: the service never hears it', async () => {
    host = new FakeHost(home, { CLAUDECODE: '1' }, ['--input-hook'])
    await host.initialize()
    const sources = ['schedule_wakeup', 'loop_wakeup', 'poll_event', 'sdk', 'system', undefined, 'later']
    for (const source of sources) {
      const r = await runHook(home, JSON.stringify({ prompt: 'use omp-3', source }))
      expect(r.code).toBe(0)
      expect(JSON.parse(r.out)).toMatchObject({
        systemMessage: "bag: answer bag's question to act as omp-3",
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit' },
      })
    }
    // A plain prompt with no source still marks the speaking window (service/typed), as before.
    expect(await runHook(home, JSON.stringify({ prompt: 'hello' }))).toEqual({ code: 0, out: '' })
    await heard('the service/typed', (m) => m.method === 'service/typed')
    const uses = () => svc.conn.got.filter((m) => m.method === 'service/use')
    expect(uses()).toEqual([])
    // The same window, its typing proven (source "user"): the instant bind.
    expect(
      JSON.parse((await runHook(home, JSON.stringify({ prompt: 'use omp-3', source: 'user' }))).out),
    ).toEqual({
      decision: 'block',
      reason: 'bag: this session now acts as omp-3.',
    })
    expect(uses()).toHaveLength(1)
    host.child.stdin.end()
    expect(await host.exit()).toBe(0)
  })

  it('the hook carries unbind to its own shim and blocks the prompt with the line; the model never sees it', async () => {
    host = new FakeHost(home, { CLAUDECODE: '1' }, ['--input-hook'])
    await host.initialize()
    const typed = JSON.stringify({ prompt: 'use omp-3', source: 'user' })
    expect(JSON.parse((await runHook(home, typed)).out).reason).toBe('bag: this session now acts as omp-3.')
    const r = await runHook(home, JSON.stringify({ prompt: 'unbind omp-3', source: 'user' }))
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out)).toEqual({
      decision: 'block',
      reason: 'bag: this session now acts as no identity (it acted as omp-3).',
    })
    expect((await heard('the service/unbind', (m) => m.method === 'service/unbind')).params).toEqual({
      label: 'omp-3',
    })
    host.child.stdin.end()
    expect(await host.exit()).toBe(0)
  })

  it('an unproven prompt unbind (no source) still unbinds and blocks with the line; an unproven use still posts nothing', async () => {
    host = new FakeHost(home, { CLAUDECODE: '1' }, ['--input-hook'])
    await host.initialize()
    svc.unbindAnswer = () => ({ unbound: [] })
    expect(JSON.parse((await runHook(home, JSON.stringify({ prompt: 'unbind' }))).out)).toEqual({
      decision: 'block',
      reason: 'bag: this session acts as no identity: nothing to unbind.',
    })
    expect((await heard('the service/unbind', (m) => m.method === 'service/unbind')).params).toEqual({})
    const use = JSON.parse((await runHook(home, JSON.stringify({ prompt: 'use omp-3' }))).out)
    expect(use.decision).toBeUndefined()
    expect(svc.conn.got.filter((m) => m.method === 'service/use')).toEqual([])
    host.child.stdin.end()
    expect(await host.exit()).toBe(0)
  })

  it("a killed shim's leftover .bound file is never a reason to restore: a new shim of the same host pid asks nothing back", async () => {
    svc.boundOnUse = true // as the real service: a service/bound before the answer, so the killed shim's memory held omp
    host = new FakeHost(home, { CLAUDECODE: '1' }, ['--input-hook'])
    await host.initialize()
    const killed = host.child.pid
    expect(
      JSON.parse(
        (await runHook(home, JSON.stringify({ prompt: 'use omp', session_id: 's', source: 'user' }))).out,
      ),
    ).toEqual({
      decision: 'block',
      reason: 'bag: this session now acts as omp.',
    })
    // The host pid is this test process (the shim's parent); run.ts's boundChanged writes the file by channel.ts.
    const boundFile = join(home, 'run', 'shim', `${process.pid}.bound`)
    await hold.until('the .bound file', () => existsSync(boundFile), 1000)
    expect(JSON.parse(readFileSync(boundFile, 'utf8'))).toMatchObject({ v: 1, as: ['omp'], shim: killed })
    // Killed: no clean-up runs, so the file is left behind.
    host.child.kill('SIGKILL')
    expect(await host.exit()).toBe(null)
    expect(JSON.parse(readFileSync(boundFile, 'utf8'))).toMatchObject({ v: 1, as: ['omp'], shim: killed })
    await svc.restart()
    host = new FakeHost(home, { CLAUDECODE: '1' }, ['--input-hook'])
    await host.initialize() // a restore is asked before the initialize result, so this bounds the wait
    await heard('the initialized notification', (m) => m.method === 'notifications/initialized')
    expect(svc.conn.got.map((m) => m.method)).toEqual([
      'service/hello',
      'initialize',
      'notifications/initialized',
    ])
    expect(svc.conns.flatMap((c) => c.got).filter((m) => m.method === 'service/use')).toEqual([])
    // The new shim, bound to nothing, writes no .bound of its own: the file is left as the killed shim wrote it, and
    // its clean exit leaves it too (endSession removes only a file that names its own pid).
    expect(JSON.parse(readFileSync(boundFile, 'utf8'))).toMatchObject({ v: 1, as: ['omp'], shim: killed })
    host.child.stdin.end()
    expect(await host.exit()).toBe(0)
    expect(JSON.parse(readFileSync(boundFile, 'utf8'))).toMatchObject({ v: 1, as: ['omp'], shim: killed })
  })

  it('an omp hello carries the omp pid capability, and no bridge folder is made (0.4.2)', async () => {
    host = new FakeHost(home, { OMPCODE: '1' }, ['--input-hook'])
    const index = join(home, 'run', 'shim', `${process.pid}.json`)
    await hold.until('the shim index file', () => existsSync(index), 2000)
    host.send({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'omp', version: '18' } },
    })
    await host.byId(0)
    expect(svc.hellos[0]?.client_capabilities).toEqual({
      experimental: { 'bag.dev/consent-bridge': { pid: expect.any(Number) } }, // the omp pid (item 7)
    })
    expect(readdirSync(join(home, 'run', 'shim')).filter((f) => f.endsWith('.consent'))).toEqual([])
    host.child.kill('SIGTERM')
    expect(await host.exit()).toBe(0)
  })

  it('answers a usage error and help', async () => {
    hold.starts++
    const r = await hold.wait(
      'the usage error',
      new Promise<number | null>((resolve) => {
        const c = spawn(process.execPath, [MAIN, '--bogus'], { stdio: 'ignore' })
        c.on('exit', resolve)
      }),
    )
    expect(r).toBe(2)
    // No shebang in the source: the bundle adds one (packages/bag/src/build.ts), and a second would not parse.
    expect(readFileSync(MAIN, 'utf8').startsWith('#!')).toBe(false)
  })
})
