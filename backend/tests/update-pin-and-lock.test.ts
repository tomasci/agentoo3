// scripts/update/agentoo-update, run for real in the sandbox of update-fixtures.ts:
//
//   * the commit that is installed is the one the configured repository advertises,
//     asked by root with nothing a user can write in its way (pin_release), and the
//     service account's git ignores the configuration that user can write;
//   * the install lock: where it is, what happens while it is busy, and that a
//     check never leaves check.json saying "checking" for good;
//   * a commit whose metadata cannot be read is a failed fetch, never a null date.
//
// update-runner.test.ts covers the happy path and the refusals that predate these.

import { mkdir, readFile, rename, symlink, utimes, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { updateCheckSchema, updateStatusSchema } from '@/features/updates/schema'
import {
  type Box,
  cleanupBoxes,
  git,
  readJson,
  readCalls,
  readOr,
  readyBox,
  REAL_FLOCK,
  release,
  runUpdater,
  setHealth,
  shaOf,
  UPDATER,
  writeConf,
} from './update-fixtures'

setDefaultTimeout(90_000)
afterAll(cleanupBoxes)

type Json = Record<string, any>
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/
const status = (b: Box): Promise<Json> => readJson(join(b.state, 'status.json'))
const check = (b: Box): Promise<Json> => readJson(join(b.state, 'check.json'))
const head = (b: Box): Promise<string> => git(b, b.checkout, 'rev-parse', 'HEAD')
const modeOf = async (p: string) => ((await stat(p)).mode & 0o777).toString(8)

async function boxWithUpdate(): Promise<Box> {
  const box = await readyBox()
  await release(box, 2)
  await setHealth(box, '1.0.2')
  return box
}

/** A repository that holds release 1 and one commit more, but not release 2. */
async function otherRepo(box: Box): Promise<string> {
  const url = join(box.root, 'other.git')
  const work = join(box.root, 'other-work')
  await git(box, box.root, 'clone', '-q', box.remote, work)
  await git(box, work, 'reset', '-q', '--hard', shaOf(box, 1))
  await writeFile(join(work, 'other.txt'), 'not release 2\n')
  await git(box, work, 'add', '-A')
  await git(box, work, 'commit', '-q', '-m', 'other')
  await git(box, box.root, 'init', '-q', '--bare', '-b', 'main', url)
  await git(box, work, 'push', '-q', url, 'HEAD:main')
  return url
}

/** Root's fetches from the network, into the mirror, as logged by the fake git. */
const fetches = (r: { calls: { name: string; args: string }[] }) => r.calls.filter((c) => c.name === 'git-fetch')
/** The service account's fetches from the mirror into the checkout. */
const checkoutFetches = (r: { calls: { name: string; args: string }[] }) => r.calls.filter((c) => c.name === 'git-fetch-checkout')

/** Holds the lock with flock(1) until killed. */
async function holdLock(box: Box, seconds = 30) {
  const holder = Bun.spawn([REAL_FLOCK, box.lock, 'sleep', String(seconds)], { stdout: 'ignore', stderr: 'ignore' })
  await Bun.sleep(300)
  return holder
}

async function pollFor<T>(read: () => Promise<T | undefined>, tries = 80, everyMs = 100): Promise<T | undefined> {
  for (let i = 0; i < tries; i++) {
    const v = await read()
    if (v !== undefined) return v
    await Bun.sleep(everyMs)
  }
  return undefined
}

// ============================================================ the pin ====

describe('the release is pinned by root, from the configured repository', () => {
  const mirrorOf = (b: Box) => join(b.state, 'mirror.git')

  test('root fetches into its mirror: in /, with an empty environment, no git configuration, and a HOME of its own', async () => {
    const box = await boxWithUpdate()
    const other = await otherRepo(box)
    const marker = join(box.root, 'SSH-COMMAND-RAN')
    // the checkout redirects the fetch, and the updater's own environment is hostile
    await git(box, box.checkout, 'config', `url.${other}.insteadOf`, box.remote)
    const r = await runUpdater(box, ['run'], {
      HTTPS_PROXY: 'http://proxy.invalid:3128',
      XDG_CONFIG_HOME: join(box.root, 'xdg'),
      GIT_SSH_COMMAND: `touch ${marker}`,
      UPDATE_GIT_SSH_COMMAND: `touch ${marker}`,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.sshCommand',
      GIT_CONFIG_VALUE_0: `touch ${marker}`,
    })
    expect(r.code).toBe(0)

    const roots = fetches(r)
    expect(roots.length).toBeGreaterThan(0)
    for (const c of roots) {
      expect(c.args).toStartWith(`--git-dir=${mirrorOf(box)} `)
      expect(c.args).toContain(`fetch --no-tags --no-recurse-submodules -- ${box.remote} +refs/heads/main:refs/heads/main | `)
      expect(c.args).toContain('-c transfer.fsckObjects=true')
      expect(c.args).toContain(' cwd=/ ')
      expect(c.args).toContain(` home=${join(box.state, 'git-home')} `)
      expect(c.args).toContain(' global=/dev/null nosystem=1 noreplace=1 ')
      expect(c.args).toContain(' ssh= ') // nothing from the environment or the checkout
      const names = (/env_names=(.*)$/.exec(c.args)?.[1] ?? '').trim().split(/\s+/)
      const expected = new Set([
        'PATH', 'HOME', 'LC_ALL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_TERMINAL_PROMPT', 'GIT_NO_REPLACE_OBJECTS',
        // what bash adds to any process it starts
        'PWD', 'OLDPWD', 'SHLVL', '_',
      ])
      expect(names.filter((n) => !expected.has(n))).toEqual([])
      expect(names).toEqual(expect.arrayContaining(['PATH', 'HOME', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_NO_REPLACE_OBJECTS']))
    }
    expect(await readOr(marker, 'absent')).toBe('absent')
  })

  test('the target is what the repository advertises, even though the checkout redirects the fetch elsewhere', async () => {
    const box = await boxWithUpdate()
    const other = await otherRepo(box)
    await git(box, box.checkout, 'config', `url.${other}.insteadOf`, box.remote)
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'succeeded', to: { sha: shaOf(box, 2), version: '1.0.2' } })
    expect(await head(box)).toBe(shaOf(box, 2))
    // root fetched the configured repository, and the merge went to the pinned sha
    for (const f of fetches(r)) expect(f.args).toContain(` -- ${box.remote} `)
    const merge = r.calls.find((c) => c.name === 'git-merge')
    expect(merge?.args).toContain(`merge --ff-only ${shaOf(box, 2)}`)
  })

  test('the service account copies from the mirror, with no configuration and no credentials, and names its git dir and work tree', async () => {
    const box = await boxWithUpdate()
    const TOKEN = 'ghp_FAKEtoken0123456789'
    await writeFile(box.envFile, `GITHUB_TOKEN=${TOKEN}\nGIT_SSH_COMMAND=ssh -i /keys/deploy\n`, { mode: 0o600 })
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    const home = join(box.state, 'git-home')
    const locals = checkoutFetches(r)
    expect(locals.length).toBeGreaterThan(0)
    for (const f of locals) {
      expect(f.args).toContain(` -- ${mirrorOf(box)} `) // not the network
      expect(f.args).toContain(`safe.directory=${mirrorOf(box)}`)
      expect(f.args).toContain(` home=${home} `)
      expect(f.args).toContain(` xdg=${join(home, 'xdg')} `)
      expect(f.args).toContain(' global=/dev/null nosystem=1 noreplace=1 ')
      // the objects go to the checkout's store, from a scratch repository with no configuration of its own
      expect(f.args).toContain(` objdir=${join(box.checkout, '.git', 'objects')} `)
      expect(f.args).toContain('--git-dir=/tmp/agentoo-fetch.')
      // it is local: no token, no ssh command
      expect(f.args).toContain('config_count= key0= value0= ')
      expect(f.args).toContain(' ssh= ')
    }
    const merge = r.calls.find((c) => c.name === 'git-merge')
    expect(merge?.args).toContain(`--git-dir=${join(box.checkout, '.git')} --work-tree=${box.checkout}`)
    expect(merge?.args).toContain(' global=/dev/null nosystem=1 noreplace=1 ')
    expect(merge?.args).toContain(` home=${home} `)
    expect(r.stdout + r.stderr).not.toContain(TOKEN)
  })

  test('the fetch leaves no scratch repository behind', async () => {
    const box = await boxWithUpdate()
    const r = await runUpdater(box, ['run'])
    const scratch = checkoutFetches(r).map((c) => /--git-dir=(\/tmp\/agentoo-fetch\.\S+)/.exec(c.args)?.[1])
    expect(scratch.length).toBeGreaterThanOrEqual(1)
    for (const dir of scratch) {
      expect(dir).toBeDefined()
      expect(await stat(dir as string).then(() => true, () => false)).toBe(false)
    }
  })

  test('a check reads everything from the mirror and copies nothing into the checkout', async () => {
    const box = await boxWithUpdate()
    const r = await runUpdater(box, ['check'])
    expect(r.code).toBe(0)
    expect(checkoutFetches(r)).toEqual([])
    const c = updateCheckSchema.parse(await check(box))
    expect(c).toMatchObject({ state: 'available', behindBy: 1, latest: { sha: shaOf(box, 2), version: '1.0.2' } })
    // release 2 is in the mirror and not in the checkout
    await git(box, mirrorOf(box), 'cat-file', '-e', `${shaOf(box, 2)}^{commit}`)
    await expect(git(box, box.checkout, 'cat-file', '-e', `${shaOf(box, 2)}^{commit}`)).rejects.toThrow()
  })

  test('the pinned commit not being among the objects copied into the checkout is fetch_failed, and nothing is touched', async () => {
    const box = await boxWithUpdate()
    const before = await head(box)
    // the copy "works" and brings nothing
    await writeFile(join(box.fake, 'git-fetch-noop'), '')
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'failed', phase: 'done', error: { code: 'fetch_failed' } })
    expect(s.error.message).toContain(`do not contain ${shaOf(box, 2)}`)
    expect(s.error.message).toContain(box.remote)
    expect(s.error.message).toContain('url.*.insteadOf')
    expect(updateStatusSchema.safeParse(s).success).toBe(true)
    expect(await head(box)).toBe(before)
    expect(r.calls.filter((c) => c.name === 'git-merge' || c.name === 'installer')).toEqual([])
    expect(r.drain).toEqual([])
  })

  test('fetch failures are told apart: auth_failed, fetch_failed, a timeout, a missing branch', async () => {
    const box = await boxWithUpdate()
    const GH = 'https://github.com/example/private.git'
    await writeConf(box, { REPO_URL: GH })

    await writeFile(join(box.fake, 'git-fetch-fail'), `fatal: Authentication failed for '${GH}/'\n`)
    let r = await runUpdater(box, ['run'])
    let s = await status(box)
    expect(s).toMatchObject({ state: 'failed', error: { code: 'auth_failed' } })
    expect(s.error.message).toContain('UPDATE_GITHUB_TOKEN')
    // it stopped at the ask: nothing was copied, drained or moved
    expect(checkoutFetches(r)).toEqual([])
    expect(r.drain).toEqual([])

    await writeFile(join(box.fake, 'git-fetch-fail'), 'fatal: unable to access: Could not resolve host: github.com\n')
    await runUpdater(box, ['check'])
    const c = updateCheckSchema.parse(await check(box))
    expect(c).toMatchObject({ state: 'error', latest: null, error: { code: 'fetch_failed' } })
    expect(c.error?.message).toContain('Could not fetch branch main from https://github.com/example/private.git')

    await Bun.$`rm ${join(box.fake, 'git-fetch-fail')}`.quiet()
    await writeFile(join(box.fake, 'git-fetch-sleep'), '3')
    r = await runUpdater(box, ['run'], { AGENTOO_UPDATE_FETCH_TIMEOUT: '1' })
    s = await status(box)
    expect(s).toMatchObject({ state: 'failed', error: { code: 'fetch_failed' } })
    expect(s.error.message).toContain('timed out after 1s')

    await Bun.$`rm ${join(box.fake, 'git-fetch-sleep')}`.quiet()
    await writeConf(box, { REPO_URL: box.remote, BRANCH: 'no-such-branch' })
    await runUpdater(box, ['run'])
    s = await status(box)
    expect(s).toMatchObject({ state: 'failed', error: { code: 'fetch_failed' } })
    expect(s.error.message).toContain(`Branch no-such-branch does not exist on ${box.remote}`)
  })

  test('an ssh remote that refuses root names the setting that fixes it', async () => {
    const box = await boxWithUpdate()
    await writeConf(box, { REPO_URL: 'git@example.com:me/agentoo3.git' })
    await writeFile(join(box.fake, 'git-fetch-fail'), 'git@example.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n')
    await runUpdater(box, ['check'])
    const c = updateCheckSchema.parse(await check(box))
    expect(c.error?.code).toBe('auth_failed')
    expect(c.error?.message).toContain('UPDATE_GIT_SSH_COMMAND')
    expect(c.error?.message).not.toContain('UPDATE_GITHUB_TOKEN')
  })

  test('GIT_SSH_COMMAND from update.env reaches root, and nothing else', async () => {
    const box = await boxWithUpdate()
    const cmd = 'ssh -i /keys/deploy -o IdentitiesOnly=yes -o UserKnownHostsFile=/keys/known_hosts'
    await writeFile(box.envFile, `GIT_SSH_COMMAND=${cmd}\n`, { mode: 0o600 })
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    for (const c of fetches(r)) expect(c.args).toContain(` ssh=${cmd} `)
    // the copy into the checkout is local, and the merge and the rest never see it
    for (const c of [...checkoutFetches(r), ...r.calls.filter((x) => x.name === 'git-merge')]) expect(c.args).toContain(' ssh= ')
  })

  test('a GIT_SSH_COMMAND with shell syntax in it is refused as untrusted_config, before any git runs', async () => {
    const box = await boxWithUpdate()
    const marker = join(box.root, 'INJECTED')
    await writeFile(box.envFile, `GIT_SSH_COMMAND=ssh; touch ${marker}\n`, { mode: 0o600 })
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'refused', error: { code: 'untrusted_config' } })
    expect(s.error.message).toContain('GIT_SSH_COMMAND')
    expect(r.calls.filter((c) => c.name.startsWith('git-'))).toEqual([])
    expect(await readOr(marker, 'absent')).toBe('absent')
  })

  test('the GitHub token reaches root as an environment header, never on a command line', async () => {
    const box = await boxWithUpdate()
    const TOKEN = 'ghp_FAKEtoken0123456789'
    await writeConf(box, { REPO_URL: 'https://github.com/example/private.git' })
    await writeFile(box.envFile, `GITHUB_TOKEN=${TOKEN}\n`, { mode: 0o600 })
    await writeFile(join(box.fake, 'git-fetch-fail'), 'fatal: unable to access: Could not resolve host\n')
    const r = await runUpdater(box, ['check'])
    const roots = fetches(r)
    expect(roots).toHaveLength(1)
    const args = roots[0]?.args ?? ''
    expect(args).toContain('key0=http.https://github.com/.extraheader')
    const m = /value0=Authorization: Basic (\S+)/.exec(args)
    expect(Buffer.from(m?.[1] ?? '', 'base64').toString()).toBe(`x-access-token:${TOKEN}`)
    const argv = args.split(' | ')[0] ?? ''
    expect(argv).not.toContain(TOKEN)
    expect(argv).not.toContain(m?.[1] ?? 'unreachable')
    expect(r.stdout + r.stderr).not.toContain(TOKEN)
  })

  test('the token is not sent for a repository that is not on github.com', async () => {
    const box = await boxWithUpdate()
    await writeFile(box.envFile, 'GITHUB_TOKEN=ghp_FAKEtoken0123456789\n', { mode: 0o600 })
    const r = await runUpdater(box, ['check'])
    expect(fetches(r).length).toBeGreaterThan(0)
    for (const c of fetches(r)) expect(c.args).toContain('config_count= key0= value0=')
  })
})

// ================================================== the checkout's .git ====

describe('.git must be a real directory', () => {
  async function expectRefused(box: Box) {
    const before = await head(box)
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'refused', phase: 'done', error: { code: 'untrusted_config' } })
    expect(s.error.message).toContain('.git')
    expect(updateStatusSchema.safeParse(s).success).toBe(true)
    // not one git command was run against it, by root or by the service account
    expect(r.calls.filter((c) => c.name.startsWith('git-'))).toEqual([])
    expect(r.drain).toEqual([])
    expect(r.calls.filter((c) => c.name === 'installer')).toEqual([])
    expect(await head(box)).toBe(before)

    await runUpdater(box, ['check'])
    expect(updateCheckSchema.parse(await check(box))).toMatchObject({ state: 'error', error: { code: 'untrusted_config' } })
  }

  test('a gitfile is refused', async () => {
    const box = await boxWithUpdate()
    const real = join(box.root, 'real-git-dir')
    await rename(join(box.checkout, '.git'), real)
    await writeFile(join(box.checkout, '.git'), `gitdir: ${real}\n`)
    await expectRefused(box)
  })

  test('a symlink is refused', async () => {
    const box = await boxWithUpdate()
    const real = join(box.root, 'real-git-dir')
    await rename(join(box.checkout, '.git'), real)
    await symlink(real, join(box.checkout, '.git'))
    await expectRefused(box)
  })

  test('a checkout with no .git at all is still "not a git checkout" (no_config), as before', async () => {
    const box = await boxWithUpdate()
    await Bun.$`rm -rf ${join(box.checkout, '.git')}`.quiet()
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    expect(await status(box)).toMatchObject({ state: 'refused', error: { code: 'no_config' } })
  })
})

// ================================================================= the lock ====

describe('the install lock', () => {
  test('the updater looks for it in a directory of its own, under /run', async () => {
    const text = await readFile(UPDATER, 'utf8')
    expect(text).toContain('INSTALL_LOCK_FILE="${INSTALL_LOCK_FILE:-/run/${APP_NAME}/install.lock}"')
    expect(text).not.toContain('/run/lock/${APP_NAME}')
  })

  test('it creates the directory (0755) and the file (0600) when they are missing', async () => {
    const box = await boxWithUpdate()
    const lock = join(box.root, 'run-agentoo', 'install.lock')
    const r = await runUpdater(box, ['run'], { INSTALL_LOCK_FILE: lock })
    expect(r.code).toBe(0)
    expect(await modeOf(join(box.root, 'run-agentoo'))).toBe('755')
    expect(await modeOf(lock)).toBe('600')
    const installs = (await readOr(join(box.fake, 'install.log'))).split('\n').filter(Boolean).map((l) => (JSON.parse(l) as string[]).join(' '))
    expect(installs).toContain(`-d -m 0755 -- ${join(box.root, 'run-agentoo')}`)
  })

  test('an existing lock file left with looser permissions is tightened to 0600', async () => {
    const box = await boxWithUpdate()
    await writeFile(box.lock, '', { mode: 0o644 })
    await runUpdater(box, ['check'])
    expect(await modeOf(box.lock)).toBe('600')
  })

  test.each([
    ['a directory others can write', async (box: Box, dir: string) => { await mkdir(dir, { mode: 0o777 }); await Bun.$`chmod 0777 ${dir}`.quiet() }, 'untrusted_config'],
    ['a symlinked lock file', async (box: Box, dir: string) => {
      await mkdir(dir, { mode: 0o755 })
      await writeFile(join(box.root, 'elsewhere.lock'), '')
      await symlink(join(box.root, 'elsewhere.lock'), join(dir, 'install.lock'))
    }, 'untrusted_config'],
    ['a directory that is a file', async (box: Box, dir: string) => { await writeFile(dir, 'not a directory') }, 'lock_failed'],
  ] as const)('%s: run is refused with a status that says so, and check records the same', async (_label, prepare, code) => {
    const box = await boxWithUpdate()
    const dir = join(box.root, 'lockdir')
    await prepare(box, dir)
    const env = { INSTALL_LOCK_FILE: join(dir, 'install.lock') }
    const before = await head(box)

    const r = await runUpdater(box, ['run'], env)
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'refused', phase: 'done', error: { code } })
    expect(s.error.message).toContain('install lock')
    expect(updateStatusSchema.safeParse(s).success).toBe(true)
    expect(r.calls.filter((c) => c.name.startsWith('git-') || c.name === 'installer')).toEqual([])
    expect(await head(box)).toBe(before)

    await runUpdater(box, ['check'], env)
    const c = updateCheckSchema.parse(await check(box))
    expect(c).toMatchObject({ state: 'error', inProgress: false, error: { code } })
  })

  test('run: a busy lock shows as waiting_for_lock, keeps its heartbeat, and the run goes on when it frees', async () => {
    const box = await boxWithUpdate()
    const holder = await holdLock(box, 5)
    const pending = runUpdater(box, ['run'], { AGENTOO_UPDATE_LOCK_TIMEOUT: '60', AGENTOO_UPDATE_HEARTBEAT_SEC: '1' })
    const waiting = await pollFor(async () => {
      const s = await readJson<Json>(join(box.state, 'status.json')).catch(() => undefined)
      return s?.phase === 'waiting_for_lock' ? s : undefined
    })
    expect(waiting).toBeDefined()
    expect(waiting).toMatchObject({
      schema: 1,
      state: 'running',
      phase: 'waiting_for_lock',
      detail: 'Another install or update is running; waiting',
      step: null,
      to: null,
      from: { sha: shaOf(box, 1), version: '1.0.1' },
      source: { repo: box.remote, branch: 'main' },
      finishedAt: null,
      error: null,
    })
    expect(updateStatusSchema.safeParse(waiting).success).toBe(true)
    // while it waits nothing is fetched or moved
    expect(await head(box)).toBe(shaOf(box, 1))
    // and it is alive: the heartbeat moves, so nobody can mistake it for a dead run
    const beat = await pollFor(async () => {
      const s = await status(box)
      return s.heartbeatAt !== waiting?.heartbeatAt ? (s.heartbeatAt as string) : undefined
    }, 30, 100)
    expect(beat).toMatch(ISO)

    const r = await pending
    holder.kill()
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('holds the lock')
    const s = await status(box)
    expect(s).toMatchObject({ state: 'succeeded', phase: 'done', error: null, runId: waiting?.runId })
    expect(await head(box)).toBe(shaOf(box, 2))
  })

  test('run: still locked at the timeout is refused with code locked, saying how long it waited', async () => {
    const box = await boxWithUpdate()
    const before = await head(box)
    const holder = await holdLock(box)
    const r = await runUpdater(box, ['run'], { AGENTOO_UPDATE_LOCK_TIMEOUT: '1' })
    holder.kill()
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'refused', phase: 'done', error: { code: 'locked' }, drain: null })
    expect(s.error.message).toMatch(/waited \d+s/)
    expect(s.error.message).toContain('1s')
    expect(s.finishedAt).toMatch(ISO)
    expect(updateStatusSchema.safeParse(s).success).toBe(true)
    expect(r.calls.filter((c) => c.name.startsWith('git-') || c.name === 'installer')).toEqual([])
    expect(r.drain).toEqual([])
    expect(await head(box)).toBe(before)
    expect(await readOr(join(box.state, 'installed.json'), 'none')).toBe('none')
  })

  test('run: a configuration problem is reported at once, not after waiting for the lock', async () => {
    const box = await boxWithUpdate()
    await Bun.$`chmod 0666 ${box.conf}`.quiet()
    const holder = await holdLock(box)
    const t0 = Date.now()
    const r = await runUpdater(box, ['run'], { AGENTOO_UPDATE_LOCK_TIMEOUT: '30' })
    holder.kill()
    expect(Date.now() - t0).toBeLessThan(15_000)
    expect(r.code).toBe(1)
    expect((await status(box)).error.code).toBe('untrusted_config')
  })

  describe('waiting does not break the reaping of a dead run', () => {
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

    test('a dead run is marked interrupted, and its drain released, before the waiting status replaces it', async () => {
      const box = await boxWithUpdate()
      await writeFile(join(box.state, 'status.json'), JSON.stringify(staleStatus(minutesAgo(10))))
      const holder = await holdLock(box)
      const r = await runUpdater(box, ['run'], { AGENTOO_UPDATE_LOCK_TIMEOUT: '1' })
      holder.kill()
      // the dead run's drain would otherwise stay begun for good: its run id was only in that file
      expect(r.drain).toEqual([`end --owner update-${STALE}`])
      expect(r.stdout).toContain(`A previous run (${STALE})`)
      const s = await status(box)
      expect(s.runId).not.toBe(STALE)
      expect(s).toMatchObject({ state: 'refused', error: { code: 'locked' } })
    })

    test('a run that is still reporting is left alone: its status is its own, and so is the exit', async () => {
      const box = await boxWithUpdate()
      const live = staleStatus(minutesAgo(1))
      await writeFile(join(box.state, 'status.json'), JSON.stringify(live))
      const holder = await holdLock(box)
      const r = await runUpdater(box, ['run'], { AGENTOO_UPDATE_LOCK_TIMEOUT: '1' })
      holder.kill()
      expect(r.code).toBe(1)
      expect(r.stdout).toContain('still reporting')
      expect(await status(box)).toEqual(live)
      expect(r.drain).toEqual([])
    })
  })
})

// ===================================================== check.json, never stuck ====

describe('check never leaves check.json saying a check is running', () => {
  /** A check.json from a real check, then marked in progress with a given age. */
  async function stuckCheck(box: Box, ageSec: number): Promise<Json> {
    await runUpdater(box, ['check'])
    const done = await check(box)
    await writeFile(join(box.state, 'check.json'), JSON.stringify({ ...done, inProgress: true }))
    const t = new Date(Date.now() - ageSec * 1000)
    await utimes(join(box.state, 'check.json'), t, t)
    return done
  }

  test('a busy lock still skips the check, and clears a marker no check can own', async () => {
    const box = await boxWithUpdate()
    const done = await stuckCheck(box, 3600) // far older than a check can run
    const fetchesBefore = fetches({ calls: await readCalls(box) }).length
    const holder = await holdLock(box)
    const r = await runUpdater(box, ['check'])
    holder.kill()
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('skipping this check')
    expect(r.stdout).toContain('marking it failed')
    const c = updateCheckSchema.parse(await check(box))
    expect(c).toMatchObject({ inProgress: false, state: 'error', error: { code: 'check_failed' } })
    // what the last real answer said is still there
    expect(c.current).toEqual(done.current)
    expect(c.latest).toEqual(done.latest)
    // and nothing was fetched
    expect(fetches(r)).toHaveLength(fetchesBefore)
  })

  test('a marker that is recent may be a check that is running: left alone', async () => {
    const box = await boxWithUpdate()
    await stuckCheck(box, 5)
    const holder = await holdLock(box)
    const r = await runUpdater(box, ['check'])
    holder.kill()
    expect(r.stdout).toContain('skipping this check')
    expect(r.stdout).not.toContain('marking it failed')
    expect((await check(box)).inProgress).toBe(true)
  })

  test('a busy lock with no check.json at all creates none', async () => {
    const box = await boxWithUpdate()
    const holder = await holdLock(box)
    await runUpdater(box, ['check'])
    holder.kill()
    expect(await readOr(join(box.state, 'check.json'), 'none')).toBe('none')
  })

  test('a stop request in the middle of a check: inProgress is cleared on the way out', async () => {
    const box = await boxWithUpdate()
    await runUpdater(box, ['check']) // a previous answer to keep
    await writeFile(join(box.fake, 'git-fetch-sleep'), '3')
    const pending = runUpdater(box, ['check'])
    const during = await pollFor(async () => {
      const c = await readJson<Json>(join(box.state, 'check.json')).catch(() => undefined)
      return c?.inProgress ? c : undefined
    })
    expect(during).toBeDefined()
    const pid = Number((await readFile(join(box.fake, 'updater.pid'), 'utf8')).trim())
    process.kill(pid, 'SIGTERM')
    await pending
    const c = updateCheckSchema.parse(await check(box))
    expect(c).toMatchObject({ inProgress: false, state: 'error', error: { code: 'check_failed' } })
  })

  test('the check that follows a successful update is cleared the same way if it is stopped', async () => {
    const box = await boxWithUpdate()
    // the update's own fetch is the first; the refresh of check.json after it is the second, and slow
    await writeFile(join(box.fake, 'git-fetch-sleep-second'), '4')
    const pending = runUpdater(box, ['run'])
    const during = await pollFor(async () => {
      const c = await readJson<Json>(join(box.state, 'check.json')).catch(() => undefined)
      return c?.inProgress ? c : undefined
    }, 400, 50)
    expect(during).toBeDefined()
    expect((await status(box)).state).toBe('succeeded') // the update itself is over; only the refresh is running
    process.kill(Number((await readFile(join(box.fake, 'updater.pid'), 'utf8')).trim()), 'SIGTERM')
    await pending
    const c = updateCheckSchema.parse(await check(box))
    expect(c).toMatchObject({ inProgress: false, state: 'error', error: { code: 'check_failed' } })
  })
})

// ============================================================== the metadata ====

describe('a commit whose metadata cannot be read is never reported with a null date', () => {
  /** Pushes a fast-forward commit whose committer date is `date`: git itself accepts it and prints an empty %ct. */
  async function pushDated(box: Box, date: string): Promise<string> {
    const tree = await git(box, box.seed, 'rev-parse', 'HEAD^{tree}')
    const parent = await git(box, box.seed, 'rev-parse', 'HEAD')
    const body = `tree ${tree}\nparent ${parent}\nauthor T <t@example.com> 1 +0000\ncommitter T <t@example.com> ${date}\n\nbad date\n`
    const file = join(box.root, 'bad-commit')
    await writeFile(file, body)
    const sha = await git(box, box.seed, 'hash-object', '-t', 'commit', '-w', '--literally', file)
    await git(box, box.seed, 'push', '-q', 'origin', `${sha}:refs/heads/main`)
    return sha
  }

  test.each([
    ['garbage', 'notanumber +0000'],
    ['out of range', '99999999999999 +0000'],
    ['negative', '-5 +0000'],
  ])('check, a %s committer date: fetch_failed, latest null, nothing the API would reject', async (_l, date) => {
    const box = await readyBox()
    const sha = await pushDated(box, date)
    const r = await runUpdater(box, ['check'])
    expect(r.code).toBe(0)
    const raw = await readFile(join(box.state, 'check.json'), 'utf8')
    expect(raw).not.toMatch(/"committedAt":\s*null/)
    const c = updateCheckSchema.parse(JSON.parse(raw))
    expect(c).toMatchObject({ state: 'error', inProgress: false, latest: null, behindBy: null, error: { code: 'fetch_failed' } })
    expect(c.error?.message).toContain(sha.slice(0, 12))
    expect(c.current.sha).toBe(shaOf(box, 1))
  })

  test.each([
    ['garbage', 'notanumber +0000'],
    ['out of range', '99999999999999 +0000'],
  ])('run, a %s committer date: failed with fetch_failed before anything is touched', async (_l, date) => {
    const box = await readyBox()
    await pushDated(box, date)
    const before = await head(box)
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'failed', phase: 'done', error: { code: 'fetch_failed' } })
    expect(updateStatusSchema.safeParse(s).success).toBe(true)
    expect(await head(box)).toBe(before)
    expect(r.drain).toEqual([])
    expect(r.calls.filter((c) => c.name === 'git-merge' || c.name === 'installer')).toEqual([])
  })

  test('a log that cannot be read at all is the same failure', async () => {
    const box = await readyBox()
    await release(box, 2)
    // the fetched commit is fine, but git log fails: what a damaged object store does
    await writeFile(join(box.fake, 'git-log-fail'), 'fatal: bad object\n')
    await runUpdater(box, ['check'])
    const c = updateCheckSchema.parse(await check(box))
    expect(c).toMatchObject({ state: 'error', latest: null, error: { code: 'fetch_failed' } })
  })

  test('an ordinary commit still has its date, version and subject', async () => {
    const box = await boxWithUpdate()
    await runUpdater(box, ['check'])
    const c = updateCheckSchema.parse(await check(box))
    expect(c.latest).toMatchObject({ sha: shaOf(box, 2), version: '1.0.2', subject: 'release 1.0.2' })
    expect(c.latest?.committedAt).toMatch(ISO)
  })
})
