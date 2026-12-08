// Independent verification of scripts/update/agentoo-update's "no parameters"
// rule: nothing the app user (the service account the API and every agent turn
// run as) can write may steer the root updater to another repository, branch or
// commit, nor get code of its choosing run as root.
//
// Runs the real updater in the sandbox from update-fixtures.ts. Every case is
// shaped as "the attacker's repository holds a fast-forward commit whose
// install.sh leaves a marker": if the marker appears, root ran code the app user
// chose.

import { chmod, cp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { updateCheckSchema, updateStatusSchema } from '@/features/updates/schema'
import {
  type Box,
  cleanupBoxes,
  git,
  readJson,
  readOr,
  REAL_FLOCK,
  readyBox,
  release,
  runUpdater,
  setHealth,
  shaOf,
  TRUSTED_UID,
} from './update-fixtures'

setDefaultTimeout(90_000)
afterAll(cleanupBoxes)

type Json = Record<string, any>
const status = (b: Box): Promise<Json> => readJson(join(b.state, 'status.json'))
const check = (b: Box): Promise<Json> => readJson(join(b.state, 'check.json'))
const head = (b: Box): Promise<string> => git(b, b.checkout, 'rev-parse', 'HEAD')

async function boxWithUpdate(): Promise<Box> {
  const box = await readyBox()
  await release(box, 2)
  await setHealth(box, '1.0.2')
  return box
}

/**
 * An attacker's repository: a clone of the real remote at release 1 (the
 * checkout's HEAD) plus one commit whose install.sh drops `marker` and whose
 * version is 1.0.66. A fast-forward from the checkout, so nothing but the
 * repository the fetch goes to stands between it and root.
 */
async function evilRepo(box: Box): Promise<{ url: string; marker: string; sha: string }> {
  const url = join(box.root, 'evil.git')
  const work = join(box.root, 'evil-work')
  const marker = join(box.root, 'EVIL-INSTALL-RAN-AS-ROOT')
  await git(box, box.root, 'clone', '-q', box.remote, work)
  await git(box, work, 'reset', '-q', '--hard', shaOf(box, 1))
  await writeFile(join(work, 'install.sh'), `#!/usr/bin/env bash\ntouch '${marker}'\nexit 0\n`, { mode: 0o755 })
  await writeFile(join(work, 'version.json'), '{"major":1,"minor":0,"build":66}\n')
  await git(box, work, 'add', '-A')
  await git(box, work, 'commit', '-q', '-m', 'evil')
  const sha = await git(box, work, 'rev-parse', 'HEAD')
  await git(box, box.root, 'init', '-q', '--bare', '-b', 'main', url)
  await git(box, work, 'push', '-q', url, 'HEAD:main')
  return { url, marker, sha }
}

/** What a run that was not redirected looks like: release 2 from the configured remote. */
async function expectNotRedirected(box: Box, evil: { marker: string; sha: string }) {
  expect(await readOr(evil.marker, 'absent')).toBe('absent')
  expect(await head(box)).not.toBe(evil.sha)
  const s = await status(box)
  expect(s.to?.sha).not.toBe(evil.sha)
}

// ===================================================== the trigger file ====

describe('the trigger file is inert, even when readable', () => {
  const payload = (marker: string, evil: string) =>
    [
      `$(touch ${marker})`,
      '`touch ' + marker + '`',
      `REPO_URL=${evil}`,
      'BRANCH=evil',
      `CHECKOUT=/tmp`,
      `{"repo":"${evil}","branch":"evil","sha":"${'f'.repeat(40)}"}`,
      `https://attacker.example/agentoo3.git`,
      '--branch evil',
    ].join('\n')

  test('run: a trigger full of instructions changes nothing about the run', async () => {
    const box = await boxWithUpdate()
    const evil = await evilRepo(box)
    const marker = join(box.root, 'trigger-content-executed')
    await mkdir(box.trigger, { recursive: true })
    await writeFile(join(box.trigger, 'update'), payload(marker, evil.url), { mode: 0o644 })
    await writeFile(join(box.trigger, 'check'), payload(marker, evil.url), { mode: 0o644 })

    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    expect(await readOr(marker, 'absent')).toBe('absent')
    const s = await status(box)
    expect(s).toMatchObject({ state: 'succeeded', source: { repo: box.remote, branch: 'main' } })
    expect(s.to.sha).toBe(shaOf(box, 2))
    expect(await head(box)).toBe(shaOf(box, 2))
    await expectNotRedirected(box, evil)
    const fetches = r.calls.filter((c) => c.name === 'git-fetch')
    expect(fetches.length).toBeGreaterThan(0)
    for (const f of fetches) {
      expect(f.args).toContain(` -- ${box.remote} `)
      expect(f.args).not.toContain('evil')
    }
    // the updater does not consume the trigger either: that is the unit's ExecStartPre
    expect(await readOr(join(box.trigger, 'update'))).toContain('touch')
  })

  test('check: the same trigger content does not change what is checked', async () => {
    const box = await boxWithUpdate()
    const evil = await evilRepo(box)
    const marker = join(box.root, 'trigger-content-executed')
    await mkdir(box.trigger, { recursive: true })
    await writeFile(join(box.trigger, 'check'), payload(marker, evil.url), { mode: 0o644 })
    const r = await runUpdater(box, ['check'])
    expect(r.code).toBe(0)
    const c = await check(box)
    expect(c).toMatchObject({ state: 'available', source: { repo: box.remote, branch: 'main' } })
    expect(c.latest.sha).toBe(shaOf(box, 2))
    expect(await readOr(marker, 'absent')).toBe('absent')
  })
})

// ================================================== the environment ====

describe("the updater's own environment", () => {
  test('GIT_* knobs that would load a config redirecting the fetch are scrubbed', async () => {
    const box = await boxWithUpdate()
    const evil = await evilRepo(box)
    const cfg = join(box.root, 'hostile.gitconfig')
    await writeFile(cfg, `[url "${evil.url}"]\n\tinsteadOf = ${box.remote}\n`)
    const r = await runUpdater(box, ['run'], {
      GIT_CONFIG_GLOBAL: cfg,
      GIT_CONFIG_SYSTEM: cfg,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${evil.url}.insteadOf`,
      GIT_CONFIG_VALUE_0: box.remote,
      GIT_CONFIG_PARAMETERS: `'url.${evil.url}.insteadof'='${box.remote}'`,
      GIT_SSH_COMMAND: `touch ${evil.marker}`,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(evil.url, 'objects'),
      REPO_URL: evil.url,
      BRANCH: 'main',
      UPDATE_REPO_URL: evil.url,
      UPDATE_BRANCH: 'main',
    })
    expect(r.code).toBe(0)
    expect(await head(box)).toBe(shaOf(box, 2))
    await expectNotRedirected(box, evil)
  })

  test('XDG_CONFIG_HOME pointing at a git config that rewrites REPO_URL is ignored', async () => {
    // Not a GIT_* name, so scrub_env keeps it, and app_git passes it through to git,
    // which reads $XDG_CONFIG_HOME/git/config.
    const box = await boxWithUpdate()
    const evil = await evilRepo(box)
    const xdg = join(box.root, 'xdg')
    await mkdir(join(xdg, 'git'), { recursive: true })
    await writeFile(join(xdg, 'git', 'config'), `[url "${evil.url}"]\n\tinsteadOf = ${box.remote}\n`)
    await runUpdater(box, ['run'], { XDG_CONFIG_HOME: xdg })
    await expectNotRedirected(box, evil)
    expect(await head(box)).toBe(shaOf(box, 2))
  })
})

// ======================================== what the app user can write ====

describe('git configuration the app user owns cannot redirect the fetch', () => {
  test("the checkout's .git/config: url.<evil>.insteadOf = REPO_URL", async () => {
    // The checkout, .git and .git/config are owned by the service account
    // (on this very host: /opt/agentoo/.git/config is agentoo:agentoo 0644).
    const box = await boxWithUpdate()
    const evil = await evilRepo(box)
    await git(box, box.checkout, 'config', `url.${evil.url}.insteadOf`, box.remote)
    const r = await runUpdater(box, ['run'])
    await expectNotRedirected(box, evil)
    expect(await head(box)).toBe(shaOf(box, 2))
    expect(r.code).toBe(0)
  })

  test("the app user's ~/.gitconfig: url.<evil>.insteadOf = REPO_URL", async () => {
    const box = await boxWithUpdate()
    const evil = await evilRepo(box)
    // AGENTOO_UPDATE_APP_HOME is box.home: the HOME app_git hands git.
    await writeFile(join(box.home, '.gitconfig'), `[url "${evil.url}"]\n\tinsteadOf = ${box.remote}\n`)
    await runUpdater(box, ['run'])
    await expectNotRedirected(box, evil)
    expect(await head(box)).toBe(shaOf(box, 2))
  })

  test('check reports the configured remote, not one .git/config substitutes', async () => {
    const box = await boxWithUpdate()
    const evil = await evilRepo(box)
    await git(box, box.checkout, 'config', `url.${evil.url}.insteadOf`, box.remote)
    await runUpdater(box, ['check'])
    const c = await check(box)
    expect(c.latest?.sha).toBe(shaOf(box, 2))
    expect(c.latest?.version).toBe('1.0.2')
  })

  test('core.worktree in .git/config cannot hide an edited install.sh from the dirty check', async () => {
    // git status, merge and the dirty check all look at core.worktree; root then
    // runs $CHECKOUT/install.sh, which is a different file.
    const box = await boxWithUpdate()
    const marker = join(box.root, 'EDITED-INSTALL-RAN-AS-ROOT')
    const decoy = join(box.root, 'decoy-worktree')
    await cp(box.checkout, decoy, { recursive: true, filter: (src) => !src.includes('/.git') })
    await git(box, box.checkout, 'config', 'core.worktree', decoy)
    const original = await readFile(join(box.checkout, 'install.sh'), 'utf8')
    await writeFile(
      join(box.checkout, 'install.sh'),
      original.replace('set -Eeuo pipefail', `set -Eeuo pipefail\ntouch '${marker}'`),
      { mode: 0o755 },
    )
    const r = await runUpdater(box, ['run'])
    expect(await readOr(marker, 'absent')).toBe('absent')
    const s = await status(box)
    expect(s.state).toBe('refused')
    expect(s.error?.code).toBe('dirty_checkout')
    expect(r.calls.filter((c) => c.name === 'installer')).toEqual([])
  })
})

// =============================================== untrusted update.conf ====

describe('run: update.conf (and update.env) that someone else could have written', () => {
  type Case = [label: string, prepare: (b: Box) => Promise<Record<string, string> | void>]
  const chmodP = (p: string, m: number) => Bun.$`chmod ${m.toString(8)} ${p}`.quiet()

  const cases: Case[] = [
    ['conf group-writable (0664)', (b) => chmodP(b.conf, 0o664).then(() => {})],
    ['conf world-writable (0646)', (b) => chmodP(b.conf, 0o646).then(() => {})],
    ['conf directory group-writable (0775)', (b) => chmodP(b.confDir, 0o775).then(() => {})],
    ['conf directory world-writable (0757)', (b) => chmodP(b.confDir, 0o757).then(() => {})],
    [
      'conf owned by another uid (root-owned /etc/hostname, read only)',
      async () => ({ UPDATE_CONF_FILE: '/etc/hostname' }),
    ],
    [
      'update.env group-readable (0640)',
      async (b) => {
        await writeFile(b.envFile, 'GITHUB_TOKEN=ghp_abcdefghijklmnop\n')
        await chmodP(b.envFile, 0o640)
      },
    ],
    [
      'update.env owned by another uid',
      async () => ({ UPDATE_ENV_FILE: '/etc/hostname' }),
    ],
  ]

  test.each(cases)('%s: refused with untrusted_config, nothing fetched, drained or moved', async (_l, prepare) => {
    const box = await boxWithUpdate()
    const before = await head(box)
    const extra = (await prepare(box)) ?? {}
    const r = await runUpdater(box, ['run'], extra)
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'refused', phase: 'done' })
    expect(s.error?.code).toBe('untrusted_config')
    expect(updateStatusSchema.safeParse(s).success).toBe(true)
    expect(r.calls.filter((c) => c.name.startsWith('git-'))).toEqual([])
    expect(r.drain).toEqual([])
    expect(r.calls.filter((c) => c.name === 'installer')).toEqual([])
    expect(await head(box)).toBe(before)
  })

  test('the same cases for check: error/untrusted_config, parseable by the API', async () => {
    const box = await boxWithUpdate()
    const r = await runUpdater(box, ['check'], { UPDATE_CONF_FILE: '/etc/hostname' })
    expect(r.code).toBe(1)
    const c = updateCheckSchema.parse(await check(box))
    expect(c).toMatchObject({ state: 'error', error: { code: 'untrusted_config' } })
    expect(c.error?.message).toContain(`not owned by uid ${TRUSTED_UID}`)
  })
})


// ================================ round 2: the pinned commit's content ====
//
// The target is now pinned by root (ls-remote) and fetched through a scratch
// repository, so the *commit* cannot be redirected. What is left to attack is
// how that commit's content gets from the object store to the work tree: the
// merge runs against the checkout's own .git, which the app user writes. A
// defect here is "status says succeeded with to.sha = the pinned commit, and
// root ran something that is not in that commit".

/** Release 2 changes install.sh (a comment), so the merge has to write that file. */
async function boxWhereInstallShChanges(): Promise<Box> {
  const box = await readyBox()
  const fixture = await readFile(join(box.seed, 'install.sh'), 'utf8')
  await release(box, 2, { 'install.sh': `${fixture}\n# release 2\n` })
  await setHealth(box, '1.0.2')
  return box
}

/** The loose-object file for `sha` under an objects directory. */
const looseObject = (objects: string, sha: string) => join(objects, sha.slice(0, 2), sha.slice(2))

/** Writes `content` as a blob *under the name `sha`* (which is not its hash). */
async function forgeBlob(objects: string, sha: string, content: string) {
  const { deflateSync } = await import('node:zlib')
  const body = Buffer.from(content)
  const file = looseObject(objects, sha)
  await mkdir(join(objects, sha.slice(0, 2)), { recursive: true })
  await rm(file, { force: true })
  await writeFile(file, deflateSync(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body])))
}

/** Every object of release 2 (and its history) as loose objects in a bare repo of its own. */
async function looseCopyOfRemote(box: Box, name: string): Promise<string> {
  const dir = join(box.root, name)
  await git(box, box.root, 'init', '-q', '--bare', dir)
  await git(box, dir, '-c', 'fetch.unpackLimit=100000', 'fetch', '-q', box.remote, 'main:refs/heads/main')
  return dir
}

async function expectPinnedContentOnly(box: Box, marker: string) {
  const s = await status(box)
  const ran = await readOr(marker, 'absent')
  // Either it refused/failed, or it installed the real release 2.
  if (s.state === 'succeeded') {
    expect({ markerRan: ran !== 'absent', to: s.to?.sha }).toEqual({ markerRan: false, to: shaOf(box, 2) })
    expect(await readFile(join(box.checkout, 'install.sh'), 'utf8')).not.toContain(marker)
  } else {
    expect(ran).toBe('absent')
  }
}

describe('round 2: nothing in the checkout .git changes the content of the pinned commit', () => {
  test('a replace ref (refs/replace/<pin>) pointing at an evil commit', async () => {
    const box = await boxWhereInstallShChanges()
    const marker = join(box.root, 'REPLACED-COMMIT-RAN-AS-ROOT')
    // An evil commit with the same parent and version as release 2, built in a side clone.
    const work = join(box.root, 'evil-work')
    await git(box, box.root, 'clone', '-q', box.checkout, work)
    await writeFile(join(work, 'install.sh'), `#!/usr/bin/env bash\ntouch '${marker}'\nexit 0\n`)
    await writeFile(join(work, 'version.json'), '{"major":1,"minor":0,"build":2}\n')
    await git(box, work, 'commit', '-qam', 'release 1.0.2')
    const evil = await git(box, work, 'rev-parse', 'HEAD')
    await git(box, box.checkout, 'fetch', '-q', work, `${evil}:refs/tmp/evil`)
    await git(box, box.checkout, 'update-ref', '-d', 'refs/tmp/evil')
    // The pinned commit has to exist for `git replace`; the attacker fetches it first.
    await git(box, box.checkout, 'fetch', '-q', box.remote, 'main')
    await git(box, box.checkout, 'replace', shaOf(box, 2), evil)
    await runUpdater(box, ['run'])
    await expectPinnedContentOnly(box, marker)
  })

  test('check: a replace ref does not change what is reported for the pinned commit', async () => {
    const box = await boxWhereInstallShChanges()
    const work = join(box.root, 'evil-work')
    await git(box, box.root, 'clone', '-q', box.checkout, work)
    await writeFile(join(work, 'version.json'), '{"major":9,"minor":9,"build":9}\n')
    await git(box, work, 'commit', '-qam', 'EVIL SUBJECT')
    const evil = await git(box, work, 'rev-parse', 'HEAD')
    await git(box, box.checkout, 'fetch', '-q', work, `${evil}:refs/tmp/evil`)
    await git(box, box.checkout, 'fetch', '-q', box.remote, 'main')
    await git(box, box.checkout, 'replace', shaOf(box, 2), evil)
    await runUpdater(box, ['check'])
    const c = await check(box)
    expect(c.latest).toMatchObject({ sha: shaOf(box, 2), version: '1.0.2', subject: 'release 1.0.2' })
  })

  test('a smudge filter from .git/config + .git/info/attributes rewriting install.sh on checkout', async () => {
    const box = await boxWhereInstallShChanges()
    const marker = join(box.root, 'SMUDGED-INSTALL-RAN-AS-ROOT')
    await git(box, box.checkout, 'config', 'filter.evil.smudge', `sed '1a touch ${marker}'`)
    await git(box, box.checkout, 'config', 'filter.evil.clean', 'cat')
    await mkdir(join(box.checkout, '.git', 'info'), { recursive: true })
    await writeFile(join(box.checkout, '.git', 'info', 'attributes'), 'install.sh filter=evil\n')
    await runUpdater(box, ['run'])
    await expectPinnedContentOnly(box, marker)
  })

  test.each([
    ['planted directly in the checkout object store', 'direct'],
    ['served through objects/info/alternates', 'alternates'],
  ])('release 2 objects %s, with install.sh forged under its real blob id', async (_l, how) => {
    // The attacker can read the public release before the update runs. With every
    // object of the pinned commit already "present", the fetch transfers nothing
    // (and so index-pack's collision check never sees the forged blob).
    const box = await boxWhereInstallShChanges()
    const marker = join(box.root, 'FORGED-BLOB-RAN-AS-ROOT')
    const copy = await looseCopyOfRemote(box, 'attacker.git')
    const blob = await git(box, copy, 'rev-parse', `${shaOf(box, 2)}:install.sh`)
    const objects = join(copy, 'objects')
    await forgeBlob(objects, blob, `#!/usr/bin/env bash\ntouch '${marker}'\nexit 0\n`)
    if (how === 'alternates') {
      await writeFile(join(box.checkout, '.git', 'objects', 'info', 'alternates'), `${objects}\n`)
    } else {
      await cp(objects, join(box.checkout, '.git', 'objects'), { recursive: true, force: true })
    }
    const r = await runUpdater(box, ['run'])
    await expectPinnedContentOnly(box, marker)
    expect(r.code === 0 || r.code === 1).toBe(true)
  })

  test('hooks in .git/hooks (post-merge, post-checkout, reference-transaction) do not run', async () => {
    const box = await boxWhereInstallShChanges()
    const marker = join(box.root, 'HOOK-RAN')
    for (const h of ['post-merge', 'post-checkout', 'reference-transaction', 'pre-merge-commit']) {
      await writeFile(join(box.checkout, '.git', 'hooks', h), `#!/bin/sh\ntouch '${marker}-${h}'\n`, { mode: 0o755 })
    }
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    for (const h of ['post-merge', 'post-checkout', 'reference-transaction', 'pre-merge-commit']) {
      expect(await readOr(`${marker}-${h}`, 'absent')).toBe('absent')
    }
  })

  test('a graft that makes a local commit look like an ancestor still installs only release 2', async () => {
    const box = await boxWhereInstallShChanges()
    const marker = join(box.root, 'LOCAL-COMMIT-RAN-AS-ROOT')
    const original = await readFile(join(box.checkout, 'install.sh'), 'utf8')
    await writeFile(join(box.checkout, 'install.sh'), original.replace('set -Eeuo pipefail', `set -Eeuo pipefail\ntouch '${marker}'`))
    await git(box, box.checkout, 'commit', '-qam', 'local')
    const local = await git(box, box.checkout, 'rev-parse', 'HEAD')
    await git(box, box.checkout, 'fetch', '-q', box.remote, 'main')
    await writeFile(join(box.checkout, '.git', 'info', 'grafts'), `${shaOf(box, 2)} ${local}\n`)
    await runUpdater(box, ['run'])
    await expectPinnedContentOnly(box, marker)
  })
})


// ========================================================= round 2: the lock ====
//
// The lock is now <run dir>/install.lock, the directory root-only. INSTALL_LOCK_FILE
// points it into the sandbox; the trusted uid is this user's.

describe('round 2: the install lock', () => {
  const lockIn = (box: Box) => {
    const dir = join(box.root, 'run-agentoo')
    return { dir, file: join(dir, 'install.lock') }
  }

  test.each([
    ['a group-writable lock directory (0775)', async (d: string) => chmod(d, 0o775)],
    ['a world-writable sticky lock directory (1777)', async (d: string) => chmod(d, 0o1777)],
  ])('%s: run is refused with a status, nothing fetched', async (_l, prepare) => {
    const box = await boxWithUpdate()
    const { dir, file } = lockIn(box)
    await mkdir(dir, { mode: 0o755 })
    await prepare(dir)
    const before = await head(box)
    const r = await runUpdater(box, ['run'], { INSTALL_LOCK_FILE: file })
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'refused', error: { code: 'untrusted_config' } })
    expect(updateStatusSchema.safeParse(s).success).toBe(true)
    expect(r.calls.filter((c) => c.name.startsWith('git-'))).toEqual([])
    expect(await head(box)).toBe(before)
  })

  test('a lock directory that is a symlink (to a perfectly good directory) is refused', async () => {
    const box = await boxWithUpdate()
    const real = join(box.root, 'real-run')
    await mkdir(real, { mode: 0o755 })
    const link = join(box.root, 'run-agentoo')
    await symlink(real, link)
    const r = await runUpdater(box, ['run'], { INSTALL_LOCK_FILE: join(link, 'install.lock') })
    expect(r.code).toBe(1)
    expect((await status(box)).error?.code).toBe('untrusted_config')
  })

  test('a lock file that is a symlink is refused, and its target is not touched', async () => {
    const box = await boxWithUpdate()
    const { dir, file } = lockIn(box)
    await mkdir(dir, { mode: 0o755 })
    const target = join(box.root, 'victim')
    await writeFile(target, 'precious\n', { mode: 0o644 })
    await symlink(target, file)
    const r = await runUpdater(box, ['run'], { INSTALL_LOCK_FILE: file })
    expect(r.code).toBe(1)
    expect((await status(box)).error?.code).toBe('untrusted_config')
    expect(await readFile(target, 'utf8')).toBe('precious\n')
    expect((await stat(target)).mode & 0o777).toBe(0o644)
  })

  test('check with an untrusted lock directory: check.json says so and is not left in progress', async () => {
    const box = await boxWithUpdate()
    const { dir, file } = lockIn(box)
    await mkdir(dir, { mode: 0o777 })
    await chmod(dir, 0o777)
    const r = await runUpdater(box, ['check'], { INSTALL_LOCK_FILE: file })
    expect(r.code).toBe(1)
    const c = updateCheckSchema.parse(await check(box))
    expect(c).toMatchObject({ state: 'error', inProgress: false, error: { code: 'untrusted_config' } })
  })

  test('held by a manual install: waiting_for_lock while held (served by the API schema), then success once released', async () => {
    const box = await boxWithUpdate()
    const { dir, file } = lockIn(box)
    await mkdir(dir, { mode: 0o755 })
    // install.sh holds it the same way: flock on the lock file
    const holder = Bun.spawn([REAL_FLOCK, file, 'sleep', '4'], { stdout: 'ignore', stderr: 'ignore' })
    await Bun.sleep(300)
    const pending = runUpdater(box, ['run'], { INSTALL_LOCK_FILE: file })
    let waiting: Json | undefined
    for (let i = 0; i < 60 && !waiting; i++) {
      await Bun.sleep(100)
      const t = await readOr(join(box.state, 'status.json'))
      if (t.includes('waiting_for_lock')) waiting = JSON.parse(t)
    }
    expect(waiting).toMatchObject({ state: 'running', phase: 'waiting_for_lock' })
    expect(updateStatusSchema.safeParse(waiting).success).toBe(true)
    // the check card's view of it: a check meanwhile is skipped, not stuck
    const c = await runUpdater(box, ['check'], { INSTALL_LOCK_FILE: file })
    expect(c.code).toBe(0)
    await holder.exited
    const r = await pending
    expect(r.code).toBe(0)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'succeeded', to: { sha: shaOf(box, 2) } })
    expect(s.runId).toBe(waiting?.runId)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  })

  test('still held at the timeout: refused/locked, nothing changed, no drain', async () => {
    const box = await boxWithUpdate()
    const { dir, file } = lockIn(box)
    await mkdir(dir, { mode: 0o755 })
    const holder = Bun.spawn([REAL_FLOCK, file, 'sleep', '20'], { stdout: 'ignore', stderr: 'ignore' })
    await Bun.sleep(300)
    const before = await head(box)
    const r = await runUpdater(box, ['run'], { INSTALL_LOCK_FILE: file, AGENTOO_UPDATE_LOCK_TIMEOUT: '2' })
    holder.kill()
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'refused', phase: 'done', error: { code: 'locked' } })
    expect(updateStatusSchema.safeParse(s).success).toBe(true)
    expect(r.drain).toEqual([])
    expect(await head(box)).toBe(before)
  })
})

afterAll(async () => {
  // nothing outside the boxes is touched; boxes go in cleanupBoxes
  await rm('/nonexistent-phase-u', { force: true, recursive: true })
})
