// PATCH /projects/{id} with `remoteUrl` end to end: projectsRouter -> service
// -> real git on real repositories, against a real Postgres. The change under
// test is that a new remote reaches the repository's own `origin`, not only
// the `remote_url` column. See project-remote-routes-db-child.ts for the
// fixture behind each fact, and pg-cluster.ts for why this runs in a child.
//
// Global git config is isolated exactly as in git-identity-routes.test.ts:
// scratch GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM=1, scratch HOME. PROJECTS_DIR
// sits inside an outer git work tree (OUTER), the deployed layout, so a gate
// that lets a write escape `repo/` shows up as a change to OUTER's config.

import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { type Cluster, postgresBinDir, startTempCluster } from './pg-cluster'

const BACKEND = new URL('..', import.meta.url).pathname
const SCRATCH = `/tmp/agentoo-project-remote-routes-${process.pid}`
const OUTER = join(SCRATCH, 'outer')
const PROJECTS = join(OUTER, 'projects')
const GLOBAL = join(SCRATCH, 'global-gitconfig')
const HOME = join(SCRATCH, 'home')

const OLD_URL = 'git@old-host.example:acme/widget.git'
const NEW_SSH = 'ssh://git@new-host.example:2222/acme/widget.git'
const NEW_HTTPS = 'https://new-host.example/acme/widget.git'
const DEFAULT_FETCH = ['+refs/heads/*:refs/remotes/origin/*']

type Facts = Record<string, Record<string, unknown>>

let cluster: Cluster | undefined
let facts: Facts = {}
let setupError = ''

const realGlobalPath = join(homedir(), '.gitconfig')
const readRealGlobal = async () =>
  existsSync(realGlobalPath) ? await readFile(realGlobalPath, 'utf8') : '<missing>'
const realGlobalBefore = await readRealGlobal()

const hasPostgres = Boolean(postgresBinDir())

function spawnGit(args: string[], cwd: string) {
  return Bun.spawnSync(['git', ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? '',
      HOME,
      GIT_CONFIG_GLOBAL: GLOBAL,
      GIT_CONFIG_NOSYSTEM: '1',
    },
  })
}

let outerConfigBefore = ''

if (hasPostgres) {
  try {
    await mkdir(HOME, { recursive: true })
    await mkdir(join(SCRATCH, 'operator'), { recursive: true })
    await writeFile(GLOBAL, '')
    await mkdir(PROJECTS, { recursive: true })
    if (spawnGit(['init', '-q', '-b', 'main', OUTER], SCRATCH).exitCode !== 0) {
      throw new Error('could not init the outer repo')
    }
    outerConfigBefore = await readFile(join(OUTER, '.git', 'config'), 'utf8')
    cluster = await startTempCluster(join(BACKEND, 'src/db/migrations'))
    const child = Bun.spawn(['bun', join(BACKEND, 'tests/project-remote-routes-db-child.ts')], {
      cwd: BACKEND,
      env: {
        ...process.env,
        DATABASE_URL: cluster.connectionString,
        REDIS_URL: 'redis://127.0.0.1:1',
        PROJECTS_DIR: PROJECTS,
        ATTACHMENTS_DIR: join(SCRATCH, 'attachments'),
        CLAUDE_CODE_OAUTH_TOKEN: 'test-not-a-real-token',
        LOG_LEVEL: '1',
        HOME,
        GIT_CONFIG_GLOBAL: GLOBAL,
        GIT_CONFIG_NOSYSTEM: '1',
        PRR_SCRATCH: SCRATCH,
        PRR_OUTER_REPO: OUTER,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const marker = stdout.indexOf('__FACTS__')
    if (code !== 0 || marker === -1) {
      const failure = stdout.slice(stdout.indexOf('__ERROR__')) || stderr.slice(-4000)
      setupError = `child exited ${code}: ${failure}`
    } else {
      facts = JSON.parse(stdout.slice(marker + '__FACTS__'.length).trim()) as Facts
    }
  } catch (error) {
    setupError = error instanceof Error ? (error.stack ?? error.message) : String(error)
  }
}

afterAll(async () => {
  await cluster?.stop()
  await rm(SCRATCH, { recursive: true, force: true })
})

const dbTest = hasPostgres ? test : test.skip

// biome-ignore lint/suspicious/noExplicitAny: facts are free-form JSON from the child
const fact = (key: string): any => {
  const value = facts[key]
  if (!value) throw new Error(`child produced no "${key}" facts (setupError: ${setupError})`)
  if (typeof value.thrown === 'string') throw new Error(`scenario "${key}" threw: ${value.thrown}`)
  return value
}

test('the scenarios ran at all', () => {
  if (!hasPostgres) {
    console.warn('No Postgres server binaries on this box; project remote scenarios did not run.')
    return
  }
  expect(setupError).toBe('')
  expect(Object.keys(facts).sort()).toEqual([
    'adopted',
    'busy',
    'clone',
    'gitFailure',
    'httpsSwitch',
    'invalid',
    'lock',
    'noOrigin',
    'noRepo',
    'notFound',
    'outerFinal',
    'pushurl',
    'unchanged',
  ])
})

// --- 1. ready clone ----------------------------------------------------------

dbTest('a ready clone: origin, response, DB and a session worktree all read the new URL', () => {
  const f = fact('clone')
  expect(f.worktreeAdded).toBe(true)
  expect(f.status).toBe(200)
  expect(f.bodyRemoteUrl).toBe(NEW_SSH)
  expect(f.dbRemoteUrl).toBe(NEW_SSH)
  expect(f.repoOrigin).toBe(NEW_SSH)
  expect(f.worktreeOrigin).toBe(NEW_SSH)
  expect(f.urlValues).toEqual([NEW_SSH])
})

dbTest('a ready clone: the fetch refspec is kept, and a second change lands too', () => {
  const f = fact('clone')
  expect(f.fetchBefore).toEqual(DEFAULT_FETCH)
  expect(f.fetchAfter).toEqual(DEFAULT_FETCH)
  expect(f.second).toEqual({
    status: 200,
    bodyRemoteUrl: NEW_HTTPS,
    repoOrigin: NEW_HTTPS,
    worktreeOrigin: NEW_HTTPS,
    dbRemoteUrl: NEW_HTTPS,
  })
})

// --- 2. no origin yet ------------------------------------------------------------

dbTest('a ready repo with no origin gets one, with the standard fetch refspec', () => {
  const f = fact('noOrigin')
  expect(f.remotesBefore).toBe('')
  expect(f.status).toBe(200)
  expect(f.bodyRemoteUrl).toBe(NEW_HTTPS)
  expect(f.dbRemoteUrl).toBe(NEW_HTTPS)
  expect(f.repoOrigin).toBe(NEW_HTTPS)
  expect(f.remotesAfter).toBe('origin')
  expect(f.fetchAfter).toEqual(DEFAULT_FETCH)
})

// --- 3. adopted ---------------------------------------------------------------------

for (const variant of ['withOrigin', 'withoutOrigin']) {
  dbTest(`an adopted project (${variant}) is a 200 and the target folder's origin changes`, () => {
    const f = fact('adopted')[variant]
    expect({ status: f.status, error: f.error }).toEqual({ status: 200, error: undefined })
    expect(f.bodyRemoteUrl).toBe(NEW_SSH)
    expect(f.dbRemoteUrl).toBe(NEW_SSH)
    expect(f.targetOrigin).toBe(NEW_SSH)
    expect(f.repoStillSymlink).toBe(true)
  })
}

// --- 4. setup running --------------------------------------------------------------

for (const status of ['pending', 'cloning']) {
  dbTest(`a ${status} project refuses a remote change with 409 and changes nothing`, () => {
    const f = fact('busy')[status]
    expect(f.status).toBe(409)
    expect(typeof f.error).toBe('string')
    expect(f.bothStatus).toBe(409)
    expect(f.configUnchanged).toBe(true)
    expect(f.repoOrigin).toBe(OLD_URL)
    expect(f.dbRemoteUrl).toBe(OLD_URL)
  })
}

dbTest('a pending project with no repo on disk yet is also a 409 with the DB unchanged', () => {
  expect(fact('busy').pendingNoRepo).toEqual({ status: 409, dbRemoteUrl: OLD_URL })
})

// --- 5. invalid URLs ------------------------------------------------------------------

const INVALID = [
  'ext',
  'extNoSpace',
  'dashOption',
  'uploadPack',
  'whitespace',
  'newline',
  'tab',
  'fileUrl',
  'localPath',
  'empty',
  'tooLong',
]

for (const key of INVALID) {
  dbTest(`an invalid remote (${key}) is a 400`, () => {
    const c = fact('invalid').cases[key]
    expect(c.status).toBe(400)
    expect(typeof c.error).toBe('string')
  })
}

dbTest('no rejected remote changes the repo config, its origin, the DB or the outer repo', () => {
  const f = fact('invalid')
  expect(f.configUnchanged).toBe(true)
  expect(f.configMentionsEvil).toBe(false)
  expect(f.repoOrigin).toBe(OLD_URL)
  expect(f.dbRemoteUrl).toBe(OLD_URL)
  expect(f.outerConfigUnchanged).toBe(true)
})

// --- 6. no repository on disk ------------------------------------------------------------

const NO_REPO: [string, string][] = [
  ['needsManualMissingRepo', NEW_HTTPS],
  ['failedNothingOnDisk', NEW_HTTPS],
  ['plainDir_ready', NEW_SSH],
  ['plainDir_needs_manual', NEW_SSH],
  ['adoptedNonGit', NEW_SSH],
  ['adoptedDangling', NEW_SSH],
]

for (const [key, url] of NO_REPO) {
  dbTest(`no repository (${key}): 200, DB updated, the enclosing repo untouched`, () => {
    const f = fact('noRepo')[key]
    expect({ status: f.status, error: f.error }).toEqual({ status: 200, error: undefined })
    expect(f.bodyRemoteUrl).toBe(url)
    expect(f.dbRemoteUrl).toBe(url)
    expect(f.outerOrigin).toBeNull()
    expect(f.outerConfigUnchanged).toBe(true)
  })
}

dbTest('no repository: a missing repo/ is not created by the PATCH', () => {
  const f = fact('noRepo')
  expect(f.needsManualMissingRepo.repoExists).toBe(false)
  expect(f.failedNothingOnDisk.repoExists).toBe(false)
})

// The UI's "switch to https" button on a failed clone sends both fields at once.
for (const key of ['httpsSwitchMissingRepo', 'httpsSwitchPlainDir']) {
  dbTest(`remoteUrl + sshKeyId:null with no repository (${key}): 200, DB updated`, () => {
    const f = fact('noRepo')[key]
    expect({ status: f.status, error: f.error }).toEqual({ status: 200, error: undefined })
    expect(f.dbRemoteUrl).toBe(NEW_HTTPS)
    expect(f.dbSshKeyId).toBeNull()
  })

  dbTest(
    `remoteUrl + sshKeyId:null with no repository (${key}) leaves the enclosing repo alone`,
    () => {
      const f = fact('noRepo')[key]
      expect(f.outerOrigin).toBeNull()
      expect(f.outerSshCommand).toEqual(['ssh -i /outer/key'])
      expect(f.outerConfigUnchanged).toBe(true)
    },
  )
}

// --- 7. lock ---------------------------------------------------------------------------------

dbTest('a config.lock held for the whole request is a 409 "try again" and nothing changes', () => {
  const f = fact('lock')
  expect(f.status).toBe(409)
  expect(String(f.error)).toMatch(/locked/i)
  expect(String(f.error)).toMatch(/try again/i)
  expect(f.lockStill).toBe(true)
  expect(f.lockContent).toBe('held-by-test\n')
  expect(f.configUnchanged).toBe(true)
  expect(f.originDuring).toBe(OLD_URL)
  expect(f.dbDuring).toBe(OLD_URL)
})

dbTest('the 409 comes only after the retries (backoffs sum to 300ms)', () => {
  expect(fact('lock').elapsedMs).toBeGreaterThanOrEqual(290)
})

dbTest('a lock released while the helper is still retrying does not fail the request', () => {
  const f = fact('lock')
  expect(f.midReleaseStatus).toBe(200)
  expect(f.midReleaseOrigin).toBe(NEW_HTTPS)
  expect(f.midReleaseDb).toBe(NEW_HTTPS)
})

// --- 8. pushurl / other remotes ---------------------------------------------------------------

dbTest(
  'only remote.origin.url changes: pushurl, upstream, refspec, tagOpt and tracking stay',
  () => {
    const f = fact('pushurl')
    expect(f.status).toBe(200)
    expect(f.url).toEqual([NEW_SSH])
    expect(f.pushurl).toEqual(['git@push-host.example:acme/widget.git'])
    expect(f.pushUrlResolved).toBe('git@push-host.example:acme/widget.git')
    expect(f.upstream).toEqual(['https://upstream.example/acme/widget.git'])
    expect(f.upstreamFetch).toEqual(['+refs/heads/*:refs/remotes/upstream/*'])
    expect(f.fetchAfter).toEqual(f.fetchBefore)
    expect(f.tagOpt).toEqual(['--no-tags'])
    expect(f.branchRemote).toEqual(['origin'])
    expect(f.branchMerge).toEqual(['refs/heads/main'])
  },
)

// --- 9. switch to https on a ready repo ------------------------------------------------------

dbTest('remoteUrl + sshKeyId:null on a ready repo updates both, in git and in the DB', () => {
  const f = fact('httpsSwitch')
  expect({ status: f.status, error: f.error }).toEqual({ status: 200, error: undefined })
  expect(f.bodyRemoteUrl).toBe(NEW_HTTPS)
  expect(f.bodySshKeyId).toBeNull()
  expect(f.dbRemoteUrl).toBe(NEW_HTTPS)
  expect(f.dbSshKeyId).toBeNull()
  expect(f.repoOrigin).toBe(NEW_HTTPS)
  expect(f.sshCommand).toBeNull()
})

// --- 10. unchanged behaviour ---------------------------------------------------------------

dbTest('PATCH with only defaultBranch or only name works and never touches the repo config', () => {
  const f = fact('unchanged')
  expect(f.branchStatus).toBe(200)
  expect(f.branchBody).toEqual({ defaultBranch: 'develop', remoteUrl: OLD_URL })
  expect(f.nameStatus).toBe(200)
  expect(f.nameBody).toEqual({ name: 'Renamed Project', remoteUrl: OLD_URL })
  expect(f.configUnchangedByBranch).toBe(true)
  expect(f.configUnchangedByName).toBe(true)
  expect(f.repoOrigin).toBe(OLD_URL)
  expect(f.db).toEqual({ name: 'Renamed Project', defaultBranch: 'develop', remoteUrl: OLD_URL })
})

dbTest('the 409 for running setup applies to remote changes only, not a rename', () => {
  const f = fact('unchanged')
  expect(f.busyNameStatus).toBe(200)
  expect(f.busyName).toBe('Busy Renamed')
  expect(f.adoptedStatus).toBe(200)
  expect(f.adoptedBranch).toBe('trunk')
})

// --- failures that are not a lock ----------------------------------------------------------

dbTest('a git failure other than a lock changes nothing and never echoes a token back', () => {
  const f = fact('gitFailure')
  expect(f.status).toBe(500)
  expect(typeof f.error).toBe('string')
  expect(String(f.bodyText)).not.toContain('s3cr3t-token-value')
  expect(f.configUnchanged).toBe(true)
  expect(f.dbRemoteUrl).toBe(OLD_URL)
})

dbTest('an unknown project is a 404', () => {
  expect(fact('notFound')).toEqual({ status: 404, error: 'Project not found' })
})

// --- isolation --------------------------------------------------------------------------------

dbTest('the outer repo never gained a remote', () => {
  expect(fact('outerFinal')).toEqual({ origin: null, remotes: '' })
})

dbTest("the outer repo's config is byte-identical after every scenario", async () => {
  if (!outerConfigBefore) throw new Error(`setup did not run: ${setupError}`)
  expect(await readFile(join(OUTER, '.git', 'config'), 'utf8')).toBe(outerConfigBefore)
})

test("this file never changes the real user's ~/.gitconfig", async () => {
  expect(await readRealGlobal()).toBe(realGlobalBefore)
})
