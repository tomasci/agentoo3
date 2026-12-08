// install.sh's --role hub|node|both and the roles column of its step table
// (docs/hub-and-nodes-plan.md, "Installer per role"): which steps each role
// runs, how --only/--skip/--from/--list meet it, how the role is remembered, the
// release gate that lets only `both` be installed in this release, and
// step_requires_role, which keeps a step script run on its own from acting on a
// box whose role leaves it out.
//
// Nothing here touches the machine. The real install.sh runs with
// AGENTOO_REPO_ROOT pointing at a throwaway checkout whose scripts/lib is a
// copy of the real one and whose step scripts are stubs that only log
// themselves (the step table is read from install.sh, so it cannot drift). PATH
// is the sandbox's fakes plus a short list of userland tools, as in the other
// install tests, and every path install.sh writes (settings, lock, logs) is a
// temp dir. A real run of a role other than `both` is refused by the release
// gate; the few tests that need one use AGENTOO_TEST_ALLOW_UNRELEASED_ROLE=1,
// install.sh's test seam for exactly that, and still only run stubs.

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

setDefaultTimeout(90_000)
afterAll(cleanupInstallBoxes)

const INSTALL = join(REPO, 'install.sh')
const SEAM = { AGENTOO_TEST_ALLOW_UNRELEASED_ROLE: '1' }

// The table from the brief, spelled out so a wrong role in install.sh fails
// here instead of being copied into the expectation.
const ALL = [
  'preflight', 'upgrade', 'swap', 'utils', 'python', 'node', 'bun', 'claude', 'playwright',
  'postgres', 'redis', 'tailscale', 'docker', 'nginx', 'backend', 'frontend', 'update', 'ufw',
  'https', 'summary',
]
const NODE_ONLY = ['python', 'node', 'claude', 'playwright', 'redis', 'docker', 'backend']
const HUB_ONLY = ['nginx', 'frontend', 'https']
const SHARED = ALL.filter((s) => !NODE_ONLY.includes(s) && !HUB_ONLY.includes(s))
const STEPS_OF = {
  both: ALL,
  hub: ALL.filter((s) => !NODE_ONLY.includes(s)),
  node: ALL.filter((s) => !HUB_ONLY.includes(s)),
} as const

interface TableStep {
  name: string
  file: string
  roles: string[]
  descr: string
}

/** Every entry of the STEPS array in the real install.sh, in order. */
async function table(): Promise<TableStep[]> {
  const text = await readFile(INSTALL, 'utf8')
  return [...text.matchAll(/^ {2}"([a-z]+):([0-9]{2}-[a-z0-9-]+\.sh):([a-z,]+):(.+)"$/gm)].map(
    (m) => ({
      name: m[1] as string,
      file: m[2] as string,
      roles: (m[3] as string).split(','),
      descr: m[4] as string,
    }),
  )
}

interface Checkout {
  root: string
  stepsLog: string
}

/** A checkout in the sandbox: real libraries, stub steps that log themselves. */
async function checkout(b: InstallBox): Promise<Checkout> {
  const root = join(b.root, 'checkout')
  await mkdir(join(root, 'scripts', 'lib'), { recursive: true })
  await copyFile(COMMON, join(root, 'scripts', 'lib', 'common.sh'))
  await copyFile(CONFIG, join(root, 'scripts', 'lib', 'config.sh'))
  const stepsLog = join(b.fake, 'steps.log')
  for (const s of await table()) {
    await writeFile(
      join(root, 'scripts', s.file),
      [
        '#!/usr/bin/env bash',
        'set -Eeuo pipefail',
        '_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"',
        '. "$_dir/lib/common.sh"',
        '. "$_dir/lib/config.sh"',
        // The settings file as this step sees it: a role remembered "at the start" is there for the first one.
        `printf '%s role=%s dry=%s settings=[%s]\\n' '${s.name}' "\${INSTALL_ROLE-unset}" "\${DRY_RUN:-0}" "$(tr '\\n' ' ' <"$SETTINGS_FILE" 2>/dev/null || true)" >>'${stepsLog}'`,
        `[[ "\${STUB_FAIL_STEP:-}" != '${s.name}' ]] || { echo 'stub failing on purpose' >&2; exit 7; }`,
        '',
      ].join('\n'),
    )
    await chmod(join(root, 'scripts', s.file), 0o755)
  }
  return { root, stepsLog }
}

const install = (b: InstallBox, c: Checkout, args: string[], env: Record<string, string> = {}) =>
  exec(
    b,
    [BASH, INSTALL, ...args],
    { AGENTOO_REPO_ROOT: c.root, ...env },
    { omitEnv: ['REPO_ROOT', 'AGENTOO_INSTALL_PID'] },
  )

const stepLines = async (c: Checkout) => (await readOr(c.stepsLog)).split('\n').filter(Boolean)
const stepsRun = async (c: Checkout) => (await stepLines(c)).map((l) => l.split(' ')[0] as string)
const settingsOf = (b: InstallBox) => readOr(b.settings, '')
const setting = async (b: InstallBox, key: string) =>
  (await settingsOf(b))
    .split('\n')
    .find((l) => l.startsWith(`${key}=`))
    ?.slice(key.length + 1)

/** A sandbox plus a checkout, with the settings file seeded when `stored` is given. */
async function box(stored?: string) {
  const b = await makeInstallBox()
  const c = await checkout(b)
  if (stored !== undefined) await writeFile(b.settings, stored, { mode: 0o600 })
  return { b, c }
}

/** Nothing was written (settings as given, no lock taken) and nothing real was reached. */
async function expectNoWrites(b: InstallBox, settings = '') {
  expect(await sandboxBlocked(b)).toBe('')
  expect(await settingsOf(b)).toBe(settings)
  expect(await readOr(b.lock, 'absent')).toBe('absent')
}

/** As above, and no step ran and no fake in the sandbox was called. */
async function expectUntouched(b: InstallBox, c: Checkout, r: Out, settings = '') {
  expect(await stepsRun(c)).toEqual([])
  expect(r.names).toEqual([])
  await expectNoWrites(b, settings)
}

// ============================================================== the table ====

describe('the step table', () => {
  test('has four fields per step, in the order the plan gives, with the roles of the plan', async () => {
    const steps = await table()
    expect(steps.map((s) => s.name)).toEqual(ALL)
    for (const s of steps) {
      expect(s.descr.length).toBeGreaterThan(5)
      expect([...s.roles].sort()).toEqual(
        NODE_ONLY.includes(s.name) ? ['node'] : HUB_ONLY.includes(s.name) ? ['hub'] : ['hub', 'node'],
      )
    }
    expect(SHARED).toEqual([
      'preflight', 'upgrade', 'swap', 'utils', 'bun', 'postgres', 'tailscale', 'update', 'ufw', 'summary',
    ])
  })

  test('the step scripts are named in the table and exist', async () => {
    const files = new Set(await readdir(join(REPO, 'scripts')))
    for (const s of await table()) expect(files.has(s.file)).toBe(true)
  })

  test('every role-specific step script calls step_requires_role first, with its own role; shared ones never do', async () => {
    for (const s of await table()) {
      const lines = (await readFile(join(REPO, 'scripts', s.file), 'utf8')).split('\n')
      const calls = lines.filter((l) => l.startsWith('step_requires_role'))
      if (s.roles.length === 2) {
        expect(calls).toEqual([])
        continue
      }
      expect(calls).toEqual([`step_requires_role ${s.roles[0]}`])
      // The first statement after the libraries are sourced, before anything is logged or asked for.
      const sourced = lines.findIndex((l) => l === '. "$_dir/lib/config.sh"')
      expect(sourced).toBeGreaterThan(-1)
      const next = lines.slice(sourced + 1).find((l) => l.trim() !== '' && !l.trim().startsWith('#'))
      expect(next).toBe(`step_requires_role ${s.roles[0]}`)
    }
  })

  test('step_descr and its siblings read a description that has colons in it', async () => {
    const text = await readFile(INSTALL, 'utf8')
    const defs = text
      .split('\n')
      .filter((l) => /^step_(name|file|roles|descr)\(\)/.test(l))
      .join('\n')
    expect(defs.split('\n')).toHaveLength(4)
    const b = await makeInstallBox()
    const r = await exec(b, [
      BASH,
      '-c',
      `${defs}\ne='a:10-a.sh:hub,node:Does this: and that (see http://x:80/y)'\n` +
        'printf "%s|%s|%s|%s" "$(step_name "$e")" "$(step_file "$e")" "$(step_roles "$e")" "$(step_descr "$e")"',
    ])
    expect(r.stdout).toBe('a|10-a.sh|hub,node|Does this: and that (see http://x:80/y)')
  })

  test('an entry in the old three-field format stops the installer instead of never running', async () => {
    const { b, c } = await box()
    const text = (await readFile(INSTALL, 'utf8')).replace(
      '"docker:65-install-docker.sh:node:Docker',
      '"docker:65-install-docker.sh:Docker',
    )
    expect(text).not.toBe(await readFile(INSTALL, 'utf8'))
    const copy = join(b.root, 'install-old-format.sh')
    await writeFile(copy, text)
    const r = await exec(b, [BASH, copy, '--list'], { AGENTOO_REPO_ROOT: c.root }, { omitEnv: ['REPO_ROOT'] })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain("STEPS entry 'docker'")
    expect(r.stderr).toContain('name:script:roles:description')
  })
})

// ================================================================ --list =====

describe('--list', () => {
  /** What install-https.test.ts and install-repo-root.test.ts read: the name off each "  name  …" row. */
  const names = (stderr: string) => [...stderr.matchAll(/^ {2}(\S+)\s/gm)].map((m) => m[1] as string)
  const row = (stderr: string, name: string) => stderr.split('\n').find((l) => l.startsWith(`  ${name} `)) ?? ''

  test('under both: every step, in order, with its roles, none marked', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--list'])
    expect(r.code).toBe(0)
    expect(names(r.stderr)).toEqual(ALL)
    expect(r.stderr).toContain('Steps:')
    expect(r.stderr).toContain('(role: both)')
    expect(r.stderr).not.toContain('not in the')
    for (const s of await table()) {
      expect(row(r.stderr, s.name)).toMatch(new RegExp(`^ {2}${s.name} +${s.roles.join(',')} {1,}\\S`))
      expect(row(r.stderr, s.name)).toEndWith(s.descr)
    }
    expect(await stepsRun(c)).toEqual([])
  })

  test('--list --role node marks exactly the hub-only steps, and the rows keep their shape', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--list', '--role', 'node'])
    expect(r.code).toBe(0)
    expect(names(r.stderr)).toEqual(ALL)
    expect(r.stderr).toContain('(role: node)')
    const marked = ALL.filter((n) => row(r.stderr, n).includes('(not in the node role)'))
    expect(marked).toEqual(HUB_ONLY)
    expect(await stepsRun(c)).toEqual([])
  })

  test('--list --role hub marks exactly the node-only steps', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--role', 'hub', '--list'])
    expect(r.code).toBe(0)
    const marked = ALL.filter((n) => row(r.stderr, n).includes('(not in the hub role)'))
    expect(marked).toEqual(NODE_ONLY)
  })

  test('the option order does not matter, and --list never runs or validates anything else', async () => {
    const { b, c } = await box()
    const first = await install(b, c, ['--list', '--role', 'node', '--only', 'not-a-step'])
    const last = await install(b, c, ['--only', 'not-a-step', '--role', 'node', '--list'])
    expect(first.code).toBe(0)
    expect(last.code).toBe(0)
    expect(first.stderr).toBe(last.stderr)
  })

  test('uses the remembered role when none is given', async () => {
    const { b, c } = await box('INSTALL_ROLE=hub\n')
    const r = await install(b, c, ['--list'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('(role: hub)')
    expect(r.stderr).toContain('Using remembered INSTALL_ROLE=hub')
  })

  test('a role that is not hub, node or both is refused before the list is shown', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--list', '--role', 'worker'])
    expect(r.code).toBe(2)
    expect(r.stderr).not.toContain('Steps:')
  })
})

// =================================================== which steps each role runs =

describe('a dry run runs exactly the steps of its role, in order', () => {
  for (const role of ['hub', 'node', 'both'] as const) {
    test(`--dry-run --role ${role}`, async () => {
      const { b, c } = await box()
      const r = await install(b, c, ['--dry-run', '--role', role])
      expect(r.code).toBe(0)
      expect(await stepsRun(c)).toEqual([...STEPS_OF[role]])
      for (const l of await stepLines(c)) expect(l).toContain(`role=${role} dry=1`)
      const left = ALL.length - STEPS_OF[role].length
      expect(r.stderr).toContain(`${STEPS_OF[role].length} step(s) run, 0 skipped`)
      expect(r.stderr).toContain(left ? `${left} outside the ${role} role` : 'Done in')
      if (left === 0) expect(r.stderr).not.toContain('outside the')
      expect(r.stderr).toContain(`role ${role}`)
      if (role === 'both') expect(r.stderr).not.toContain('Preview of the')
      else expect(r.stderr).toContain(`Preview of the ${role} role: this release installs only --role both`)
      await expectNoWrites(b)
    })
  }

  test('INSTALL_ROLE in the environment is the same as --role', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--dry-run'], { INSTALL_ROLE: 'node' })
    expect(r.code).toBe(0)
    expect(await stepsRun(c)).toEqual([...STEPS_OF.node])
  })

  test('DRY_RUN=1 in the environment, with a role, is a dry run too', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--role', 'hub'], { DRY_RUN: '1' })
    expect(r.code).toBe(0)
    expect(await stepsRun(c)).toEqual([...STEPS_OF.hub])
    expect(await settingsOf(b)).toBe('')
  })

  test('--role wins over INSTALL_ROLE, and both win over the remembered role', async () => {
    const { b, c } = await box('INSTALL_ROLE=hub\n')
    const r = await install(b, c, ['--dry-run', '--role', 'node'], { INSTALL_ROLE: 'both' })
    expect(r.code).toBe(0)
    expect(await stepsRun(c)).toEqual([...STEPS_OF.node])
    const env = await install(b, c, ['--dry-run'], { INSTALL_ROLE: 'node' })
    expect(env.code).toBe(0)
    expect((await stepsRun(c)).slice(STEPS_OF.node.length)).toEqual([...STEPS_OF.node])
  })

  test('with nothing given and nothing remembered the role is both', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--dry-run'], { INSTALL_ROLE: '' })
    expect(r.code).toBe(0)
    expect(await stepsRun(c)).toEqual(ALL)
  })
})

// ================================================ --only, --skip and --from ====

describe('--only, --skip and --from under a role', () => {
  test('--only a step outside the role dies, naming the step and the role, and runs nothing', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--dry-run', '--only', 'docker', '--role', 'hub'])
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain("Step 'docker' is not part of the hub role")
    expect(r.stderr).toContain('--list --role hub')
    expect(await stepsRun(c)).toEqual([])
  })

  test('one step outside the role in a --only list is enough to refuse it', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--dry-run', '--only', 'utils,nginx,bun', '--role', 'node'])
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain("Step 'nginx' is not part of the node role")
    expect(await stepsRun(c)).toEqual([])
  })

  test('--only steps inside the role run, in table order', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--dry-run', '--only', 'ufw,nginx,bun', '--role', 'hub'])
    expect(r.code).toBe(0)
    expect(await stepsRun(c)).toEqual(['bun', 'nginx', 'ufw'])
  })

  test('a typo still dies as an unknown step, not as a role mismatch', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--dry-run', '--only', 'dockr', '--role', 'node'])
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain("Unknown step 'dockr'")
  })

  test('under both, --only takes any step', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--dry-run', '--only', 'docker,nginx'])
    expect(r.code).toBe(0)
    expect(await stepsRun(c)).toEqual(['docker', 'nginx'])
  })

  test('--skip a step outside the role is a no-op; --skip one inside still skips it', async () => {
    const { b, c } = await box()
    const noop = await install(b, c, ['--dry-run', '--role', 'hub', '--skip', 'docker,python'])
    expect(noop.code).toBe(0)
    expect(await stepsRun(c)).toEqual([...STEPS_OF.hub])
    expect(noop.stderr).toContain(`${STEPS_OF.hub.length} step(s) run, 0 skipped, 7 outside the hub role`)
    const real = await install(b, c, ['--dry-run', '--role', 'hub', '--skip', 'docker,utils'])
    expect(real.code).toBe(0)
    expect((await stepsRun(c)).slice(STEPS_OF.hub.length)).toEqual(STEPS_OF.hub.filter((s) => s !== 'utils'))
  })

  test('--skip of a step that does not exist still dies', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--dry-run', '--role', 'hub', '--skip', 'dockr'])
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain("Unknown step 'dockr'")
  })

  test('--from a step outside the role starts at its position and runs the in-role steps after it', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--dry-run', '--role', 'node', '--from', 'nginx'])
    expect(r.code).toBe(0)
    expect(await stepsRun(c)).toEqual(['backend', 'update', 'ufw', 'summary'])
    const hub = await install(b, c, ['--dry-run', '--role', 'hub', '--from', 'python'])
    expect(hub.code).toBe(0)
    expect((await stepsRun(c)).slice(4)).toEqual(['bun', 'postgres', 'tailscale', 'nginx', 'frontend', 'update', 'ufw', 'https', 'summary'])
  })

  test('--from a step inside the role is as it was', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--dry-run', '--role', 'node', '--from', 'docker'])
    expect(r.code).toBe(0)
    expect(await stepsRun(c)).toEqual(['docker', 'backend', 'update', 'ufw', 'summary'])
  })

  test('--resume skips the steps already done, within the role', async () => {
    const { b, c } = await box()
    for (const s of ['preflight', 'python', 'nginx']) await writeFile(join(b.stateDir, `step-${s}.done`), 'x\n')
    const r = await install(b, c, ['--dry-run', '--role', 'node', '--resume'])
    expect(r.code).toBe(0)
    expect(await stepsRun(c)).toEqual(STEPS_OF.node.filter((s) => s !== 'preflight' && s !== 'python'))
  })
})

// ================================================================ --role ======

describe('--role validation', () => {
  test.each([['x'], ['worker'], ['Node'], ['hub,node'], ['both '], ['']])(
    '--role %j is refused with exit 2 before anything runs',
    async (value) => {
      const { b, c } = await box()
      const r = await install(b, c, ['--dry-run', '--role', value])
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('Use hub, node or both')
      await expectUntouched(b, c, r)
    },
  )

  test('--role with no value is refused with exit 2', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--role'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('--role needs hub, node or both')
  })

  test('INSTALL_ROLE=x in the environment is refused with exit 2, on a real run too', async () => {
    const { b, c } = await box()
    for (const args of [['--dry-run'], ['--yes'], ['--list']]) {
      const r = await install(b, c, args, { INSTALL_ROLE: 'x' })
      expect(r.code).toBe(2)
    }
    await expectUntouched(b, c, await install(b, c, ['--yes'], { INSTALL_ROLE: 'x' }))
  })

  test('a value with an escape sequence in it is quoted, not echoed raw', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--dry-run'], { INSTALL_ROLE: 'x\u001b[31mred' })
    expect(r.code).toBe(2)
    expect(r.stderr).not.toContain('\u001b')
  })

  test('a remembered value that is not a role stops the run and names the file', async () => {
    const { b, c } = await box('INSTALL_ROLE=bogus\n')
    for (const args of [['--dry-run'], ['--list'], ['--yes', '--role', 'both']]) {
      const r = await install(b, c, args)
      expect(r.code).toBe(1)
      expect(r.stderr).toContain(b.settings)
      expect(r.stderr).toContain('is not hub, node or both')
    }
    expect(await stepsRun(c)).toEqual([])
  })
})

// ============================================================ the release gate =

describe('the release gate: a real run installs only both', () => {
  for (const role of ['node', 'hub'] as const) {
    test(`a real run with --role ${role} dies before any step, the lock or any write`, async () => {
      const { b, c } = await box()
      const r = await install(b, c, ['--yes', '--role', role])
      expect(r.code).toBe(1)
      expect(r.stderr).toContain(`The ${role} role cannot be installed yet`)
      expect(r.stderr).toContain('hub/node split')
      expect(r.stderr).toContain('docs/hub-and-nodes-plan.md')
      expect(r.stderr).toContain('this release installs --role both')
      expect(r.stderr).toContain(`--dry-run with --role ${role}`)
      expect(r.stderr).toContain('Nothing was done')
      await expectUntouched(b, c, r)
    })
  }

  test('through INSTALL_ROLE as well, and for a partial run', async () => {
    const { b, c } = await box()
    const env = await install(b, c, ['--yes'], { INSTALL_ROLE: 'node' })
    expect(env.code).toBe(1)
    const only = await install(b, c, ['--only', 'utils', '--role', 'hub'])
    expect(only.code).toBe(1)
    const from = await install(b, c, ['--from', 'bun', '--role', 'node'])
    expect(from.code).toBe(1)
    await expectUntouched(b, c, from)
  })

  test('a box whose remembered role is not both is stopped too, with no flag', async () => {
    const { b, c } = await box('INSTALL_ROLE=node\n')
    const r = await install(b, c, ['--yes'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('The node role cannot be installed yet')
    await expectUntouched(b, c, r, 'INSTALL_ROLE=node\n')
  })

  test('on a box that is both, --role node is stopped by the gate, not reported as a role change', async () => {
    const { b, c } = await box('INSTALL_ROLE=both\n')
    const r = await install(b, c, ['--yes', '--role', 'node'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('cannot be installed yet')
    expect(r.stderr).not.toContain('cannot be changed')
    await expectUntouched(b, c, r, 'INSTALL_ROLE=both\n')
  })

  test('--dry-run and --list with either role are allowed', async () => {
    const { b, c } = await box()
    for (const role of ['hub', 'node']) {
      expect((await install(b, c, ['--dry-run', '--role', role])).code).toBe(0)
      expect((await install(b, c, ['--list', '--role', role])).code).toBe(0)
    }
  })

  test('both is installed: every step runs, with the role exported to it', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--yes'])
    expect(r.code).toBe(0)
    expect(await stepsRun(c)).toEqual(ALL)
    for (const l of await stepLines(c)) expect(l).toContain('role=both dry=0')
    expect(r.stderr).toMatch(/Done in \d+s — 20 step\(s\) run, 0 skipped\./)
  })
})

// ======================================================== remembering the role =

describe('the role is remembered at the start of a real run', () => {
  test('a real run writes INSTALL_ROLE=both, and the first step already sees it', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--yes', '--only', 'preflight,utils'])
    expect(r.code).toBe(0)
    expect(await setting(b, 'INSTALL_ROLE')).toBe('both')
    const [first] = await stepLines(c)
    expect(first).toContain('settings=[INSTALL_ROLE=both ]')
    expect((await stat(b.settings)).mode & 0o777).toBe(0o600)
  })

  test('so a run that fails part-way has remembered it, and the resumed run recalls it', async () => {
    const { b, c } = await box()
    const failed = await install(b, c, ['--yes'], { STUB_FAIL_STEP: 'docker' })
    expect(failed.code).toBe(7)
    expect(await setting(b, 'INSTALL_ROLE')).toBe('both')
    const resumed = await install(b, c, ['--yes', '--from', 'docker'])
    expect(resumed.code).toBe(0)
    expect(resumed.stderr).toContain('Using remembered INSTALL_ROLE=both')
  })

  test('a dry run writes nothing: no settings file, with the flag or the environment', async () => {
    const { b, c } = await box()
    for (const r of [
      await install(b, c, ['--dry-run']),
      await install(b, c, ['--dry-run', '--role', 'node']),
      await install(b, c, ['--dry-run', '--role', 'hub', '--hub', 'hub.example']),
      await install(b, c, [], { DRY_RUN: '1' }),
      await install(b, c, ['--list', '--role', 'node']),
    ]) {
      expect(r.code).toBe(0)
    }
    expect(await readOr(b.settings, 'absent')).toBe('absent')
  })

  test('a dry run leaves a remembered role as it was', async () => {
    const { b, c } = await box('INSTALL_ROLE=hub\n')
    expect((await install(b, c, ['--dry-run', '--role', 'both'])).code).toBe(0)
    expect(await settingsOf(b)).toBe('INSTALL_ROLE=hub\n')
  })

  test('a plain re-run keeps what was remembered (test seam: a role other than both)', async () => {
    const { b, c } = await box()
    const first = await install(b, c, ['--yes', '--role', 'node', '--hub', 'hub.example:8101'], SEAM)
    expect(first.code).toBe(0)
    expect(await setting(b, 'INSTALL_ROLE')).toBe('node')
    expect(await setting(b, 'HUB_URL')).toBe('hub.example:8101')
    expect(await stepsRun(c)).toEqual([...STEPS_OF.node])
    for (const l of await stepLines(c)) expect(l).toContain('role=node')
    const again = await install(b, c, ['--yes', '--only', 'utils,backend'], SEAM)
    expect(again.code).toBe(0)
    expect(again.stderr).toContain('Using remembered INSTALL_ROLE=node')
    expect(again.stderr).toContain('Using remembered HUB_URL=hub.example:8101')
    expect((await stepsRun(c)).slice(-2)).toEqual(['utils', 'backend'])
    expect((await stepLines(c)).at(-1)).toContain('role=node')
  })

  test('a failed node run is resumed as a node (test seam)', async () => {
    const { b, c } = await box()
    const failed = await install(b, c, ['--yes', '--role', 'node'], { ...SEAM, STUB_FAIL_STEP: 'backend' })
    expect(failed.code).toBe(7)
    expect(failed.stderr).toContain('--from backend')
    expect(await setting(b, 'INSTALL_ROLE')).toBe('node')
    const resumed = await install(b, c, ['--yes', '--from', 'backend'], SEAM)
    expect(resumed.code).toBe(0)
    const run = await stepsRun(c)
    expect(run.slice(run.lastIndexOf('backend'))).toEqual(['backend', 'update', 'ufw', 'summary'])
  })

  test('the role is the only thing install.sh asks about: no prompt, no terminal read', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--yes'], { PROMPT_TTY: join(b.root, 'no-such-tty') })
    expect(r.code).toBe(0)
    expect(r.stderr).not.toMatch(/\[y\/N\]|\?\s/)
  })
})

// =============================================================== role changes ==

describe('changing the role of a box that already has one', () => {
  test('hub -> both is allowed (a real run, no seam: both passes the gate)', async () => {
    const { b, c } = await box('INSTALL_ROLE=hub\n')
    const r = await install(b, c, ['--yes', '--role', 'both'])
    expect(r.code).toBe(0)
    expect(await setting(b, 'INSTALL_ROLE')).toBe('both')
    expect(await stepsRun(c)).toEqual(ALL)
  })

  test('the same role again is allowed (test seam)', async () => {
    const { b, c } = await box('INSTALL_ROLE=node\n')
    const r = await install(b, c, ['--yes', '--role', 'node'], SEAM)
    expect(r.code).toBe(0)
    expect(await setting(b, 'INSTALL_ROLE')).toBe('node')
  })

  test.each([
    ['node', 'hub'],
    ['node', 'both'],
    ['both', 'hub'],
    ['both', 'node'],
    ['hub', 'node'],
  ])('%s -> %s dies, naming both roles, and changes nothing (test seam)', async (from, to) => {
    const { b, c } = await box(`INSTALL_ROLE=${from}\n`)
    const r = await install(b, c, ['--yes', '--role', to], SEAM)
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(`role is '${from}'`)
    expect(r.stderr).toContain(`changed to '${to}'`)
    expect(r.stderr).toContain('only the same role, or hub -> both')
    await expectUntouched(b, c, r, `INSTALL_ROLE=${from}\n`)
  })

  test('node -> both dies without the seam as well: only the gate is out of the way for both', async () => {
    const { b, c } = await box('INSTALL_ROLE=node\n')
    const r = await install(b, c, ['--yes', '--role', 'both'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain("role is 'node'")
    expect(r.stderr).toContain("changed to 'both'")
    await expectUntouched(b, c, r, 'INSTALL_ROLE=node\n')
  })

  test('INSTALL_ROLE in the environment is a change like --role', async () => {
    const { b, c } = await box('INSTALL_ROLE=node\n')
    const r = await install(b, c, ['--yes'], { ...SEAM, INSTALL_ROLE: 'hub' })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain("changed to 'hub'")
  })

  test('a dry run of another role on a box that has one previews it, and warns that a real run would refuse', async () => {
    const { b, c } = await box('INSTALL_ROLE=both\n')
    const r = await install(b, c, ['--dry-run', '--role', 'node'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('A real run would refuse this')
    expect(r.stderr).toContain("role is 'both'")
    expect(await stepsRun(c)).toEqual([...STEPS_OF.node])
    expect(await settingsOf(b)).toBe('INSTALL_ROLE=both\n')
  })

  test('a plain dry run on a box that has a role gives no warning', async () => {
    const { b, c } = await box('INSTALL_ROLE=both\n')
    const r = await install(b, c, ['--dry-run'])
    expect(r.code).toBe(0)
    expect(r.stderr).not.toContain('would refuse')
  })
})

// ================================================================== --hub ======

const VALID_HUBS = [
  'hub',
  'localhost',
  'hub.example.com',
  'Hub.Example.COM',
  'agentoo-hub.tail1234.ts.net',
  'hub.tail1234.ts.net:8101',
  `${'a'.repeat(63)}.example.com`,
  '100.64.0.7',
  '100.64.0.7:8101',
  '255.255.255.255',
  'http://hub',
  'https://hub.example.com',
  'https://hub.example.com/',
  'http://hub:8101',
  'HTTPS://hub.example.com',
  'http://100.64.0.7:8101',
  'fd7a:115c:a1e0::1',
  '::1',
  '[::1]',
  '[::1]:8101',
  '[fd7a:115c:a1e0:ab12:4843:cd96:6258:1]:8101',
  'https://[fd7a:115c:a1e0::1]:8101',
]
const INVALID_HUBS = [
  '',
  ' ',
  'hub example',
  ' hub',
  'hub ',
  'hub\n',
  'hub\nevil',
  'hub\tx',
  'hub\u0007',
  'hub\u001b[31m',
  'hübner.example.com',
  'ftp://hub',
  'ssh://hub',
  'http://',
  'https://',
  'http:///hub',
  'http://user@hub',
  'http://user:pass@hub',
  'user@hub',
  'hub/path',
  'http://hub/path',
  'http://hub//',
  'http://hub?x=1',
  'http://hub#frag',
  'hub:',
  'hub:0',
  'hub:65536',
  'hub:99999999',
  'hub:abc',
  'hub:80:80',
  ':8101',
  '-hub',
  'hub-',
  'hub..example.com',
  '.hub',
  'hub.',
  'hub_example',
  'hub*',
  `${'a'.repeat(64)}.example.com`,
  '999.1.1.1',
  '1.2.3',
  '1.2.3.4.5',
  '1.2.3.4.',
  '01.2.3.4',
  'fd7a:::1',
  ':1',
  '1:',
  '1:2:3:4:5:6:7:8:9',
  '1:2:3:4:5:6:7',
  '1:2:3:4:5:6:7:8:',
  'g::1',
  '12345::1',
  'http://fd7a::1',
  '[::1',
  '[::1]x',
  '[hub]',
  '[1.2.3.4]',
  '1'.repeat(400),
]

describe('--hub', () => {
  test('hub_address_valid accepts host names, IPs and http(s) URLs, and nothing else', async () => {
    const b = await makeInstallBox()
    const verdict = (v: string) =>
      harness(b, 'if hub_address_valid "$ADDR"; then echo valid; else echo invalid; fi', { ADDR: v }).then(
        (r) => r.stdout.trim(),
      )
    const valid = await Promise.all(VALID_HUBS.map(verdict))
    expect(VALID_HUBS.filter((_, i) => valid[i] !== 'valid')).toEqual([])
    const invalid = await Promise.all(INVALID_HUBS.map(verdict))
    expect(INVALID_HUBS.filter((_, i) => invalid[i] !== 'invalid')).toEqual([])
  })

  test('a dry run with --role node shows the hub', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--dry-run', '--role', 'node', '--hub', 'https://hub.tail1234.ts.net:8101'])
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/role node +hub https:\/\/hub\.tail1234\.ts\.net:8101/)
    expect(await readOr(b.settings, 'absent')).toBe('absent')
  })

  test('HUB_URL in the environment is the same as --hub, and is checked the same', async () => {
    const { b, c } = await box()
    const ok = await install(b, c, ['--dry-run', '--role', 'node'], { HUB_URL: '100.64.0.7' })
    expect(ok.code).toBe(0)
    expect(ok.stderr).toContain('hub 100.64.0.7')
    const bad = await install(b, c, ['--dry-run', '--role', 'node'], { HUB_URL: 'not a host' })
    expect(bad.code).toBe(2)
  })

  test.each([['hub example'], ['http://user:s3cret-pw@hub'], ['hub/path'], ['ftp://hub'], ['hub:0'], ['']])(
    '--hub %j is refused with exit 2, before anything runs, and the value is not echoed',
    async (value) => {
      const { b, c } = await box()
      for (const args of [['--dry-run', '--role', 'node'], ['--list'], ['--yes', '--role', 'node']]) {
        const r = await install(b, c, [...args, '--hub', value])
        expect(r.code).toBe(2)
        expect(r.stderr).toContain('Invalid hub address')
        if (value) expect(r.stderr).not.toContain(value)
        expect(await readOr(join(b.logDir, 'install.log'))).not.toContain('s3cret-pw')
      }
      await expectUntouched(b, c, await install(b, c, ['--dry-run', '--hub', value]))
    },
  )

  test('--hub with no value is refused with exit 2', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--role', 'node', '--hub'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('--hub needs')
  })

  test('only a node uses it: for hub and both it is validated, then ignored with a warning', async () => {
    const { b, c } = await box()
    for (const role of ['hub', 'both']) {
      const r = await install(b, c, ['--dry-run', '--role', role, '--hub', 'hub.example', '--only', 'utils'])
      expect(r.code).toBe(0)
      expect(r.stderr).toContain(`--hub only applies to the node role; ignoring it for role ${role}`)
      expect(r.stderr).not.toContain('hub hub.example')
    }
    const real = await install(b, c, ['--yes', '--only', 'utils', '--hub', 'hub.example'])
    expect(real.code).toBe(0)
    expect(await setting(b, 'HUB_URL')).toBeUndefined()
  })

  test('a remembered hub is used again by a node, and one that went bad stops the run (test seam)', async () => {
    const ok = await box('INSTALL_ROLE=node\nHUB_URL=hub.example\n')
    const r = await install(ok.b, ok.c, ['--dry-run'])
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/role node +hub hub\.example/)
    const bad = await box('INSTALL_ROLE=node\nHUB_URL=not a host\n')
    const stopped = await install(bad.b, bad.c, ['--dry-run'])
    expect(stopped.code).toBe(1)
    expect(stopped.stderr).toContain('The hub address remembered in')
    expect(stopped.stderr).not.toContain('not a host')
    expect(await stepsRun(bad.c)).toEqual([])
  })

  test('--hub given again replaces the remembered one (test seam)', async () => {
    const { b, c } = await box('INSTALL_ROLE=node\nHUB_URL=old.example\n')
    const r = await install(b, c, ['--yes', '--hub', 'new.example'], SEAM)
    expect(r.code).toBe(0)
    expect(await setting(b, 'HUB_URL')).toBe('new.example')
    expect(await readOr(b.settings)).not.toContain('old.example')
  })
})

// ======================================================== step_requires_role ===

describe('step_requires_role', () => {
  const guard = (role: 'hub' | 'node') => `step_requires_role ${role}\necho AFTER\n`
  const lines = (s: string) => s.split('\n').filter((l) => l.trim() !== '')

  test.each([
    ['hub', 'node'],
    ['node', 'hub'],
  ] as const)('a box that is %s: a %s-only step says so in one line and exits 0', async (stored, needed) => {
    const b = await makeInstallBox()
    await writeFile(b.settings, `INSTALL_ROLE=${stored}\n`)
    const r = await harness(b, guard(needed))
    expect(r.code).toBe(0)
    expect(r.stdout).not.toContain('AFTER')
    expect(lines(r.stderr)).toHaveLength(1)
    expect(r.stderr).toContain('Skipping')
    expect(r.stderr).toContain(`part of the ${needed} role`)
    expect(r.stderr).toContain(`role is ${stored}`)
    expect(r.names).toEqual([])
  })

  test.each([
    ['', 'node'],
    ['', 'hub'],
    ['INSTALL_ROLE=both\n', 'node'],
    ['INSTALL_ROLE=both\n', 'hub'],
    ['INSTALL_ROLE=node\n', 'node'],
    ['INSTALL_ROLE=hub\n', 'hub'],
  ] as const)('with %j remembered, a %s-only step goes on and prints nothing', async (stored, needed) => {
    const b = await makeInstallBox()
    if (stored) await writeFile(b.settings, stored)
    const r = await harness(b, guard(needed))
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('AFTER')
    expect(r.stderr).toBe('')
  })

  test('an INSTALL_ROLE in the environment is the role, whatever is remembered', async () => {
    const b = await makeInstallBox()
    await writeFile(b.settings, 'INSTALL_ROLE=node\n')
    const skipped = await harness(b, guard('node'), { INSTALL_ROLE: 'hub' })
    expect(skipped.stdout).not.toContain('AFTER')
    expect(skipped.stderr).toContain('role is hub')
    const runs = await harness(b, guard('node'), { INSTALL_ROLE: 'both' })
    expect(runs.stdout).toContain('AFTER')
  })

  test('an empty INSTALL_ROLE falls back to the remembered role, like an unset one', async () => {
    const b = await makeInstallBox()
    await writeFile(b.settings, 'INSTALL_ROLE=hub\n')
    const r = await harness(b, guard('node'), { INSTALL_ROLE: '' })
    expect(r.code).toBe(0)
    expect(r.stdout).not.toContain('AFTER')
  })

  test('reading the remembered role does not announce it', async () => {
    const b = await makeInstallBox()
    await writeFile(b.settings, 'INSTALL_ROLE=node\n')
    const r = await harness(b, guard('node'))
    expect(r.stderr).not.toContain('Using remembered')
  })

  test('a remembered value that is not a role fails the step, naming the file', async () => {
    const b = await makeInstallBox()
    await writeFile(b.settings, 'INSTALL_ROLE=bogus\n')
    const r = await harness(b, guard('node'))
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(b.settings)
    expect(r.stdout).not.toContain('AFTER')
  })

  test('a role a step cannot need is a mistake in the step, even under both', async () => {
    const b = await makeInstallBox()
    for (const bad of ['nod', 'both', '']) {
      const r = await harness(b, `step_requires_role '${bad}'\necho AFTER\n`)
      expect(r.code).toBe(1)
      expect(r.stdout).not.toContain('AFTER')
    }
  })

  test('the message names the step script that asked', async () => {
    const b = await makeInstallBox()
    await writeFile(b.settings, 'INSTALL_ROLE=hub\n')
    const script = join(b.root, '65-install-docker.sh')
    await writeFile(script, `. '${COMMON}'\n. '${CONFIG}'\nstep_requires_role node\necho AFTER\n`)
    const r = await exec(b, [BASH, script])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('Skipping 65-install-docker.sh')
  })

  const NODE_STEPS = ['30-install-python.sh', '40-install-node.sh', '55-install-claude-code.sh', '57-install-playwright.sh', '62-install-redis.sh', '65-install-docker.sh', '68-setup-backend.sh']
  const HUB_STEPS = ['66-install-nginx.sh', '70-setup-frontend.sh', '85-configure-https.sh']

  // The real scripts, dry-run, with the fakes first on PATH: a script that
  // forgot the call would run its dry-run branch against the fakes instead.
  test.each([
    ...NODE_STEPS.map((f) => [f, 'hub'] as const),
    ...HUB_STEPS.map((f) => [f, 'node'] as const),
  ])('%s run on its own on a %s box exits 0 and does nothing', async (file, stored) => {
    const b = await makeInstallBox()
    await writeFile(b.settings, `INSTALL_ROLE=${stored}\n`)
    const r = await exec(b, [BASH, join(REPO, 'scripts', file)], { DRY_RUN: '1' })
    expect(r.code).toBe(0)
    expect(r.stderr).toContain(`Skipping ${file}`)
    expect(lines(r.stderr)).toHaveLength(1)
    expect(r.stdout).toBe('')
    expect(r.names).toEqual([])
    expect(await sandboxBlocked(b)).toBe('')
  })
})

// ============================================ --name=value and what it must not leak ===

describe('--role=<value> and --hub=<value>', () => {
  test.each(['hub', 'node', 'both'] as const)('--role=%s works like --role with a space', async (role) => {
    const { b, c } = await box()
    const r = await install(b, c, ['--dry-run', `--role=${role}`])
    expect(r.code).toBe(0)
    expect(await stepsRun(c)).toEqual([...STEPS_OF[role]])
    expect(r.stderr).toContain(`role ${role}`)
  })

  test('--list --role=node lists exactly what --list --role node does', async () => {
    const { b, c } = await box()
    const spaced = await install(b, c, ['--list', '--role', 'node'])
    const equals = await install(b, c, ['--role=node', '--list'])
    expect(equals.code).toBe(0)
    expect(equals.stderr).toBe(spaced.stderr)
  })

  test('mixed with the spaced form, the last one wins', async () => {
    const { b, c } = await box()
    expect((await install(b, c, ['--dry-run', '--role=both', '--role', 'node'])).code).toBe(0)
    expect((await stepsRun(c)).at(-1)).toBe('summary')
    expect(await stepsRun(c)).toEqual([...STEPS_OF.node])
    expect((await install(b, c, ['--dry-run', '--role', 'node', '--role=hub'])).code).toBe(0)
    expect((await stepsRun(c)).slice(STEPS_OF.node.length)).toEqual([...STEPS_OF.hub])
  })

  test.each([['bogus'], ['Node'], ['hub,node'], ['']])('--role=%j is refused with exit 2 before anything runs', async (value) => {
    const { b, c } = await box()
    for (const args of [['--dry-run'], ['--yes'], ['--list']]) {
      const r = await install(b, c, [...args, `--role=${value}`])
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('Use hub, node or both')
    }
    await expectUntouched(b, c, await install(b, c, ['--yes', `--role=${value}`]))
  })

  test('a real run: --role=both is remembered, --role=node is stopped by the gate', async () => {
    const { b, c } = await box()
    const real = await install(b, c, ['--yes', '--only', 'utils', '--role=both'])
    expect(real.code).toBe(0)
    expect(await setting(b, 'INSTALL_ROLE')).toBe('both')
    const gated = await install(b, c, ['--yes', '--role=node'])
    expect(gated.code).toBe(1)
    expect(gated.stderr).toContain('The node role cannot be installed yet')
  })

  test('--hub=<address> is shown in the banner of a node dry run and checked like --hub <address>', async () => {
    const { b, c } = await box()
    const ok = await install(b, c, ['--dry-run', '--role=node', '--hub=https://hub.tail1234.ts.net:8101'])
    expect(ok.code).toBe(0)
    expect(ok.stderr).toMatch(/role node +hub https:\/\/hub\.tail1234\.ts\.net:8101/)
    expect(await readOr(b.settings, 'absent')).toBe('absent')
    for (const bad of ['', 'hub example', 'ftp://hub', 'hub/path', 'hub:0']) {
      const r = await install(b, c, ['--dry-run', '--role=node', `--hub=${bad}`])
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('Invalid hub address')
    }
  })

  test('--hub=<address> is remembered by a node run, and replaces an older one (test seam)', async () => {
    const { b, c } = await box('INSTALL_ROLE=node\nHUB_URL=old.example\n')
    const r = await install(b, c, ['--yes', '--hub=new.example:8101'], SEAM)
    expect(r.code).toBe(0)
    expect(await setting(b, 'HUB_URL')).toBe('new.example:8101')
  })

  test('the other options still take their value after a space only, and say so', async () => {
    const { b, c } = await box()
    for (const opt of ['--only', '--skip', '--from']) {
      const r = await install(b, c, ['--dry-run', `${opt}=utils`])
      expect(r.code).toBe(2)
      expect(r.stderr).toContain(`Unknown option: ${opt} (only --role and --hub take their value as --name=value`)
    }
    expect(await stepsRun(c)).toEqual([])
  })
})

describe('no value an operator typed after = reaches the terminal, install.log or settings.env', () => {
  const SECRET = 'pw-0a9f3c7e5b'
  const log = (b: InstallBox) => join(b.logDir, 'install.log')

  async function expectNoSecret(b: InstallBox, r: Out) {
    expect(r.stdout + r.stderr).not.toContain(SECRET)
    expect(await readOr(log(b))).not.toContain(SECRET)
    expect(await readOr(b.settings)).not.toContain(SECRET)
  }

  test.each([
    [[`--bogus=http://user:${SECRET}@hub.example`], '--bogus'],
    [[`--hubb=http://user:${SECRET}@hub.example`], '--hubb'],
    [[`--only=${SECRET}`], '--only'],
    [[`--hub-url=${SECRET}`], '--hub-url'],
    [['--dry-run', '--role', 'node', `--Hub=${SECRET}@hub.example`], '--Hub'],
    [[`-x=${SECRET}`], '-x'],
    [[`--=${SECRET}`], '--'],
  ])('an unknown option %j: only its name is printed', async (args, name) => {
    const { b, c } = await box()
    const r = await install(b, c, args)
    expect(r.code).toBe(2)
    expect(r.stderr).toContain(`Unknown option: ${name} `)
    expect(await readOr(log(b))).toContain(`Unknown option: ${name} `)
    await expectNoSecret(b, r)
    await expectUntouched(b, c, r)
  })

  test('an unknown option without an = names itself; a word that is not an option is not shown at all', async () => {
    const { b, c } = await box()
    const named = await install(b, c, ['--bogus-flag'])
    expect(named.code).toBe(2)
    expect(named.stderr).toContain('Unknown option: --bogus-flag')
    for (const word of [`http://user:${SECRET}@hub.example`, `${SECRET}@hub.example`, SECRET]) {
      const r = await install(b, c, ['--dry-run', '--role', 'node', word])
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('Unexpected argument')
      await expectNoSecret(b, r)
    }
  })

  test('an option name with an escape sequence in it is printed quoted, not raw', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--\u001b[31mred=x'])
    expect(r.code).toBe(2)
    expect(r.stderr).not.toContain('\u001b')
    expect(await readOr(log(b))).not.toContain('\u001b')
  })

  // The same values the --hub tests above use, in the `=` form this time, in
  // every mode install.sh has: it validates before it does anything else, so
  // each is refused with exit 2 and none of them is written anywhere.
  const HUBS = [
    `http://user:${SECRET}@hub.example`,
    `https://user:${SECRET}@hub.example:8101`,
    `user:${SECRET}@hub.example`,
    `${SECRET}@hub.example`,
    `https://hub.example/?token=${SECRET}`,
    `https://hub.example#${SECRET}`,
    `HTTP://USER:${SECRET}@HUB.EXAMPLE`,
  ]
  const MODES: string[][] = [
    ['--dry-run', '--role', 'node'],
    ['--dry-run', '--role=node'],
    ['--yes', '--role', 'node'],
    ['--yes', '--role=node'],
    ['--list', '--role', 'node'],
    ['--list'],
    ['--dry-run', '--role', 'hub'],
    ['--dry-run', '--role', 'both'],
    ['--yes'],
    ['--yes', '--resume'],
    ['--yes', '--only', 'utils'],
    ['--verbose', '--dry-run', '--role', 'node'],
    ['-v', '--yes', '--role=node'],
  ]
  for (const value of HUBS) {
    test(`--hub=${JSON.stringify(value)}: refused in every mode, never echoed`, async () => {
      const { b, c } = await box()
      for (const mode of MODES) {
        // before the other options, and after them
        for (const args of [[`--hub=${value}`, ...mode], [...mode, `--hub=${value}`]]) {
          const r = await install(b, c, args)
          expect({ args: args.map((a) => a.replace(SECRET, '*')), code: r.code }).toEqual({
            args: args.map((a) => a.replace(SECRET, '*')),
            code: 2,
          })
          expect(r.stderr).toContain('Invalid hub address')
          await expectNoSecret(b, r)
        }
      }
      const env = await install(b, c, ['--dry-run', '--role=node'], { HUB_URL: value })
      expect(env.code).toBe(2)
      await expectNoSecret(b, env)
      await expectUntouched(b, c, env)
    })
  }

  test('a refused --role value, in either form or from INSTALL_ROLE, is not echoed either', async () => {
    const { b, c } = await box()
    for (const [args, env] of [
      [['--dry-run', `--role=${SECRET}`], {}],
      [['--dry-run', '--role', SECRET], {}],
      [['--yes'], { INSTALL_ROLE: SECRET }],
      [['--list', `--role=user:${SECRET}@hub`], {}],
    ] as const) {
      const r = await install(b, c, [...args], { ...env })
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('Unknown role')
      await expectNoSecret(b, r)
    }
  })

  test('a step name that is not one is quoted and cut short, never printed raw', async () => {
    const { b, c } = await box()
    const r = await install(b, c, ['--dry-run', '--only', `\u001b[31m${'x'.repeat(200)}`])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('Unknown step')
    expect(r.stderr).not.toContain('\u001b')
    expect(r.stderr).not.toContain('x'.repeat(100))
  })

  test('the remembered role and hub: a stored credential is not shown either', async () => {
    const { b, c } = await box(`INSTALL_ROLE=node\nHUB_URL=http://user:${SECRET}@hub.example\n`)
    for (const args of [['--dry-run'], ['--list'], ['--dry-run', '--hub=hub.example']]) {
      const r = await install(b, c, args)
      if (args.includes('--hub=hub.example')) expect(r.code).toBe(0)
      else if (args[0] === '--dry-run') expect(r.code).toBe(1)
      expect(r.stdout + r.stderr).not.toContain(SECRET)
      expect(await readOr(log(b))).not.toContain(SECRET)
    }
  })
})
