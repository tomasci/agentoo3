// The updates lines of scripts/90-summary.sh: where Update now installs from
// (read from update.conf), which version.json the backend's update check reads
// (UPDATE_CHECK_URL in .env), and the service report for the .path unit.
// Reporting only, so none of it can fail the summary.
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

async function summary(b: InstallBox, conf: string | null, env: { checkUrl?: string } = {}) {
  const confPath = join(b.root, 'etc', 'update.conf')
  if (conf !== null) {
    await mkdir(join(b.root, 'etc'), { recursive: true })
    await writeFile(confPath, conf)
  }
  // The box's .env already holds the database and redis lines the other tests need.
  if (env.checkUrl !== undefined) {
    const before = await Bun.file(b.envFile).text()
    await writeFile(b.envFile, `${before}UPDATE_CHECK_URL=${env.checkUrl}\n`)
  }
  return exec(b, [BASH, SUMMARY], { DRY_RUN: '1', UPDATE_CONF_FILE: confPath })
}

const lineOf = (stderr: string, label: string) =>
  stderr.split('\n').find((l) => new RegExp(`^ {2}${label}\\s`).test(l))

const GITHUB = 'REPO_URL=https://github.com/example/agentoo3.git\nBRANCH=main\nCHECKOUT=/opt/agentoo\nAPP_USER=agentoo\n'
const GITLAB = 'REPO_URL=https://git.example.com/me/agentoo3.git\nBRANCH=main\nCHECKOUT=/opt/agentoo\nAPP_USER=agentoo\n'
const RAW = 'https://raw.githubusercontent.com/example/agentoo3/refs/heads/main/version.json'

describe('90-summary.sh: updates', () => {
  test('says where updates come from and which version.json the check reads', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, GITHUB, { checkUrl: RAW })
    expect(r.code).toBe(0)
    expect(lineOf(r.stderr, 'updates')).toBe('  updates    https://github.com/example/agentoo3.git (main)')
    expect(lineOf(r.stderr, 'latest')).toBe(`  latest     the update check reads ${RAW}`)
  })

  test('says nothing about a last check: that is the backend\'s, not a file this reads', async () => {
    const b = await makeInstallBox()
    await writeFile(join(b.updateState, 'check.json'), JSON.stringify({ schema: 1, checkedAt: '2026-12-07T10:15:00Z', state: 'available' }))
    const r = await summary(b, GITHUB, { checkUrl: RAW })
    expect(r.stderr).not.toContain('last check')
    expect(r.stderr).not.toContain('no check yet')
  })

  test('no UPDATE_CHECK_URL for a GitHub repository: the project\'s own file, and where the key would be', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, GITHUB)
    expect(r.code).toBe(0)
    expect(lineOf(r.stderr, 'latest')).toBe(
      `  latest     the update check reads the project's own version.json (UPDATE_CHECK_URL is not set in ${b.envFile})`,
    )
  })

  test('a repository that is not on GitHub is said to be why nothing was derived, and how to follow it', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, GITLAB)
    expect(r.code).toBe(0)
    const line = lineOf(r.stderr, 'latest') ?? ''
    expect(line).toContain("the update check reads the project's own version.json")
    expect(line).toContain('https://git.example.com/me/agentoo3.git is not on GitHub')
    expect(line).toContain('UPDATE_CHECK_URL is not derived')
    expect(line).toContain(`Set it in ${b.envFile}`)
  })

  test('a repository that is not on GitHub with a value the operator set: that value is what is shown', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, GITLAB, { checkUrl: 'https://git.example.com/raw/version.json' })
    expect(lineOf(r.stderr, 'latest')).toBe('  latest     the update check reads https://git.example.com/raw/version.json')
    expect(r.stderr).not.toContain('is not on GitHub')
  })

  test('a URL with credentials or a token in its query is shown without them', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, GITHUB, {
      checkUrl: 'https://user:pw@raw.githubusercontent.com/o/private/refs/heads/main/version.json?token=GHSAT0AAAASECRETVALUE',
    })
    const line = lineOf(r.stderr, 'latest') ?? ''
    expect(line).toBe('  latest     the update check reads https://raw.githubusercontent.com/o/private/refs/heads/main/version.json')
    expect(r.stderr).not.toContain('SECRETVALUE')
    expect(r.stderr).not.toContain('pw@')
  })

  test('a credential in a hand-edited update.conf is never printed, and the repository is still read as GitHub', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, GITHUB.replace('https://github.com', 'https://deploy:p@ssS3CRET@github.com'))
    expect(lineOf(r.stderr, 'updates')).toBe('  updates    https://github.com/example/agentoo3.git (main)')
    expect(r.stderr).not.toContain('S3CRET')
    expect(lineOf(r.stderr, 'latest')).toContain('UPDATE_CHECK_URL is not set')
    expect(lineOf(r.stderr, 'latest')).not.toContain('not on GitHub')
  })

  test('a non-GitHub repository with a credential is named without it', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, GITLAB.replace('https://git', 'https://u:S3CRET@git'))
    expect(lineOf(r.stderr, 'latest')).toContain('https://git.example.com/me/agentoo3.git is not on GitHub')
    expect(r.stderr).not.toContain('S3CRET')
  })

  test('an ssh login name stays: it is how the repository is reached', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, GITHUB.replace('https://github.com/', 'ssh://git@github.com/'))
    expect(lineOf(r.stderr, 'updates')).toBe('  updates    ssh://git@github.com/example/agentoo3.git (main)')
  })

  test('not configured: says how to set it up, and the summary is otherwise unaffected', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, null)
    expect(r.code).toBe(0)
    expect(lineOf(r.stderr, 'updates')).toContain('not configured')
    expect(lineOf(r.stderr, 'updates')).toContain('--only update')
    // still says what the check reads: that does not depend on the updater
    expect(lineOf(r.stderr, 'latest')).toContain("the project's own version.json")
  })

  test('no .env at all is not an error', async () => {
    const b = await makeInstallBox()
    await Bun.$`rm -f ${b.envFile}`.quiet()
    const r = await summary(b, GITHUB)
    expect(lineOf(r.stderr, 'latest')).toContain('UPDATE_CHECK_URL is not set')
  })

  test('a blank UPDATE_CHECK_URL line reads as not set, like the backend reads it', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, GITHUB, { checkUrl: '' })
    expect(lineOf(r.stderr, 'latest')).toContain('UPDATE_CHECK_URL is not set')
  })

  test('the updater unit is reported like the other services', async () => {
    const b = await makeInstallBox()
    const r = await summary(b, GITHUB)
    expect(lineOf(r.stderr, 'updater')).toMatch(/^ {2}updater\s+active, enabled at boot$/)
    expect(r.calls.some(([, n, a]) => n === 'systemctl' && a === 'is-active --quiet agentoo-update.path')).toBe(true)
  })

  test('a unit that is not there (a box the step has not run on, or UPDATE_ENABLE=0) is "not installed", not a fault', async () => {
    const b = await makeInstallBox()
    await writeFile(join(b.fake, 'inactive-agentoo-update.path'), '')
    await writeFile(join(b.fake, 'not-installed-agentoo-update'), '')
    const r = await summary(b, GITHUB)
    expect(r.code).toBe(0)
    expect(lineOf(r.stderr, 'updater')).toMatch(/^ {2}updater\s+not installed$/)
    // and, unlike an installed service that is down, it is not counted as missing
    expect(r.stderr).not.toMatch(/updater\s+installed but not running/)
  })
})
