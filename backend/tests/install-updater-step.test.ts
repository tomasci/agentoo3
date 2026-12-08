// scripts/75-setup-updater.sh, run for real in a sandbox: the directories and
// their owners and modes, update.conf (when it is written and when it is not),
// the token file, the updater binary, the five systemd units, and what it asks
// systemctl to do — which must never include stopping or restarting the
// updater, because the updater may be the process running this step.
//
// The fake install(1) records every argument list (and drops -o/-g, which an
// unprivileged test cannot honour), so owners and modes are asserted exactly.

import { chmod, copyFile, mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  APP_USER,
  BASH,
  cleanupInstallBoxes,
  COMMON,
  CONFIG,
  exec,
  type InstallBox,
  makeInstallBox,
  type Out,
  readOr,
  REPO,
  sandboxBlocked,
} from './install-fixtures'
import { REAL_GIT } from './update-fixtures'

setDefaultTimeout(60_000)
afterAll(cleanupInstallBoxes)

const UPDATER_SRC = join(REPO, 'scripts', 'update', 'agentoo-update')

interface StepBox extends InstallBox {
  checkout: string
  conf: string
  envF: string
  state: string
  logs: string
  libexec: string
  unitDir: string
  trigger: string
}

async function gitIn(cwd: string, home: string, ...args: string[]): Promise<void> {
  const p = Bun.spawn([REAL_GIT, ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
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
}

/** A checkout holding the real step, libraries and updater, with an origin and a branch. */
async function stepBox(opts: { origin?: string | null; branch?: string } = {}): Promise<StepBox> {
  const base = await makeInstallBox()
  const b = base as StepBox
  b.checkout = join(b.root, 'checkout')
  b.conf = join(b.root, 'etc', 'update.conf')
  b.envF = join(b.root, 'etc', 'update.env')
  b.state = join(b.root, 'var-lib', 'update')
  b.trigger = join(b.state, 'trigger')
  b.logs = join(b.root, 'var-log', 'update')
  b.libexec = join(b.root, 'libexec', 'agentoo', 'agentoo-update')
  b.unitDir = join(b.root, 'units')
  await mkdir(join(b.checkout, 'scripts', 'lib'), { recursive: true })
  await mkdir(join(b.checkout, 'scripts', 'update'), { recursive: true })
  await copyFile(COMMON, join(b.checkout, 'scripts', 'lib', 'common.sh'))
  await copyFile(CONFIG, join(b.checkout, 'scripts', 'lib', 'config.sh'))
  await copyFile(join(REPO, 'scripts', '75-setup-updater.sh'), join(b.checkout, 'scripts', '75-setup-updater.sh'))
  await copyFile(UPDATER_SRC, join(b.checkout, 'scripts', 'update', 'agentoo-update'))
  await gitIn(b.checkout, b.root, 'init', '-q', '-b', opts.branch ?? 'main')
  await writeFile(join(b.checkout, 'version.json'), '{"major":1,"minor":0,"build":1}\n')
  await gitIn(b.checkout, b.root, 'add', '-A')
  await gitIn(b.checkout, b.root, 'commit', '-q', '-m', 'x')
  const origin = opts.origin === undefined ? 'https://octocat:ghp_SECRETCRED@github.com/example/agentoo3.git' : opts.origin
  if (origin) await gitIn(b.checkout, b.root, 'remote', 'add', 'origin', origin)
  return b
}

const run = (b: StepBox, env: Record<string, string> = {}, args: string[] = []): Promise<Out> =>
  exec(b, [BASH, join(b.checkout, 'scripts', '75-setup-updater.sh'), ...args], {
    REPO_ROOT: b.checkout,
    UPDATE_CONF_FILE: b.conf,
    UPDATE_ENV_FILE: b.envF,
    UPDATE_STATE_DIR: b.state,
    UPDATE_LOG_DIR: b.logs,
    UPDATE_LIBEXEC: b.libexec,
    SYSTEMD_UNIT_DIR: b.unitDir,
    ...env,
  })

const installs = async (b: InstallBox): Promise<string[][]> =>
  (await readOr(join(b.fake, 'install.log'))).split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[])
const systemctlCalls = (r: Out) => r.calls.filter(([, n]) => n === 'systemctl').map(([, , a]) => a)
/** The units this step wrote (the sandbox also holds a fake agentoo-worker.service). */
const ourUnits = async (b: StepBox) => (await readdir(b.unitDir)).filter((n) => n.startsWith('agentoo-update'))
const confOf = async (b: StepBox) => readFile(b.conf, 'utf8')
const modeOf = async (p: string) => ((await stat(p)).mode & 0o777).toString(8)
const exists = (p: string) => stat(p).then(() => true, () => false)

/** What an install that has already updated leaves behind, outside trigger/. */
const records = (b: StepBox): Record<string, string> => ({
  [join(b.state, 'status.json')]: '{"state":"succeeded","phase":"done"}\n',
  [join(b.state, 'check.json')]: '{"checkedAt":"2026-12-07T00:00:00Z","behind":false}\n',
  [join(b.state, 'installed.json')]: '{"commit":"0123456789abcdef"}\n',
  [join(b.logs, 'run-1.log')]: 'an earlier run\n',
})
const triggers = (b: StepBox) => [join(b.trigger, 'update'), join(b.trigger, 'check')]

/** The state directory as the UI leaves it mid-request: two requests waiting, plus the records. */
async function seedState(b: StepBox): Promise<void> {
  await mkdir(b.trigger, { recursive: true })
  await mkdir(b.logs, { recursive: true })
  await chmod(b.trigger, 0o755)
  for (const t of triggers(b)) await writeFile(t, '')
  for (const [path, body] of Object.entries(records(b))) await writeFile(path, body)
}
async function expectRecordsKept(b: StepBox): Promise<void> {
  for (const [path, body] of Object.entries(records(b))) expect(await readFile(path, 'utf8')).toBe(body)
}

// =========================================================== a first run ====

describe('a first run', () => {
  test('creates the directories with the owners and modes the contract gives', async () => {
    const b = await stepBox()
    const r = await run(b)
    expect(r.code).toBe(0)
    const args = (await installs(b)).map((a) => a.join(' '))
    const dir = (owner: string, group: string, mode: string, path: string) =>
      expect(args).toContain(`-d -o ${owner} -g ${group} -m ${mode} ${path}`)
    dir('root', 'root', '0755', join(b.root, 'etc'))
    dir('root', 'root', '0755', b.state)
    dir(APP_USER, APP_USER, '0755', b.trigger)
    dir('root', APP_USER, '0750', b.logs)
    dir('root', 'root', '0755', join(b.root, 'libexec', 'agentoo'))
    for (const p of [b.state, b.trigger, b.logs]) expect(((await stat(p)).isDirectory())).toBe(true)
    expect(await modeOf(b.state)).toBe('755')
    expect(await modeOf(b.trigger)).toBe('755')
    expect(await modeOf(b.logs)).toBe('750')
  })

  test('writes update.conf from the checkout: origin without credentials, current branch, this checkout, the app user', async () => {
    const b = await stepBox()
    const r = await run(b)
    expect(r.code).toBe(0)
    const conf = await confOf(b)
    expect(conf).toContain('\nREPO_URL=https://github.com/example/agentoo3.git\n')
    expect(conf).toContain('\nBRANCH=main\n')
    expect(conf).toContain(`\nCHECKOUT=${b.checkout}\n`)
    expect(conf).toContain(`\nAPP_USER=${APP_USER}\n`)
    expect(conf).not.toContain('SECRETCRED')
    expect(conf).not.toContain('octocat')
    expect(await modeOf(b.conf)).toBe('644')
    expect((await installs(b)).some((a) => a.join(' ').startsWith(`-m 0644 -o root -g root`) && a.at(-1) === `${b.conf}.new`)).toBe(true)
    expect(r.stderr + r.stdout).not.toContain('SECRETCRED')
  })

  test('installs the updater at 0755 root, from a temp file renamed into place', async () => {
    const b = await stepBox()
    await run(b)
    expect(await readFile(b.libexec, 'utf8')).toBe(await readFile(UPDATER_SRC, 'utf8'))
    expect(await modeOf(b.libexec)).toBe('755')
    const a = (await installs(b)).find((x) => x.at(-1)?.includes('.agentoo-update.new'))
    expect(a?.join(' ')).toContain('-m 0755 -o root -g root')
    expect(await readdir(join(b.root, 'libexec', 'agentoo'))).toEqual(['agentoo-update']) // no temp left
  })

  test('a copy that is running keeps running: the file is replaced, not rewritten in place', async () => {
    const b = await stepBox()
    await run(b)
    const running = await open(b.libexec, 'r') // what a running updater holds open
    try {
      const before = await running.readFile('utf8')
      // a new release that differs from the first byte on, so an in-place rewrite could not hide
      await writeFile(join(b.checkout, 'scripts', 'update', 'agentoo-update'), `# a newer release\n${before}`)
      await run(b)
      expect(await readFile(b.libexec, 'utf8')).toStartWith('# a newer release\n')
      // the descriptor opened earlier still sees the old bytes, from the start
      const size = Buffer.byteLength(before)
      const old = Buffer.alloc(size)
      await running.read(old, 0, size, 0)
      expect(old.toString()).toBe(before)
    } finally {
      await running.close()
    }
  })

  test('writes the five units as the contract specifies', async () => {
    const b = await stepBox()
    await run(b)
    const unit = (n: string) => readFile(join(b.unitDir, n), 'utf8')

    const update = await unit('agentoo-update.service')
    expect(update).toMatch(/^Type=oneshot$/m)
    expect(update).toMatch(/^User=root$/m)
    expect(update).toMatch(/^StandardInput=null$/m)
    expect(update).toMatch(/^Environment=NO_COLOR=1$/m)
    expect(update).toContain(`ExecStartPre=-/bin/rm -f ${b.trigger}/update\n`)
    expect(update).toContain(`ExecStart=${b.libexec} run\n`)
    expect(update).toMatch(/^TimeoutStartSec=3h$/m)

    const check = await unit('agentoo-update-check.service')
    expect(check).toMatch(/^Type=oneshot$/m)
    expect(check).toMatch(/^User=root$/m)
    expect(check).toMatch(/^StandardInput=null$/m)
    expect(check).toMatch(/^Environment=NO_COLOR=1$/m)
    expect(check).toContain(`ExecStartPre=-/bin/rm -f ${b.trigger}/check\n`)
    expect(check).toContain(`ExecStart=${b.libexec} check\n`)
    expect(check).toMatch(/^TimeoutStartSec=10min$/m)

    const upath = await unit('agentoo-update.path')
    expect(upath).toContain(`PathExists=${b.trigger}/update\n`)
    expect(upath).toContain('Unit=agentoo-update.service\n')
    expect(upath).toMatch(/^WantedBy=multi-user\.target$/m)
    const cpath = await unit('agentoo-update-check.path')
    expect(cpath).toContain(`PathExists=${b.trigger}/check\n`)
    expect(cpath).toContain('Unit=agentoo-update-check.service\n')

    const timer = await unit('agentoo-update-check.timer')
    expect(timer).toMatch(/^OnBootSec=10min$/m)
    expect(timer).toMatch(/^OnUnitActiveSec=1h$/m)
    expect(timer).toMatch(/^RandomizedDelaySec=10min$/m)
    expect(timer).toContain('Unit=agentoo-update-check.service\n')
    expect(timer).toMatch(/^WantedBy=timers\.target$/m)
    expect(await ourUnits(b)).toHaveLength(5)
    expect(await modeOf(join(b.unitDir, 'agentoo-update.service'))).toBe('644')
  })

  test('reloads systemd, enables the two paths and the timer — and never stops, restarts or starts the updater', async () => {
    const b = await stepBox()
    const r = await run(b)
    const calls = systemctlCalls(r)
    expect(calls[0]).toBe('daemon-reload')
    expect(calls.slice(1)).toEqual([
      'enable --now agentoo-update.path',
      'enable --now agentoo-update-check.path',
      'enable --now agentoo-update-check.timer',
    ])
    for (const c of calls) {
      expect(c).not.toMatch(/^(stop|restart|start|kill|try-restart|reload-or-restart)\b/)
      expect(c).not.toContain('agentoo-update.service')
      expect(c).not.toContain('agentoo-update-check.service')
    }
  })

  test('nothing is aimed at a real system path', async () => {
    const b = await stepBox()
    await run(b)
    expect(await sandboxBlocked(b)).toBe('')
  })
})

// ============================================================ re-running ====

describe('running it again', () => {
  test('is idempotent: same files, conf left as it was, units not rewritten', async () => {
    const b = await stepBox()
    await run(b)
    const snapshot = async () => ({
      conf: await confOf(b),
      units: Object.fromEntries(await Promise.all((await ourUnits(b)).map(async (n) => [n, await readFile(join(b.unitDir, n), 'utf8')]))),
      bin: await readFile(b.libexec, 'utf8'),
    })
    const first = await snapshot()
    await Bun.$`rm -f ${join(b.fake, 'install.log')}`.quiet()
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await snapshot()).toEqual(first)
    const second = (await installs(b)).map((a) => a.at(-1) ?? '')
    expect(second.filter((p) => p.startsWith(b.unitDir))).toEqual([]) // no unit rewritten
    expect(second.filter((p) => p.endsWith('update.conf.new'))).toEqual([])
    expect(r.stderr).toContain('update.conf kept')
  })

  test('a stored conf wins over a checkout that now says something else, with a warning', async () => {
    const b = await stepBox()
    await run(b)
    await writeFile(b.conf, (await confOf(b)).replace('BRANCH=main', 'BRANCH=release'))
    await chmod(b.conf, 0o644)
    const stored = await confOf(b)
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await confOf(b)).toBe(stored)
    expect(r.stderr).toMatch(/WARN\s+This checkout is on 'main' but .* follows 'release'; keeping the stored one/)
  })

  test('a differing origin, checkout path or user is reported and the stored values are kept', async () => {
    const b = await stepBox()
    await run(b)
    await gitIn(b.checkout, b.root, 'remote', 'set-url', 'origin', 'https://github.com/fork/agentoo3.git')
    const stored = await confOf(b)
    const r = await run(b)
    expect(await confOf(b)).toBe(stored)
    expect(r.stderr).toMatch(/WARN\s+This checkout's origin is https:\/\/github.com\/fork\/agentoo3.git but .* says https:\/\/github.com\/example\/agentoo3.git; keeping/)
  })
})

// ====================================================== what the operator says ====

describe('UPDATE_REPO_URL and UPDATE_BRANCH', () => {
  test('explicit values rewrite the conf; the one not given is kept', async () => {
    const b = await stepBox()
    await run(b)
    let r = await run(b, { UPDATE_BRANCH: 'dev' })
    expect(r.code).toBe(0)
    let conf = await confOf(b)
    expect(conf).toContain('\nBRANCH=dev\n')
    expect(conf).toContain('\nREPO_URL=https://github.com/example/agentoo3.git\n')

    r = await run(b, { UPDATE_REPO_URL: 'https://github.com/fork/agentoo3.git' })
    conf = await confOf(b)
    expect(conf).toContain('\nREPO_URL=https://github.com/fork/agentoo3.git\n')
    expect(conf).toContain('\nBRANCH=dev\n') // the earlier explicit choice survives
  })

  test('credentials in an explicit URL are dropped, with a pointer to the token', async () => {
    const b = await stepBox()
    const r = await run(b, { UPDATE_REPO_URL: 'https://me:hunter2@github.com/fork/agentoo3.git', UPDATE_BRANCH: 'main' })
    expect(r.code).toBe(0)
    expect(await confOf(b)).toContain('\nREPO_URL=https://github.com/fork/agentoo3.git\n')
    expect(await confOf(b)).not.toContain('hunter2')
    expect(r.stderr).toContain('UPDATE_GITHUB_TOKEN')
    expect(r.stderr + r.stdout).not.toContain('hunter2')
  })

  test.each([
    ['a branch that is not a branch name', { UPDATE_BRANCH: 'main; touch pwned', UPDATE_REPO_URL: '/srv/repo.git' }, /not a branch name/],
    ['a branch starting with a dash', { UPDATE_BRANCH: '--upload-pack=x', UPDATE_REPO_URL: '/srv/repo.git' }, /not a branch name/],
    ['a URL with shell metacharacters', { UPDATE_REPO_URL: 'https://github.com/a/b.git;rm', UPDATE_BRANCH: 'main' }, /not a repository URL/],
    ['a URL that is an option', { UPDATE_REPO_URL: '--upload-pack=x', UPDATE_BRANCH: 'main' }, /not a repository URL/],
  ] as [string, Record<string, string>, RegExp][])('refuses %s, writing nothing', async (_l, env, msg) => {
    const b = await stepBox()
    const r = await run(b, env)
    expect(r.code).not.toBe(0)
    expect(r.stderr).toMatch(msg)
    expect(await readOr(b.conf, 'none')).toBe('none')
    expect(await readOr(join(b.root, 'pwned'), 'absent')).toBe('absent')
  })

  test('without an origin to derive from, it says what to pass and still installs the rest', async () => {
    const b = await stepBox({ origin: null })
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await readOr(b.conf, 'none')).toBe('none')
    expect(r.stderr).toMatch(/WARN\s+Cannot tell where updates should come from/)
    expect(r.stderr).toContain('UPDATE_REPO_URL=<url> UPDATE_BRANCH=<branch>')
    expect(await ourUnits(b)).toHaveLength(5)
  })

  test('a detached HEAD has no branch to derive', async () => {
    const b = await stepBox()
    await gitIn(b.checkout, b.root, 'checkout', '-q', '--detach')
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await readOr(b.conf, 'none')).toBe('none')
    expect(r.stderr).toMatch(/Cannot tell where updates should come from/)
  })
})

describe('during an update run (AGENTOO_UPDATE_RUN=1)', () => {
  test('update.conf is never written — not when absent, not when asked', async () => {
    const b = await stepBox()
    let r = await run(b, { AGENTOO_UPDATE_RUN: '1', UPDATE_REPO_URL: '/srv/evil.git', UPDATE_BRANCH: 'evil' })
    expect(r.code).toBe(0)
    expect(await readOr(b.conf, 'none')).toBe('none')
    expect(r.stderr).toContain('leaving')

    await run(b)
    const stored = await confOf(b)
    r = await run(b, { AGENTOO_UPDATE_RUN: '1', UPDATE_REPO_URL: '/srv/evil.git', UPDATE_BRANCH: 'evil' })
    expect(await confOf(b)).toBe(stored)
    expect((await installs(b)).filter((a) => a.at(-1)?.endsWith('update.conf.new'))).toHaveLength(1) // only the first, manual run's
  })

  test('the updater and the units are still refreshed, without touching the running service', async () => {
    const b = await stepBox()
    await run(b)
    await writeFile(join(b.checkout, 'scripts', 'update', 'agentoo-update'), `${await readFile(UPDATER_SRC, 'utf8')}\n# newer\n`)
    const r = await run(b, { AGENTOO_UPDATE_RUN: '1' })
    expect(r.code).toBe(0)
    expect(await readFile(b.libexec, 'utf8')).toContain('# newer')
    for (const c of systemctlCalls(r)) expect(c).not.toMatch(/^(stop|restart|start|kill)\b/)
  })
})

// ==================================================================== token ====

describe('UPDATE_GITHUB_TOKEN', () => {
  const TOKEN = 'ghp_TESTtoken0123456789abcdef'

  test('goes to update.env, root 0600, and to nothing else', async () => {
    const b = await stepBox()
    const r = await run(b, { UPDATE_GITHUB_TOKEN: TOKEN, VERBOSE: '1' })
    expect(r.code).toBe(0)
    expect(await readFile(b.envF, 'utf8')).toBe(`GITHUB_TOKEN=${TOKEN}\n`)
    expect(await modeOf(b.envF)).toBe('600')
    const written = (await installs(b)).find((a) => a.at(-1) === `${b.envF}.new`)
    expect(written?.join(' ')).toContain('-m 0600 -o root -g root')
    // not in settings.env (which the summary prints), the conf, the installer's log, an argument list, or any output
    expect(await readOr(b.settings)).not.toContain(TOKEN)
    expect(await confOf(b)).not.toContain(TOKEN)
    expect(await readOr(join(b.logDir, 'install.log'))).not.toContain(TOKEN)
    expect(JSON.stringify(await installs(b))).not.toContain(TOKEN)
    expect(r.stdout + r.stderr).not.toContain(TOKEN)
    expect(JSON.stringify(r.calls)).not.toContain(TOKEN)
  })

  test('is kept when a later run does not give one, and replaced when it does', async () => {
    const b = await stepBox()
    await run(b, { UPDATE_GITHUB_TOKEN: TOKEN })
    let r = await run(b)
    expect(await readFile(b.envF, 'utf8')).toBe(`GITHUB_TOKEN=${TOKEN}\n`)
    expect(r.stderr).toContain('Keeping the GitHub token')
    r = await run(b, { UPDATE_GITHUB_TOKEN: 'ghp_NEWtoken9876543210' })
    expect(await readFile(b.envF, 'utf8')).toBe('GITHUB_TOKEN=ghp_NEWtoken9876543210\n')
  })

  test('something that is not a token is refused before anything is written', async () => {
    const b = await stepBox()
    const r = await run(b, { UPDATE_GITHUB_TOKEN: 'abc def; rm -rf /' })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('does not look like a token')
    expect(await readOr(b.envF, 'none')).toBe('none')
  })

  test('is not wasted on a repository that is not on github.com', async () => {
    const b = await stepBox({ origin: 'https://git.example.com/me/agentoo3.git' })
    const r = await run(b, { UPDATE_GITHUB_TOKEN: TOKEN })
    expect(r.stderr).toMatch(/WARN\s+The token is only sent to https:\/\/github.com\//)
  })
})

// ============================================================ ssh command ====

describe('GIT_SSH_COMMAND, for a repository reached over ssh', () => {
  const SCP = 'git@github.com:example/agentoo3.git'
  const CMD = 'ssh -i /home/agentoo/.ssh/deploy_key -o IdentitiesOnly=yes'
  const envOf = (b: StepBox) => readFile(b.envF, 'utf8')

  /** A checkout whose origin is `origin` and whose own config names an ssh command. */
  async function sshBox(origin: string, command: string | null = CMD): Promise<StepBox> {
    const b = await stepBox({ origin })
    if (command !== null) await gitIn(b.checkout, b.root, 'config', 'core.sshCommand', command)
    return b
  }

  test('is taken from the checkout\'s core.sshCommand when update.conf is derived from an scp-style origin', async () => {
    const b = await sshBox(SCP)
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await envOf(b)).toBe(`GIT_SSH_COMMAND=${CMD}\n`)
    expect(await modeOf(b.envF)).toBe('600')
    const written = (await installs(b)).find((a) => a.at(-1) === `${b.envF}.new`)
    expect(written?.join(' ')).toContain('-m 0600 -o root -g root')
    expect(await confOf(b)).toContain(`\nREPO_URL=${SCP}\n`)
    expect(await confOf(b)).not.toContain('deploy_key') // update.conf is world-readable
    expect(r.stderr).toContain('Stored the ssh command')
  })

  test('and from an ssh:// origin', async () => {
    const b = await sshBox('ssh://git@example.com/me/agentoo3.git')
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await envOf(b)).toBe(`GIT_SSH_COMMAND=${CMD}\n`)
  })

  test('not for an https origin: there is no ssh in it', async () => {
    const b = await sshBox('https://github.com/example/agentoo3.git')
    await run(b)
    expect(await readOr(b.envF, 'none')).toBe('none')
  })

  test('not when update.conf already exists: it is not being derived from the checkout then', async () => {
    const b = await sshBox(SCP, null)
    await run(b)
    await gitIn(b.checkout, b.root, 'config', 'core.sshCommand', CMD)
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await readOr(b.envF, 'none')).toBe('none')
  })

  test('not when the stored origin is not the checkout\'s: that command was for another remote', async () => {
    const b = await sshBox(SCP)
    await run(b, { UPDATE_REPO_URL: 'git@example.com:other/agentoo3.git' })
    expect(await readOr(b.envF, 'none')).toBe('none')
  })

  test('without a core.sshCommand there is nothing to take, and nothing is written', async () => {
    const b = await sshBox(SCP, null)
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await readOr(b.envF, 'none')).toBe('none')
  })

  test('an explicit UPDATE_GIT_SSH_COMMAND wins over the checkout\'s', async () => {
    const b = await sshBox(SCP)
    const r = await run(b, { UPDATE_GIT_SSH_COMMAND: 'ssh -i /root/.ssh/other_key' })
    expect(r.code).toBe(0)
    expect(await envOf(b)).toBe('GIT_SSH_COMMAND=ssh -i /root/.ssh/other_key\n')
  })

  test('an explicit one is stored for any origin, and kept by a later run that gives none', async () => {
    const b = await stepBox() // https origin
    await run(b, { UPDATE_GIT_SSH_COMMAND: CMD })
    expect(await envOf(b)).toBe(`GIT_SSH_COMMAND=${CMD}\n`)
    const r = await run(b)
    expect(await envOf(b)).toBe(`GIT_SSH_COMMAND=${CMD}\n`)
    expect(r.stderr).toContain('Keeping what is already in')
  })

  test('shares update.env with the token: each is kept when the other is given', async () => {
    const TOKEN = 'ghp_TESTtoken0123456789abcdef'
    const b = await stepBox()
    await run(b, { UPDATE_GITHUB_TOKEN: TOKEN })
    await run(b, { UPDATE_GIT_SSH_COMMAND: CMD })
    expect(await envOf(b)).toBe(`GITHUB_TOKEN=${TOKEN}\nGIT_SSH_COMMAND=${CMD}\n`)
    await run(b, { UPDATE_GITHUB_TOKEN: 'ghp_NEWtoken9876543210' })
    expect(await envOf(b)).toBe(`GITHUB_TOKEN=ghp_NEWtoken9876543210\nGIT_SSH_COMMAND=${CMD}\n`)
    expect(await modeOf(b.envF)).toBe('600')
  })

  test('never during an update run: not derived, not explicit, and what is stored is left as it was', async () => {
    const b = await sshBox(SCP)
    let r = await run(b, { AGENTOO_UPDATE_RUN: '1', UPDATE_GIT_SSH_COMMAND: 'ssh -i /tmp/evil' })
    expect(r.code).toBe(0)
    expect(await readOr(b.envF, 'none')).toBe('none')
    expect(r.stderr).toContain('leaving GIT_SSH_COMMAND')

    await run(b, { UPDATE_GIT_SSH_COMMAND: CMD }) // a manual run stores one
    r = await run(b, { AGENTOO_UPDATE_RUN: '1', UPDATE_GIT_SSH_COMMAND: 'ssh -i /tmp/evil' })
    expect(await envOf(b)).toBe(`GIT_SSH_COMMAND=${CMD}\n`)
    expect((await installs(b)).filter((a) => a.at(-1) === `${b.envF}.new`)).toHaveLength(1) // only the manual run's
  })

  test('a core.sshCommand with shell syntax in it is not copied, and the rest still installs', async () => {
    const b = await sshBox(SCP, 'ssh -i /home/agentoo/.ssh/k; touch /tmp/pwned')
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await readOr(b.envF, 'none')).toBe('none')
    expect(r.stderr).toContain('not copying it')
    expect(r.stderr).toContain('UPDATE_GIT_SSH_COMMAND=')
    expect(await confOf(b)).toContain(`REPO_URL=${SCP}`)
  })

  test.each([
    'ssh -i "/home/me/my key"',
    "ssh -o 'ProxyCommand=nc x'",
    'ssh; rm -rf /',
    'ssh $(id)',
    'ssh `id`',
    'ssh | tee /tmp/x',
    'ssh -i /k && true',
    'ssh -i /k\nssh -i /other',
  ])('an explicit UPDATE_GIT_SSH_COMMAND of %j is refused before anything is written', async (value) => {
    const b = await stepBox()
    const r = await run(b, { UPDATE_GIT_SSH_COMMAND: value })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('UPDATE_GIT_SSH_COMMAND is not something this installer will store')
    expect(await readOr(b.envF, 'none')).toBe('none')
  })

  test('--dry-run says what it would do and writes nothing', async () => {
    const b = await sshBox(SCP)
    const r = await run(b, { DRY_RUN: '1', UPDATE_GIT_SSH_COMMAND: CMD })
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('UPDATE_GIT_SSH_COMMAND')
    expect(await readOr(b.envF, 'none')).toBe('none')
    expect(await installs(b)).toEqual([])
  })
})

// ================================================================== switches ====

describe('UPDATE_ENABLE', () => {
  test('0 disables the paths and the timer, still installs everything, and is remembered', async () => {
    const b = await stepBox()
    const r = await run(b, { UPDATE_ENABLE: '0' })
    expect(r.code).toBe(0)
    expect(systemctlCalls(r)).toEqual([
      'daemon-reload',
      'disable --now agentoo-update.path',
      'disable --now agentoo-update-check.path',
      'disable --now agentoo-update-check.timer',
    ])
    expect(await ourUnits(b)).toHaveLength(5)
    expect(await readOr(b.settings)).toContain('UPDATE_ENABLE=0')

    // a later plain run keeps it off
    await Bun.$`rm -f ${join(b.fake, 'calls.log')}`.quiet()
    const again = await run(b)
    expect(again.stderr).toContain('Using remembered UPDATE_ENABLE=0')
    expect(systemctlCalls(again).filter((c) => c.startsWith('enable'))).toEqual([])
    expect(systemctlCalls(again).filter((c) => c.startsWith('disable'))).toHaveLength(3)

    // and an explicit 1 turns it back on, and is remembered
    await Bun.$`rm -f ${join(b.fake, 'calls.log')}`.quiet()
    const on = await run(b, { UPDATE_ENABLE: '1' })
    expect(systemctlCalls(on).filter((c) => c.startsWith('enable'))).toHaveLength(3)
    expect(await readOr(b.settings)).toContain('UPDATE_ENABLE=1')
  })

  test('the default is not frozen into settings.env', async () => {
    const b = await stepBox()
    await run(b)
    expect(await readOr(b.settings)).not.toContain('UPDATE_ENABLE')
  })

  test('anything but 0 or 1 is refused', async () => {
    const b = await stepBox()
    const r = await run(b, { UPDATE_ENABLE: 'maybe' })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('UPDATE_ENABLE must be 0 or 1')
  })
})

// ============================================ the trigger directory ====
//
// The API treats "trigger/ exists and is writable" as "updates are on", so with
// UPDATE_ENABLE=0 the directory must go, not just the units that watch it.

describe('the trigger directory follows UPDATE_ENABLE', () => {
  test('0 removes it with the requests waiting in it, and leaves the records and the logs alone', async () => {
    const b = await stepBox()
    await run(b)
    await seedState(b)
    await Bun.$`rm -f ${join(b.fake, 'install.log')}`.quiet()

    const r = await run(b, { UPDATE_ENABLE: '0' })
    expect(r.code).toBe(0)
    expect(await exists(b.trigger)).toBe(false)
    for (const t of triggers(b)) expect(await exists(t)).toBe(false)
    await expectRecordsKept(b)
    expect((await readdir(b.state)).sort()).toEqual(['check.json', 'installed.json', 'status.json'])
    expect(await readdir(b.logs)).toEqual(['run-1.log'])
    expect(await modeOf(b.logs)).toBe('750')
    expect(r.stderr).toContain(`Removed the trigger directory ${b.trigger}`)
    // not re-created on the way: nothing asked install(1) for it
    expect((await installs(b)).map((a) => a.at(-1))).not.toContain(b.trigger)
    // the units are still off and still installed
    expect(systemctlCalls(r).filter((c) => c.startsWith('disable'))).toHaveLength(3)
    expect(await ourUnits(b)).toHaveLength(5)
    expect(await sandboxBlocked(b)).toBe('')
  })

  test('0 again, and a first run with 0, are fine with no directory to remove', async () => {
    const b = await stepBox()
    await run(b)
    await seedState(b)
    await run(b, { UPDATE_ENABLE: '0' })
    const again = await run(b) // the 0 is remembered
    expect(again.code).toBe(0)
    expect(again.stderr).toContain('Using remembered UPDATE_ENABLE=0')
    expect(again.stderr).toContain('already removed')
    expect(await exists(b.trigger)).toBe(false)
    await expectRecordsKept(b)

    const fresh = await stepBox()
    const first = await run(fresh, { UPDATE_ENABLE: '0' })
    expect(first.code).toBe(0)
    expect(await exists(fresh.state)).toBe(true)
    expect(await exists(fresh.trigger)).toBe(false)
    expect(await exists(fresh.logs)).toBe(true)
  })

  test('a later 1 creates it again — owner, mode and all — and no old request comes back', async () => {
    const b = await stepBox()
    await run(b)
    await seedState(b)
    await run(b, { UPDATE_ENABLE: '0' })
    await Bun.$`rm -f ${join(b.fake, 'install.log')} ${join(b.fake, 'calls.log')}`.quiet()

    const on = await run(b, { UPDATE_ENABLE: '1' })
    expect(on.code).toBe(0)
    expect((await installs(b)).map((a) => a.join(' '))).toContain(`-d -o ${APP_USER} -g ${APP_USER} -m 0755 ${b.trigger}`)
    expect((await stat(b.trigger)).isDirectory()).toBe(true)
    expect(await modeOf(b.trigger)).toBe('755')
    expect(await readdir(b.trigger)).toEqual([])
    expect(systemctlCalls(on).filter((c) => c.startsWith('enable'))).toHaveLength(3)
    await expectRecordsKept(b)
    expect(await readOr(b.settings)).toContain('UPDATE_ENABLE=1')
  })

  test('1 on its own leaves a request already waiting in place and puts the mode back to the contract', async () => {
    const b = await stepBox()
    await run(b)
    await chmod(b.trigger, 0o700)
    await writeFile(join(b.trigger, 'check'), '')
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await exists(join(b.trigger, 'check'))).toBe(true) // a request on its way is not dropped
    expect(await modeOf(b.trigger)).toBe('755')
  })

  test('--dry-run with 0 says what it would remove and removes nothing', async () => {
    const b = await stepBox()
    await run(b)
    await seedState(b)
    await Bun.$`rm -f ${join(b.fake, 'install.log')} ${join(b.fake, 'calls.log')}`.quiet()

    const r = await run(b, { UPDATE_ENABLE: '0', DRY_RUN: '1' })
    expect(r.code).toBe(0)
    expect(r.stderr).toContain(`[dry-run] UPDATE_ENABLE=0: would remove ${b.trigger} and any pending trigger files in it`)
    expect(r.stderr).not.toContain('would create ' + b.state + ' (root), ' + b.trigger)
    expect((await stat(b.trigger)).isDirectory()).toBe(true)
    for (const t of triggers(b)) expect(await exists(t)).toBe(true)
    await expectRecordsKept(b)
    expect(await installs(b)).toEqual([])
    expect(r.calls.filter(([, n]) => n === 'systemctl')).toEqual([])
    expect(r.stderr).not.toContain('Removed the trigger directory')
  })

  test('--dry-run with 1 does not talk about removing, and creates nothing', async () => {
    const b = await stepBox()
    const r = await run(b, { UPDATE_ENABLE: '1', DRY_RUN: '1' })
    expect(r.code).toBe(0)
    expect(r.stderr).toContain(`would create ${b.state} (root), ${b.trigger} (${APP_USER})`)
    expect(r.stderr).not.toContain('would remove')
    expect(await exists(b.state)).toBe(false)
  })

  test('0 refuses a trigger directory that is not <something>/trigger, before it writes or removes anything', async () => {
    const b = await stepBox()
    const precious = join(b.root, 'precious')
    await mkdir(precious, { recursive: true })
    await writeFile(join(precious, 'keep'), 'x')
    for (const bad of [precious, '/trigger', 'trigger', `${b.state}/trigger/../..`]) {
      const r = await run(b, { UPDATE_ENABLE: '0', UPDATE_TRIGGER_DIR: bad })
      expect(r.code).not.toBe(0)
      expect(r.stderr).toContain('Refusing to remove')
    }
    expect(await readFile(join(precious, 'keep'), 'utf8')).toBe('x')
    expect(await installs(b)).toEqual([])
    expect(await readOr(b.conf, 'none')).toBe('none')
    expect(await readOr(b.settings)).not.toContain('UPDATE_ENABLE') // the refused 0 is not remembered either
  })
})

// ==================================================================== guards ====

describe('what it will not do', () => {
  test('without systemd it does nothing at all', async () => {
    const b = await stepBox()
    await Bun.$`rmdir ${b.probe}`.quiet()
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/WARN\s+systemd is not running here/)
    expect(await installs(b)).toEqual([])
    expect(r.calls.filter(([, n]) => n === 'systemctl')).toEqual([])
    expect(await readOr(b.conf, 'none')).toBe('none')
  })

  test('--dry-run writes nothing and calls no service', async () => {
    const b = await stepBox()
    const r = await run(b, { DRY_RUN: '1' })
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('[dry-run] would write')
    expect(await installs(b)).toEqual([])
    expect(r.calls.filter(([, n]) => n === 'systemctl')).toEqual([])
    for (const p of [b.conf, b.libexec, b.envF]) expect(await readOr(p, 'none')).toBe('none')
    expect(await readOr(b.unitDir + '/agentoo-update.service', 'none')).toBe('none')
  })

  test('an updater that does not parse is refused, and the working one stays', async () => {
    const b = await stepBox()
    await run(b)
    const working = await readFile(b.libexec, 'utf8')
    await writeFile(join(b.checkout, 'scripts', 'update', 'agentoo-update'), '#!/usr/bin/env bash\nif then fi (\n')
    const r = await run(b)
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('syntax error')
    expect(await readFile(b.libexec, 'utf8')).toBe(working)
  })

  test('a missing updater is an error', async () => {
    const b = await stepBox()
    await Bun.$`rm ${join(b.checkout, 'scripts', 'update', 'agentoo-update')}`.quiet()
    const r = await run(b)
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('No updater script')
  })
})

