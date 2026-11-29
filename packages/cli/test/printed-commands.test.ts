import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { USAGE } from '../src/cli.ts'

// The package installs `bag` (packages/bag/package.json "bin"), so a command a person is told to run is a `bag`
// command. This reads every source file of packages/*/src and fails on a line that names `ac <command>`, <command> being
// a command of the usage text, and each line of every README.md under packages/*/. A source's comment lines are skipped; identifiers such as ac-relay, ac.receipt, AC_HOME or
// @usebag/... never match, since the match needs `ac`, one space and a command word, after the start of the line, a
// space or a quote.

const PACKAGES = join(import.meta.dirname, '..', '..')

/** The command words of the usage text: each line that starts with two spaces and a word. */
const COMMANDS = [...new Set([...USAGE.matchAll(/^ {2}([a-z][a-z-]*)\b/gm)].map((m) => m[1] as string))]

/** Lines still to change in packages that another builder holds, each `<path>: <text it holds>`; a fixed one fails. */
const PENDING: readonly string[] = []

function sources(dir: string, name = /\.(ts|mjs|js)$/): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir)) {
    const f = join(dir, e)
    if (e === 'node_modules') continue
    if (statSync(f).isDirectory()) out.push(...sources(f, name))
    else if (name.test(e)) out.push(f)
  }
  return out
}

/** Every `<path>: <line>` of a source line that names an `ac` command. */
function printedAc(): string[] {
  const word = new RegExp(`(^|[\\s\`'"(:;,])ac (${COMMANDS.join('|')})\\b`)
  const hits: string[] = []
  for (const pkg of readdirSync(PACKAGES)) {
    const src = join(PACKAGES, pkg, 'src')
    if (!statSync(join(PACKAGES, pkg)).isDirectory() || !readdirSync(join(PACKAGES, pkg)).includes('src'))
      continue
    for (const file of sources(src)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue
        if (word.test(line)) hits.push(`${relative(PACKAGES, file)}: ${line.trim()}`)
      }
    }
    // The package's READMEs, which ship: every line, its code blocks and inline code included.
    for (const file of sources(join(PACKAGES, pkg), /^README\.md$/)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (word.test(line)) hits.push(`${relative(PACKAGES, file)}: ${line.trim()}`)
      }
    }
  }
  return hits
}

describe('a command a person is told to run is a bag command', () => {
  it('reads the command words from the usage text', () => {
    expect(COMMANDS).toEqual(
      expect.arrayContaining(['init', 'login', 'logout', 'keys', 'record', 'publish', 'name']),
    )
  })

  it('no source line names ac <command>, but the pending lines of another builder', () => {
    const hits = printedAc()
    const pending = (h: string) =>
      PENDING.some(
        (p) => h.startsWith(p.slice(0, p.indexOf(': '))) && h.includes(p.slice(p.indexOf(': ') + 2)),
      )
    expect(hits.filter((h) => !pending(h))).toEqual([])
    // A pending line that no longer holds it is fixed: take it out of PENDING.
    expect(
      PENDING.filter(
        (p) =>
          !hits.some(
            (h) => h.startsWith(p.slice(0, p.indexOf(': '))) && h.includes(p.slice(p.indexOf(': ') + 2)),
          ),
      ),
    ).toEqual([])
  })
})
