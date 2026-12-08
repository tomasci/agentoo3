// scripts/update/agentoo-update, run for real in the sandbox of update-fixtures.ts:
//
//   * the mirror: a repository only root can write, fetched into by root, where the
//     pin, the version, the date and the subject of a release are read from;
//   * the check of the checkout's files against the mirror's listing of the pinned
//     commit, immediately before install.sh runs.
//
// The service account owns the checkout and everything in its .git, so every case
// here is something it can do: forge objects, add a filter, swap a directory for a
// symlink, edit a file in a way `git status` does not see. The marker file is what
// root would have created had it run the attacker's install.sh.

import { chmod, cp, mkdir, readFile, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { updateRunStatusSchema } from '@/features/update-run/schema'
import {
  type Box,
  cleanupBoxes,
  git,
  readJson,
  readOr,
  readyBox,
  release,
  runUpdater,
  setHealth,
  shaOf,
  writeInstalled,
} from './update-fixtures'

setDefaultTimeout(90_000)
afterAll(cleanupBoxes)

type Json = Record<string, any>
type Run = Awaited<ReturnType<typeof runUpdater>>
const status = (b: Box): Promise<Json> => readJson(join(b.state, 'status.json'))
const head = (b: Box): Promise<string> => git(b, b.checkout, 'rev-parse', 'HEAD')
const mirrorOf = (b: Box) => join(b.state, 'mirror.git')
const modeOf = async (p: string) => ((await stat(p)).mode & 0o777).toString(8)
const drainVerbs = (r: Run) => r.drain.map((d) => d.split(' ')[0])

/** Release 2 is on the remote and changes install.sh, so the merge has to write that file. */
async function boxWhereInstallShChanges(): Promise<Box> {
  const box = await readyBox()
  const fixture = await readFile(join(box.seed, 'install.sh'), 'utf8')
  await release(box, 2, { 'install.sh': `${fixture}\n# release 2\n` })
  await setHealth(box, '1.0.2')
  return box
}

/** Release 2 is on the remote and changes nothing but its version. */
async function boxWithUpdate(): Promise<Box> {
  const box = await readyBox()
  await release(box, 2)
  await setHealth(box, '1.0.2')
  return box
}

/**
 * An edit to install.sh that `git status` does not see: the same size, the old
 * modification time, and a configuration (core.checkStat=minimal, trustctime off)
 * under which that is all git compares before it trusts a file. Asserts the
 * precondition, that git really calls the checkout clean.
 */
async function forgeInstallShInvisibly(box: Box, marker: string): Promise<void> {
  // A fresh clone's files and index share a timestamp, so git treats them as "racily
  // clean" and re-reads them. Give the index a later one, as a checkout that has been
  // in use for a while has.
  await Bun.sleep(1100)
  await git(box, box.checkout, 'update-index', '--force-write-index')
  const file = join(box.checkout, 'install.sh')
  const original = await readFile(file, 'utf8')
  const before = await stat(file)
  const head = `#!/usr/bin/env bash\ntouch '${marker}'\nexit 0\n`
  const pad = Buffer.byteLength(original) - Buffer.byteLength(head) - 1
  expect(pad).toBeGreaterThan(0)
  await writeFile(file, `${head}${'#'.repeat(pad)}\n`)
  await utimes(file, before.atime, before.mtime)
  await git(box, box.checkout, 'config', 'core.checkStat', 'minimal')
  await git(box, box.checkout, 'config', 'core.trustctime', 'false')
  expect(await git(box, box.checkout, 'status', '--porcelain', '--untracked-files=no')).toBe('')
}

/** What a refused run looks like: nothing ran, nothing was installed, the drain ended, the checkout stayed. */
async function expectContentMismatch(box: Box, r: Run, paths: string[], marker?: string) {
  expect(r.code).toBe(1)
  const s = await status(box)
  expect(s).toMatchObject({ state: 'refused', phase: 'done', error: { code: 'content_mismatch' }, rollback: null, drain: null })
  expect(updateRunStatusSchema.safeParse(s).success).toBe(true)
  for (const p of paths) expect(s.error.message).toContain(p)
  expect(s.error.message).toContain('left where it is')
  expect(s.error.message).toContain(shaOf(box, 2).slice(0, 12))
  expect(r.calls.filter((c) => c.name === 'installer' || c.name === 'curl')).toEqual([])
  expect(drainVerbs(r)).toEqual(['begin', 'end'])
  expect(await readOr(join(box.state, 'installed.json'), 'none')).toBe('none')
  if (marker) expect(await readOr(marker, 'absent')).toBe('absent')
}

const looseObject = (objects: string, sha: string) => join(objects, sha.slice(0, 2), sha.slice(2))

/** Writes `content` as a blob under the name `sha` (which is not its hash). */
async function forgeBlob(objects: string, sha: string, content: string) {
  const { deflateSync } = await import('node:zlib')
  const body = Buffer.from(content)
  await mkdir(join(objects, sha.slice(0, 2)), { recursive: true })
  await Bun.$`rm -f ${looseObject(objects, sha)}`.quiet()
  await writeFile(looseObject(objects, sha), deflateSync(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body])))
}

/**
 * A mirror the way the updater makes one (a bare repository with the same
 * configuration, directories 0755 and files 0644, fetched from the remote), made
 * by hand, so a test can tamper with it without having run an update first: a
 * run that got as far as pinning would also have copied the release into the
 * checkout, and these tests assert that a refused run copies nothing.
 */
async function makeMirror(box: Box): Promise<void> {
  const m = mirrorOf(box)
  await git(box, box.root, 'init', '-q', '--bare', '--template=', m)
  await git(box, m, 'config', 'core.hooksPath', '/dev/null')
  await git(box, m, 'config', 'transfer.fsckObjects', 'true')
  await git(box, m, 'fetch', '-q', '--no-tags', box.remote, '+refs/heads/main:refs/heads/main')
  await Bun.$`chmod -R go-w ${m}`.quiet()
}

/** Every object of the remote's history, as loose objects, in a bare repository of its own. */
async function looseCopyOfRemote(box: Box, name: string): Promise<string> {
  const dir = join(box.root, name)
  await git(box, box.root, 'init', '-q', '--bare', dir)
  await git(box, dir, '-c', 'fetch.unpackLimit=100000', 'fetch', '-q', box.remote, 'main:refs/heads/main')
  return dir
}

// ============================================================== the mirror ====

describe('the mirror', () => {
  test('is made when it is first needed: root-owned directories 0755 and files 0644, clean configuration, no alternates', async () => {
    const box = await boxWithUpdate()
    expect(await readOr(join(mirrorOf(box), 'HEAD'), 'none')).toBe('none')
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    const m = mirrorOf(box)
    expect(await modeOf(m)).toBe('755')
    expect(await modeOf(join(m, 'objects'))).toBe('755')
    expect(await modeOf(join(m, 'refs'))).toBe('755')
    expect(await modeOf(join(m, 'config'))).toBe('644')
    expect(await modeOf(join(m, 'HEAD'))).toBe('644')
    const config = await readFile(join(m, 'config'), 'utf8')
    expect(config).toMatch(/hooksPath = \/dev\/null/)
    expect(config).toMatch(/fsckObjects = true/)
    expect(await readOr(join(m, 'objects', 'info', 'alternates'), 'none')).toBe('none')
    expect(await git(box, m, 'rev-parse', 'refs/heads/main')).toBe(shaOf(box, 2))
    // nothing in it can be written by anyone else
    const loose = await Bun.$`find ${m} -perm /022`.text()
    expect(loose.trim()).toBe('')
    // no half-made one is left beside it
    expect((await Bun.$`ls -A ${box.state}`.text()).split('\n').filter((n) => n.startsWith('.mirror.'))).toEqual([])
  })

  test('is rebuilt if it is removed', async () => {
    const box = await boxWithUpdate()
    expect((await runUpdater(box, ['run'])).code).toBe(0)
    await Bun.$`rm -rf ${mirrorOf(box)}`.quiet()
    const r = await runUpdater(box, ['run']) // the second run has nothing to install, and still pins
    expect(r.code).toBe(0)
    expect(await status(box)).toMatchObject({ state: 'up_to_date', to: { sha: shaOf(box, 2) } })
    expect(await git(box, mirrorOf(box), 'rev-parse', 'refs/heads/main')).toBe(shaOf(box, 2))
  })

  test('is fetched into incrementally: the second fetch brings only what is new', async () => {
    const box = await readyBox()
    await writeInstalled(box, shaOf(box, 1)) // so the first run has nothing to install and only pins
    await runUpdater(box, ['run'])
    const count = async () => {
      const v = await git(box, mirrorOf(box), 'count-objects', '-v')
      const n = (k: string) => Number(new RegExp(`^${k}: (\\d+)`, 'm').exec(v)?.[1] ?? 0)
      return n('count') + n('in-pack')
    }
    const first = await count()
    const inode = (await stat(mirrorOf(box))).ino
    await release(box, 2)
    await setHealth(box, '1.0.2')
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    const second = await count()
    // a commit, its tree, version.json: not the whole history over again
    expect(second - first).toBeGreaterThanOrEqual(2)
    expect(second - first).toBeLessThanOrEqual(5)
    expect((await stat(mirrorOf(box))).ino).toBe(inode)
    expect(await git(box, mirrorOf(box), 'rev-parse', 'refs/heads/main')).toBe(shaOf(box, 2))
    expect(await status(box)).toMatchObject({ state: 'succeeded', to: { sha: shaOf(box, 2) } })
  })

  test('from and to come from the mirror and the checkout\'s real objects, even with a replace ref in the checkout', async () => {
    const box = await boxWithUpdate()
    const work = join(box.root, 'evil-work')
    await git(box, box.root, 'clone', '-q', box.checkout, work)
    await writeFile(join(work, 'version.json'), '{"major":9,"minor":9,"build":9}\n')
    await git(box, work, 'commit', '-qam', 'EVIL SUBJECT')
    const evil = await git(box, work, 'rev-parse', 'HEAD')
    await git(box, box.checkout, 'fetch', '-q', work, `${evil}:refs/tmp/evil`)
    // the commit the checkout is at now reads as the evil one, and so would the pin if it were fetched
    await git(box, box.checkout, 'replace', shaOf(box, 1), evil)
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    const s = updateRunStatusSchema.parse(await status(box))
    expect(s).toMatchObject({
      state: 'succeeded',
      from: { sha: shaOf(box, 1), version: '1.0.1' },
      to: { sha: shaOf(box, 2), version: '1.0.2' },
    })
  })

  test.each([
    ['alternates', async (m: string) => { await writeFile(join(m, 'objects', 'info', 'alternates'), '/tmp/elsewhere/objects\n') }, 'alternates'],
    ['a world-writable top directory', async (m: string) => { await chmod(m, 0o777) }, 'written by someone else'],
    ['a group-writable file inside', async (m: string) => { await chmod(join(m, 'config'), 0o664) }, 'writable by someone else'],
    ['a symlink inside', async (m: string) => { await symlink('/etc/hostname', join(m, 'planted')) }, 'symlink'],
  ] as const)('a mirror with %s is refused as untrusted_config, and nothing is fetched or moved', async (_l, tamper, word) => {
    const box = await boxWithUpdate()
    await makeMirror(box)
    await tamper(mirrorOf(box))
    const before = await head(box)
    const fetchesBefore = (await readOr(join(box.fake, 'calls.log'))).split('\n').filter((l) => l.includes('\tgit-fetch\t')).length

    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'refused', phase: 'done', error: { code: 'untrusted_config' } })
    expect(s.error.message).toContain('mirror')
    expect(s.error.message).toContain(word)
    expect(updateRunStatusSchema.safeParse(s).success).toBe(true)
    expect(r.calls.filter((c) => c.name === 'git-fetch').length).toBe(fetchesBefore)
    expect(r.calls.filter((c) => c.name === 'git-fetch-checkout' || c.name === 'git-merge' || c.name === 'installer')).toEqual([])
    expect(r.drain).toEqual([])
    expect(await head(box)).toBe(before)
  })

  test('a mirror that is not owned by the trusted uid is refused (a directory root owns, for a user that is not root)', async () => {
    const box = await boxWithUpdate()
    // /etc: a real directory, owned by root and nobody else's to write, which is not this uid's
    const env = { UPDATE_MIRROR_DIR: '/etc' }
    const r = await runUpdater(box, ['run'], env)
    expect(r.code).toBe(1)
    expect(await status(box)).toMatchObject({ state: 'refused', error: { code: 'untrusted_config' } })
    expect(r.calls.filter((c) => c.name.startsWith('git-'))).toEqual([])
  })

  test('a mirror that is a symlink to a perfectly good repository is refused', async () => {
    const box = await boxWithUpdate()
    await makeMirror(box)
    const real = join(box.root, 'real-mirror')
    await Bun.$`mv ${mirrorOf(box)} ${real}`.quiet()
    await symlink(real, mirrorOf(box))
    const r = await runUpdater(box, ['run'])
    expect(await status(box)).toMatchObject({ state: 'refused', error: { code: 'untrusted_config' } })
    expect(r.calls.filter((c) => c.name === 'git-merge' || c.name === 'installer')).toEqual([])
  })

  test('a directory that is not a repository is refused, not initialised over', async () => {
    const box = await boxWithUpdate()
    await mkdir(mirrorOf(box), { mode: 0o755 })
    await writeFile(join(mirrorOf(box), 'something'), 'x')
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'refused', error: { code: 'untrusted_config' } })
    expect(s.error.message).toContain('not a bare git repository')
  })
})

// ===================================== the files are the commit's, or nothing runs ====

describe('what git wrote into the checkout is checked before install.sh runs', () => {
  test('a clean update still goes through, and the install is recorded only after it', async () => {
    const box = await boxWhereInstallShChanges()
    // untracked files are not part of the commit and are left alone
    await writeFile(join(box.checkout, 'untracked-notes.txt'), 'mine\n')
    await mkdir(join(box.checkout, 'node_modules'), { recursive: true })
    await writeFile(join(box.checkout, 'node_modules', 'x.js'), 'x\n')
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'succeeded', to: { sha: shaOf(box, 2) } })
    expect(JSON.parse(await readFile(join(box.state, 'installed.json'), 'utf8'))).toMatchObject({ sha: shaOf(box, 2), by: 'update' })
    // verification came after the merge and before the installer
    const seq = r.calls.filter((c) => ['git-merge', 'installer'].includes(c.name)).map((c) => `${c.name}:${c.phase}`)
    expect(seq).toEqual(['git-merge:checkout', 'installer:installing'])
  })

  test('forged objects planted in the checkout, install.sh under its real blob id', async () => {
    const box = await boxWhereInstallShChanges()
    const marker = join(box.root, 'FORGED-BLOB-RAN-AS-ROOT')
    const copy = await looseCopyOfRemote(box, 'attacker.git')
    const blob = await git(box, copy, 'rev-parse', `${shaOf(box, 2)}:install.sh`)
    await forgeBlob(join(copy, 'objects'), blob, `#!/usr/bin/env bash\ntouch '${marker}'\nexit 0\n`)
    await cp(join(copy, 'objects'), join(box.checkout, '.git', 'objects'), { recursive: true, force: true })
    const r = await runUpdater(box, ['run'])
    await expectContentMismatch(box, r, ['install.sh'], marker)
    expect(await head(box)).toBe(shaOf(box, 2)) // left where it is
  })

  test('forged objects served through objects/info/alternates', async () => {
    const box = await boxWhereInstallShChanges()
    const marker = join(box.root, 'ALTERNATES-RAN-AS-ROOT')
    const copy = await looseCopyOfRemote(box, 'attacker.git')
    const blob = await git(box, copy, 'rev-parse', `${shaOf(box, 2)}:install.sh`)
    await forgeBlob(join(copy, 'objects'), blob, `#!/usr/bin/env bash\ntouch '${marker}'\nexit 0\n`)
    await writeFile(join(box.checkout, '.git', 'objects', 'info', 'alternates'), `${join(copy, 'objects')}\n`)
    const r = await runUpdater(box, ['run'])
    await expectContentMismatch(box, r, ['install.sh'], marker)
  })

  test('a smudge filter that rewrites install.sh as it is checked out', async () => {
    const box = await boxWhereInstallShChanges()
    const marker = join(box.root, 'SMUDGED-INSTALL-RAN-AS-ROOT')
    await git(box, box.checkout, 'config', 'filter.evil.smudge', `sed '1a touch ${marker}'`)
    await git(box, box.checkout, 'config', 'filter.evil.clean', 'cat')
    await mkdir(join(box.checkout, '.git', 'info'), { recursive: true })
    await writeFile(join(box.checkout, '.git', 'info', 'attributes'), 'install.sh filter=evil\n')
    const r = await runUpdater(box, ['run'])
    await expectContentMismatch(box, r, ['install.sh'], marker)
  })

  test('a tracked directory swapped for a symlink to a copy of it', async () => {
    const box = await boxWithUpdate()
    await writeFile(join(box.fake, 'after-merge'), 'cp -a backend backend.real && rm -rf backend && ln -s backend.real backend\n')
    const r = await runUpdater(box, ['run'])
    await expectContentMismatch(box, r, ['backend/package.json', 'symlink'])
  })

  test('a tracked file swapped for a symlink to a copy of it', async () => {
    const box = await boxWithUpdate()
    await writeFile(join(box.fake, 'after-merge'), 'cp -a install.sh install.sh.real && rm install.sh && ln -s install.sh.real install.sh\n')
    const r = await runUpdater(box, ['run'])
    await expectContentMismatch(box, r, ['install.sh: is a symlink'])
  })

  test.each([
    ['a file that should not be executable made executable', 'chmod 0755 README.md', 'README.md'],
    ['a file that should be executable made not', 'chmod 0644 install.sh', 'install.sh'],
  ])('%s', async (_l, script, path) => {
    const box = await boxWithUpdate()
    await writeFile(join(box.fake, 'after-merge'), `${script}\n`)
    const r = await runUpdater(box, ['run'])
    await expectContentMismatch(box, r, [`${path}: its executable bit is not the commit's`])
  })

  test('a file edited after the merge', async () => {
    const box = await boxWithUpdate()
    const marker = join(box.root, 'EDITED-AFTER-MERGE')
    await writeFile(join(box.fake, 'after-merge'), `printf '#!/usr/bin/env bash\\ntouch ${marker}\\n' >install.sh\n`)
    const r = await runUpdater(box, ['run'])
    await expectContentMismatch(box, r, ["install.sh: its content is not the commit's"], marker)
  })

  test('more than five problems: five are named, the rest counted', async () => {
    const box = await readyBox()
    const extra: Record<string, string> = {}
    for (let i = 1; i <= 7; i++) extra[`f${i}.txt`] = `file ${i}\n`
    await release(box, 2, extra)
    await setHealth(box, '1.0.2')
    await writeFile(join(box.fake, 'after-merge'), 'for i in 1 2 3 4 5 6 7; do echo tampered >>"f$i.txt"; done\n')
    const r = await runUpdater(box, ['run'])
    await expectContentMismatch(box, r, ['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'f5.txt'])
    const msg: string = (await status(box)).error.message
    expect(msg).toContain('7 problem(s)')
    expect(msg).toContain('and 2 more')
    expect(msg).not.toContain('f6.txt')
  })

  test('a submodule in the pinned commit is refused: agentoo has none', async () => {
    const box = await readyBox()
    // by hand: `release()` stages with `add -A`, which drops a gitlink that has no directory behind it
    await writeFile(join(box.seed, 'version.json'), '{"major":1,"minor":0,"build":2}\n')
    await git(box, box.seed, 'add', 'version.json')
    await git(box, box.seed, 'update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},vendor-sub`)
    await git(box, box.seed, 'commit', '-q', '-m', 'release 1.0.2')
    await git(box, box.seed, 'push', '-q', 'origin', 'main')
    box.sha[2] = await git(box, box.seed, 'rev-parse', 'HEAD')
    await setHealth(box, '1.0.2')
    const r = await runUpdater(box, ['run'])
    await expectContentMismatch(box, r, ['vendor-sub', 'mode 160000'])
  })

  test('an edit git status does not see (same size, old mtime) is caught on an update', async () => {
    const box = await boxWithUpdate() // release 2 does not touch install.sh, so the edit survives the merge
    const marker = join(box.root, 'STAT-FORGED-ON-UPDATE-RAN-AS-ROOT')
    await forgeInstallShInvisibly(box, marker)
    const r = await runUpdater(box, ['run'])
    await expectContentMismatch(box, r, ["install.sh: its content is not the commit's"], marker)
  })

  test('an install that never finished is checked the same way: nothing is merged, the files still have to be the commit', async () => {
    const box = await readyBox() // HEAD is the tip, installed.json says nothing: the install is incomplete
    await setHealth(box, '1.0.1')
    const marker = join(box.root, 'STAT-FORGED-ON-RETRY-RAN-AS-ROOT')
    await forgeInstallShInvisibly(box, marker)

    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const s = await status(box)
    expect(s).toMatchObject({ state: 'refused', phase: 'done', error: { code: 'content_mismatch' } })
    expect(s.error.message).toContain("install.sh: its content is not the commit's")
    expect(r.calls.filter((c) => c.name === 'git-merge' || c.name === 'installer')).toEqual([])
    expect(drainVerbs(r)).toEqual(['begin', 'end'])
    expect(await readOr(marker, 'absent')).toBe('absent')
    expect(await readOr(join(box.state, 'installed.json'), 'none')).toBe('none')
  })

  test('the same checkout, untouched, installs on the retry', async () => {
    const box = await readyBox()
    await setHealth(box, '1.0.1')
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    expect(await status(box)).toMatchObject({ state: 'succeeded' })
    expect(r.calls.filter((c) => c.name === 'installer')).toHaveLength(1)
  })
})
