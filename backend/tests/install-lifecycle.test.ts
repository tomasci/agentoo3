// What install.sh itself does around the steps: one install at a time (the
// flock), releasing a node drain it began on any way out, telling the updater
// which step is running, and recording a complete install in installed.json.
//
// The real install.sh runs, with AGENTOO_REPO_ROOT pointing at a throwaway
// checkout whose scripts/lib is a copy of the real one and whose step scripts
// are stubs (the step list is read from install.sh, so it cannot drift). Each
// stub logs itself, and a few misbehave on purpose.

import { chmod, copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  BASH,
  cleanupInstallBoxes,
  COMMON,
  CONFIG,
  exec,
  harness,
  type InstallBox,
  makeInstallBox,
  type Out,
  readOr,
  REPO,
  sandboxBlocked,
} from './install-fixtures'
import { REAL_FLOCK, REAL_GIT } from './update-fixtures'

setDefaultTimeout(60_000)
afterAll(cleanupInstallBoxes)

const INSTALL = join(REPO, 'install.sh')

/** [name, file] for every step in the real install.sh, in order. */
async function realSteps(): Promise<[string, string][]> {
  const text = await readFile(INSTALL, 'utf8')
  return [...text.matchAll(/^ {2}"([a-z]+):([0-9]{2}-[a-z0-9-]+\.sh):/gm)].map((m) => [m[1] as string, m[2] as string])
}

interface Fake {
  root: string
  stepsLog: string
  /** git inside the checkout, in the environment built by fakeCheckout. */
  git: (...args: string[]) => Promise<string>
}

/** A checkout in the sandbox: real libraries, stub steps, a git history with a version.json. */
async function fakeCheckout(
  b: InstallBox,
  bodies: Record<string, string> = {},
  opts: { version?: string } = {},
): Promise<Fake> {
  const root = join(b.root, 'checkout')
  await mkdir(join(root, 'scripts', 'lib'), { recursive: true })
  await copyFile(COMMON, join(root, 'scripts', 'lib', 'common.sh'))
  await copyFile(CONFIG, join(root, 'scripts', 'lib', 'config.sh'))
  await mkdir(join(root, 'backend'), { recursive: true })
  await copyFile(join(b.backend, 'package.json'), join(root, 'backend', 'package.json'))
  const stepsLog = join(b.fake, 'steps.log')
  for (const [name, file] of await realSteps()) {
    const body = bodies[name] ?? ''
    await writeFile(
      join(root, 'scripts', file),
      [
        '#!/usr/bin/env bash',
        'set -Eeuo pipefail',
        '_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"',
        '. "$_dir/lib/common.sh"',
        '. "$_dir/lib/config.sh"',
        `printf '%s pid=%s step_status=%s\\n' '${name}' "$$" "$(jq -r '.step // "-"' "\${AGENTOO_UPDATE_STATUS:-/dev/null}" 2>/dev/null || echo -)" >>'${stepsLog}'`,
        body,
        '',
      ].join('\n'),
    )
    await chmod(join(root, 'scripts', file), 0o755)
  }
  await writeFile(join(root, 'version.json'), opts.version ?? '{"major":1,"minor":5,"build":190}\n')
  // Built from scratch rather than inherited: when this suite runs from a git
  // hook (pre-push), GIT_DIR and friends name the repository being pushed and
  // override cwd and -C, so git would answer about that repository instead.
  const git = async (...args: string[]) => {
    const p = Bun.spawn([REAL_GIT, ...args], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: b.root,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.com',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.com',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text())
    return (await new Response(p.stdout).text()).trim()
  }
  await git('init', '-q', '-b', 'main')
  await git('add', '-A')
  await git('commit', '-q', '-m', 'release')
  return { root, stepsLog, git }
}

const install = (b: InstallBox, f: Fake, args: string[] = [], env: Record<string, string> = {}, o: { timeoutMs?: number } = {}) =>
  exec(
    b,
    [BASH, INSTALL, ...args],
    { AGENTOO_REPO_ROOT: f.root, ...env },
    { omitEnv: ['REPO_ROOT', 'AGENTOO_INSTALL_PID'], ...o },
  )

const modeOf = (st: { mode: number }) => (st.mode & 0o777).toString(8)

const stepsRun = async (f: Fake) =>
  (await readOr(f.stepsLog)).split('\n').filter(Boolean).map((l) => l.split(' ')[0] as string)

const installedJson = async (b: InstallBox) => JSON.parse(await readFile(join(b.updateState, 'installed.json'), 'utf8'))
const noInstalledJson = async (b: InstallBox) => expect(await readOr(join(b.updateState, 'installed.json'), 'none')).toBe('none')

const drainVerbs = (r: Out) =>
  r.calls
    .filter(([, n, a]) => n === 'bun' && a.startsWith('node:drain run node:drain'))
    .map(([, , a]) => a.replace('node:drain run node:drain ', '').replace(/ cwd=.*/, ''))

// =================================================================== lock ====

describe('the install lock', () => {
  test('a second install waits for the first, then runs', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    const holder = Bun.spawn([REAL_FLOCK, b.lock, 'sleep', '3'], { stdout: 'ignore', stderr: 'ignore' })
    await Bun.sleep(300)
    const t0 = Date.now()
    const r = await install(b, f, ['--yes'])
    holder.kill()
    expect(r.code).toBe(0)
    expect(Date.now() - t0).toBeGreaterThan(2000)
    expect(r.stderr).toMatch(/Another agentoo install or update is running/)
    expect((await stepsRun(f)).length).toBeGreaterThan(5)
  })

  test('gives up, naming the knob, when the lock is not released in time', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    const holder = Bun.spawn([REAL_FLOCK, b.lock, 'sleep', '20'], { stdout: 'ignore', stderr: 'ignore' })
    await Bun.sleep(300)
    const r = await install(b, f, ['--yes'], { INSTALL_LOCK_TIMEOUT: '1' })
    holder.kill()
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('Still locked after 1s')
    expect(r.stderr).toContain('INSTALL_LOCK_TIMEOUT')
    expect(await stepsRun(f)).toEqual([])
  })

  test('the updater already holds it: AGENTOO_UPDATE_RUN=1 must not take it again', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    const holder = Bun.spawn([REAL_FLOCK, b.lock, 'sleep', '20'], { stdout: 'ignore', stderr: 'ignore' })
    await Bun.sleep(300)
    const t0 = Date.now()
    const r = await install(b, f, ['--yes'], { AGENTOO_UPDATE_RUN: '1', INSTALL_LOCK_TIMEOUT: '1' })
    holder.kill()
    expect(r.code).toBe(0)
    expect(Date.now() - t0).toBeLessThan(10_000)
    expect(r.stderr).not.toContain('Another agentoo install')
    expect((await stepsRun(f)).length).toBeGreaterThan(5)
  })

  test('a dry run neither needs nor waits for the lock', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    const holder = Bun.spawn([REAL_FLOCK, b.lock, 'sleep', '20'], { stdout: 'ignore', stderr: 'ignore' })
    await Bun.sleep(300)
    const r = await install(b, f, ['--dry-run', '--only', 'update'], { INSTALL_LOCK_TIMEOUT: '1' })
    holder.kill()
    expect(r.code).toBe(0)
    expect(await stepsRun(f)).toEqual(['update'])
  })

  test('DRY_RUN=1 in the environment is a dry run, the same as --dry-run', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b, { update: 'echo "step saw DRY_RUN=${DRY_RUN:-unset}"' })
    const holder = Bun.spawn([REAL_FLOCK, b.lock, 'sleep', '20'], { stdout: 'ignore', stderr: 'ignore' })
    await Bun.sleep(300)
    const r = await install(b, f, ['--only', 'update'], { DRY_RUN: '1', INSTALL_LOCK_TIMEOUT: '1' })
    holder.kill()
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('step saw DRY_RUN=1')
    expect(r.stderr).toContain('DRY RUN')
  })

  test.each(['yes', 'true', 'on', '2', 'TRUE'])('DRY_RUN=%s is refused before anything runs (only 1, 0 or empty mean anything)', async (value) => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    const r = await install(b, f, ['--yes'], { DRY_RUN: value })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(`DRY_RUN must be 1 (a dry run), 0 or empty (a real run); got '${value}'`)
    expect(await stepsRun(f)).toEqual([])
    expect(await readOr(b.lock, 'none')).toBe('none') // it did not even take the lock
    expect(await readOr(join(b.updateState, 'installed.json'), 'none')).toBe('none')
  })

  test.each(['', '0'])('DRY_RUN=%j in the environment is a real run', async (value) => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b, {}, {})
    const r = await install(b, f, ['--yes', '--only', 'update'], { DRY_RUN: value })
    expect(r.code).toBe(0)
    expect(await stepsRun(f)).toEqual(['update'])
    expect(r.stderr).not.toContain('DRY RUN')
  })

  test('is released when the run ends, even if a step left a process running', async () => {
    const b = await makeInstallBox()
    // detached from stdout/stderr, so only the lock descriptor could tie it to install.sh
    const f = await fakeCheckout(b, { update: '(sleep 8 >/dev/null 2>&1 </dev/null &)' })
    const r = await install(b, f, ['--yes', '--only', 'update'])
    expect(r.code).toBe(0)
    // the straggler is still alive; the lock must not be
    const probe = Bun.spawn([REAL_FLOCK, '-n', b.lock, 'true'], { stdout: 'ignore', stderr: 'ignore' })
    expect(await probe.exited).toBe(0)
  })

  test('the lock lives where the contract says by default: a directory of its own, not the world-writable /run/lock', async () => {
    const text = await readFile(join(REPO, 'scripts', 'lib', 'config.sh'), 'utf8')
    expect(text).toContain('INSTALL_LOCK_FILE="${INSTALL_LOCK_FILE:-/run/${APP_NAME}/install.lock}"')
    expect(text).not.toContain('/run/lock/${APP_NAME}')
  })

  test('it creates the lock directory (0755) and the file (0600) when they are missing', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    const dir = join(b.root, 'run-agentoo')
    const lock = join(dir, 'install.lock')
    const r = await install(b, f, ['--yes', '--only', 'update'], { INSTALL_LOCK_FILE: lock })
    expect(r.code).toBe(0)
    expect(modeOf(await stat(dir))).toBe('755')
    expect(modeOf(await stat(lock))).toBe('600')
  })

  test('a lock that is held at the new path is waited for, like at the old one', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    const dir = join(b.root, 'run-agentoo')
    await mkdir(dir, { mode: 0o755 })
    const lock = join(dir, 'install.lock')
    const holder = Bun.spawn([REAL_FLOCK, lock, 'sleep', '20'], { stdout: 'ignore', stderr: 'ignore' })
    await Bun.sleep(300)
    const r = await install(b, f, ['--yes', '--only', 'update'], { INSTALL_LOCK_FILE: lock, INSTALL_LOCK_TIMEOUT: '1' })
    holder.kill()
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('Still locked after 1s')
  })

  // root can open anything, so there is nothing to refuse
  test.skipIf(process.getuid?.() === 0)('a lock file it cannot open is reported, not silently skipped', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    const dir = join(b.root, 'locked-away')
    await mkdir(dir, { mode: 0o755 })
    const lock = join(dir, 'install.lock')
    await writeFile(lock, '')
    await chmod(lock, 0o000)
    const r = await install(b, f, ['--yes', '--only', 'update'], { INSTALL_LOCK_FILE: lock })
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('Cannot open')
    expect(r.stderr).toContain('not serialising')
    expect(r.stderr).toContain('as root')
  })

  test('dir_private_to_uid is true only for a directory that its owner alone can write', async () => {
    const b = await makeInstallBox()
    const me = process.getuid?.() ?? 0
    const body = [
      `d="${b.root}/d"`,
      'for mode in 0755 0700 0775 0757 0777; do',
      '  rm -rf "$d"; mkdir -m 0755 "$d"; chmod "$mode" "$d"',
      `  if dir_private_to_uid "$d" ${me}; then echo "$mode own=yes"; else echo "$mode own=no"; fi`,
      `  if dir_private_to_uid "$d" ${me + 1}; then echo "$mode other=yes"; else echo "$mode other=no"; fi`,
      'done',
      'rm -rf "$d"',
      `if dir_private_to_uid "$d" ${me}; then echo "missing=yes"; else echo "missing=no"; fi`,
    ].join('\n')
    const r = await harness(b, body)
    expect(r.code).toBe(0)
    const lines = r.stdout.split('\n').filter(Boolean)
    expect(lines).toEqual([
      '0755 own=yes', '0755 other=no',
      '0700 own=yes', '0700 other=no',
      '0775 own=no', '0775 other=no',
      '0757 own=no', '0757 other=no',
      '0777 own=no', '0777 other=no',
      'missing=no',
    ])
  })
})

// ================================================================ the drain ====

describe('install.sh releases a drain its run began, on any exit', () => {
  const beginAndDie = [
    'node_drain_begin',
    `echo "owner_seen=$(node_drain_owner)" >>"$FAKE_DIR/owner.log"`,
    'exit 7',
  ].join('\n')

  test('a step that dies after the node was drained: install.sh ends the drain, by the owner install-<its own pid>', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b, { backend: beginAndDie })
    const r = await install(b, f, ['--yes', '--skip', 'upgrade'])
    expect(r.code).toBe(7)
    const verbs = drainVerbs(r)
    expect(verbs).toHaveLength(2)
    const begin = /^begin --owner (install-\d+) --reason install$/.exec(verbs[0] ?? '')
    expect(begin).not.toBeNull()
    expect(verbs[1]).toBe(`end --owner ${begin?.[1]}`)
    // The owner is install.sh's pid, not the step's: the step is a process of its own that is gone by now.
    const stepPid = /backend pid=(\d+)/.exec(await readOr(f.stepsLog))?.[1]
    expect(begin?.[1]).not.toBe(`install-${stepPid}`)
    expect(await readOr(join(b.stateDir, 'node-drain.owner'), 'none')).toBe('none')
    expect(r.stderr).toContain('Step \'backend\'')
  })

  test('a step that releases its own drain leaves the exit trap nothing to do', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b, { backend: 'node_drain_begin\nnode_drain_end' })
    const r = await install(b, f, ['--yes', '--skip', 'upgrade'])
    expect(r.code).toBe(0)
    expect(drainVerbs(r).map((v) => v.split(' ')[0])).toEqual(['begin', 'end'])
  })

  test('a run that never drained does not start bun on exit', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    const r = await install(b, f, ['--yes', '--skip', 'upgrade'])
    expect(r.code).toBe(0)
    expect(r.calls.filter(([, n]) => n === 'bun')).toEqual([])
  })

  test('the updater\'s drain is its own: install.sh uses the owner it was given and never ends it', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b, { backend: beginAndDie })
    const owner = 'update-20261207T101500Z-a1b2c3'
    const r = await install(b, f, ['--yes', '--skip', 'upgrade'], {
      AGENTOO_UPDATE_RUN: '1',
      AGENTOO_DRAIN_OWNER: owner,
    })
    expect(r.code).toBe(7)
    expect(drainVerbs(r)).toEqual([`begin --owner ${owner} --reason update`])
  })

  test('also when install.sh is terminated (SIGTERM): the drain is released and the run does not look successful', async () => {
    const b = await makeInstallBox()
    // the step drains, then terminates its parent, which is install.sh
    const f = await fakeCheckout(b, { backend: 'node_drain_begin\nkill -TERM "$PPID"\nsleep 5' })
    const r = await install(b, f, ['--yes', '--skip', 'upgrade'])
    expect(r.code).toBe(143)
    const verbs = drainVerbs(r)
    expect(verbs.map((v) => v.split(' ')[0])).toEqual(['begin', 'end'])
    expect(verbs[1]?.replace('end', 'begin')).toBe(verbs[0]?.replace(' --reason install', ''))
    await noInstalledJson(b)
  })

  test('a failing step keeps its own exit status through the trap', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b, { backend: 'node_drain_begin\nexit 42' })
    const r = await install(b, f, ['--yes', '--skip', 'upgrade'])
    expect(r.code).toBe(42)
  })
})

// ======================================================= per-step status ====

describe('reporting to the updater', () => {
  test('under AGENTOO_UPDATE_STATUS each step is announced before it runs', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    await writeFile(b.status, JSON.stringify({ schema: 1, step: null, phase: 'installing', heartbeatAt: 'x' }))
    const r = await install(b, f, ['--yes', '--skip', 'upgrade'], {
      AGENTOO_UPDATE_RUN: '1',
      AGENTOO_UPDATE_STATUS: b.status,
    })
    expect(r.code).toBe(0)
    const lines = (await readOr(f.stepsLog)).split('\n').filter(Boolean)
    for (const l of lines) {
      const [name, , stepStatus] = l.split(' ')
      expect(stepStatus).toBe(`step_status=${name}`)
    }
    expect(lines.length).toBeGreaterThan(10)
    expect(r.stderr).toContain('started by the one-click updater')
  })

  test('a manual run leaves a status file alone', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    const initial = JSON.stringify({ schema: 1, step: 'keep', heartbeatAt: 'x' })
    await writeFile(b.status, initial)
    await install(b, f, ['--yes', '--skip', 'upgrade'])
    expect(await readFile(b.status, 'utf8')).toBe(initial)
  })
})

// ============================================================= installed.json ====

describe('recording an install', () => {
  test('a full successful run records the commit and version, by "install"', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    const r = await install(b, f, ['--yes', '--skip', 'upgrade'])
    expect(r.code).toBe(0)
    const sha = await f.git('rev-parse', 'HEAD')
    const j = await installedJson(b)
    expect(j).toEqual({ schema: 1, sha, version: '1.5.190', installedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/), by: 'install' })
    expect(((await Bun.file(join(b.updateState, 'installed.json')).stat()).mode & 0o777).toString(8)).toBe('644')
    expect((await readdir(b.updateState)).filter((n) => n.startsWith('.'))).toEqual([]) // no temp file left
    expect(await sandboxBlocked(b)).toBe('')
  })

  test.each([
    ['--only', ['--only', 'update']],
    ['--from', ['--from', 'frontend']],
    ['--skip of a step other than upgrade', ['--skip', 'upgrade,ufw']],
    ['--resume', ['--resume']],
  ] as [string, string[]][])('a partial run (%s) does not claim the commit was installed', async (_l, args) => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    const r = await install(b, f, ['--yes', ...args])
    expect(r.code).toBe(0)
    await noInstalledJson(b)
  })

  test('--skip upgrade and --no-upgrade are still complete runs', async () => {
    for (const args of [['--skip', 'upgrade'], ['--no-upgrade']]) {
      const b = await makeInstallBox()
      const f = await fakeCheckout(b)
      expect((await install(b, f, ['--yes', ...args])).code).toBe(0)
      expect((await installedJson(b)).by).toBe('install')
    }
  })

  test('not on a dry run, not on a failed run, and not under the updater (which writes its own)', async () => {
    let b = await makeInstallBox()
    let f = await fakeCheckout(b)
    await install(b, f, ['--dry-run', '--only', 'update'])
    await noInstalledJson(b)

    b = await makeInstallBox()
    f = await fakeCheckout(b, { frontend: 'exit 3' })
    expect((await install(b, f, ['--yes', '--skip', 'upgrade'])).code).toBe(3)
    await noInstalledJson(b)

    b = await makeInstallBox()
    f = await fakeCheckout(b)
    expect((await install(b, f, ['--yes', '--skip', 'upgrade'], { AGENTOO_UPDATE_RUN: '1' })).code).toBe(0)
    await noInstalledJson(b)
  })

  test('a checkout with local changes is not recorded as installed', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    await writeFile(join(f.root, 'version.json'), '{"major":9,"minor":9,"build":9}\n')
    const r = await install(b, f, ['--yes', '--skip', 'upgrade'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('local changes')
    await noInstalledJson(b)
  })

  test('a malformed version.json is a warning, not a failed install', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b, {}, { version: '{"major":1,"minor":"five","build":190}\n' })
    const r = await install(b, f, ['--yes', '--skip', 'upgrade'])
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/WARN\s+version\.json at [0-9a-f]{40} is missing or malformed/)
    await noInstalledJson(b)
  })

  test('not a git checkout: a warning, not a failed install', async () => {
    const b = await makeInstallBox()
    const f = await fakeCheckout(b)
    await Bun.$`rm -rf ${join(f.root, '.git')}`.quiet()
    const r = await install(b, f, ['--yes', '--skip', 'upgrade'])
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/WARN\s+.* is not a git checkout/)
    await noInstalledJson(b)
  })
})

