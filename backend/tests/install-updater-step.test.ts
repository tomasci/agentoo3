// scripts/75-setup-updater.sh, run for real in a sandbox: the directories and
// their owners and modes, update.conf (when it is written and when it is not),
// the token file, the updater binary, the two systemd units, the retired
// update-check units it takes down, the UPDATE_CHECK_URL it derives for the
// backend's own update check, and what it asks systemctl to do — which must never
// include stopping or restarting the updater, because the updater may be the
// process running this step.
//
// The fake install(1) records every argument list (and drops -o/-g, which an
// unprivileged test cannot honour), so owners and modes are asserted exactly.

import { chmod, copyFile, mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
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
  [join(b.state, 'installed.json')]: '{"commit":"0123456789abcdef"}\n',
  [join(b.logs, 'run-1.log')]: 'an earlier run\n',
})
const triggers = (b: StepBox) => [join(b.trigger, 'update')]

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

  test('writes the two units as the contract specifies, and none for a check', async () => {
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

    const upath = await unit('agentoo-update.path')
    expect(upath).toContain(`PathExists=${b.trigger}/update\n`)
    expect(upath).toContain('Unit=agentoo-update.service\n')
    expect(upath).toMatch(/^WantedBy=multi-user\.target$/m)

    expect(await ourUnits(b)).toEqual(['agentoo-update.path', 'agentoo-update.service'])
    expect(await modeOf(join(b.unitDir, 'agentoo-update.service'))).toBe('644')
  })

  test('reloads systemd, enables the path — and never stops, restarts or starts the updater', async () => {
    const b = await stepBox()
    const r = await run(b)
    const calls = systemctlCalls(r)
    expect(calls).toEqual(['daemon-reload', 'enable --now agentoo-update.path'])
    for (const c of calls) {
      expect(c).not.toMatch(/^(stop|restart|start|kill|try-restart|reload-or-restart)\b/)
      expect(c).not.toContain('agentoo-update.service')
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
    expect(await ourUnits(b)).toHaveLength(2)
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
  test('0 disables the path, still installs everything, and is remembered', async () => {
    const b = await stepBox()
    const r = await run(b, { UPDATE_ENABLE: '0' })
    expect(r.code).toBe(0)
    expect(systemctlCalls(r)).toEqual(['daemon-reload', 'disable --now agentoo-update.path'])
    expect(await ourUnits(b)).toHaveLength(2)
    expect(await readOr(b.settings)).toContain('UPDATE_ENABLE=0')

    // a later plain run keeps it off
    await Bun.$`rm -f ${join(b.fake, 'calls.log')}`.quiet()
    const again = await run(b)
    expect(again.stderr).toContain('Using remembered UPDATE_ENABLE=0')
    expect(systemctlCalls(again).filter((c) => c.startsWith('enable'))).toEqual([])
    expect(systemctlCalls(again).filter((c) => c.startsWith('disable'))).toHaveLength(1)

    // and an explicit 1 turns it back on, and is remembered
    await Bun.$`rm -f ${join(b.fake, 'calls.log')}`.quiet()
    const on = await run(b, { UPDATE_ENABLE: '1' })
    expect(systemctlCalls(on).filter((c) => c.startsWith('enable'))).toHaveLength(1)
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
    expect((await readdir(b.state)).sort()).toEqual(['installed.json', 'status.json'])
    expect(await readdir(b.logs)).toEqual(['run-1.log'])
    expect(await modeOf(b.logs)).toBe('750')
    expect(r.stderr).toContain(`Removed the trigger directory ${b.trigger}`)
    // not re-created on the way: nothing asked install(1) for it
    expect((await installs(b)).map((a) => a.at(-1))).not.toContain(b.trigger)
    // the units are still off and still installed
    expect(systemctlCalls(r).filter((c) => c.startsWith('disable'))).toHaveLength(1)
    expect(await ourUnits(b)).toHaveLength(2)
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
    expect(systemctlCalls(on).filter((c) => c.startsWith('enable'))).toHaveLength(1)
    await expectRecordsKept(b)
    expect(await readOr(b.settings)).toContain('UPDATE_ENABLE=1')
  })

  test('1 on its own leaves a request already waiting in place and puts the mode back to the contract', async () => {
    const b = await stepBox()
    await run(b)
    await chmod(b.trigger, 0o700)
    await writeFile(join(b.trigger, 'update'), '')
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await exists(join(b.trigger, 'update'))).toBe(true) // a request on its way is not dropped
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


// ====================================== the retired update-check units ====
//
// A pre-release build ran its own check as a timer, a path and a service. The
// backend's check (features/updates/) replaced it, so this step takes them down:
// disabled and removed, on a box that has them, and not a word on one that never
// did.

describe('the retired agentoo-update-check units', () => {
  const RETIRED = ['agentoo-update-check.timer', 'agentoo-update-check.path', 'agentoo-update-check.service']

  const plant = async (b: StepBox, names: string[] = RETIRED) => {
    await mkdir(b.unitDir, { recursive: true })
    for (const n of names) await writeFile(join(b.unitDir, n), '[Unit]\nDescription=a pre-release build\n')
  }
  const retiredLeft = async (b: StepBox) => (await readdir(b.unitDir)).filter((n) => n.startsWith('agentoo-update-check'))

  test('are disabled — timer and path first, then the service — removed, and the units are reloaded after', async () => {
    const b = await stepBox()
    await plant(b)
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(systemctlCalls(r)).toEqual([
      'disable --now agentoo-update-check.timer',
      'disable --now agentoo-update-check.path',
      'disable --now agentoo-update-check.service',
      'daemon-reload',
      'enable --now agentoo-update.path',
    ])
    expect(await retiredLeft(b)).toEqual([])
    expect(await ourUnits(b)).toEqual(['agentoo-update.path', 'agentoo-update.service'])
    expect(r.stderr).toContain('Removed the retired update-check units')
    expect(await sandboxBlocked(b)).toBe('')
  })

  test('never touch the update service itself', async () => {
    const b = await stepBox()
    await plant(b)
    const r = await run(b)
    for (const c of systemctlCalls(r)) {
      expect(c).not.toMatch(/^(stop|restart|start|kill|try-restart|reload-or-restart)\b/)
      expect(c).not.toBe('disable --now agentoo-update.service')
    }
  })

  test('a second run finds nothing to do: no call about them, no message, nothing rewritten', async () => {
    const b = await stepBox()
    await plant(b)
    await run(b)
    await Bun.$`rm -f ${join(b.fake, 'calls.log')} ${join(b.fake, 'install.log')}`.quiet()
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(systemctlCalls(r).join('\n')).not.toContain('update-check')
    expect(r.stderr).not.toContain('retired')
    expect(await retiredLeft(b)).toEqual([])
  })

  test('a box that never had them is not told anything about them', async () => {
    const b = await stepBox()
    const r = await run(b)
    expect(systemctlCalls(r).join('\n')).not.toContain('update-check')
    expect(r.stderr).not.toContain('retired')
  })

  test('a leftover of only one of them is taken down too', async () => {
    const b = await stepBox()
    await plant(b, ['agentoo-update-check.timer'])
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(systemctlCalls(r).filter((c) => c.includes('update-check'))).toEqual(['disable --now agentoo-update-check.timer'])
    expect(await retiredLeft(b)).toEqual([])
  })

  test('are removed with UPDATE_ENABLE=0 as well', async () => {
    const b = await stepBox()
    await plant(b)
    const r = await run(b, { UPDATE_ENABLE: '0' })
    expect(r.code).toBe(0)
    expect(await retiredLeft(b)).toEqual([])
    expect(systemctlCalls(r).filter((c) => c.startsWith('enable'))).toEqual([])
  })

  test('--dry-run says it would remove them and removes nothing', async () => {
    const b = await stepBox()
    await plant(b)
    const r = await run(b, { DRY_RUN: '1' })
    expect(r.code).toBe(0)
    for (const n of RETIRED) expect(r.stderr).toContain(`would disable and remove the retired update-check unit ${n}`)
    expect((await retiredLeft(b)).sort()).toEqual([...RETIRED].sort())
    expect(systemctlCalls(r)).toEqual([])
    expect(await installs(b)).toEqual([])
  })

  test('--dry-run on a box without them does not mention them', async () => {
    const b = await stepBox()
    const r = await run(b, { DRY_RUN: '1' })
    expect(r.code).toBe(0)
    expect(r.stderr).not.toContain('retired')
  })
})

// ======================================================= UPDATE_CHECK_URL ====
//
// The backend's hourly check reads a version.json from UPDATE_CHECK_URL, by default
// the project's own. When update.conf names a GitHub repository this step writes
// the URL of that repository's file on that branch into .env, through env_set, so
// a fork or a --branch install is told about the release it would actually get.
// Only ever added: a line that is already there is the operator's.

describe('UPDATE_CHECK_URL: the update check follows the repository updates come from', () => {
  const raw = (owner: string, repo: string, branch = 'main') =>
    `https://raw.githubusercontent.com/${owner}/${repo}/refs/heads/${branch}/version.json`
  const envText = (b: StepBox) => readFile(b.envFile, 'utf8')
  const urlLines = async (b: StepBox) =>
    (await envText(b)).split('\n').filter((l) => /^\s*UPDATE_CHECK_URL=/.test(l))
  const BASELINE = (b: StepBox) => envText(b)

  describe('what is derived', () => {
    test('an https GitHub origin: one line is added to .env, the rest of it untouched, 0600', async () => {
      const b = await stepBox() // origin https://octocat:<token>@github.com/example/agentoo3.git, branch main
      const before = await BASELINE(b)
      const r = await run(b)
      expect(r.code).toBe(0)
      expect(await urlLines(b)).toEqual([`UPDATE_CHECK_URL=${raw('example', 'agentoo3')}`])
      expect(await envText(b)).toBe(`${before}UPDATE_CHECK_URL=${raw('example', 'agentoo3')}\n`)
      expect(await modeOf(b.envFile)).toBe('600')
      // the origin carried credentials: none of them is anywhere it can be read
      expect(await envText(b)).not.toContain('SECRETCRED')
      expect(await envText(b)).not.toContain('octocat')
      expect(r.stderr + r.stdout).not.toContain('SECRETCRED')
      expect(r.stderr).toContain('The update check follows https://github.com/example/agentoo3.git (main)')
    })

    test('says plainly that .env is read when the services start, so the value is not live yet', async () => {
      const b = await stepBox()
      const r = await run(b)
      expect(r.stderr).toMatch(/read \.env when they start, so this takes effect the next time they do/)
    })

    test.each([
      ['https, with .git', 'https://github.com/o/r.git', raw('o', 'r')],
      ['https, without .git', 'https://github.com/o/r', raw('o', 'r')],
      ['https, trailing slash', 'https://github.com/o/r/', raw('o', 'r')],
      ['https, an upper-case host', 'https://GitHub.com/o/r.git', raw('o', 'r')],
      ['https, dots, hyphens and underscores in the names', 'https://github.com/My-Org/my.repo_name.git', raw('My-Org', 'my.repo_name')],
      ['https, credentials in what the operator gave', 'https://me:hunter2@github.com/o/r.git', raw('o', 'r')],
      ['ssh, scp-style', 'git@github.com:o/r.git', raw('o', 'r')],
      ['ssh, scp-style, without .git', 'git@github.com:o/r', raw('o', 'r')],
      ['ssh://, with a user', 'ssh://git@github.com/o/r.git', raw('o', 'r')],
      ['ssh://, without .git', 'ssh://github.com/o/r', raw('o', 'r')],
      ['ssh://, with a port', 'ssh://git@github.com:22/o/r.git', raw('o', 'r')],
    ])('%s: %s', async (_label, origin, expected) => {
      const b = await stepBox({ origin: null })
      const r = await run(b, { UPDATE_REPO_URL: origin, UPDATE_BRANCH: 'main' })
      expect(r.code).toBe(0)
      expect(await urlLines(b)).toEqual([`UPDATE_CHECK_URL=${expected}`])
      expect(await envText(b)).not.toContain('hunter2')
    })

    test('the same from the checkout\'s own origin, with no UPDATE_REPO_URL given', async () => {
      const b = await stepBox({ origin: 'git@github.com:fork/agentoo3.git' })
      await run(b)
      expect(await urlLines(b)).toEqual([`UPDATE_CHECK_URL=${raw('fork', 'agentoo3')}`])
    })

    test.each([
      ['a branch with one slash', 'feature/x'],
      ['a branch with several', 'user/topic/deep-one'],
      ['dots and hyphens', 'release-1.6.x'],
    ])('%s: %s, kept as written after refs/heads/', async (_label, branch) => {
      const b = await stepBox({ origin: null })
      const r = await run(b, { UPDATE_REPO_URL: 'https://github.com/o/r.git', UPDATE_BRANCH: branch })
      expect(r.code).toBe(0)
      expect(await urlLines(b)).toEqual([`UPDATE_CHECK_URL=${raw('o', 'r', branch)}`])
    })

    test('the branch the checkout is on, when none is given', async () => {
      const b = await stepBox({ branch: 'release/1.6' })
      await run(b)
      expect(await urlLines(b)).toEqual([`UPDATE_CHECK_URL=${raw('example', 'agentoo3', 'release/1.6')}`])
    })

    test('it follows update.conf, not the checkout: a stored conf is read even when the checkout now says something else', async () => {
      const b = await stepBox()
      await run(b, { UPDATE_REPO_URL: 'https://github.com/stored/agentoo3.git', UPDATE_BRANCH: 'stable' })
      // .env had nothing before; a later run with only the checkout to go on still reads the stored conf
      await writeFile(b.envFile, 'DATABASE_URL=x\n')
      await run(b)
      expect(await urlLines(b)).toEqual([`UPDATE_CHECK_URL=${raw('stored', 'agentoo3', 'stable')}`])
    })

    test('a .env that does not exist yet is created, 0600, with just that line', async () => {
      const b = await stepBox()
      await rm(b.envFile)
      const r = await run(b)
      expect(r.code).toBe(0)
      expect(await envText(b)).toBe(`UPDATE_CHECK_URL=${raw('example', 'agentoo3')}\n`)
      expect(await modeOf(b.envFile)).toBe('600')
    })

    test('with UPDATE_ENABLE=0 too: the check is the backend\'s, not the updater\'s', async () => {
      const b = await stepBox()
      await run(b, { UPDATE_ENABLE: '0' })
      expect(await urlLines(b)).toEqual([`UPDATE_CHECK_URL=${raw('example', 'agentoo3')}`])
    })

    test('during an update run too: update.conf is left alone, and still read', async () => {
      const b = await stepBox()
      await run(b)
      await writeFile(b.envFile, 'DATABASE_URL=x\n') // as on a box that existed before this was derived
      const r = await run(b, { AGENTOO_UPDATE_RUN: '1' })
      expect(r.code).toBe(0)
      expect(await urlLines(b)).toEqual([`UPDATE_CHECK_URL=${raw('example', 'agentoo3')}`])
    })

    test('a second run changes nothing', async () => {
      const b = await stepBox()
      await run(b)
      const first = await envText(b)
      const r = await run(b)
      expect(await envText(b)).toBe(first)
      expect(r.stderr).toContain('UPDATE_CHECK_URL is already set')
      expect(r.stderr).not.toMatch(/WARN.*UPDATE_CHECK_URL/)
    })
  })

  describe('a line that is already there is never changed', () => {
    const MOCK = 'http://127.0.0.1:9000/mock/version.json'

    test('the operator\'s own value is kept byte for byte, and the step says it differs', async () => {
      const b = await stepBox()
      await writeFile(b.envFile, `DATABASE_URL=x\nUPDATE_CHECK_URL=${MOCK}\nREDIS_URL=y\n`)
      const r = await run(b)
      expect(r.code).toBe(0)
      expect(await envText(b)).toBe(`DATABASE_URL=x\nUPDATE_CHECK_URL=${MOCK}\nREDIS_URL=y\n`)
      expect(r.stderr).toMatch(/WARN\s+UPDATE_CHECK_URL in .* is http:\/\/127\.0\.0\.1:9000\/mock\/version\.json, but updates follow https:\/\/github\.com\/example\/agentoo3\.git \(main\); keeping it/)
      expect(r.stderr).toContain('delete that line and run')
    })

    test('a value that is what would be derived is just "already set", with no warning', async () => {
      const b = await stepBox()
      await writeFile(b.envFile, `UPDATE_CHECK_URL=${raw('example', 'agentoo3')}\n`)
      const r = await run(b)
      expect(await envText(b)).toBe(`UPDATE_CHECK_URL=${raw('example', 'agentoo3')}\n`)
      expect(r.stderr).toContain('UPDATE_CHECK_URL is already set')
      expect(r.stderr).not.toMatch(/WARN.*UPDATE_CHECK_URL/)
    })

    test('a blank line is a line: it stays blank, and the check reads the project\'s own file', async () => {
      const b = await stepBox()
      await writeFile(b.envFile, 'DATABASE_URL=x\nUPDATE_CHECK_URL=\n')
      const r = await run(b)
      expect(await envText(b)).toBe('DATABASE_URL=x\nUPDATE_CHECK_URL=\n')
      expect(r.stderr).toContain('present but blank')
    })

    test('an indented line counts too, and so does a quoted value', async () => {
      const b = await stepBox()
      await writeFile(b.envFile, `  UPDATE_CHECK_URL="${MOCK}"\n`)
      await run(b)
      expect(await envText(b)).toBe(`  UPDATE_CHECK_URL="${MOCK}"\n`)
    })

    test('a commented-out line is not a line', async () => {
      const b = await stepBox()
      await writeFile(b.envFile, `# UPDATE_CHECK_URL=${MOCK}\nDATABASE_URL=x\n`)
      await run(b)
      expect(await envText(b)).toBe(`# UPDATE_CHECK_URL=${MOCK}\nDATABASE_URL=x\nUPDATE_CHECK_URL=${raw('example', 'agentoo3')}\n`)
    })

    test('and a name that only starts the same way is not the key', async () => {
      const b = await stepBox()
      await writeFile(b.envFile, 'UPDATE_CHECK_URL_OTHER=1\n')
      await run(b)
      expect(await urlLines(b)).toEqual([`UPDATE_CHECK_URL=${raw('example', 'agentoo3')}`])
      expect(await envText(b)).toContain('UPDATE_CHECK_URL_OTHER=1\n')
    })

    test('moving updates to another repository or branch does not move it: it says so, and deleting the line re-derives it', async () => {
      const b = await stepBox()
      await run(b) // derives example/agentoo3 on main
      const r = await run(b, { UPDATE_REPO_URL: 'https://github.com/fork/agentoo3.git', UPDATE_BRANCH: 'dev' })
      expect(r.code).toBe(0)
      expect(await urlLines(b)).toEqual([`UPDATE_CHECK_URL=${raw('example', 'agentoo3')}`])
      expect(r.stderr).toMatch(/WARN\s+UPDATE_CHECK_URL in .* but updates follow https:\/\/github\.com\/fork\/agentoo3\.git \(dev\); keeping it/)

      await writeFile(b.envFile, (await envText(b)).replace(/^UPDATE_CHECK_URL=.*\n/m, ''))
      await run(b)
      expect(await urlLines(b)).toEqual([`UPDATE_CHECK_URL=${raw('fork', 'agentoo3', 'dev')}`])
    })

    test('a private URL with a token in its query is never printed, in whole or in part', async () => {
      const b = await stepBox()
      const priv = 'https://raw.githubusercontent.com/o/private/refs/heads/main/version.json?token=GHSAT0AAAASECRETVALUE'
      await writeFile(b.envFile, `UPDATE_CHECK_URL=${priv}\n`)
      const r = await run(b)
      expect(await envText(b)).toBe(`UPDATE_CHECK_URL=${priv}\n`)
      expect(r.stderr).toContain('https://raw.githubusercontent.com/o/private/refs/heads/main/version.json')
      expect(r.stderr + r.stdout).not.toContain('SECRETVALUE')
      expect(r.stderr + r.stdout).not.toContain('token=')
      expect(await readOr(join(b.logDir, 'install.log'))).not.toContain('SECRETVALUE')
    })
  })

  describe('a repository that is not on GitHub is left alone, and the step says so', () => {
    test.each([
      ['another host, https', 'https://git.example.com/me/agentoo3.git'],
      ['another host, scp-style', 'git@gitlab.com:me/agentoo3.git'],
      ['a local path', '/srv/repo.git'],
      ['a host that only starts with github.com', 'https://github.com.evil.example/o/r.git'],
      ['a host that only ends with github.com', 'https://notgithub.com/o/r.git'],
      ['plain http', 'http://github.com/o/r.git'],
      ['the git protocol', 'git://github.com/o/r.git'],
      ['an owner and no repository', 'https://github.com/o'],
      ['a URL below the repository', 'https://github.com/o/r/tree/main'],
      ['an owner that is a path segment', 'https://github.com/../r.git'],
      ['a repository that is a path segment', 'https://github.com/o/..'],
    ])('%s: %s', async (_label, repo) => {
      const b = await stepBox({ origin: null })
      const before = await envText(b)
      const r = await run(b, { UPDATE_REPO_URL: repo, UPDATE_BRANCH: 'main' })
      expect(r.code).toBe(0)
      expect(await envText(b)).toBe(before)
      expect(await urlLines(b)).toEqual([])
      expect(r.stderr).toMatch(/WARN\s+Updates follow .*, which is not on GitHub, so UPDATE_CHECK_URL is not set/)
      expect(r.stderr).toContain("the update check reads the project's own version.json")
      // the rest of the step is not affected
      expect(await ourUnits(b)).toHaveLength(2)
    })

    test('an existing value for such a repository is kept without a warning about GitHub', async () => {
      const b = await stepBox({ origin: 'https://git.example.com/me/agentoo3.git' })
      await writeFile(b.envFile, 'UPDATE_CHECK_URL=https://git.example.com/raw/version.json\n')
      const r = await run(b)
      expect(await envText(b)).toBe('UPDATE_CHECK_URL=https://git.example.com/raw/version.json\n')
      expect(r.stderr).not.toContain('not on GitHub')
      expect(r.stderr).not.toMatch(/WARN.*UPDATE_CHECK_URL/)
    })

    test('with no origin and nothing given there is no source at all: .env is left alone', async () => {
      const b = await stepBox({ origin: null })
      const before = await envText(b)
      const r = await run(b)
      expect(r.code).toBe(0)
      expect(await envText(b)).toBe(before)
      expect(r.stderr).toContain('No update source is configured, so UPDATE_CHECK_URL is left alone')
    })

    test('a hand-edited update.conf with a repository that cannot be a clone URL derives nothing', async () => {
      const b = await stepBox()
      await run(b)
      await writeFile(b.envFile, 'DATABASE_URL=x\n')
      await writeFile(b.conf, (await confOf(b)).replace(/^REPO_URL=.*$/m, 'REPO_URL=https://github.com/o%0a/r.git'))
      await chmod(b.conf, 0o644)
      const r = await run(b)
      expect(await urlLines(b)).toEqual([])
      expect(r.stderr).toContain('not on GitHub')
    })

    test('a hand-edited update.conf with a branch that is not a branch name derives nothing', async () => {
      const b = await stepBox()
      await run(b)
      await writeFile(b.envFile, 'DATABASE_URL=x\n')
      await writeFile(b.conf, (await confOf(b)).replace(/^BRANCH=.*$/m, 'BRANCH=main;touch pwned'))
      await chmod(b.conf, 0o644)
      await run(b)
      expect(await urlLines(b)).toEqual([])
      expect(await readOr(join(b.root, 'pwned'), 'absent')).toBe('absent')
    })
  })

  describe('--dry-run', () => {
    test('says what it would set and writes nothing: .env is byte for byte as it was', async () => {
      const b = await stepBox()
      const before = await envText(b)
      const r = await run(b, { DRY_RUN: '1' })
      expect(r.code).toBe(0)
      expect(r.stderr).toContain('[dry-run] would set UPDATE_CHECK_URL')
      expect(await envText(b)).toBe(before)
      expect(await installs(b)).toEqual([])
      expect(r.calls.filter(([, n]) => n === 'systemctl')).toEqual([])
    })

    test('does not create a .env that is not there', async () => {
      const b = await stepBox()
      await rm(b.envFile)
      await run(b, { DRY_RUN: '1' })
      expect(await readOr(b.envFile, 'none')).toBe('none')
    })

    test('UPDATE_CHECK_URL in the process environment is not what is written: only update.conf decides', async () => {
      const b = await stepBox()
      await run(b, { UPDATE_CHECK_URL: 'http://127.0.0.1:1/x.json' })
      expect(await urlLines(b)).toEqual([`UPDATE_CHECK_URL=${raw('example', 'agentoo3')}`])
    })
  })
})

// ======================================================= what is printed ====
//
// update.conf is readable by everyone, and the terminal and the install log are
// kept: no credential may reach any of them, whether it came from a URL the
// operator typed, from the checkout's origin or from a hand edit of update.conf.
// The rule is scripts/lib/common.sh's strip_url_credentials (and is checked
// against the API's and the updater's in update-strip-credentials.test.ts).

describe('credentials never reach update.conf, the terminal or the log', () => {
  const SECRET = 'S3CRETvalue0123'
  const everything = async (b: StepBox, r: Out) =>
    [r.stdout, r.stderr, await readOr(join(b.logDir, 'install.log')), await readOr(b.conf), await readOr(b.envFile)].join('\n')

  test.each([
    ['a password with an unencoded @', `https://me:p@ss${SECRET}@github.com/o/r.git`],
    ['a password with a #', `https://me:pa#${SECRET}@github.com/o/r.git`],
    ['a token as the user', `https://${SECRET}@github.com/o/r.git`],
  ])('UPDATE_REPO_URL with %s is stored without any of it, and the update check is still derived', async (_l, url) => {
    const b = await stepBox({ origin: null })
    const r = await run(b, { UPDATE_REPO_URL: url, UPDATE_BRANCH: 'main' })
    expect(r.code).toBe(0)
    expect(await confOf(b)).toContain('\nREPO_URL=https://github.com/o/r.git\n')
    expect(await everything(b, r)).not.toContain(SECRET)
    expect(await readFile(b.envFile, 'utf8')).toContain('UPDATE_CHECK_URL=https://raw.githubusercontent.com/o/r/refs/heads/main/version.json')
  })

  test('an explicit URL this installer will not store is refused without echoing its credentials', async () => {
    const b = await stepBox({ origin: null })
    const r = await run(b, { UPDATE_REPO_URL: `https://me:${SECRET}@host.example/with space`, UPDATE_BRANCH: 'main' })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('not a repository URL')
    expect(await everything(b, r)).not.toContain(SECRET)
    expect(await readOr(b.conf, 'none')).toBe('none')
  })

  test('an origin carrying credentials is stored without them and printed without them', async () => {
    const b = await stepBox({ origin: `https://deploy:${SECRET}@github.com/o/r.git` })
    const r = await run(b)
    expect(await confOf(b)).toContain('\nREPO_URL=https://github.com/o/r.git\n')
    expect(await everything(b, r)).not.toContain(SECRET)
  })

  describe('a hand-edited update.conf that carries one', () => {
    async function editedConf(): Promise<StepBox> {
      const b = await stepBox()
      await run(b)
      await writeFile(b.conf, (await confOf(b)).replace(/^REPO_URL=.*$/m, `REPO_URL=https://deploy:${SECRET}@github.com/example/agentoo3.git`))
      await chmod(b.conf, 0o644)
      await writeFile(b.envFile, 'DATABASE_URL=x\n')
      await rm(b.logDir, { recursive: true, force: true })
      await mkdir(b.logDir, { recursive: true })
      return b
    }

    test('is left as it is, never printed, and the operator is told it is world-readable', async () => {
      const b = await editedConf()
      const before = await confOf(b)
      const r = await run(b)
      expect(r.code).toBe(0)
      expect(await confOf(b)).toBe(before)
      expect(r.stdout + r.stderr + (await readOr(join(b.logDir, 'install.log')))).not.toContain(SECRET)
      expect(r.stderr).toMatch(/WARN\s+The REPO_URL in .* carries credentials, and that file is readable by everyone/)
      expect(r.stderr).toContain('UPDATE_GITHUB_TOKEN')
    })

    test('is still read as GitHub: the update check is derived from the stripped URL, and no stored value is "different" because of a password', async () => {
      const b = await editedConf()
      const r = await run(b)
      expect(await readFile(b.envFile, 'utf8')).toContain('UPDATE_CHECK_URL=https://raw.githubusercontent.com/example/agentoo3/refs/heads/main/version.json')
      expect(r.stderr).not.toContain("This checkout's origin is")
      expect(r.stderr).not.toContain('not on GitHub')
    })

    test('a rewrite caused by an explicit branch prints nothing of it either', async () => {
      const b = await editedConf()
      const r = await run(b, { UPDATE_BRANCH: 'dev' })
      expect(r.code).toBe(0)
      expect(r.stdout + r.stderr + (await readOr(join(b.logDir, 'install.log')))).not.toContain(SECRET)
      expect(await confOf(b)).toContain('\nBRANCH=dev\n')
    })
  })
})

// ===================================================== ssh login names ====

describe('an ssh remote keeps its login user', () => {
  // GitHub answers only the user `git` over ssh. update.conf with the `git@`
  // stripped is a connection as whoever runs ssh (root, for the updater).
  test.each([
    ['an ssh:// origin', 'ssh://git@github.com/o/r.git', 'ssh://git@github.com/o/r.git'],
    ['an ssh:// origin with a port', 'ssh://git@github.com:2222/o/r.git', 'ssh://git@github.com:2222/o/r.git'],
    ['a user that is not git', 'ssh://deploy@git.example.com/o/r.git', 'ssh://deploy@git.example.com/o/r.git'],
    ['scp-style', 'git@github.com:o/r.git', 'git@github.com:o/r.git'],
    ['a password, which is a credential', 'ssh://git:hunter2@github.com/o/r.git', 'ssh://github.com/o/r.git'],
  ])('%s', async (_l, origin, stored) => {
    const b = await stepBox({ origin })
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await confOf(b)).toContain(`\nREPO_URL=${stored}\n`)
    expect(await confOf(b)).not.toContain('hunter2')
    expect(r.stdout + r.stderr).not.toContain('hunter2')
  })

  test('the same through UPDATE_REPO_URL, and the core.sshCommand of the checkout is still taken for it', async () => {
    const b = await stepBox({ origin: 'ssh://git@github.com/o/r.git' })
    await gitIn(b.checkout, b.root, 'config', 'core.sshCommand', 'ssh -i /home/agentoo/.ssh/deploy_key')
    const r = await run(b, { UPDATE_REPO_URL: 'ssh://git@github.com/o/r.git' })
    expect(r.code).toBe(0)
    expect(await confOf(b)).toContain('\nREPO_URL=ssh://git@github.com/o/r.git\n')
    expect(await readFile(b.envF, 'utf8')).toBe('GIT_SSH_COMMAND=ssh -i /home/agentoo/.ssh/deploy_key\n')
  })
})

// ======================================== a branch this file cannot hold ====
//
// update.conf holds bare KEY=VALUE lines that three programs read (this step, the
// root updater and the API) with a deliberately plain character set; the updater
// puts the branch into a refspec and a git directory as root. git accepts more
// than that (fix+1, issue#42, fonctionnalité), and a URL for one would need
// percent-encoding, so nothing is stored or derived for such a branch. Quoting
// the value would need all three readers, and the validation in the root
// updater, to change together, for branches nobody has asked updates to follow.
// What matters here is that one of them being checked out cannot abort an install.

describe('a branch update.conf cannot hold', () => {
  test.each(['fix+1', 'issue#42', 'fonctionnalité', 'a=b'])(
    'the checkout being on %s is a warning: nothing stored or derived, and the rest of the step still runs',
    async (branch) => {
      const b = await stepBox({ branch })
      const envBefore = await readFile(b.envFile, 'utf8')
      const r = await run(b)
      expect(r.code).toBe(0)
      expect(r.stderr).toContain(`WARN  The branch '${branch}' is not one this installer will store`)
      expect(r.stderr).toContain('UPDATE_REPO_URL=<url> UPDATE_BRANCH=<branch>')
      expect(await readOr(b.conf, 'none')).toBe('none')
      expect(await readFile(b.envFile, 'utf8')).toBe(envBefore)
      // the updater and its units are installed all the same
      expect(await ourUnits(b)).toEqual(['agentoo-update.path', 'agentoo-update.service'])
      expect(await exists(b.libexec)).toBe(true)
    },
  )

  test('naming it yourself is still an error: you asked for something that cannot be stored', async () => {
    const b = await stepBox()
    const r = await run(b, { UPDATE_BRANCH: 'fix+1' })
    expect(r.code).not.toBe(0)
    expect(r.stderr).toMatch(/'fix\+1' is not a branch name this installer will store/)
    expect(await readOr(b.conf, 'none')).toBe('none')
  })

  test('naming a good one while the checkout is on a bad one stores the good one', async () => {
    const b = await stepBox({ branch: 'fix+1' })
    const r = await run(b, { UPDATE_BRANCH: 'main' })
    expect(r.code).toBe(0)
    expect(await confOf(b)).toContain('\nBRANCH=main\n')
  })

  test('an already stored conf is kept when the checkout moves to one: the usual "keeping the stored one"', async () => {
    const b = await stepBox()
    await run(b)
    const stored = await confOf(b)
    await gitIn(b.checkout, b.root, 'switch', '-q', '-c', 'fix+1')
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await confOf(b)).toBe(stored)
    expect(r.stderr).toMatch(/WARN\s+This checkout is on 'fix\+1' but .* follows 'main'; keeping the stored one/)
  })

  test('an origin that is not a URL this installer stores is a warning too, when it came from the checkout', async () => {
    const b = await stepBox({ origin: 'https://github.com/o/r.git?ref=x' })
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/WARN\s+'https:\/\/github\.com\/o\/r\.git\?ref=x' is not a repository URL this installer will store/)
    expect(await readOr(b.conf, 'none')).toBe('none')
    expect(await ourUnits(b)).toHaveLength(2)
  })
})
