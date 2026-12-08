// Independent checks on install.sh's --role/--hub (Phase 0), next to
// install-roles.test.ts: the routes an operator could take around the release
// gate, the test seam's visibility, --list against the installer it replaced,
// step_requires_role's placement in the real step scripts, and every way a
// --hub value carrying credentials could reach the terminal or the log.
//
// Same sandbox as the other install tests (install-fixtures.ts): fakes first
// on PATH, every path a temp dir, step scripts replaced by stubs that log
// themselves. Nothing here touches the machine.

import { chmod, copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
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
import { OLD_COMMIT, oldSourceAvailable } from './phase-0-verify-old-code'

setDefaultTimeout(90_000)
afterAll(cleanupInstallBoxes)

const INSTALL = join(REPO, 'install.sh')
const SEAM_NAME = 'AGENTOO_TEST_ALLOW_UNRELEASED_ROLE'

async function stepTable(text: string) {
  return [...text.matchAll(/^ {2}"([a-z]+):([0-9]{2}-[a-z0-9-]+\.sh):(?:[a-z,]+:)?(.+)"$/gm)].map((m) => ({
    name: m[1] as string,
    file: m[2] as string,
  }))
}

/** A checkout whose libraries are the given ones and whose steps are stubs. */
async function checkout(b: InstallBox, libs: { common: string; config: string; install: string }) {
  const root = join(b.root, `checkout-${Math.random().toString(36).slice(2)}`)
  await mkdir(join(root, 'scripts', 'lib'), { recursive: true })
  await writeFile(join(root, 'scripts', 'lib', 'common.sh'), libs.common)
  await writeFile(join(root, 'scripts', 'lib', 'config.sh'), libs.config)
  await writeFile(join(root, 'install.sh'), libs.install)
  await chmod(join(root, 'install.sh'), 0o755)
  const stepsLog = join(b.fake, 'steps.log')
  for (const s of await stepTable(libs.install)) {
    await writeFile(
      join(root, 'scripts', s.file),
      `#!/usr/bin/env bash\nprintf '%s\\n' '${s.name}' >>'${stepsLog}'\n`,
    )
    await chmod(join(root, 'scripts', s.file), 0o755)
  }
  return { root, stepsLog }
}

const CURRENT = async () => ({
  common: await readFile(COMMON, 'utf8'),
  config: await readFile(CONFIG, 'utf8'),
  install: await readFile(INSTALL, 'utf8'),
})

async function box(stored?: string) {
  const b = await makeInstallBox()
  const c = await checkout(b, await CURRENT())
  if (stored !== undefined) await writeFile(b.settings, stored, { mode: 0o600 })
  return { b, c }
}

const run = (b: InstallBox, root: string, args: string[], env: Record<string, string> = {}) =>
  exec(b, [BASH, join(root, 'install.sh'), ...args], { AGENTOO_REPO_ROOT: root, ...env }, {
    omitEnv: ['REPO_ROOT', 'AGENTOO_INSTALL_PID'],
  })

async function expectGated(b: InstallBox, c: { stepsLog: string }, r: Out, role: string, settings = '') {
  expect({ code: r.code, gate: r.stderr.includes(`The ${role} role cannot be installed yet`) }).toEqual({
    code: 1,
    gate: true,
  })
  expect(await readOr(c.stepsLog)).toBe('')
  expect(r.names).toEqual([])
  expect(await sandboxBlocked(b)).toBe('')
  expect(await readOr(b.settings, '')).toBe(settings)
  expect(await readOr(b.lock, 'absent')).toBe('absent')
}

// ================================================================ the gate ===

describe('the release gate holds on every route around it', () => {
  const ROUTES: Array<[string, string[], Record<string, string>, string | undefined]> = [
    ['INSTALL_ROLE=node in the environment', ['--yes'], { INSTALL_ROLE: 'node' }, undefined],
    ['INSTALL_ROLE=node in the environment, with --resume', ['--yes', '--resume'], { INSTALL_ROLE: 'node' }, undefined],
    ['a remembered node, plain re-run', ['--yes'], {}, 'INSTALL_ROLE=node\n'],
    ['a remembered node, --resume', ['--yes', '--resume'], {}, 'INSTALL_ROLE=node\n'],
    ['a remembered node, --only backend', ['--yes', '--only', 'backend'], {}, 'INSTALL_ROLE=node\n'],
    ['a remembered node, --from backend', ['--yes', '--from', 'backend'], {}, 'INSTALL_ROLE=node\n'],
    ['--role node --resume', ['--yes', '--role', 'node', '--resume'], {}, undefined],
    ['--role node --only backend', ['--yes', '--role', 'node', '--only', 'backend'], {}, undefined],
    ['--role node --from backend', ['--yes', '--role', 'node', '--from', 'backend'], {}, undefined],
    ['--role node --from nginx (a step outside the role)', ['--yes', '--role', 'node', '--from', 'nginx'], {}, undefined],
    ['--role node --from summary (the last step)', ['--yes', '--role', 'node', '--from', 'summary'], {}, undefined],
    ['--role both --role node (the last one wins)', ['--yes', '--role', 'both', '--role', 'node'], {}, undefined],
    ['DRY_RUN=0 in the environment', ['--yes', '--role', 'node'], { DRY_RUN: '0' }, undefined],
    ['DRY_RUN empty in the environment', ['--yes', '--role', 'node'], { DRY_RUN: '' }, undefined],
    ['the updater\'s own invocation, on a box remembered as node', ['--yes', '--skip', 'upgrade'], { AGENTOO_UPDATE_RUN: '1', AGENTOO_UPDATE_PROTOCOL: '1' }, 'INSTALL_ROLE=node\n'],
    ['--verbose', ['--yes', '--verbose', '--role', 'node'], {}, undefined],
  ]
  for (const [label, args, env, stored] of ROUTES) {
    test(label, async () => {
      const { b, c } = await box(stored)
      await expectGated(b, c, await run(b, c.root, args, env), 'node', stored ?? '')
    })
  }

  test.each([['true'], ['yes'], ['01'], [' 1'], ['1 '], ['on'], ['2']])(
    `${SEAM_NAME}=%j is not the seam: still gated`,
    async (value) => {
      const { b, c } = await box()
      await expectGated(b, c, await run(b, c.root, ['--yes', '--role', 'node'], { [SEAM_NAME]: value }), 'node')
    },
  )

  test(`${SEAM_NAME}=1 written into settings.env is not read from there`, async () => {
    const stored = `INSTALL_ROLE=node\n${SEAM_NAME}=1\n`
    const { b, c } = await box(stored)
    await expectGated(b, c, await run(b, c.root, ['--yes']), 'node', stored)
  })

  test('a remembered hub is gated just the same', async () => {
    const { b, c } = await box('INSTALL_ROLE=hub\n')
    await expectGated(b, c, await run(b, c.root, ['--yes', '--resume']), 'hub', 'INSTALL_ROLE=hub\n')
  })
})

// =============================================================== the seam ===

describe('the test seam is not in anything an operator reads', () => {
  async function filesUnder(dir: string, ext: RegExp): Promise<string[]> {
    const out: string[] = []
    for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
      const parent = (entry as unknown as { parentPath?: string; path?: string }).parentPath ?? (entry as unknown as { path: string }).path
      const full = join(parent, entry.name)
      if (entry.isFile() && ext.test(entry.name) && !full.includes('node_modules')) out.push(full)
    }
    return out
  }

  test('no document, changelog, script or frontend source names it', async () => {
    const files = [
      join(REPO, 'README.md'),
      join(REPO, 'backend', 'README.md'),
      join(REPO, 'CHANGELOG.md'),
      join(REPO, 'CHANGELOG.ru.md'),
      join(REPO, 'bootstrap.sh'),
      ...(await filesUnder(join(REPO, 'docs'), /\.md$/)),
      ...(await filesUnder(join(REPO, 'scripts'), /./)),
      ...(await filesUnder(join(REPO, 'frontend', 'src'), /\.(ts|tsx|md|json)$/)),
    ]
    const mentions: string[] = []
    for (const f of files) if ((await readOr(f)).includes(SEAM_NAME)) mentions.push(f)
    expect(mentions).toEqual([])
  })

  test('in install.sh it appears only in comments and in the gate condition itself', async () => {
    const lines = (await readFile(INSTALL, 'utf8')).split('\n').filter((l) => l.includes(SEAM_NAME))
    const code = lines.filter((l) => !l.trimStart().startsWith('#'))
    expect(code).toHaveLength(1)
    expect(code[0]).toMatch(/^if \(\( ! DRY_RUN \)\) && \[\[ .*"\$\{AGENTOO_TEST_ALLOW_UNRELEASED_ROLE:-\}" != 1 \]\]; then$/)
  })

  test('--help, --list, a dry run and the gate message do not print it', async () => {
    const { b, c } = await box()
    const outputs = [
      await run(b, c.root, ['--help']),
      await run(b, c.root, ['--list', '--role', 'node']),
      await run(b, c.root, ['--dry-run', '--role', 'node']),
      await run(b, c.root, ['--yes', '--role', 'hub']),
    ]
    for (const r of outputs) expect(r.stdout + r.stderr).not.toContain(SEAM_NAME)
    expect(await readOr(join(b.logDir, 'install.log'))).not.toContain(SEAM_NAME)
  })
})

// ================================================================= --list ===

describe.skipIf(!oldSourceAvailable())(`--list under both, against the installer at ${OLD_COMMIT}`, () => {
  const show = (path: string) => {
    const r = Bun.spawnSync(['git', 'show', `${OLD_COMMIT}:${path}`], { cwd: REPO, stdout: 'pipe' })
    if (r.exitCode !== 0) throw new Error(`git show ${path} failed`)
    return r.stdout.toString()
  }

  async function listOf(libs: { common: string; config: string; install: string }) {
    const b = await makeInstallBox()
    const c = await checkout(b, libs)
    const r = await run(b, c.root, ['--list'])
    expect(r.code).toBe(0)
    return r.stderr.split('\n')
  }

  test('every row is the old row with the roles column inserted, and nothing else changed', async () => {
    const before = await listOf({
      common: show('scripts/lib/common.sh'),
      config: show('scripts/lib/config.sh'),
      install: show('install.sh'),
    })
    const after = await listOf(await CURRENT())
    const rowsBefore = before.filter((l) => l.startsWith('  '))
    const rowsAfter = after.filter((l) => l.startsWith('  '))
    expect(rowsAfter).toHaveLength(rowsBefore.length)

    const roles = new Map(
      [...(await readFile(INSTALL, 'utf8')).matchAll(/^ {2}"([a-z]+):[^:]+:([a-z,]+):/gm)].map((m) => [m[1], m[2]]),
    )
    rowsBefore.forEach((old, i) => {
      const name = old.slice(2).split(' ')[0] as string
      const inserted = `${old.slice(0, 13)}${(roles.get(name) ?? '?').padEnd(9)} ${old.slice(13)}`
      expect(rowsAfter[i]).toBe(inserted)
    })

    // What install-https.test.ts and install-repo-root.test.ts read: the names.
    const names = (lines: string[]) => [...lines.join('\n').matchAll(/^ {2}(\S+) /gm)].map((m) => m[1])
    expect(names(after)).toEqual(names(before))

    // Outside the rows: only the heading gained "(role: both)".
    const rest = (lines: string[]) => lines.filter((l) => !l.startsWith('  '))
    expect(rest(after)).toEqual(rest(before).map((l) => (l === 'Steps:' ? 'Steps: (role: both)' : l)))
  })
})

// ===================================================== step_requires_role ===

describe('step_requires_role in the real step scripts', () => {
  const callers = async () => {
    const out: Array<{ file: string; lines: string[]; call: number; config: number }> = []
    for (const file of (await readdir(join(REPO, 'scripts'))).filter((f) => /^\d{2}-.*\.sh$/.test(f)).sort()) {
      const lines = (await readFile(join(REPO, 'scripts', file), 'utf8')).split('\n')
      const call = lines.findIndex((l) => /^\s*step_requires_role\b/.test(l))
      if (call === -1) continue
      out.push({ file, lines, call, config: lines.findIndex((l) => /^\. "\$_dir\/lib\/config\.sh"$/.test(l)) })
    }
    return out
  }

  test('ten scripts call it, each after sourcing config.sh, with only blank lines or comments between', async () => {
    const found = await callers()
    expect(found.map((f) => f.file)).toEqual([
      '30-install-python.sh', '40-install-node.sh', '55-install-claude-code.sh', '57-install-playwright.sh',
      '62-install-redis.sh', '65-install-docker.sh', '66-install-nginx.sh', '68-setup-backend.sh',
      '70-setup-frontend.sh', '85-configure-https.sh',
    ])
    for (const f of found) {
      expect({ file: f.file, configFirst: f.config !== -1 && f.config < f.call }).toEqual({ file: f.file, configFirst: true })
      const between = f.lines.slice(f.config + 1, f.call).filter((l) => l.trim() && !l.trim().startsWith('#'))
      expect({ file: f.file, between }).toEqual({ file: f.file, between: [] })
    }
  })

  // Each script cut off just after its step_requires_role line: the libraries,
  // the call, then a marker. Under both — by remembered role, by environment,
  // and with nothing at all — it must say nothing and carry on.
  for (const [label, stored, env] of [
    ['nothing remembered, nothing set', undefined, {}],
    ['both remembered', 'INSTALL_ROLE=both\n', {}],
    ['INSTALL_ROLE=both exported, as install.sh does', undefined, { INSTALL_ROLE: 'both' }],
    ['INSTALL_ROLE=both exported over a remembered node', 'INSTALL_ROLE=node\n', { INSTALL_ROLE: 'both' }],
  ] as const) {
    test(`silent under both (${label}), in every script that calls it`, async () => {
      for (const f of await callers()) {
        const b = await makeInstallBox()
        if (stored) await writeFile(b.settings, stored)
        await mkdir(join(b.root, 'scripts', 'lib'), { recursive: true })
        await copyFile(COMMON, join(b.root, 'scripts', 'lib', 'common.sh'))
        await copyFile(CONFIG, join(b.root, 'scripts', 'lib', 'config.sh'))
        const cut = join(b.root, 'scripts', f.file)
        await writeFile(cut, `${f.lines.slice(0, f.call + 1).join('\n')}\necho REACHED\n`)
        const r = await exec(b, [BASH, cut], { DRY_RUN: '1', ...env })
        expect({ file: f.file, code: r.code, stdout: r.stdout, stderr: r.stderr }).toEqual({
          file: f.file,
          code: 0,
          stdout: 'REACHED\n',
          stderr: '',
        })
      }
    })
  }

  test('common.sh on its own, under set -u, defines the role helpers without running anything', async () => {
    const b = await makeInstallBox()
    const r = await exec(b, [BASH, '-c', `set -Eeuo pipefail; . '${COMMON}'; declare -F step_requires_role role_runs role_valid hub_address_valid >/dev/null && echo OK`])
    expect({ code: r.code, stdout: r.stdout, stderr: r.stderr }).toEqual({ code: 0, stdout: 'OK\n', stderr: '' })
  })
})

// =================================================================== --hub ===

describe('a --hub value with credentials never reaches the terminal or the log', () => {
  const SECRET = 's3cret-pw-7f1c'
  const VALUES = [
    `http://user:${SECRET}@hub.example`,
    `https://user:${SECRET}@hub.example:8101`,
    `user:${SECRET}@hub.example`,
    `${SECRET}@hub.example`,
    `https://hub.example/?token=${SECRET}`,
    `https://hub.example#${SECRET}`,
  ]

  async function expectNoSecret(b: InstallBox, r: Out) {
    expect(r.stdout + r.stderr).not.toContain(SECRET)
    expect(await readOr(join(b.logDir, 'install.log'))).not.toContain(SECRET)
    expect(await readOr(b.settings)).not.toContain(SECRET)
  }

  for (const value of VALUES) {
    test(`--hub ${JSON.stringify(value)}: refused under every role and mode, never echoed`, async () => {
      const { b, c } = await box()
      for (const args of [
        ['--dry-run', '--role', 'node'],
        ['--yes', '--role', 'node'],
        ['--list', '--role', 'node'],
        ['--dry-run', '--role', 'hub'],
        ['--yes'],
        ['--verbose', '--dry-run', '--role', 'node'],
      ]) {
        const r = await run(b, c.root, [...args, '--hub', value])
        expect(r.code).toBe(2)
        await expectNoSecret(b, r)
      }
      const env = await run(b, c.root, ['--dry-run', '--role', 'node'], { HUB_URL: value })
      expect(env.code).toBe(2)
      await expectNoSecret(b, env)
    })
  }

  test('a remembered hub address that carries a credential is refused without being shown', async () => {
    const stored = `INSTALL_ROLE=node\nHUB_URL=http://user:${SECRET}@hub.example\n`
    const { b, c } = await box(stored)
    for (const args of [['--dry-run'], ['--list'], ['--yes', '--resume']]) {
      const r = await run(b, c.root, args)
      expect(r.code).not.toBe(0)
      expect(r.stdout + r.stderr).not.toContain(SECRET)
      expect(await readOr(join(b.logDir, 'install.log'))).not.toContain(SECRET)
    }
  })

  // `--hub=<value>`, the other common way to pass an option's value, is not a
  // form install.sh accepts. It must still not write the value it refuses.
  test('--hub=<value with a credential> is refused without echoing the value', async () => {
    const { b, c } = await box()
    const r = await run(b, c.root, ['--dry-run', '--role', 'node', `--hub=http://user:${SECRET}@hub.example`])
    expect(r.code).toBe(2)
    await expectNoSecret(b, r)
  })
})

// The checks above all run the real install.sh; this one guards the harness: a
// box with no role remembered and none given still installs both, so a gate
// failure above cannot be an installer that refuses everything.
test('control: a plain real run in the same sandbox installs both', async () => {
  const { b, c } = await box()
  const r = await run(b, c.root, ['--yes'])
  expect(r.code).toBe(0)
  expect((await readOr(c.stepsLog)).split('\n').filter(Boolean)).toHaveLength(20)
  expect(await readOr(b.settings)).toContain('INSTALL_ROLE=both')
  expect(harness).toBeDefined()
})
