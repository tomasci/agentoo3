// install.sh finds its checkout from where the file really lives, so
// `ln -s /opt/agentoo/install.sh /usr/local/bin/agentoo` works (it used to die
// sourcing /usr/local/bin/scripts/lib/common.sh), and AGENTOO_REPO_ROOT
// overrides that.
//
// Every run is in a sandbox: REPO_ROOT is deliberately NOT passed in, so the
// script has to work it out; the steps that run are either --list (which runs
// none) or `--dry-run --only update`, which changes nothing, with fake
// sudo/systemctl first on PATH.

import { chmod, copyFile, mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  BASH,
  cleanupInstallBoxes,
  COMMON,
  CONFIG,
  exec,
  type InstallBox,
  makeInstallBox,
  REPO,
  sandboxBlocked,
} from './install-fixtures'

setDefaultTimeout(60_000)
afterAll(cleanupInstallBoxes)

const INSTALL = join(REPO, 'install.sh')
const run = (b: InstallBox, argv: string[], extra: Record<string, string> = {}) =>
  exec(b, argv, extra, { omitEnv: ['REPO_ROOT'] })

describe('install.sh through a symlink', () => {
  test('--list works, and shows the update step before ufw, https and summary', async () => {
    const b = await makeInstallBox()
    const link = join(b.root, 'agentoo')
    await symlink(INSTALL, link)
    const r = await run(b, [link, '--list'])
    expect(r.code).toBe(0)
    const names = [...r.stderr.matchAll(/^ {2}(\S+) /gm)].map((m) => m[1])
    expect(names).toContain('update')
    expect(names.indexOf('update')).toBeGreaterThan(names.indexOf('frontend'))
    expect(names.slice(names.indexOf('update'))).toEqual(['update', 'ufw', 'https', 'summary'])
    expect(r.stderr).not.toContain('No such file')
  })

  test('a run through the symlink uses the real checkout, not the symlink\'s directory', async () => {
    const b = await makeInstallBox()
    // A decoy next to the symlink: the old code sourced <dir of the link>/scripts/lib/common.sh.
    const linkDir = join(b.root, 'usr-local-bin')
    await mkdir(join(linkDir, 'scripts', 'lib'), { recursive: true })
    await writeFile(join(linkDir, 'scripts', 'lib', 'common.sh'), 'echo DECOY-SOURCED >&2; exit 9\n')
    await symlink(INSTALL, join(linkDir, 'agentoo'))
    const r = await run(b, [join(linkDir, 'agentoo'), '--dry-run', '--only', 'update'], {
      UPDATE_STATE_DIR: join(b.root, 'u'),
    })
    expect(r.stderr).not.toContain('DECOY-SOURCED')
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(new RegExp(`root ${REPO.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`))
    expect(r.stderr).toContain('[dry-run]')
    expect(r.stderr).toContain("Done in")
    expect(await sandboxBlocked(b)).toBe('')
  })

  test('a chain of symlinks, one of them relative, resolves too', async () => {
    const b = await makeInstallBox()
    await mkdir(join(b.root, 'a'))
    await mkdir(join(b.root, 'b'))
    await symlink(INSTALL, join(b.root, 'a', 'one'))
    await symlink('../a/one', join(b.root, 'b', 'two'))
    const r = await run(b, [join(b.root, 'b', 'two'), '--list'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('One-click updates')
  })

  test('found through PATH under another name (the `agentoo` command)', async () => {
    const b = await makeInstallBox()
    await mkdir(join(b.root, 'cmd'))
    await symlink(INSTALL, join(b.root, 'cmd', 'agentoo'))
    const r = await run(b, ['agentoo', '--list'], { PATH: `${join(b.root, 'cmd')}:${b.bin}:${b.tools}` })
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('Steps:')
  })
})

describe('AGENTOO_REPO_ROOT', () => {
  async function fakeRoot(b: InstallBox): Promise<string> {
    const root = join(b.root, 'elsewhere')
    await mkdir(join(root, 'scripts', 'lib'), { recursive: true })
    await copyFile(COMMON, join(root, 'scripts', 'lib', 'common.sh'))
    await copyFile(CONFIG, join(root, 'scripts', 'lib', 'config.sh'))
    await writeFile(
      join(root, 'scripts', '75-setup-updater.sh'),
      '#!/usr/bin/env bash\necho "STUB-75 ran from REPO_ROOT=$REPO_ROOT"\n',
    )
    await chmod(join(root, 'scripts', '75-setup-updater.sh'), 0o755)
    return root
  }

  test('points install.sh at another checkout: its libraries and its steps run', async () => {
    const b = await makeInstallBox()
    const root = await fakeRoot(b)
    const r = await run(b, [BASH, INSTALL, '--only', 'update'], { AGENTOO_REPO_ROOT: root })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain(`STUB-75 ran from REPO_ROOT=${root}`)
    expect(r.stderr).toContain(`root ${root}`)
    expect(r.stderr).not.toContain(`root ${REPO}`)
  })

  test('also when install.sh itself is a symlink', async () => {
    const b = await makeInstallBox()
    const root = await fakeRoot(b)
    await symlink(INSTALL, join(b.root, 'agentoo'))
    const r = await run(b, [join(b.root, 'agentoo'), '--only', 'update'], { AGENTOO_REPO_ROOT: root })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain(`STUB-75 ran from REPO_ROOT=${root}`)
  })

  test('a directory that is not a checkout is refused clearly, before anything runs', async () => {
    const b = await makeInstallBox()
    const r = await run(b, [BASH, INSTALL, '--list'], { AGENTOO_REPO_ROOT: join(b.root, 'nothing-here') })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('AGENTOO_REPO_ROOT')
    expect(r.stderr).toContain('scripts/lib/common.sh')
    expect(r.stderr).not.toContain('Steps:')
  })
})
