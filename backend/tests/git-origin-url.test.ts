// setOriginUrl (src/lib/git.ts) against real temp repositories: what
// `git fetch`/`git push` will actually use after a remote change in settings.
// The HTTP side, gates included, is project-remote-routes.test.ts; this file
// is the helper alone — set vs add, the `--` guard, what it leaves alone, the
// config.lock retries, and the withRepoLock pairing it relies on.

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import './setup-env'

const { addWorktree, git, isConfigLockError, setOriginUrl, withRepoLock } = await import(
  '../src/lib/git'
)

let root: string
let globalConfigPath: string
let previousGitConfigGlobal: string | undefined
let previousNoSystem: string | undefined

/** git with only PATH and the scratch global config — what a human runs. */
function bare(args: string[], cwd: string) {
  const proc = Bun.spawnSync(['git', ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: '/nonexistent',
      GIT_CONFIG_GLOBAL: globalConfigPath,
      GIT_CONFIG_NOSYSTEM: '1',
    },
  })
  return {
    code: proc.exitCode,
    out: new TextDecoder().decode(proc.stdout).trim(),
    err: new TextDecoder().decode(proc.stderr).trim(),
  }
}

const getAll = (repo: string, key: string) => {
  const r = bare(['config', '--local', '--get-all', key], repo)
  return r.code === 0 ? r.out.split('\n') : null
}

async function freshRepo(name: string, origin?: string): Promise<string> {
  const repo = join(root, name)
  expect((await git(['init', '-q', '-b', 'main', repo])).ok).toBe(true)
  if (origin) expect(bare(['remote', 'add', 'origin', origin], repo).code).toBe(0)
  return repo
}

beforeAll(async () => {
  previousGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL
  previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM
  root = await mkdtemp(join(tmpdir(), 'agentoo-git-origin-'))
  globalConfigPath = join(root, 'global-gitconfig')
  await writeFile(globalConfigPath, '')
  process.env.GIT_CONFIG_GLOBAL = globalConfigPath
  process.env.GIT_CONFIG_NOSYSTEM = '1'
})

afterAll(async () => {
  if (previousGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
  else process.env.GIT_CONFIG_GLOBAL = previousGitConfigGlobal
  if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
  else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem
  await rm(root, { recursive: true, force: true })
})

test('an existing origin is repointed, and a session worktree reads the new URL', async () => {
  const repo = await freshRepo('existing', 'git@old.example:a/b.git')
  bare(['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '--allow-empty', '-qm', 'x'], repo)
  const wt = join(root, 'existing-wt')
  expect((await addWorktree(repo, wt, 'agentoo/s-origin')).ok).toBe(true)

  const result = await setOriginUrl(repo, 'https://new.example/a/b.git')

  expect({ ok: result.ok, exitCode: result.exitCode }).toEqual({ ok: true, exitCode: 0 })
  expect(getAll(repo, 'remote.origin.url')).toEqual(['https://new.example/a/b.git'])
  expect(bare(['remote', 'get-url', 'origin'], wt).out).toBe('https://new.example/a/b.git')
  expect(getAll(repo, 'remote.origin.fetch')).toEqual(['+refs/heads/*:refs/remotes/origin/*'])
})

test('a repo with no origin gets one added, with the standard fetch refspec', async () => {
  const repo = await freshRepo('no-origin')
  expect(bare(['remote'], repo).out).toBe('')

  const result = await setOriginUrl(repo, 'git@new.example:a/b.git')

  expect(result.ok).toBe(true)
  expect(bare(['remote'], repo).out).toBe('origin')
  expect(getAll(repo, 'remote.origin.url')).toEqual(['git@new.example:a/b.git'])
  expect(getAll(repo, 'remote.origin.fetch')).toEqual(['+refs/heads/*:refs/remotes/origin/*'])
})

test('a URL that looks like an option is stored as a URL, never parsed as a flag', async () => {
  // checkRemoteUrl refuses these upstream; this proves the second guard alone.
  for (const [name, url] of [
    ['dash-set', '--upload-pack=x'],
    ['dash-add', '-oProxyCommand=x'],
  ] as const) {
    const repo = await freshRepo(name, name === 'dash-set' ? 'git@old.example:a/b.git' : undefined)
    const result = await setOriginUrl(repo, url)
    expect({ name, ok: result.ok }).toEqual({ name, ok: true })
    expect(getAll(repo, 'remote.origin.url')).toEqual([url])
    expect(getAll(repo, 'remote.origin.uploadpack')).toBeNull()
  }
})

test('pushurl, other remotes, tagOpt and branch tracking are left exactly as they were', async () => {
  const repo = await freshRepo('pushurl', 'git@old.example:a/b.git')
  bare(['remote', 'set-url', '--push', 'origin', 'git@push.example:a/b.git'], repo)
  bare(['remote', 'add', 'upstream', 'https://up.example/a/b.git'], repo)
  bare(['config', 'remote.origin.tagOpt', '--no-tags'], repo)
  bare(['config', 'branch.main.remote', 'origin'], repo)

  expect((await setOriginUrl(repo, 'https://new.example/a/b.git')).ok).toBe(true)

  expect(getAll(repo, 'remote.origin.url')).toEqual(['https://new.example/a/b.git'])
  expect(getAll(repo, 'remote.origin.pushurl')).toEqual(['git@push.example:a/b.git'])
  expect(getAll(repo, 'remote.upstream.url')).toEqual(['https://up.example/a/b.git'])
  expect(getAll(repo, 'remote.origin.tagopt')).toEqual(['--no-tags'])
  expect(getAll(repo, 'branch.main.remote')).toEqual(['origin'])
})

test('a config.lock held throughout fails as a lock error after ~300ms, config untouched', async () => {
  const repo = await freshRepo('locked', 'git@old.example:a/b.git')
  const lock = join(repo, '.git', 'config.lock')
  await writeFile(lock, 'held\n')
  const before = await readFile(join(repo, '.git', 'config'), 'utf8')

  const t0 = performance.now()
  const result = await setOriginUrl(repo, 'https://new.example/a/b.git')
  const elapsed = performance.now() - t0

  expect(result.ok).toBe(false)
  expect(isConfigLockError(result)).toBe(true)
  expect(elapsed).toBeGreaterThanOrEqual(290)
  expect(await readFile(join(repo, '.git', 'config'), 'utf8')).toBe(before)
  expect(await readFile(lock, 'utf8')).toBe('held\n')
})

test('a config.lock released during the backoffs lets the write through', async () => {
  const repo = await freshRepo('lock-released', 'git@old.example:a/b.git')
  const lock = join(repo, '.git', 'config.lock')
  await writeFile(lock, 'held\n')
  // The first retry is ~20ms in and the last ~300ms in, so 60ms is well
  // inside the window whatever the machine's spawn latency.
  const release = Bun.sleep(60).then(() => rm(lock, { force: true }))

  const result = await setOriginUrl(repo, 'https://new.example/a/b.git')
  await release

  expect(result.ok).toBe(true)
  expect(getAll(repo, 'remote.origin.url')).toEqual(['https://new.example/a/b.git'])
  expect(existsSync(lock)).toBe(false)
})

test('a hand-edited multi-valued remote.origin.url is a non-lock failure and is left as is', async () => {
  const repo = await freshRepo('multi', 'git@one.example:a/b.git')
  bare(['config', '--add', 'remote.origin.url', 'git@two.example:a/b.git'], repo)

  const result = await setOriginUrl(repo, 'https://new.example/a/b.git')

  expect(result.ok).toBe(false)
  expect(isConfigLockError(result)).toBe(false)
  expect(getAll(repo, 'remote.origin.url')).toEqual([
    'git@one.example:a/b.git',
    'git@two.example:a/b.git',
  ])
})

// Which call goes first is not defined: withRepoLock awaits realpath() before
// joining the chain, so two calls made in the same tick queue in whichever
// order their realpath resolves. What it does guarantee is that the set-url /
// add pair of one never interleaves with the other's — without that, both
// would see "No such remote", and the second `add` would fail with "remote
// origin already exists".
test('two calls under withRepoLock on a repo with no origin both succeed and leave one URL', async () => {
  const repo = await freshRepo('concurrent')
  const urls = ['https://a.example/x.git', 'https://b.example/x.git']
  const results = await Promise.all(
    urls.map((url) => withRepoLock(repo, () => setOriginUrl(repo, url))),
  )
  expect(results.map((r) => r.ok)).toEqual([true, true])
  const stored = getAll(repo, 'remote.origin.url')
  expect(stored).toHaveLength(1)
  expect(urls).toContain(stored?.[0] ?? '')
  expect(getAll(repo, 'remote.origin.fetch')).toEqual(['+refs/heads/*:refs/remotes/origin/*'])
})
