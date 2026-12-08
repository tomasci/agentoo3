// A sandbox for driving the installer's own shell (scripts/lib/common.sh and
// the step scripts) without touching the machine: every path is a temp dir,
// PATH is <fakes>:<tools> and nothing else, and the fake sudo refuses any
// argument aimed at a real system directory and records that it did. Shares
// its fakes with update-fixtures.ts (fixtures/update/fakes).
//
// Tests run a small harness script that sources the real common.sh and
// config.sh and calls the function under test, so `set -Eeuo pipefail` and the
// ERR trap are the installer's own.

import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { DB_SECRET, REDIS_SECRET } from './update-fixtures'

export const REPO = join(import.meta.dir, '..', '..')
export const COMMON = join(REPO, 'scripts', 'lib', 'common.sh')
export const CONFIG = join(REPO, 'scripts', 'lib', 'config.sh')
export const BASH = Bun.which('bash') ?? '/usr/bin/bash'
const FAKES = join(import.meta.dir, 'fixtures', 'update', 'fakes')

export const TOOLS = [
  'bash', 'env', 'cat', 'sed', 'awk', 'grep', 'jq', 'mktemp', 'install', 'ln', 'rm', 'mkdir',
  'chmod', 'chgrp', 'chown', 'date', 'head', 'tail', 'tr', 'sort', 'cut', 'dirname', 'basename',
  'id', 'stat', 'cp', 'mv', 'readlink', 'touch', 'wc', 'sleep', 'find', 'flock', 'timeout',
  'base64', 'od', 'ls', 'xargs', 'cmp', 'getent', 'kill', 'tee', 'uname', 'hostname', 'true',
  'false', 'test', '[', 'tty', 'sync', 'seq', 'printf', 'expr', 'git', 'diff', 'df',
]

const DIRS: string[] = []
export async function cleanupInstallBoxes(): Promise<void> {
  for (const d of DIRS) await rm(d, { recursive: true, force: true })
}

export const APP_USER = process.getuid?.() === 0 ? 'nobody' : userInfo().username

export interface InstallBox {
  root: string
  bin: string
  tools: string
  fake: string
  repoRoot: string
  backend: string
  logDir: string
  stateDir: string
  settings: string
  envFile: string
  units: string
  probe: string
  updateState: string
  lock: string
  status: string
}

export async function makeInstallBox(
  opts: { worker?: boolean; cli?: boolean; extraTools?: string[] } = {},
): Promise<InstallBox> {
  const root = await mkdtemp(join(tmpdir(), 'agentoo-install-test-'))
  DIRS.push(root)
  const b: InstallBox = {
    root,
    bin: join(root, 'bin'),
    tools: join(root, 'tools'),
    fake: join(root, 'fakestate'),
    repoRoot: join(root, 'repo'),
    backend: join(root, 'repo', 'backend'),
    logDir: join(root, 'logs'),
    stateDir: join(root, 'state'),
    settings: join(root, 'state', 'settings.env'),
    envFile: join(root, 'repo', '.env'),
    units: join(root, 'units'),
    probe: join(root, 'systemd-probe'),
    updateState: join(root, 'update-state'),
    lock: join(root, 'install.lock'),
    status: join(root, 'update-state', 'status.json'),
  }
  for (const d of [b.bin, b.tools, b.fake, b.repoRoot, b.backend, b.logDir, b.stateDir, b.units, b.probe, b.updateState]) {
    await mkdir(d, { recursive: true })
  }
  for (const f of await readdir(FAKES)) {
    await copyFile(join(FAKES, f), join(b.bin, f))
    await chmod(join(b.bin, f), 0o755)
  }
  for (const t of [...TOOLS, ...(opts.extraTools ?? [])]) {
    const p = Bun.which(t)
    if (!p) throw new Error(`test prerequisite missing on this host: ${t}`)
    await symlink(p, join(b.tools, t))
  }
  await writeFile(
    b.envFile,
    `DATABASE_URL=postgres://app:${DB_SECRET}@127.0.0.1:5432/app\nREDIS_URL=redis://:${REDIS_SECRET}@127.0.0.1:6379/0\n`,
    { mode: 0o600 },
  )
  const scripts = opts.cli === false ? {} : { 'node:drain': 'bun src/cli/node-drain.ts' }
  await writeFile(join(b.backend, 'package.json'), JSON.stringify({ name: 'b', scripts }))
  if (opts.worker !== false) await writeFile(join(b.units, 'agentoo-worker.service'), '[Service]\n')
  return b
}

export function installEnv(b: InstallBox, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: `${b.bin}:${b.tools}`,
    HOME: b.root,
    LANG: 'C',
    TERM: 'dumb',
    NO_COLOR: '1',
    REPO_ROOT: b.repoRoot,
    LOG_DIR: b.logDir,
    STATE_DIR: b.stateDir,
    ENV_FILE: b.envFile,
    BACKEND_DIR: b.backend,
    APP_USER,
    SYSTEMD_PROBE_DIR: b.probe,
    SYSTEMD_UNIT_DIR: b.units,
    UPDATE_STATE_DIR: b.updateState,
    INSTALL_LOCK_FILE: b.lock,
    FAKE_DIR: b.fake,
    FAKE_STATUS: b.status,
    FAKE_REAL_GIT: Bun.which('git') ?? '/usr/bin/git',
    FAKE_REAL_INSTALL: Bun.which('install') ?? '/usr/bin/install',
    AGENTOO_INSTALL_PID: '4242',
    ...extra,
  }
}

export interface Out {
  code: number | null
  stdout: string
  stderr: string
  /** calls.log lines as [phase, name, args] */
  calls: [string, string, string][]
  /** names of the calls, in order, for sequence assertions */
  names: string[]
}

export async function readOr(p: string, fallback = ''): Promise<string> {
  try {
    return await readFile(p, 'utf8')
  } catch {
    return fallback
  }
}

export async function callsOf(b: InstallBox): Promise<[string, string, string][]> {
  return (await readOr(join(b.fake, 'calls.log')))
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [phase = '', name = '', ...rest] = l.split('\t')
      return [phase, name, rest.join('\t')] as [string, string, string]
    })
}

export async function exec(
  b: InstallBox,
  argv: string[],
  extra: Record<string, string> = {},
  opts: { timeoutMs?: number; cwd?: string; omitEnv?: string[] } = {},
): Promise<Out> {
  const env = installEnv(b, extra)
  for (const k of opts.omitEnv ?? []) delete env[k]
  const proc = Bun.spawn(argv, {
    cwd: opts.cwd ?? b.root,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const timer = setTimeout(() => proc.kill('SIGKILL'), opts.timeoutMs ?? 40_000)
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)
  const calls = await callsOf(b)
  return { code, stdout, stderr, calls, names: calls.map((c) => c[1]) }
}

/** Source the installer's libraries, then run `body`. */
export async function harness(
  b: InstallBox,
  body: string,
  extra: Record<string, string> = {},
  opts: { timeoutMs?: number } = {},
): Promise<Out> {
  const script = join(b.root, `harness-${Math.random().toString(36).slice(2)}.sh`)
  await writeFile(script, `#!/usr/bin/env bash\n. '${COMMON}'\n. '${CONFIG}'\n${body}\n`)
  await chmod(script, 0o755)
  return exec(b, [BASH, script], extra, opts)
}

export async function sandboxBlocked(b: InstallBox): Promise<string> {
  return readOr(join(b.fake, 'BLOCKED'))
}
