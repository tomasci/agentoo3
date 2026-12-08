// scripts/update/agentoo-update, run for real against a sandbox (see
// update-fixtures.ts): a local bare repository as the "remote", a checkout
// cloned from it, fake runuser/systemctl/curl/bun, and temp paths for every
// file the updater reads or writes. The fake installer reports through the real
// scripts/lib/common.sh, so the handshake the two sides share (status.json, the
// pastMigration marker, the step name) is exercised as shipped.

import { existsSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  APP_USER,
  type Box,
  cleanupBoxes,
  DB_SECRET,
  git,
  readJson,
  readOr,
  readyBox,
  REAL_FLOCK,
  REDIS_SECRET,
  release,
  REPO,
  type Run,
  runUpdater,
  setHealth,
  setMode,
  shaOf,
  TRUSTED_UID,
  UPDATER,
  writeConf,
  writeInstalled,
} from './update-fixtures'

setDefaultTimeout(90_000)
afterAll(cleanupBoxes)

type Json = Record<string, any>
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/

const status = (b: Box): Promise<Json> => readJson(join(b.state, 'status.json'))
const check = (b: Box): Promise<Json> => readJson(join(b.state, 'check.json'))
const installed = (b: Box): Promise<Json> => readJson(join(b.state, 'installed.json'))
const head = (b: Box): Promise<string> => git(b, b.checkout, 'rev-parse', 'HEAD')

/** A box where release 2 is waiting on the remote and release 2's health answers. */
async function boxWithUpdate(): Promise<Box> {
  const box = await readyBox()
  await release(box, 2)
  await setHealth(box, '1.0.2')
  return box
}

/** Names of the node:drain calls, in order, e.g. ['begin', 'end']. */
const drainVerbs = (r: Run): string[] => r.drain.map((d) => d.split(' ')[0] ?? '')

/** Every file under a directory, as text, for secret scans. */
async function allText(dir: string, skip: string[] = []): Promise<string> {
  let out = ''
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue
    const p = join(e.parentPath, e.name)
    if (p.includes('/.git/') || skip.some((s) => p.endsWith(s))) continue
    out += `\n# ${p}\n${await readOr(p)}`
  }
  return out
}

// ================================================================= check ====

describe('check', () => {
  test('up_to_date: HEAD is the tip and installed.json agrees', async () => {
    const box = await readyBox()
    await writeInstalled(box, shaOf(box, 1))
    const r = await runUpdater(box, ['check'])
    expect(r.code).toBe(0)
    const c = await check(box)
    expect(c).toMatchObject({
      schema: 1,
      inProgress: false,
      state: 'up_to_date',
      source: { repo: box.remote, branch: 'main' },
      current: { sha: shaOf(box, 1), version: '1.0.1', branch: 'main' },
      latest: { sha: shaOf(box, 1), version: '1.0.1', subject: 'release 1.0.1' },
      behindBy: 0,
      error: null,
    })
    expect(c.latest.committedAt).toMatch(ISO)
    expect(c.checkedAt).toMatch(ISO)
  })

  test('available: behindBy counts the commits, latest describes the tip', async () => {
    const box = await readyBox()
    await writeInstalled(box, shaOf(box, 1))
    await release(box, 2)
    await release(box, 3)
    const r = await runUpdater(box, ['check'])
    expect(r.code).toBe(0)
    const c = await check(box)
    expect(c.state).toBe('available')
    expect(c.behindBy).toBe(2)
    expect(c.current.version).toBe('1.0.1')
    expect(c.latest).toMatchObject({ sha: shaOf(box, 3), version: '1.0.3', subject: 'release 1.0.3' })
    // the check fetched into the checkout's own remote ref but did not move HEAD
    expect(await head(box)).toBe(shaOf(box, 1))
  })

  test('install_incomplete: HEAD is the tip but nothing says it was installed', async () => {
    const box = await readyBox()
    await runUpdater(box, ['check'])
    expect((await check(box)).state).toBe('install_incomplete')
  })

  test('install_incomplete: installed.json names a different commit', async () => {
    const box = await readyBox()
    await writeInstalled(box, 'a'.repeat(40))
    await runUpdater(box, ['check'])
    expect((await check(box)).state).toBe('install_incomplete')
  })

  test('diverged: the checkout has a commit the branch does not', async () => {
    const box = await readyBox()
    await writeFile(join(box.checkout, 'local.txt'), 'mine\n')
    await git(box, box.checkout, 'add', 'local.txt')
    await git(box, box.checkout, 'commit', '-q', '-m', 'local work')
    await release(box, 2)
    await runUpdater(box, ['check'])
    const c = await check(box)
    expect(c.state).toBe('diverged')
    expect(c.behindBy).toBe(1)
  })

  test('dirty: a tracked file has local changes', async () => {
    const box = await readyBox()
    await release(box, 2)
    await writeFile(join(box.checkout, 'README.md'), 'edited\n')
    await runUpdater(box, ['check'])
    expect((await check(box)).state).toBe('dirty')
  })

  test('dirty: a file hidden from `git status` with assume-unchanged still counts', async () => {
    const box = await readyBox()
    await git(box, box.checkout, 'update-index', '--assume-unchanged', 'install.sh')
    await writeFile(join(box.checkout, 'install.sh'), '#!/bin/sh\necho owned\n')
    // the trick works on git itself
    expect(await git(box, box.checkout, 'status', '--porcelain', '--untracked-files=no')).toBe('')
    await runUpdater(box, ['check'])
    expect((await check(box)).state).toBe('dirty')
  })

  test('untracked files do not make it dirty', async () => {
    const box = await readyBox()
    await writeInstalled(box, shaOf(box, 1))
    await writeFile(join(box.checkout, 'scratch.txt'), 'x\n')
    await runUpdater(box, ['check'])
    expect((await check(box)).state).toBe('up_to_date')
  })

  test('wrong_branch: the checkout is on another branch', async () => {
    const box = await readyBox()
    await git(box, box.checkout, 'switch', '-q', '-c', 'other')
    await runUpdater(box, ['check'])
    const c = await check(box)
    expect(c.state).toBe('wrong_branch')
    expect(c.current.branch).toBe('other')
  })

  test('wrong_branch: a detached HEAD', async () => {
    const box = await readyBox()
    await git(box, box.checkout, 'checkout', '-q', '--detach')
    await runUpdater(box, ['check'])
    const c = await check(box)
    expect(c.state).toBe('wrong_branch')
    expect(c.current.branch).toBeNull()
  })

  test('fetch_failed: the remote does not exist', async () => {
    const box = await readyBox()
    await writeConf(box, { REPO_URL: join(box.root, 'no-such-remote.git') })
    const r = await runUpdater(box, ['check'])
    expect(r.code).toBe(0)
    const c = await check(box)
    expect(c).toMatchObject({ state: 'error', inProgress: false, latest: null, behindBy: null })
    expect(c.error.code).toBe('fetch_failed')
    expect(c.error.message).toContain('no-such-remote.git')
    // what is known about the checkout is still reported
    expect(c.current).toMatchObject({ sha: shaOf(box, 1), version: '1.0.1', branch: 'main' })
  })

  test('fetch_failed: the branch is not on the remote', async () => {
    const box = await readyBox()
    await writeConf(box, { BRANCH: 'nope' })
    await runUpdater(box, ['check'])
    const c = await check(box)
    expect(c.state).toBe('error')
    expect(c.error.code).toBe('fetch_failed')
  })

  test('untrusted_config: group-writable', async () => {
    const box = await readyBox()
    await chmod(box.conf, 0o664)
    const r = await runUpdater(box, ['check'])
    expect(r.code).not.toBe(0)
    const c = await check(box)
    expect(c.state).toBe('error')
    expect(c.error.code).toBe('untrusted_config')
    // nothing was fetched or run on the strength of it
    expect(r.calls.filter((x) => x.name === 'git-fetch')).toEqual([])
  })

  test('untrusted_config: world-writable directory', async () => {
    const box = await readyBox()
    await chmod(box.confDir, 0o777)
    await runUpdater(box, ['check'])
    expect((await check(box)).error.code).toBe('untrusted_config')
  })

  test('untrusted_config: owned by someone other than the trusted uid', async () => {
    const box = await readyBox()
    await runUpdater(box, ['check'], { AGENTOO_UPDATE_TRUSTED_UID: String(TRUSTED_UID) })
    expect((await check(box)).state).not.toBe('error') // control: the same file is trusted by its owner
    // the updater insists it runs as the trusted uid, so make the file the odd one out instead
    const other = String(TRUSTED_UID + 1)
    const r = await runUpdater(box, ['check'], { AGENTOO_UPDATE_TRUSTED_UID: other })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('must run as uid')
  })

  test('untrusted_config: a symlinked conf', async () => {
    const box = await readyBox()
    const real = join(box.confDir, 'real.conf')
    await Bun.write(real, await readFile(box.conf, 'utf8'))
    await chmod(real, 0o644)
    await rm(box.conf)
    await Bun.$`ln -s ${real} ${box.conf}`.quiet()
    await runUpdater(box, ['check'])
    expect((await check(box)).error.code).toBe('untrusted_config')
  })

  test('untrusted_config: an invalid value is data, never a command', async () => {
    const box = await readyBox()
    await writeConf(box, { BRANCH: 'main; touch pwned' })
    await runUpdater(box, ['check'])
    expect((await check(box)).error.code).toBe('untrusted_config')
    expect(await readOr(join(box.root, 'pwned'), 'absent')).toBe('absent')
  })

  test('untrusted_config: APP_USER must not be root', async () => {
    const box = await readyBox()
    await writeConf(box, { APP_USER: 'root' })
    await runUpdater(box, ['check'])
    expect((await check(box)).error.code).toBe('untrusted_config')
  })

  test('no_config: there is no update.conf', async () => {
    const box = await readyBox()
    await rm(box.conf)
    const r = await runUpdater(box, ['check'])
    expect(r.code).not.toBe(0)
    const c = await check(box)
    expect(c.state).toBe('error')
    expect(c.error.code).toBe('no_config')
    expect(c.source).toEqual({ repo: '', branch: '' })
  })

  test('check.json while a check runs keeps the previous result and says inProgress', async () => {
    const box = await readyBox()
    await writeInstalled(box, shaOf(box, 1))
    await runUpdater(box, ['check'])
    const before = await check(box)
    await writeFile(join(box.fake, 'git-fetch-sleep'), '3')
    const pending = runUpdater(box, ['check'])
    let during: Json | undefined
    for (let i = 0; i < 40 && !during; i++) {
      await Bun.sleep(100)
      const c = await readJson<Json>(join(box.state, 'check.json')).catch(() => undefined)
      if (c?.inProgress) during = c
    }
    expect(during).toBeDefined()
    expect(during).toEqual({ ...before, inProgress: true })
    await pending
    const after = await check(box)
    expect(after.inProgress).toBe(false)
    expect(after.state).toBe('up_to_date')
  })

  test('the very first check has a placeholder while it runs', async () => {
    const box = await readyBox()
    await writeFile(join(box.fake, 'git-fetch-sleep'), '3')
    const pending = runUpdater(box, ['check'])
    let during: Json | undefined
    for (let i = 0; i < 40 && !during; i++) {
      await Bun.sleep(100)
      const c = await readJson<Json>(join(box.state, 'check.json')).catch(() => undefined)
      if (c?.inProgress) during = c
    }
    expect(during?.error?.code).toBe('no_previous_check')
    expect(during?.schema).toBe(1)
    await pending
    expect((await check(box)).inProgress).toBe(false)
  })

  test('a check is skipped while an install or update holds the lock', async () => {
    const box = await readyBox()
    const holder = Bun.spawn([REAL_FLOCK, box.lock, 'sleep', '20'], { stdout: 'ignore', stderr: 'ignore' })
    try {
      await Bun.sleep(300)
      const r = await runUpdater(box, ['check'])
      expect(r.code).toBe(0)
      expect(r.stdout).toContain('skipping this check')
      expect(await readOr(join(box.state, 'check.json'), 'none')).toBe('none')
    } finally {
      holder.kill()
    }
  })

  test('never takes the token to a non-GitHub repository, and sends it as environment, not argv', async () => {
    const box = await readyBox()
    await writeFile(box.envFile, 'GITHUB_TOKEN=ghp_FAKEtoken0123456789\n', { mode: 0o600 })
    await chmod(box.envFile, 0o600)
    // a local repo: the token must not be attached at all
    await runUpdater(box, ['check'])
    const fetch = (await readOr(join(box.fake, 'calls.log'))).split('\n').filter((l) => l.includes('git-fetch'))
    expect(fetch.length).toBeGreaterThan(0)
    for (const l of fetch) expect(l).toContain('config_count= key0= value0=')
  })
})

// ================================================================== auth ====

describe('private repository token', () => {
  const TOKEN = 'ghp_FAKEtoken0123456789'
  const GH = 'https://github.com/example/private.git'

  async function boxWithToken(): Promise<Box> {
    const box = await readyBox()
    await writeConf(box, { REPO_URL: GH })
    await writeFile(box.envFile, `GITHUB_TOKEN=${TOKEN}\n`, { mode: 0o600 })
    await chmod(box.envFile, 0o600)
    await writeFile(
      join(box.fake, 'git-fetch-fail'),
      `remote: Invalid username or password.\nfatal: Authentication failed for '${GH}/'\n`,
    )
    return box
  }

  test('auth_failed is told apart from fetch_failed, and names the fix', async () => {
    const box = await boxWithToken()
    await runUpdater(box, ['check'])
    const c = await check(box)
    expect(c.state).toBe('error')
    expect(c.error.code).toBe('auth_failed')
    expect(c.error.message).toContain('UPDATE_GITHUB_TOKEN')
  })

  test('a failure that is not about credentials is fetch_failed', async () => {
    const box = await boxWithToken()
    await writeFile(join(box.fake, 'git-fetch-fail'), 'fatal: unable to access: Could not resolve host: github.com\n')
    await runUpdater(box, ['check'])
    expect((await check(box)).error.code).toBe('fetch_failed')
  })

  test('the token reaches git as a GIT_CONFIG_* header, and nowhere a reader could find it', async () => {
    const box = await boxWithToken()
    const r = await runUpdater(box, ['check'])
    const line = r.calls.find((c) => c.name === 'git-fetch')
    expect(line).toBeDefined()
    const args = line?.args ?? ''
    expect(args).toContain('key0=http.https://github.com/.extraheader')
    const m = /value0=Authorization: Basic (\S+)/.exec(args)
    expect(m).not.toBeNull()
    expect(Buffer.from(m?.[1] ?? '', 'base64').toString()).toBe(`x-access-token:${TOKEN}`)
    // The logged argv is the part before " | "; the token and its base64 form are not on it.
    const argv = args.split(' | ')[0] ?? ''
    expect(argv).not.toContain(TOKEN)
    expect(argv).not.toContain(m?.[1] ?? 'unreachable')
    // not persisted in the checkout's git config, and in none of the files the run wrote
    expect(await readOr(join(box.checkout, '.git', 'config'))).not.toContain(TOKEN)
    const written = await allText(box.root, ['calls.log', 'update.env'])
    expect(written).not.toContain(TOKEN)
    expect(written).not.toContain(m?.[1] ?? 'unreachable')
    expect(r.stdout + r.stderr).not.toContain(TOKEN)
    // update.env is the only file holding it
    expect(await readFile(box.envFile, 'utf8')).toContain(TOKEN)
  })

  test('a token file others can read is refused', async () => {
    const box = await boxWithToken()
    await chmod(box.envFile, 0o644)
    await runUpdater(box, ['check'])
    const c = await check(box)
    expect(c.error.code).toBe('untrusted_config')
    expect(c.error.message).toContain('update.env')
  })

  test('a failure message is redacted even if git echoed credentials back', async () => {
    const box = await boxWithToken()
    await writeFile(
      join(box.fake, 'git-fetch-fail'),
      `fatal: unable to access 'https://user:${TOKEN}@github.com/example/private.git/': Could not resolve host\n`,
    )
    await runUpdater(box, ['check'])
    const c = await check(box)
    expect(JSON.stringify(c)).not.toContain(TOKEN)
  })
})

// =================================================================== run ====

describe('run: a fast-forward update', () => {
  test('succeeds, in order, and leaves the records the UI and the next check need', async () => {
    const box = await boxWithUpdate()
    await writeInstalled(box, shaOf(box, 1))
    const marker = join(box.root, 'hook-ran')
    await mkdir(join(box.checkout, '.git', 'hooks'), { recursive: true })
    await writeFile(join(box.checkout, '.git', 'hooks', 'post-merge'), `#!/bin/sh\ntouch ${marker}\n`)
    await chmod(join(box.checkout, '.git', 'hooks', 'post-merge'), 0o755)

    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)

    // The phases, as the status.json said at each call.
    const seq = r.calls
      .filter((c) =>
        ['git-fetch', 'git-merge', 'installer', 'curl'].includes(c.name) ||
        (c.name === 'bun' && /run node:drain (begin|end)/.test(c.args)),
      )
      .map((c) => `${c.name === 'bun' ? `drain-${c.args.match(/run node:drain (\w+)/)?.[1]}` : c.name}:${c.phase}`)
    expect(seq).toEqual([
      'git-fetch:fetching',
      'drain-begin:draining',
      'git-merge:checkout',
      'installer:installing',
      'curl:verifying',
      'drain-end:resuming',
      'git-fetch:done', // the refresh of check.json
    ])

    const s = await status(box)
    expect(s).toMatchObject({
      schema: 1,
      state: 'succeeded',
      phase: 'done',
      step: null,
      drain: null,
      pastMigration: true,
      from: { sha: shaOf(box, 1), version: '1.0.1' },
      to: { sha: shaOf(box, 2), version: '1.0.2' },
      source: { repo: box.remote, branch: 'main' },
      error: null,
      rollback: null,
    })
    expect(s.runId).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{6}$/)
    expect(s.logFile).toBe(`${s.runId}.log`)
    for (const k of ['startedAt', 'heartbeatAt', 'finishedAt']) expect(s[k]).toMatch(ISO)

    expect(await head(box)).toBe(shaOf(box, 2))
    expect(await installed(box)).toMatchObject({ schema: 1, sha: shaOf(box, 2), version: '1.0.2', by: 'update' })
    expect((await installed(box)).installedAt).toMatch(ISO)
    expect(await check(box)).toMatchObject({ state: 'up_to_date', inProgress: false, behindBy: 0 })

    // Hooks in the checkout never ran, as root or otherwise.
    expect(await readOr(marker, 'absent')).toBe('absent')
    // The drain was begun and ended with the run's owner.
    expect(r.drain).toEqual([
      `begin --owner update-${s.runId} --reason update`,
      `end --owner update-${s.runId}`,
    ])
  })

  test('hands the installer the contract: flags, environment, a closed lock descriptor', async () => {
    const box = await boxWithUpdate()
    const r = await runUpdater(box, ['run'], { NODE_DRAIN: '0' })
    expect(r.code).toBe(0)
    const s = await status(box)
    const log = await readFile(join(box.fake, 'installer.log'), 'utf8')
    expect(log).toContain('args=--yes --skip upgrade')
    expect(log).toContain(
      `update_run=1 protocol=1 owner=update-${s.runId} node_drain=0 app_user=${APP_USER} no_color=1`,
    )
    expect(log).toContain(`status=${join(box.state, 'status.json')}`)
    expect(log).toContain('fd9=closed')
    // it ran on the new code
    expect(log).toContain(`head=${shaOf(box, 2)}`)
    // and with NODE_DRAIN=0 the updater did not drain
    expect(r.drain).toEqual([])
  })

  test('everything the installer prints goes into the run log, which is 0640', async () => {
    const box = await boxWithUpdate()
    await runUpdater(box, ['run'])
    const s = await status(box)
    const logPath = join(box.logs, s.logFile)
    const log = await readFile(logPath, 'utf8')
    expect(log).toContain('fake installer: mode=ok')
    expect(log).toContain(`agentoo-update run ${s.runId}`)
    expect(log).toContain('Finished: succeeded')
    expect(((await stat(logPath)).mode & 0o777).toString(8)).toBe('640')
  })

  test('the heartbeat keeps heartbeatAt moving while the installer runs', async () => {
    const box = await boxWithUpdate()
    await setMode(box, 'heartbeat')
    const r = await runUpdater(box, ['run'], { AGENTOO_UPDATE_HEARTBEAT_SEC: '1' })
    expect(r.code).toBe(0)
    const before = (await readFile(join(box.fake, 'heartbeat-before'), 'utf8')).trim()
    const after = (await readFile(join(box.fake, 'heartbeat-after'), 'utf8')).trim()
    expect(before).toMatch(ISO)
    expect(after).toMatch(ISO)
    expect(Date.parse(after)).toBeGreaterThan(Date.parse(before))
    // and once the run is over nothing keeps writing: the file is final
    const final = await readFile(join(box.state, 'status.json'), 'utf8')
    await Bun.sleep(2500)
    expect(await readFile(join(box.state, 'status.json'), 'utf8')).toBe(final)
  })

  test('only the newest 10 run logs are kept, and only run logs are touched', async () => {
    const box = await boxWithUpdate()
    await mkdir(box.logs, { recursive: true })
    for (let i = 1; i <= 12; i++) {
      await writeFile(join(box.logs, `2026010${i % 10}T00000${i % 10}Z-aaaa0${i % 10}.log`.replace(/(\d{8}T\d{6}Z-[0-9a-f]{4})0(\d)/, `$1${String(i).padStart(2, '0')}`)), 'old\n')
    }
    await writeFile(join(box.logs, 'notes.txt'), 'keep me\n')
    await writeFile(join(box.logs, 'other.log'), 'keep me too\n')
    const before = (await readdir(box.logs)).filter((f) => /^\d{8}T\d{6}Z-[0-9a-f]{6}\.log$/.test(f)).length
    expect(before).toBe(12)
    await runUpdater(box, ['run'])
    const s = await status(box)
    const runLogs = (await readdir(box.logs)).filter((f) => /^\d{8}T\d{6}Z-[0-9a-f]{6}\.log$/.test(f)).sort()
    expect(runLogs).toHaveLength(10)
    expect(runLogs).toContain(s.logFile)
    expect(await readdir(box.logs)).toEqual(expect.arrayContaining(['notes.txt', 'other.log']))
  })

  test('waits for the install lock instead of running over another install', async () => {
    const box = await boxWithUpdate()
    const holder = Bun.spawn([REAL_FLOCK, box.lock, 'sleep', '3'], { stdout: 'ignore', stderr: 'ignore' })
    await Bun.sleep(300)
    const started = Date.now()
    const r = await runUpdater(box, ['run'], { AGENTOO_UPDATE_LOCK_TIMEOUT: '30' })
    holder.kill()
    expect(r.code).toBe(0)
    expect(Date.now() - started).toBeGreaterThan(2000)
    expect(r.stdout).toContain('holds the lock')
    expect((await status(box)).state).toBe('succeeded')
  })

  test('a checkout too old to have the drain command warns, and updates anyway', async () => {
    const box = await readyBox()
    // release 2 has no node:drain; the checkout is moved onto it, then release 3 arrives
    await release(box, 2, { 'backend/package.json': '{"name":"old","scripts":{}}\n' })
    await git(box, box.checkout, 'pull', '-q', '--ff-only')
    await release(box, 3, { 'backend/package.json': '{"name":"new","scripts":{"node:drain":"x"}}\n' })
    await setHealth(box, '1.0.3')
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('no node:drain command in this checkout')
    expect(r.drain).toEqual([])
    const s = await status(box)
    expect(s).toMatchObject({ state: 'succeeded', from: { version: '1.0.2' }, to: { version: '1.0.3' } })
    expect(await head(box)).toBe(shaOf(box, 3))
  })
})

describe('run: refusals leave everything as it was', () => {
  async function expectUntouched(box: Box, r: Run, before: string): Promise<void> {
    expect(await head(box)).toBe(before)
    expect(r.drain).toEqual([])
    expect(r.calls.filter((c) => c.name === 'installer')).toEqual([])
    expect(await readOr(join(box.state, 'installed.json'), 'none')).toBe('none')
    expect(r.calls.filter((c) => c.name === 'git-merge')).toEqual([])
  }

  test('not_fast_forward: the checkout has commits the branch lacks', async () => {
    const box = await boxWithUpdate()
    await writeFile(join(box.checkout, 'local.txt'), 'mine\n')
    await git(box, box.checkout, 'add', 'local.txt')
    await git(box, box.checkout, 'commit', '-q', '-m', 'local work')
    const before = await head(box)
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'refused', phase: 'done', rollback: null, drain: null })
    expect(s.error.code).toBe('not_fast_forward')
    expect(s.finishedAt).toMatch(ISO)
    await expectUntouched(box, r, before)
  })

  test('dirty_checkout: a tracked file has local changes', async () => {
    const box = await boxWithUpdate()
    await writeFile(join(box.checkout, 'README.md'), 'edited\n')
    const before = await head(box)
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s.state).toBe('refused')
    expect(s.error.code).toBe('dirty_checkout')
    expect(await readFile(join(box.checkout, 'README.md'), 'utf8')).toBe('edited\n') // not discarded
    await expectUntouched(box, r, before)
  })

  test('wrong_branch', async () => {
    const box = await boxWithUpdate()
    await git(box, box.checkout, 'switch', '-q', '-c', 'feature')
    const before = await head(box)
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s.state).toBe('refused')
    expect(s.error.code).toBe('wrong_branch')
    expect(s.error.message).toContain('feature')
    await expectUntouched(box, r, before)
  })

  test('a release whose version.json is not major.minor.build integers is not installed', async () => {
    const box = await readyBox()
    await release(box, 2, { 'version.json': '{"major":1,"minor":"x","build":2}\n' })
    const before = await head(box)
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s.state).toBe('refused')
    expect(s.error.message).toContain('version.json')
    await expectUntouched(box, r, before)
  })

  test('fetch_failed: failed, nothing changed, no drain', async () => {
    const box = await boxWithUpdate()
    await writeConf(box, { REPO_URL: join(box.root, 'gone.git') })
    const before = await head(box)
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'failed', phase: 'done' })
    expect(s.error.code).toBe('fetch_failed')
    await expectUntouched(box, r, before)
  })

  test('auth_failed', async () => {
    const box = await boxWithUpdate()
    await writeConf(box, { REPO_URL: 'https://github.com/example/private.git' })
    await writeFile(join(box.fake, 'git-fetch-fail'), "fatal: Authentication failed for 'https://github.com/example/private.git/'\n")
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    expect((await status(box)).error.code).toBe('auth_failed')
  })

  test('untrusted_config and no_config are refusals with a status the UI can show', async () => {
    const box = await boxWithUpdate()
    await chmod(box.conf, 0o666)
    let r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    let s = await status(box)
    expect(s).toMatchObject({ state: 'refused', phase: 'done', from: { version: '0.0.0' } })
    expect(s.error.code).toBe('untrusted_config')
    expect(s.from.sha).toMatch(/^[0-9a-f]{40}$/)
    expect(r.calls.filter((c) => c.name.startsWith('git-'))).toEqual([])

    await rm(box.conf)
    r = await runUpdater(box, ['run'])
    s = await status(box)
    expect(s.state).toBe('refused')
    expect(s.error.code).toBe('no_config')
  })

  test('already installed: up_to_date, no drain, no installer, exit 0', async () => {
    const box = await readyBox()
    await writeInstalled(box, shaOf(box, 1))
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    const s = await status(box)
    expect(s).toMatchObject({
      state: 'up_to_date',
      phase: 'done',
      error: null,
      from: { sha: shaOf(box, 1) },
      to: { sha: shaOf(box, 1), version: '1.0.1' },
    })
    expect(r.drain).toEqual([])
    expect(r.calls.filter((c) => c.name === 'installer')).toEqual([])
    expect((await check(box)).state).toBe('up_to_date')
  })

  test('checkout current but never recorded as installed: the installer runs again, no merge', async () => {
    const box = await readyBox()
    await setHealth(box, '1.0.1')
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    expect(r.calls.filter((c) => c.name === 'installer')).toHaveLength(1)
    expect(r.calls.filter((c) => c.name === 'git-merge')).toEqual([])
    expect((await status(box)).state).toBe('succeeded')
    expect(await installed(box)).toMatchObject({ sha: shaOf(box, 1), version: '1.0.1', by: 'update' })
  })
})

describe('run: when the installer or the verification fails', () => {
  test('before the migration: the checkout is rolled back and the old services were never touched', async () => {
    const box = await boxWithUpdate()
    await setMode(box, 'fail_before')
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({
      state: 'rolled_back',
      phase: 'done',
      pastMigration: false,
      rollback: { attempted: true, ok: true },
      from: { sha: shaOf(box, 1), version: '1.0.1' },
      to: { sha: shaOf(box, 2), version: '1.0.2' },
    })
    expect(s.error.code).toBe('install_failed')
    expect(s.error.message).toContain('rolled back')
    expect(await head(box)).toBe(shaOf(box, 1))
    expect(await git(box, box.checkout, 'status', '--porcelain', '--untracked-files=no')).toBe('')
    // The installer had reached the backend step, so the old lockfile's dependencies were restored, as the app user.
    const reinstall = r.calls.find((c) => c.name === 'bun' && c.args.startsWith('install --frozen-lockfile'))
    expect(reinstall?.args).toContain(`cwd=${box.checkout}/backend`)
    // The drain was ended, and nothing says it is recorded as installed.
    expect(drainVerbs(r)).toEqual(['begin', 'end'])
    expect(await readOr(join(box.state, 'installed.json'), 'none')).toBe('none')
    // The services were never asked to do anything by the updater itself.
    expect(r.calls.filter((c) => c.name === 'systemctl' && !c.args.startsWith('is-active'))).toEqual([])
  })

  test('before the migration, an installer that never reached the backend step needs no dependency reinstall', async () => {
    const box = await boxWithUpdate()
    // a mode that fails before even the step marker: replace install.sh's step update by failing at once
    await release(box, 3, { 'install.sh': '#!/usr/bin/env bash\necho "failing in preflight" >&2\nexit 1\n' })
    const r = await runUpdater(box, ['run'])
    expect((await status(box)).state).toBe('rolled_back')
    expect(r.calls.filter((c) => c.name === 'bun' && c.args.startsWith('install'))).toEqual([])
    expect(await head(box)).toBe(shaOf(box, 1))
  })

  test('after the migration began: not rolled back, reported failed, the drain still ended', async () => {
    const box = await boxWithUpdate()
    await setMode(box, 'fail_after')
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'failed', phase: 'done', pastMigration: true, rollback: null })
    expect(s.error.code).toBe('install_failed')
    expect(s.error.message).toContain('run Update again')
    expect(s.error.message).toContain(`${box.checkout}/install.sh`)
    expect(await head(box)).toBe(shaOf(box, 2)) // stays on the new code
    expect(r.calls.filter((c) => c.name === 'git-reset')).toEqual([])
    expect(r.calls.filter((c) => c.name === 'bun' && c.args.startsWith('install'))).toEqual([])
    expect(drainVerbs(r)).toEqual(['begin', 'end'])
    expect(await readOr(join(box.state, 'installed.json'), 'none')).toBe('none')
  })

  test('verify_failed: the API reports a different version', async () => {
    const box = await boxWithUpdate()
    await setHealth(box, '9.9.9')
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'failed', phase: 'done', pastMigration: true, rollback: null })
    expect(s.error.code).toBe('verify_failed')
    expect(s.error.message).toContain("reports version '9.9.9'")
    expect(await head(box)).toBe(shaOf(box, 2))
    expect(drainVerbs(r)).toEqual(['begin', 'end'])
    expect(await readOr(join(box.state, 'installed.json'), 'none')).toBe('none')
  })

  test('verify_failed: a service is not active', async () => {
    const box = await boxWithUpdate()
    await writeFile(join(box.fake, 'inactive-agentoo-worker'), '')
    const r = await runUpdater(box, ['run'])
    const s = await status(box)
    expect(s.state).toBe('failed')
    expect(s.error.code).toBe('verify_failed')
    expect(s.error.message).toContain('agentoo-worker is not active')
    expect(drainVerbs(r)).toEqual(['begin', 'end'])
  })

  test('verify_failed: the API does not answer', async () => {
    const box = await boxWithUpdate()
    await rm(join(box.fake, 'health.json'))
    await runUpdater(box, ['run'])
    const s = await status(box)
    expect(s.error.code).toBe('verify_failed')
    expect(s.error.message).toContain('did not answer')
  })

  test('a stop request mid-install: interrupted, rolled back, drain ended', async () => {
    const box = await boxWithUpdate()
    await setMode(box, 'term')
    const r = await runUpdater(box, ['run'])
    expect(r.code).not.toBe(0)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'interrupted', phase: 'done', rollback: { attempted: true, ok: true } })
    expect(s.error.code).toBe('interrupted')
    expect(s.error.message).toContain('SIGTERM')
    expect(await head(box)).toBe(shaOf(box, 1))
    expect(drainVerbs(r)).toEqual(['begin', 'end'])
  })

  test('credentials an installer step prints are masked in the run log, as they are written', async () => {
    const box = await boxWithUpdate()
    await setMode(box, 'chatty')
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    const s = await status(box)
    const log = await readFile(join(box.logs, s.logFile), 'utf8')
    for (const secret of ['S3CRETPASS', 'ghp_ABCDEF0123456789', 'github_pat_11AAAA_bbbb', 'eC1hY2Nlc3MtdG9rZW46c2VjcmV0']) {
      expect(log).not.toContain(secret)
      expect(r.stdout + r.stderr).not.toContain(secret)
    }
    expect(log).toContain('cloning https://***@example.com/x.git')
    expect(log).toContain('Authorization: Basic ***')
  })

  test('the GitHub token goes to git for the fetch and to nothing else: not the installer, not the drain CLI', async () => {
    const box = await boxWithUpdate()
    await writeFile(box.envFile, 'GITHUB_TOKEN=ghp_FAKEtoken0123456789\n', { mode: 0o600 })
    await chmod(box.envFile, 0o600)
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    expect(await readFile(join(box.fake, 'installer.log'), 'utf8')).toContain('github_token=\n')
    const bunCalls = r.calls.filter((c) => c.name === 'bun')
    expect(bunCalls.length).toBeGreaterThan(0)
    for (const c of bunCalls) expect(c.args).not.toContain('LEAKED')
  })

  test('a drain that cannot begin is a warning, not a failure', async () => {
    const box = await boxWithUpdate()
    await writeFile(join(box.fake, 'rc-begin'), '4')
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('could not begin the node drain')
    expect((await status(box)).state).toBe('succeeded')
  })

  test('a drain that cannot be released is reported, and the run still finishes', async () => {
    const box = await boxWithUpdate()
    await writeFile(join(box.fake, 'rc-end'), '1')
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('could not release the node drain')
    expect((await status(box)).state).toBe('succeeded')
  })

  test('the drain CLI gets the install\'s database settings in its environment, never on a command line', async () => {
    const box = await boxWithUpdate()
    const r = await runUpdater(box, ['run'])
    const begin = r.calls.find((c) => c.name === 'bun' && c.args.includes('node:drain begin'))
    expect(begin?.args).toContain(`cwd=${box.checkout}/backend`)
    expect(begin?.args).toContain('db=set redis=set')
    const everything = r.calls.map((c) => c.args).join('\n') + (await readOr(join(box.fake, 'runuser.log')))
    expect(everything).not.toContain(DB_SECRET)
    expect(everything).not.toContain(REDIS_SECRET)
    expect(r.stdout + r.stderr).not.toContain(REDIS_SECRET)
  })
})

describe('run: stale runs', () => {
  const STALE = '20261201T000000Z-abcdef'
  const staleStatus = (heartbeatAt: string) => ({
    schema: 1,
    runId: STALE,
    state: 'running',
    phase: 'installing',
    step: 'backend',
    detail: null,
    drain: { running: 1, waiting: 0, deadline: '2026-12-01T01:00:00Z' },
    pastMigration: false,
    from: { sha: 'a'.repeat(40), version: '1.0.0' },
    to: null,
    source: { repo: 'x', branch: 'main' },
    startedAt: '2026-12-01T00:00:00Z',
    heartbeatAt,
    finishedAt: null,
    error: null,
    rollback: null,
    logFile: `${STALE}.log`,
  })
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString().replace(/\.\d+Z$/, 'Z')

  test('a running status with a heartbeat over 5 minutes old and a free lock is marked interrupted, and its drain released', async () => {
    const box = await readyBox()
    await writeFile(join(box.state, 'status.json'), JSON.stringify(staleStatus(minutesAgo(10))))
    const r = await runUpdater(box, ['check'])
    expect(r.code).toBe(0)
    const s = await status(box)
    expect(s).toMatchObject({ runId: STALE, state: 'interrupted', drain: null })
    expect(s.error.code).toBe('interrupted')
    expect(s.finishedAt).toMatch(ISO)
    expect(r.drain).toEqual([`end --owner update-${STALE}`])
  })

  test('a heartbeat under 5 minutes old is left alone', async () => {
    const box = await readyBox()
    await writeFile(join(box.state, 'status.json'), JSON.stringify(staleStatus(minutesAgo(1))))
    const r = await runUpdater(box, ['check'])
    expect(r.code).toBe(0)
    expect((await status(box)).state).toBe('running')
    expect(r.drain).toEqual([])
  })

  test('a held lock means somebody is alive: not touched', async () => {
    const box = await readyBox()
    await writeFile(join(box.state, 'status.json'), JSON.stringify(staleStatus(minutesAgo(10))))
    const holder = Bun.spawn([REAL_FLOCK, box.lock, 'sleep', '20'], { stdout: 'ignore', stderr: 'ignore' })
    try {
      await Bun.sleep(300)
      await runUpdater(box, ['check'])
      expect((await status(box)).state).toBe('running')
    } finally {
      holder.kill()
    }
  })

  test('a new run marks the old one interrupted first (and releases its drain), then runs', async () => {
    const box = await boxWithUpdate()
    await writeFile(join(box.state, 'status.json'), JSON.stringify(staleStatus(minutesAgo(10))))
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    expect(r.drain[0]).toBe(`end --owner update-${STALE}`)
    expect((await status(box)).state).toBe('succeeded')
    const s = await status(box)
    expect(s.runId).not.toBe(STALE)
    expect(await readFile(join(box.logs, s.logFile), 'utf8')).toContain(`A previous run (${STALE})`)
  })
})

// ============================================================ no parameters ====

describe('the trigger and the environment steer nothing', () => {
  test('the trigger file is never read: its contents are inert and no code names the directory', async () => {
    const box = await boxWithUpdate()
    await mkdir(box.trigger, { recursive: true })
    const marker = join(box.root, 'trigger-executed')
    await writeFile(
      join(box.trigger, 'update'),
      `touch ${marker}\n{"repo":"${box.root}/evil.git","branch":"evil","checkout":"/tmp"}\n`,
    )
    // unreadable too: a script that tried to open it would fail loudly (unless the tests run as root)
    await chmod(join(box.trigger, 'update'), 0o000)
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    expect(await readOr(marker, 'absent')).toBe('absent')
    expect((await status(box)).source).toEqual({ repo: box.remote, branch: 'main' })
    expect(await head(box)).toBe(shaOf(box, 2))
    // the updater never even learns where the trigger directory is
    const code = (await readFile(UPDATER, 'utf8'))
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n')
    expect(code.toLowerCase()).not.toContain('trigger')
  })

  test('environment that could point it elsewhere is ignored', async () => {
    const box = await boxWithUpdate()
    const evil = join(box.root, 'evil.git')
    const hooks = join(box.root, 'evilhooks')
    await mkdir(hooks)
    const hostile = join(box.root, 'hostile-ran')
    await writeFile(join(hooks, 'post-merge'), `#!/bin/sh\ntouch ${hostile}\n`)
    await chmod(join(hooks, 'post-merge'), 0o755)
    const r = await runUpdater(box, ['run'], {
      REPO_URL: evil,
      BRANCH: 'evil',
      CHECKOUT: join(box.root, 'elsewhere'),
      APP_USER: 'root',
      GITHUB_TOKEN: 'ghp_HOSTILE',
      UPDATE_REPO_URL: evil,
      UPDATE_BRANCH: 'evil',
      UPDATE_GITHUB_TOKEN: 'ghp_HOSTILE',
      GIT_DIR: join(box.root, 'nowhere'),
      GIT_WORK_TREE: join(box.root, 'nowhere'),
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: hooks,
      AGENTOO_DRAIN_OWNER: 'hostile-owner',
      AGENTOO_UPDATE_RUN: '0',
    })
    expect(r.code).toBe(0)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'succeeded', source: { repo: box.remote, branch: 'main' } })
    expect(await head(box)).toBe(shaOf(box, 2))
    expect(await readOr(hostile, 'absent')).toBe('absent')
    expect(r.drain.every((d) => d.includes(`update-${s.runId}`))).toBe(true)
    const fetches = r.calls.filter((c) => c.name === 'git-fetch')
    for (const f of fetches) expect(f.args).toContain(box.remote)
    expect(await allText(box.root, ['calls.log'])).not.toContain('ghp_HOSTILE')
  })

  test('takes the subcommand and nothing else', async () => {
    const box = await boxWithUpdate()
    for (const args of [[], ['run', 'main'], ['run', '--branch', 'x'], ['check', 'extra'], ['update'], ['--help']]) {
      const r = await runUpdater(box, args)
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('usage: agentoo-update check|run')
    }
    // none of them got as far as touching state
    expect(await readOr(join(box.state, 'status.json'), 'none')).toBe('none')
    expect(await readOr(join(box.state, 'check.json'), 'none')).toBe('none')
    expect(r_noGit(await readOr(join(box.fake, 'calls.log')))).toBe(true)
  })

  test('refuses to run as an uid it does not trust', async () => {
    const box = await boxWithUpdate()
    const r = await runUpdater(box, ['run'], { AGENTOO_UPDATE_TRUSTED_UID: String(TRUSTED_UID + 1) })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('must run as uid')
    expect(await readOr(join(box.state, 'status.json'), 'none')).toBe('none')
  })
})

function r_noGit(calls: string): boolean {
  return !/\tgit-/.test(calls)
}

// The API reads these files with its own schemas (backend/src/features/updates/schema.ts).
// Parsing what the updater really wrote with them is what keeps the two sides honest: a
// field renamed, a null where a string is promised, a timestamp in another format, fails here.
describe.skipIf(!existsSync(join(REPO, 'backend', 'src', 'features', 'updates', 'schema.ts')))(
  "the files it writes are what the API's schemas expect",
  () => {
    async function schemas() {
      return import('@/features/updates/schema')
    }

    test('after a successful update', async () => {
      const { updateStatusSchema, updateCheckSchema, installedSchema } = await schemas()
      const box = await boxWithUpdate()
      await runUpdater(box, ['run'])
      expect(updateStatusSchema.parse(await status(box)).state).toBe('succeeded')
      expect(updateCheckSchema.parse(await check(box)).state).toBe('up_to_date')
      expect(installedSchema.parse(await installed(box)).by).toBe('update')
    })

    test('after a check that found an update, and one that could not fetch', async () => {
      const { updateCheckSchema } = await schemas()
      const box = await boxWithUpdate()
      await runUpdater(box, ['check'])
      expect(updateCheckSchema.parse(await check(box))).toMatchObject({ state: 'available', behindBy: 1 })
      await writeConf(box, { REPO_URL: join(box.root, 'gone.git') })
      await runUpdater(box, ['check'])
      expect(updateCheckSchema.parse(await check(box)).error?.code).toBe('fetch_failed')
    })

    test('while the very first check is still running', async () => {
      const { updateCheckSchema } = await schemas()
      const box = await readyBox()
      await writeFile(join(box.fake, 'git-fetch-sleep'), '3')
      const pending = runUpdater(box, ['check'])
      let during: unknown
      for (let i = 0; i < 40 && !during; i++) {
        await Bun.sleep(100)
        const c = await readJson<Json>(join(box.state, 'check.json')).catch(() => undefined)
        if (c?.inProgress) during = c
      }
      expect(updateCheckSchema.parse(during).inProgress).toBe(true)
      await pending
    })

    test.each([
      ['rolled back', 'fail_before'],
      ['failed after the migration', 'fail_after'],
    ])('a run that %s', async (_label, mode) => {
      const { updateStatusSchema } = await schemas()
      const box = await boxWithUpdate()
      await setMode(box, mode)
      await runUpdater(box, ['run'])
      const parsed = updateStatusSchema.parse(await status(box))
      expect(parsed.error?.code).toBe('install_failed')
    })

    test('a refusal that happens before the checkout is even known (placeholders for from)', async () => {
      const { updateStatusSchema } = await schemas()
      const box = await boxWithUpdate()
      await chmod(box.conf, 0o666)
      await runUpdater(box, ['run'])
      const parsed = updateStatusSchema.parse(await status(box))
      expect(parsed).toMatchObject({ state: 'refused', from: { version: '0.0.0' } })
      expect(parsed.error?.code).toBe('untrusted_config')
    })

    test('an interrupted run marked by a later check', async () => {
      const { updateStatusSchema } = await schemas()
      const box = await readyBox()
      await writeFile(
        join(box.state, 'status.json'),
        JSON.stringify({
          schema: 1, runId: '20261201T000000Z-abcdef', state: 'running', phase: 'installing', step: null,
          detail: null, drain: null, pastMigration: false, from: { sha: 'a'.repeat(40), version: '1.0.0' },
          to: null, source: { repo: 'x', branch: 'main' }, startedAt: '2026-12-01T00:00:00Z',
          heartbeatAt: '2026-12-01T00:00:00Z', finishedAt: null, error: null, rollback: null,
          logFile: '20261201T000000Z-abcdef.log',
        }),
      )
      await runUpdater(box, ['check'])
      expect(updateStatusSchema.parse(await status(box)).state).toBe('interrupted')
    })
  },
)

test('the updater parses and ends in a single call to main', async () => {
  const proc = Bun.spawn(['bash', '-n', UPDATER], { stdout: 'pipe', stderr: 'pipe' })
  expect(await proc.exited).toBe(0)
  const lines = (await readFile(UPDATER, 'utf8')).split('\n').filter((l) => l.trim() !== '')
  expect(lines.at(-1)).toBe('main "$@"')
  // Top level holds only definitions, comments, `set` and that final call: nothing runs before the whole file is read.
  const top = lines.filter((l) => /^[^\s#}]/.test(l))
  const allowed = /^(set -Eeuo pipefail|main "\$@"|[a-z_]+\(\) \{.*)$/
  expect(top.filter((l) => !allowed.test(l))).toEqual([])
})
