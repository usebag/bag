import { GUARD_OFF_LINE } from '@usebag/edge'
import { run } from '../../src/cli.ts'
import type { TestIo } from './io.ts'

/** What one command line printed and returned. */
export interface Ran {
  readonly code: number
  readonly out: string[]
  readonly err: string[]
}

/** Runs one command line on the test io and returns only the lines this run printed. */
export async function cli(io: TestIo, ...argv: string[]): Promise<Ran> {
  const o = io.stdout.length
  const e = io.stderr.length
  const code = await run(argv, io)
  return { code, out: io.stdout.slice(o), err: io.stderr.slice(e) }
}

/**
 * `ran` without the line a run given --allow-private-relays writes to stderr, at most once and first (a run that stops
 * before it reads the flag, a usage error, writes none): for the tests whose stand-in relays are on loopback.
 */
export function guardOffSaid(ran: Ran): Ran {
  const err = ran.err[0] === GUARD_OFF_LINE ? ran.err.slice(1) : ran.err
  if (err.includes(GUARD_OFF_LINE))
    throw new Error(`the guard-off line is written more than once or late: ${JSON.stringify(ran.err)}`)
  return { ...ran, err }
}
