import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_RELAY_CMD, REPO } from './harness.ts'

// Runs once before the scenarios. With neither AC_RELAY_URL nor AC_RELAY_CMD set, builds the release relay when
// target/release/ac-relay is missing; CI builds it first and passes AC_RELAY_CMD. Unless AC_RELAY_URL or
// AC_RELAY_TEST_CMD is set, it also builds the test relay, with the test-flags feature, into target/test-flags, for
// the scenarios that pass a test-only flag: every run, so that it is never older than the sources (cargo builds only
// what changed).
export default function setup(): void {
  if (process.env.AC_RELAY_URL) return
  const rustup = join(homedir(), '.cargo', 'bin', 'cargo')
  const cargo = existsSync(rustup) ? rustup : 'cargo'
  const build = (what: string, args: readonly string[]): void => {
    console.log(`e2e: building ${what}: cargo ${args.join(' ')}`)
    const built = spawnSync(cargo, args, { cwd: REPO, stdio: 'inherit' })
    if (built.status !== 0) throw new Error(`e2e: cargo ${args.join(' ')} failed; the scenarios need ${what}`)
  }
  if (!process.env.AC_RELAY_CMD && !existsSync(DEFAULT_RELAY_CMD)) {
    build('the release relay', ['build', '--release', '--locked', '-p', 'ac-relay'])
  }
  if (!process.env.AC_RELAY_TEST_CMD) {
    const target = join(REPO, 'target', 'test-flags')
    build('the test relay', [
      'build',
      '--release',
      '--locked',
      '-p',
      'ac-relay',
      '--features',
      'test-flags',
      '--target-dir',
      target,
    ])
  }
}
