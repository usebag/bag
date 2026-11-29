import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_RELAY_CMD, REPO, TEST_FLAGS, TEST_RELAY_CMD } from './harness.ts'

// The relay as released has none of the three test-only flags, and the test build does, and says so when it starts.
// deploy/docker/check-test-flags.sh is the release's check of a built binary or an image; it runs here on both builds.

const RELEASED = process.env.AC_RELAY_CMD || DEFAULT_RELAY_CMD
const CHECK = join(REPO, 'deploy', 'docker', 'check-test-flags.sh')

const check = (cmd: string, timeout = '10') =>
  spawnSync('bash', [CHECK, cmd], {
    encoding: 'utf8',
    env: { ...process.env, CHECK_TEST_FLAGS_TIMEOUT: timeout },
  })
const lastLine = (text: string): string => text.trim().split('\n').at(-1) ?? ''

describe('the test-only flags exist only in a build with the test-flags feature', () => {
  it('the relay as released lists none of them in --help and refuses each as an unexpected argument', () => {
    const help = spawnSync(RELEASED, ['--help'], { encoding: 'utf8' })
    expect(help.status).toBe(0)
    for (const flag of TEST_FLAGS) {
      expect(help.stdout, flag).not.toContain(flag)
      const refused = spawnSync(RELEASED, [flag], { encoding: 'utf8' })
      expect([refused.status, refused.stderr]).toEqual([
        2,
        expect.stringContaining(`unexpected argument '${flag}'`),
      ])
    }
    const checked = check(RELEASED)
    expect([checked.status, lastLine(checked.stdout)]).toEqual([
      0,
      expect.stringMatching(/^check-test-flags: ok, none of /),
    ])
  })

  it('the test build has them, and the release check refuses it at once, by its --help', () => {
    const help = spawnSync(TEST_RELAY_CMD, ['--help'], { encoding: 'utf8' })
    for (const flag of TEST_FLAGS) expect(help.stdout, flag).toContain(flag)
    const started = Date.now()
    const checked = check(TEST_RELAY_CMD)
    expect(Date.now() - started).toBeLessThan(5000)
    expect(checked.status).toBe(1)
    expect(checked.stdout).toContain('check-test-flags: --help lists --well-known-insecure-http')
    expect(checked.stdout).not.toContain('was accepted')
  })

  it('fails a build that hides a flag from --help but starts on it, by the deadline, and leaves no process', () => {
    const dir = mkdtempSync(join(process.env.AC_TEST_TMP || tmpdir(), 'bag-check-flags-'))
    const pids = join(dir, 'pids')
    const standIn = join(dir, 'ac-relay')
    // A stand-in for a build whose --help lists nothing and that starts, and stays, on any flag.
    writeFileSync(
      standIn,
      `#!/bin/bash\nif [ "$1" = --help ]; then echo 'Usage: ac-relay'; exit 0; fi\necho $$ >> '${pids}'\nexec sleep 30\n`,
    )
    chmodSync(standIn, 0o755)
    const started = Date.now()
    const checked = check(standIn, '1')
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(checked.status).toBe(1)
    for (const flag of TEST_FLAGS)
      expect(checked.stdout).toContain(`check-test-flags: ${flag} was accepted: the relay started`)
    expect(lastLine(checked.stdout)).toMatch(/^check-test-flags: FAIL, /)
    const left = readFileSync(pids, 'utf8').trim().split('\n').map(Number)
    expect(left).toHaveLength(3)
    for (const pid of left) expect(() => process.kill(pid, 0)).toThrow()
  })
})
