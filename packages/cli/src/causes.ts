import { RelayError } from '@usebag/edge'

// What a relay call that got no answer says: the transport's code that the edge's relay client keeps
// (RelayError.transport, Lagging.cause) and plain words for it, so `bag: unreachable: ...` and a `failed` line say why.

/** The words for a transport code; a code it does not list reads `the connection failed`. */
const WORDS: Readonly<Record<string, string>> = {
  ECONNREFUSED: 'the relay refused the connection',
  ECONNRESET: 'the connection was reset',
  EPIPE: 'the connection was reset',
  ETIMEDOUT: 'no answer in time',
  ENOTFOUND: "the relay's name does not resolve",
  EAI_AGAIN: "the relay's name did not resolve this time",
  EHOSTUNREACH: 'no route to the relay',
  ENETUNREACH: 'no route to the relay',
}

/** The words for `code`. */
export function causeWords(code: string): string {
  return WORDS[code] ?? 'the connection failed'
}

/** `<code>: <words>` for a transport code. */
export const causeText = (code: string): string => `${code}: ${causeWords(code)}`

/** The transport code of a relay call that got no answer; null for any other failure. */
export function transportOf(e: unknown): string | null {
  return e instanceof RelayError ? e.transport : null
}
