// The one-click-updates lines of scripts/90-summary.sh: where updates come from
// and what the last check found (read from update.conf and check.json), and the
// service report for the .path unit. Reporting only, so none of it can fail the
// summary.
//
// Run with --dry-run semantics (DRY_RUN=1) so tools the sandbox does not have
// are reported as missing instead of failing the script; every path is a temp
// dir and PATH holds only fakes and a fixed list of ordinary tools.

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { BASH, cleanupInstallBoxes, exec, type InstallBox, makeInstallBox, REPO } from './install-fixtures'

setDefaultTimeout(60_000)
afterAll(cleanupInstallBoxes)

const SUMMARY = join(REPO, 'scripts', '90-summary.sh')

async function summary(b: InstallBox, conf: string | null, check: object | null, env: Record<string, string> = {}) {
  const confPath = join(b.root, 'etc', 'update.conf')
  if (conf !== null) {
    await mkdir(join(b.root, 'etc'), { recursive: true })
    await writeFile(confPath, conf)
  }
  if (check) await writeFile(join(b.updateState, 'check.json'), JSON.stringify(check))
  return exec(b, [BASH, SUMMARY], { DRY_RUN: '1', UPDATE_CONF_FILE: confPath, ...env })
}

const lineOf = (stderr: string, label: string) =>
  stderr.split('\n').find((l) => new RegExp(`^ {2}${label}\\s`).test(l))

describe('90-summary.sh: updates', () => {
  const conf = 'REPO_URL=https://github.com/example/agentoo3.git\nBRANCH=main\nCHECKOUT=/opt/agentoo\nAPP_USER=agentoo\n'

  test('says where updates come from and what the last check found', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, conf, { schema: 1, checkedAt: '2026-12-07T10:15:00Z', state: 'available' })
    expect(r.code).toBe(0)
    expect(lineOf(r.stderr, 'updates')).toBe(
      '  updates    https://github.com/example/agentoo3.git (main) — last check 2026-12-07T10:15:00Z: available',
    )
  })

  test('up_to_date reads the same way', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, conf, { schema: 1, checkedAt: '2026-12-07T11:00:00Z', state: 'up_to_date' })
    expect(lineOf(r.stderr, 'updates')).toContain('last check 2026-12-07T11:00:00Z: up_to_date')
  })

  test('configured but never checked', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, conf, null)
    expect(r.code).toBe(0)
    expect(lineOf(r.stderr, 'updates')).toContain('https://github.com/example/agentoo3.git (main) — no check yet')
  })

  test('not configured: says how to set it up, and the summary is otherwise unaffected', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, null, null)
    expect(r.code).toBe(0)
    expect(lineOf(r.stderr, 'updates')).toContain('not configured')
    expect(lineOf(r.stderr, 'updates')).toContain('--only update')
  })

  test('a garbled check.json is "no check yet", never an error', async () => {
    const b = await makeInstallBox()
    await mkdir(join(b.root, 'etc'), { recursive: true })
    await writeFile(join(b.updateState, 'check.json'), '{not json')
    const r = await summary(b, conf, null)
    expect(r.code).toBe(0)
    expect(lineOf(r.stderr, 'updates')).toContain('no check yet')
  })

  test('the updater unit is reported like the other services', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, conf, null)
    expect(lineOf(r.stderr, 'updater')).toMatch(/^ {2}updater\s+active, enabled at boot$/)
    expect(r.calls.some(([, n, a]) => n === 'systemctl' && a === 'is-active --quiet agentoo-update.path')).toBe(true)
  })

  test('a unit that is not there (a box the step has not run on, or UPDATE_ENABLE=0) is "not installed", not a fault', async () => {
    const b = await makeInstallBox()
    await writeFile(join(b.fake, 'inactive-agentoo-update.path'), '')
    await writeFile(join(b.fake, 'not-installed-agentoo-update'), '')
    const r = await summary(b, conf, null)
    expect(r.code).toBe(0)
    expect(lineOf(r.stderr, 'updater')).toMatch(/^ {2}updater\s+not installed$/)
    // and, unlike an installed service that is down, it is not counted as missing
    expect(r.stderr).not.toMatch(/updater\s+installed but not running/)
  })
})
