// Independent verification of what scripts/75-setup-updater.sh does for the
// merged update check: it derives UPDATE_CHECK_URL into the install's .env from
// update.conf's GitHub repository and branch (only ever adding, never changing a
// line), and it takes down the agentoo-update-check.{timer,path,service} units a
// pre-release build installed, without touching agentoo-update.{service,path}.
//
// The step runs for real in install-fixtures' sandbox: every path a temp dir,
// fakes first on PATH, sudo and systemctl recorded rather than run. Nothing here
// reaches the network, systemd or anything outside the sandbox.
//
// The derived URL is also handed to the backend's own env.ts in a child process,
// because a value the installer writes that the API then refuses to boot with
// would take the whole install down at the next restart.

import { chmod, copyFile, lstat, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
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

const BACKEND = join(REPO, 'backend')

interface StepBox extends InstallBox {
  checkout: string
  conf: string
  envF: string
  state: string
  logs: string
  libexec: string
  unitDir: string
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

/** A checkout holding the real step and its libraries, on `branch`, with `origin`. */
async function stepBox(opts: { origin?: string | null; branch?: string } = {}): Promise<StepBox> {
  const b = (await makeInstallBox()) as StepBox
  b.checkout = join(b.root, 'checkout')
  b.conf = join(b.root, 'etc', 'update.conf')
  b.envF = join(b.root, 'etc', 'update.env')
  b.state = join(b.root, 'var-lib', 'update')
  b.logs = join(b.root, 'var-log', 'update')
  b.libexec = join(b.root, 'libexec', 'agentoo', 'agentoo-update')
  b.unitDir = join(b.root, 'units')
  await mkdir(join(b.checkout, 'scripts', 'lib'), { recursive: true })
  await mkdir(join(b.checkout, 'scripts', 'update'), { recursive: true })
  await copyFile(COMMON, join(b.checkout, 'scripts', 'lib', 'common.sh'))
  await copyFile(CONFIG, join(b.checkout, 'scripts', 'lib', 'config.sh'))
  await copyFile(join(REPO, 'scripts', '75-setup-updater.sh'), join(b.checkout, 'scripts', '75-setup-updater.sh'))
  await copyFile(join(REPO, 'scripts', 'update', 'agentoo-update'), join(b.checkout, 'scripts', 'update', 'agentoo-update'))
  await gitIn(b.checkout, b.root, 'init', '-q', '-b', opts.branch ?? 'main')
  await writeFile(join(b.checkout, 'version.json'), '{"major":1,"minor":0,"build":1}\n')
  await gitIn(b.checkout, b.root, 'add', '-A')
  await gitIn(b.checkout, b.root, 'commit', '-q', '-m', 'x')
  const origin = opts.origin === undefined ? 'https://github.com/example/agentoo3.git' : opts.origin
  if (origin) await gitIn(b.checkout, b.root, 'remote', 'add', 'origin', origin)
  return b
}

const run = (b: StepBox, env: Record<string, string> = {}): Promise<Out> =>
  exec(b, [BASH, join(b.checkout, 'scripts', '75-setup-updater.sh')], {
    REPO_ROOT: b.checkout,
    UPDATE_CONF_FILE: b.conf,
    UPDATE_ENV_FILE: b.envF,
    UPDATE_STATE_DIR: b.state,
    UPDATE_LOG_DIR: b.logs,
    UPDATE_LIBEXEC: b.libexec,
    SYSTEMD_UNIT_DIR: b.unitDir,
    ...env,
  })

const raw = (owner: string, repo: string, branch = 'main') =>
  `https://raw.githubusercontent.com/${owner}/${repo}/refs/heads/${branch}/version.json`
const envText = (b: StepBox) => readFile(b.envFile, 'utf8')
const urlLines = async (b: StepBox) =>
  (await envText(b)).split('\n').filter((l) => /^\s*UPDATE_CHECK_URL=/.test(l))
const systemctlCalls = (r: Out) => r.calls.filter(([, n]) => n === 'systemctl').map(([, , a]) => a)

/** Every file the installer's own log writes under the box, concatenated. */
async function installLogs(b: StepBox): Promise<string> {
  let all = ''
  for (const name of await readdir(b.logDir).catch(() => [] as string[])) {
    all += await readOr(join(b.logDir, name))
  }
  return all
}

/** Everything a reader other than root could see that this step produced. */
async function everythingVisible(b: StepBox, r: Out): Promise<string> {
  return [r.stdout, r.stderr, await installLogs(b), await envText(b), await readOr(b.conf)].join('\n')
}

/** Every path under `dir` with its type, mode and content: a snapshot to compare. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  async function walk(d: string) {
    for (const name of await readdir(d)) {
      const p = join(d, name)
      const s = await lstat(p)
      const key = relative(dir, p)
      if (s.isSymbolicLink()) out[key] = `link`
      else if (s.isDirectory()) {
        out[key] = `dir ${(s.mode & 0o7777).toString(8)}`
        await walk(p)
      } else out[key] = `file ${(s.mode & 0o7777).toString(8)} ${await readFile(p, 'utf8')}`
    }
  }
  await walk(dir)
  return out
}

/** Parses `url` as UPDATE_CHECK_URL with the backend's real env.ts, in a child process. */
async function backendAccepts(url: string): Promise<{ ok: boolean; value: string; stderr: string }> {
  const probe = `const { env } = await import(${JSON.stringify(join(BACKEND, 'src', 'env.ts'))}); process.stdout.write(env.UPDATE_CHECK_URL)`
  const p = Bun.spawn(['bun', '-e', probe], {
    cwd: '/tmp',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '/tmp',
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://unused',
      REDIS_URL: 'redis://unused',
      UPDATE_CHECK_URL: url,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [value, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ])
  return { ok: code === 0, value, stderr }
}

// ============================================== GitHub remote forms ====

describe('UPDATE_CHECK_URL is derived from the checkout\'s GitHub origin, with no credential anywhere', () => {
  const SECRET = 'ghs_S3CRETtokenVALUE0123456789'
  test.each([
    ['https with an x-access-token userinfo', `https://x-access-token:${SECRET}@github.com/Org-1/Repo.name.git`, raw('Org-1', 'Repo.name')],
    ['https with the token as the user', `https://${SECRET}@github.com/o/r.git`, raw('o', 'r')],
    ['https with a percent-encoded password', `https://me:${SECRET}%21x@github.com/o/r`, raw('o', 'r')],
    ['scp-style', 'git@github.com:o/r.git', raw('o', 'r')],
    ['ssh:// with a user', 'ssh://git@github.com/o/r.git', raw('o', 'r')],
    ['ssh:// with a user and a port', 'ssh://git@github.com:2222/o/r', raw('o', 'r')],
  ])('%s', async (_label, origin, expected) => {
    const b = await stepBox({ origin })
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await urlLines(b)).toEqual([`UPDATE_CHECK_URL=${expected}`])
    expect(await everythingVisible(b, r)).not.toContain(SECRET)
    expect(await sandboxBlocked(b)).toBe('')
    // and the backend boots with it, unchanged
    const parsed = await backendAccepts(expected)
    expect(parsed).toMatchObject({ ok: true, value: expected })
  })

  test('(update.conf, predates the merge) the same through UPDATE_REPO_URL, with a password containing an unencoded @', async () => {
    // Not valid URL syntax, but what an operator pastes. Whatever is kept, no
    // fragment of the password may reach update.conf (0644), .env or the log.
    const b = await stepBox({ origin: null })
    const r = await run(b, { UPDATE_REPO_URL: 'https://me:p@ssSECRETTAIL@github.com/o/r.git', UPDATE_BRANCH: 'main' })
    expect(await everythingVisible(b, r)).not.toContain('SECRETTAIL')
    expect(await everythingVisible(b, r)).not.toContain('p@ss')
  })

  test('(update.conf, predates the merge) an ssh:// origin keeps its login user: the updater fetches as root, and GitHub only answers the user git', async () => {
    // `ssh://git@github.com/o/r.git` with the `git@` stripped is a connection
    // as whatever user runs ssh — root, for the updater — which GitHub refuses.
    // A user with no password is not a credential.
    const b = await stepBox({ origin: 'ssh://git@github.com/o/r.git' })
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await readFile(b.conf, 'utf8')).toContain('\nREPO_URL=ssh://git@github.com/o/r.git\n')
  })

  /** An installed box whose update.conf the operator then edited to carry a token. */
  async function confWithToken(): Promise<StepBox> {
    const b = await stepBox()
    await run(b)
    await writeFile(b.envFile, 'DATABASE_URL=x\n')
    const conf = (await readFile(b.conf, 'utf8')).replace(
      /^REPO_URL=.*$/m,
      `REPO_URL=https://deploy:${SECRET}@github.com/example/agentoo3.git`,
    )
    await writeFile(b.conf, conf)
    await chmod(b.conf, 0o644)
    await rm(join(b.logDir), { recursive: true, force: true })
    await mkdir(b.logDir, { recursive: true })
    return b
  }
  /** The lines the UPDATE_CHECK_URL derivation (new with the merge) prints. */
  const derivationLines = (text: string) =>
    text.split('\n').filter((l) => /UPDATE_CHECK_URL|update check|not on GitHub|releases of the project/.test(l))

  test('a credential written into update.conf by hand: the UPDATE_CHECK_URL derivation never prints it, nor writes it to .env', async () => {
    const b = await confWithToken()
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(derivationLines([r.stdout, r.stderr, await installLogs(b)].join('\n')).filter((l) => l.includes(SECRET))).toEqual([])
    expect(await envText(b)).not.toContain(SECRET)
  })

  test('a credential written into update.conf by hand: the rest of the step (the stored-conf messages) never prints it either', async () => {
    const b = await confWithToken()
    const r = await run(b)
    const others = [r.stdout, r.stderr, await installLogs(b)]
      .join('\n')
      .split('\n')
      .filter((l) => !derivationLines(l).length)
    expect(others.filter((l) => l.includes(SECRET))).toEqual([])
  })
})

// ===================================================== branch names ====

describe('branch names', () => {
  test.each([
    ['one slash', 'feature/x'],
    ['several slashes', 'user/topic/deep-one'],
    ['dots, hyphens, underscores', 'v1.2_rc.3-final'],
    ['a slash and dots', 'release/1.6.x'],
  ])('%s (%s): kept as written after refs/heads/, and accepted by env.ts', async (_label, branch) => {
    const b = await stepBox({ branch })
    const r = await run(b)
    expect(r.code).toBe(0)
    const expected = raw('example', 'agentoo3', branch)
    expect(await urlLines(b)).toEqual([`UPDATE_CHECK_URL=${expected}`])
    expect(await backendAccepts(expected)).toMatchObject({ ok: true, value: expected })
  })

  test.each([
    ['a plus sign', 'fix+1'],
    ['a hash', 'issue#42'],
    ['non-ASCII', 'fonctionnalité'],
  ])('a checkout on a valid git branch with %s (%s) the installer will not store: the step still completes, nothing is derived', async (_label, branch) => {
    // `git check-ref-format` accepts all three. A URL would need them
    // percent-encoded, so not deriving one is right; but the branch was not
    // asked for by anyone, it is just what the checkout is on, and the rest of
    // the step (and of the install, which stops at a failed step) should not
    // depend on it — the way an origin it cannot tell is a warning, not a stop.
    const b = await stepBox({ branch })
    const before = await envText(b)
    const r = await run(b)
    expect({ code: r.code, stderr: r.code === 0 ? '' : r.stderr.split('\n').filter((l) => /ERR|die|not a branch/i.test(l)) }).toEqual({ code: 0, stderr: '' })
    expect(await envText(b)).toBe(before)
  })
})

// ============================================= an existing value is kept ====

describe('a line already in .env is never changed, whatever it holds', () => {
  test.each([
    ['blank', 'UPDATE_CHECK_URL=\n'],
    ['empty double quotes', 'UPDATE_CHECK_URL=""\n'],
    ['empty single quotes', "UPDATE_CHECK_URL=''\n"],
    ['a mock server', 'UPDATE_CHECK_URL=http://127.0.0.1:9000/version.json\n'],
    ['a private URL with a token', 'UPDATE_CHECK_URL=https://raw.githubusercontent.com/o/p/refs/heads/main/version.json?token=GHSATSECRET\n'],
    ['the line twice', 'UPDATE_CHECK_URL=http://a.example/v.json\nX=1\nUPDATE_CHECK_URL=http://b.example/v.json\n'],
    ['CRLF line endings', 'DATABASE_URL=x\r\nUPDATE_CHECK_URL=http://a.example/v.json\r\n'],
    ['CRLF and blank', 'DATABASE_URL=x\r\nUPDATE_CHECK_URL=\r\n'],
  ])('%s: byte for byte, on a normal run, a second run and during an update run', async (_label, body) => {
    const b = await stepBox()
    await writeFile(b.envFile, body)
    for (const env of [{}, {}, { AGENTOO_UPDATE_RUN: '1' }] as Record<string, string>[]) {
      const r = await run(b, env)
      expect(r.code).toBe(0)
      expect(await envText(b)).toBe(body)
      expect([r.stdout, r.stderr, await installLogs(b)].join('\n')).not.toContain('GHSATSECRET')
    }
  })
})

// ====================================================== not GitHub ====

describe('a repository that is not on GitHub leaves UPDATE_CHECK_URL unset, with a warning', () => {
  test.each([
    ['GitLab over https', 'https://gitlab.com/o/r.git'],
    ['Bitbucket, scp-style', 'git@bitbucket.org:o/r.git'],
    ['a GitHub Enterprise host', 'ssh://git@github.example.com/o/r.git'],
    ['a local mirror', 'file:///srv/agentoo3.git'],
    ['a credential-carrying non-GitHub URL', 'https://u:NOTGHSECRET@git.example.com/o/r.git'],
  ])('%s', async (_label, origin) => {
    const b = await stepBox({ origin })
    const before = await envText(b)
    const r = await run(b)
    expect(r.code).toBe(0)
    expect(await envText(b)).toBe(before)
    expect(r.stderr).toMatch(/WARN\s+Updates follow .*, which is not on GitHub, so UPDATE_CHECK_URL is not set/)
    expect(await everythingVisible(b, r)).not.toContain('NOTGHSECRET')
  })
})

// ========================================================= dry run ====

describe('--dry-run changes nothing anywhere', () => {
  const LEGACY = ['agentoo-update-check.timer', 'agentoo-update-check.path', 'agentoo-update-check.service']

  test.each([
    ['a first install', async (_b: StepBox) => {}, {}],
    ['a box with the retired units and no UPDATE_CHECK_URL', async (b: StepBox) => {
      await mkdir(b.unitDir, { recursive: true })
      for (const n of LEGACY) await writeFile(join(b.unitDir, n), '[Unit]\n')
    }, {}],
    ['UPDATE_ENABLE=0 on an installed box', async (b: StepBox) => {
      await run(b)
    }, { UPDATE_ENABLE: '0' }],
  ] as [string, (b: StepBox) => Promise<void>, Record<string, string>][])('%s: the whole sandbox is byte-identical, and nothing was called', async (_label, prepare, env) => {
    const b = await stepBox()
    await prepare(b)
    await rm(join(b.fake, 'calls.log'), { force: true })
    await rm(join(b.fake, 'install.log'), { force: true })
    const before = await snapshot(b.root)
    const r = await run(b, { DRY_RUN: '1', ...env })
    expect(r.code).toBe(0)
    const after = await snapshot(b.root)
    // the fakes' own call log is the only thing allowed to appear
    delete after['fakestate/calls.log']
    for (const k of Object.keys(after)) if (k.startsWith('logs/')) delete after[k]
    for (const k of Object.keys(before)) if (k.startsWith('logs/')) delete before[k]
    expect(after).toEqual(before)
    expect(systemctlCalls(r)).toEqual([])
    // `sudo -n true` (require_root's probe) is the one privileged call a dry run may make
    expect(r.calls.filter(([, n, a]) => n === 'install' || (n === 'sudo' && a !== '-n true'))).toEqual([])
  })
})

// ===================================================== retired units ====

describe('the retired agentoo-update-check units', () => {
  const LEGACY = ['agentoo-update-check.timer', 'agentoo-update-check.path', 'agentoo-update-check.service']

  test('a masked one (a symlink to /dev/null) and a dangling one are removed too, and /dev/null is untouched', async () => {
    const b = await stepBox()
    await mkdir(b.unitDir, { recursive: true })
    await symlink('/dev/null', join(b.unitDir, 'agentoo-update-check.timer'))
    await symlink(join(b.root, 'gone'), join(b.unitDir, 'agentoo-update-check.path'))
    await writeFile(join(b.unitDir, 'agentoo-update-check.service'), '[Unit]\n')
    const r = await run(b)
    expect(r.code).toBe(0)
    expect((await readdir(b.unitDir)).filter((n) => n.startsWith('agentoo-update-check'))).toEqual([])
    expect((await stat('/dev/null')).isCharacterDevice()).toBe(true)
    expect(await sandboxBlocked(b)).toBe('')
  })

  test('units whose names only look alike are not touched', async () => {
    const b = await stepBox()
    await mkdir(b.unitDir, { recursive: true })
    const lookalikes = [
      'agentoo-update-checker.service',
      'agentoo-update-check@.service',
      'agentoo-update.timer',
      'my-agentoo-update-check.timer',
    ]
    for (const n of lookalikes) await writeFile(join(b.unitDir, n), `[Unit]\nDescription=${n}\n`)
    const r = await run(b)
    expect(r.code).toBe(0)
    for (const n of lookalikes) expect(await readFile(join(b.unitDir, n), 'utf8')).toBe(`[Unit]\nDescription=${n}\n`)
    expect(systemctlCalls(r).join('\n')).not.toMatch(/checker|check@|agentoo-update\.timer|my-agentoo/)
  })

  test('idempotent: a second and third run leave the unit directory byte-identical and call nothing about them', async () => {
    const b = await stepBox()
    await mkdir(b.unitDir, { recursive: true })
    for (const n of LEGACY) await writeFile(join(b.unitDir, n), '[Unit]\n')
    await run(b)
    const first = await snapshot(b.unitDir)
    for (let i = 0; i < 2; i++) {
      await rm(join(b.fake, 'calls.log'), { force: true })
      const r = await run(b)
      expect(r.code).toBe(0)
      expect(await snapshot(b.unitDir)).toEqual(first)
      expect(systemctlCalls(r).join('\n')).not.toContain('update-check')
      expect(r.stderr).not.toContain('retired')
    }
  })

  test('agentoo-update.service and .path are never disabled, stopped, restarted or removed while the retired ones go', async () => {
    const b = await stepBox()
    await run(b) // an installed box: both units exist
    const service = await readFile(join(b.unitDir, 'agentoo-update.service'), 'utf8')
    const path = await readFile(join(b.unitDir, 'agentoo-update.path'), 'utf8')
    for (const n of LEGACY) await writeFile(join(b.unitDir, n), '[Unit]\n')
    await rm(join(b.fake, 'calls.log'), { force: true })
    for (const env of [{}, { AGENTOO_UPDATE_RUN: '1' }] as Record<string, string>[]) {
      for (const n of LEGACY) await writeFile(join(b.unitDir, n), '[Unit]\n')
      const r = await run(b, env)
      expect(r.code).toBe(0)
      for (const c of systemctlCalls(r)) {
        if (!/agentoo-update\.(service|path)\b/.test(c)) continue
        expect(c).toBe('enable --now agentoo-update.path')
      }
      expect(await readFile(join(b.unitDir, 'agentoo-update.service'), 'utf8')).toBe(service)
      expect(await readFile(join(b.unitDir, 'agentoo-update.path'), 'utf8')).toBe(path)
    }
  })

  test('the removal never goes through a path outside the unit directory', async () => {
    const b = await stepBox()
    await mkdir(b.unitDir, { recursive: true })
    for (const n of LEGACY) await writeFile(join(b.unitDir, n), '[Unit]\n')
    const r = await run(b)
    const removals = r.calls.filter(([, n, a]) => (n === 'sudo' || n === 'rm') && /\brm\b/.test(`${n} ${a}`) && a.includes('update-check'))
    expect(removals.length).toBeGreaterThan(0)
    for (const [, , a] of removals) {
      for (const word of a.split(/\s+/).filter((w) => w.includes('update-check'))) {
        expect(word.startsWith(`${b.unitDir}/agentoo-update-check.`)).toBe(true)
      }
    }
    expect(await sandboxBlocked(b)).toBe('')
  })
})

// ======================================== env.ts and the shapes it allows ====

describe("the backend's env.ts", () => {
  test('accepts the shape every derived URL has, for owners, names and branches at the edges of what is derived', async () => {
    for (const url of [
      raw('a', 'b'),
      raw('My-Org.x_y', 'repo.name_x-y'),
      raw('o', 'r', 'a/b/c/d'),
      raw('o', 'r', 'v1.2_rc.3-final'),
    ]) {
      expect(await backendAccepts(url)).toMatchObject({ ok: true, value: url })
    }
  })

  test('positive control: it refuses a URL that is not http(s), so the probe can tell', async () => {
    const r = await backendAccepts('git@github.com:o/r.git')
    expect(r.ok).toBe(false)
    expect(r.stderr).toContain('UPDATE_CHECK_URL must be an http(s) URL')
  })
})
