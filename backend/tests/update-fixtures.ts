// A sandbox for scripts/update/agentoo-update: a local bare repository standing
// in for the remote, a checkout cloned from it, and every path the updater
// reads or writes pointed into a temp directory. Nothing here touches the
// machine it runs on.
//
//   PATH = <bin>:<tools> and nothing else. <bin> holds stand-ins for runuser,
//   systemctl, curl, bun and git (see fixtures/update/fakes) that record what
//   they were asked and, for git, hand everything but a faked failure to the
//   real git. <tools> holds symlinks to the ordinary userland the scripts use,
//   so anything not on that list fails with "command not found" instead of
//   reaching a real binary.
//
//   The "release" committed to the remote is fixtures/update/repo: a fake
//   install.sh (it reports through the real common.sh's update_status, and
//   ends the way $FAKE_DIR/install-mode says), a backend/package.json that
//   declares the node:drain command, and a version.json this file bumps.

import { existsSync } from 'node:fs'
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'

export const REPO = join(import.meta.dir, '..', '..')
export const UPDATER = join(REPO, 'scripts', 'update', 'agentoo-update')
export const COMMON = join(REPO, 'scripts', 'lib', 'common.sh')
const FIX = join(import.meta.dir, 'fixtures', 'update')
const FAKES = join(FIX, 'fakes')
const RELEASE = join(FIX, 'repo')
export const REAL_GIT = Bun.which('git') ?? '/usr/bin/git'
export const REAL_FLOCK = Bun.which('flock') ?? '/usr/bin/flock'
export const BASH = Bun.which('bash') ?? '/usr/bin/bash'

export const DB_SECRET = 'SECRET_DB_PASSWORD_123'
export const REDIS_SECRET = 'SECRET_REDIS_PASSWORD_456'

const REAL_TOOLS = [
  'bash', 'env', 'cat', 'sed', 'awk', 'grep', 'jq', 'mktemp', 'install', 'ln', 'rm', 'mkdir',
  'chmod', 'chgrp', 'date', 'head', 'tail', 'tr', 'sort', 'cut', 'dirname', 'basename', 'id',
  'stat', 'cp', 'mv', 'readlink', 'touch', 'wc', 'sleep', 'find', 'flock', 'timeout', 'base64',
  'od', 'ls', 'xargs', 'cmp', 'getent', 'kill', 'tee', 'uname', 'hostname', 'true', 'false',
  'test', '[', 'tty', 'sync', 'seq', 'printf', 'expr',
]

const BOX_DIRS: string[] = []

export async function cleanupBoxes(): Promise<void> {
  for (const d of BOX_DIRS) await rm(d, { recursive: true, force: true })
}

/** The account the updater is told to run git as: this one, or `nobody` when the
 * tests themselves run as root (the updater refuses to treat root as the app user). */
export const APP_USER = process.getuid?.() === 0 ? 'nobody' : userInfo().username
/** The uid the updater is told to trust for its configuration: root in production. */
export const TRUSTED_UID = process.getuid?.() ?? 0

export interface Box {
  root: string
  bin: string
  tools: string
  fake: string
  state: string
  logs: string
  confDir: string
  conf: string
  envFile: string
  remote: string
  seed: string
  checkout: string
  units: string
  home: string
  lock: string
  trigger: string
  /** sha of each release, by build number */
  sha: Record<number, string>
}

/** The sha of release 1.0.<build>; throws if there was no such release. */
export function shaOf(box: Box, build: number): string {
  const sha = box.sha[build]
  if (!sha) throw new Error(`no release ${build} in this box`)
  return sha
}

export async function git(box: Box, cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn([REAL_GIT, ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: box.home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) throw new Error(`git ${args.join(' ')} (in ${cwd}) failed: ${err}`)
  return out.trim()
}

/** Commit a release (version 1.0.<build>) to the remote, via the seed clone. */
export async function release(
  box: Box,
  build: number,
  extra: Record<string, string> = {},
): Promise<string> {
  if (!existsSync(join(box.seed, '.git'))) {
    await git(box, box.root, 'init', '--bare', '-b', 'main', box.remote)
    await git(box, box.root, 'init', '-b', 'main', box.seed)
    await git(box, box.seed, 'remote', 'add', 'origin', box.remote)
    await mkdir(join(box.seed, 'backend'), { recursive: true })
    await copyFile(join(RELEASE, 'install.sh'), join(box.seed, 'install.sh'))
    await chmod(join(box.seed, 'install.sh'), 0o755)
    await copyFile(join(RELEASE, 'README.md'), join(box.seed, 'README.md'))
    await copyFile(join(RELEASE, 'backend', 'package.json'), join(box.seed, 'backend', 'package.json'))
  }
  await writeFile(
    join(box.seed, 'version.json'),
    `${JSON.stringify({ major: 1, minor: 0, build }, null, 2)}\n`,
  )
  for (const [name, text] of Object.entries(extra)) await writeFile(join(box.seed, name), text)
  await git(box, box.seed, 'add', '-A')
  await git(box, box.seed, 'commit', '-q', '-m', `release 1.0.${build}`)
  await git(box, box.seed, 'push', '-q', 'origin', 'main')
  const sha = await git(box, box.seed, 'rev-parse', 'HEAD')
  box.sha[build] = sha
  return sha
}

/** Make the install checkout a clone of the remote's current tip. */
export async function cloneCheckout(box: Box): Promise<void> {
  await git(box, box.root, 'clone', '-q', box.remote, box.checkout)
  await writeFile(
    join(box.checkout, '.env'),
    [
      `DATABASE_URL=postgres://app:${DB_SECRET}@127.0.0.1:5432/app`,
      `REDIS_URL=redis://:${REDIS_SECRET}@127.0.0.1:6379/0`,
      'BACKEND_HOST=127.0.0.1',
      'BACKEND_PORT=8000',
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
}

export async function writeConf(box: Box, over: Record<string, string> = {}): Promise<void> {
  const v = {
    REPO_URL: box.remote,
    BRANCH: 'main',
    CHECKOUT: box.checkout,
    APP_USER,
    ...over,
  }
  const text = `# test config\n${Object.entries(v).map(([k, x]) => `${k}=${x}`).join('\n')}\n`
  await writeFile(box.conf, text)
  await chmod(box.conf, 0o644)
}

export async function writeInstalled(box: Box, sha: string, version = '1.0.1'): Promise<void> {
  await writeFile(
    join(box.state, 'installed.json'),
    JSON.stringify({ schema: 1, sha, version, installedAt: '2026-01-01T00:00:00Z', by: 'install' }),
  )
}

export async function setMode(box: Box, mode: string): Promise<void> {
  await writeFile(join(box.fake, 'install-mode'), mode)
}

export async function setHealth(box: Box, version: string): Promise<void> {
  await writeFile(join(box.fake, 'health.json'), JSON.stringify({ status: 'ok', version }))
}

/** A box with release 1 on the remote and the checkout cloned at it, conf written. */
export async function readyBox(): Promise<Box> {
  const root = await mkdtemp(join(tmpdir(), 'agentoo-update-test-'))
  BOX_DIRS.push(root)
  const box: Box = {
    root,
    bin: join(root, 'bin'),
    tools: join(root, 'tools'),
    fake: join(root, 'fakestate'),
    state: join(root, 'state'),
    logs: join(root, 'logs'),
    confDir: join(root, 'etc'),
    conf: join(root, 'etc', 'update.conf'),
    envFile: join(root, 'etc', 'update.env'),
    remote: join(root, 'remote.git'),
    seed: join(root, 'seed'),
    checkout: join(root, 'checkout'),
    units: join(root, 'units'),
    home: join(root, 'home'),
    lock: join(root, 'install.lock'),
    trigger: join(root, 'state', 'trigger'),
    sha: {},
  }
  for (const d of [box.bin, box.tools, box.fake, box.state, box.logs, box.confDir, box.units, box.home]) {
    await mkdir(d, { recursive: true })
  }
  await chmod(box.confDir, 0o755)
  for (const f of await readdir(FAKES)) {
    await copyFile(join(FAKES, f), join(box.bin, f))
    await chmod(join(box.bin, f), 0o755)
  }
  for (const t of REAL_TOOLS) {
    const p = Bun.which(t)
    if (!p) throw new Error(`test prerequisite missing on this host: ${t}`)
    await symlink(p, join(box.tools, t))
  }
  await writeFile(join(box.units, 'agentoo-worker.service'), '[Service]\n')
  // The updater runs one git call as root under `env -i`: the fake git finds its
  // harness again from these (fakes/_lib.sh).
  await writeFile(join(box.fake, 'real-git'), REAL_GIT)
  await writeFile(join(box.fake, 'status-path'), join(box.state, 'status.json'))
  await release(box, 1)
  await cloneCheckout(box)
  await writeConf(box)
  await setMode(box, 'ok')
  return box
}

export interface Call {
  phase: string
  name: string
  args: string
}

export interface Run {
  code: number | null
  stdout: string
  stderr: string
  calls: Call[]
  /** Calls to the fake bun's node:drain, as `begin ...` / `end ...` */
  drain: string[]
}

export function updaterEnv(box: Box, extra: Record<string, string> = {}): Record<string, string> {
  const path = `${box.bin}:${box.tools}`
  return {
    PATH: path,
    HOME: box.home,
    LANG: 'C',
    TERM: 'dumb',
    NO_COLOR: '1',
    UPDATE_CONF_FILE: box.conf,
    UPDATE_ENV_FILE: box.envFile,
    UPDATE_STATE_DIR: box.state,
    UPDATE_LOG_DIR: box.logs,
    INSTALL_LOCK_FILE: box.lock,
    SYSTEMD_UNIT_DIR: box.units,
    AGENTOO_UPDATE_TRUSTED_UID: String(TRUSTED_UID),
    AGENTOO_UPDATE_APP_HOME: box.home,
    AGENTOO_UPDATE_APP_PATH: path,
    AGENTOO_UPDATE_VERIFY_TIMEOUT: '2',
    AGENTOO_UPDATE_HEARTBEAT_SEC: '30',
    FAKE_DIR: box.fake,
    FAKE_STATUS: join(box.state, 'status.json'),
    FAKE_REAL_GIT: REAL_GIT,
    FAKE_REAL_INSTALL: Bun.which('install') ?? '/usr/bin/install',
    COMMON_SH: COMMON,
    // the fake installer sources the real common.sh, which makes these
    LOG_DIR: join(box.root, 'installer-log'),
    STATE_DIR: join(box.root, 'installer-state'),
    ...extra,
  }
}

export async function readCalls(box: Box): Promise<Call[]> {
  const text = await readOr(join(box.fake, 'calls.log'))
  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [phase = '', name = '', ...rest] = l.split('\t')
      return { phase, name, args: rest.join('\t') }
    })
}

export async function readOr(p: string, fallback = ''): Promise<string> {
  try {
    return await readFile(p, 'utf8')
  } catch {
    return fallback
  }
}

export async function readJson<T = Record<string, unknown>>(p: string): Promise<T> {
  return JSON.parse(await readFile(p, 'utf8')) as T
}

export async function runUpdater(
  box: Box,
  args: string[],
  extra: Record<string, string> = {},
  opts: { timeoutMs?: number } = {},
): Promise<Run> {
  // Through a shell that records its pid and then execs the updater, so a test
  // can signal the updater itself (the pid is the same after exec).
  const proc = Bun.spawn(
    [BASH, '-c', 'echo $$ >"$FAKE_DIR/updater.pid"; exec "$@"', 'updater', UPDATER, ...args],
    { env: updaterEnv(box, extra), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
  )
  const timer = setTimeout(() => proc.kill('SIGKILL'), opts.timeoutMs ?? 45_000)
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)
  const calls = await readCalls(box)
  const drain = calls
    .filter((c) => c.name === 'bun' && c.args.startsWith('node:drain run node:drain'))
    .map((c) => c.args.replace('node:drain run node:drain ', '').replace(/ cwd=.*/, ''))
  return { code, stdout, stderr, calls, drain }
}
