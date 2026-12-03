// Runs every scenario for PATCH /projects/{id} with `remoteUrl` once, against
// the throwaway cluster its parent (project-remote-routes.test.ts) started, and
// prints what happened as JSON — facts here, every assertion in the parent
// (same shape as git-identity-routes-db-child.ts).
//
// What is under test is that a changed remote reaches the repository's real
// `origin`, not only the `remote_url` column. Every repo is a real git
// repository on disk under a temp PROJECTS_DIR that sits inside an outer git
// work tree, because that is the deployed layout (/opt/agentoo/projects inside
// the /opt/agentoo checkout) and the enclosing repo is the one a wrong gate
// would write into. The parent isolates global git config.

import { mock } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertDisposableTestDb } from './disposable-db-guard'

await assertDisposableTestDb()

const SRC = new URL('../src', import.meta.url).pathname

mock.module('bullmq', () => ({
  Queue: class {
    async add() {
      return { id: 'job-1' }
    }
    async upsertJobScheduler() {}
    async close() {}
  },
  Worker: class {
    on() {
      return this
    }
    async close() {}
  },
}))

mock.module('ioredis', () => {
  class FakeRedis {
    on() {
      return this
    }
    async quit() {}
    disconnect() {}
  }
  return { default: FakeRedis, Redis: FakeRedis }
})

mock.module(`${SRC}/lib/events.ts`, () => ({
  sessionChannel: (id: string) => `agentoo:session:${id}`,
  controlChannel: (id: string) => `agentoo:control:${id}`,
  publishSessionEvent: async () => {},
  publishControl: async () => {},
  subscribeSession: () => () => {},
  subscribeControl: () => () => {},
}))

const { closeDb, db } = await import(`${SRC}/db/client.ts`)
const { projects, sshKeys } = await import(`${SRC}/db/schema.ts`)
const { projectsRouter } = await import(`${SRC}/features/projects/routes.ts`)
const { addWorktree, git } = await import(`${SRC}/lib/git.ts`)
const { projectRepo, projectRoot } = await import(`${SRC}/lib/paths.ts`)
const { OpenAPIHono } = await import('@hono/zod-openapi')
const { openApiValidationHook } = await import(`${SRC}/lib/openapi-hook.ts`)
const { eq } = await import('drizzle-orm')

const app = new OpenAPIHono({ defaultHook: openApiValidationHook })
app.route('/api', projectsRouter)

const SCRATCH = process.env.PRR_SCRATCH ?? ''
const OUTER_REPO = process.env.PRR_OUTER_REPO ?? ''
const GLOBAL_CONFIG = process.env.GIT_CONFIG_GLOBAL ?? ''
if (!SCRATCH || !OUTER_REPO || !GLOBAL_CONFIG) throw new Error('child needs PRR_* env')

const OLD_URL = 'git@old-host.example:acme/widget.git'
const NEW_SSH = 'ssh://git@new-host.example:2222/acme/widget.git'
const NEW_HTTPS = 'https://new-host.example/acme/widget.git'

const facts: Record<string, unknown> = {}

async function patch(id: string, body: unknown) {
  const res = await app.request(`/api/projects/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const text = await res.text()
  let json: unknown = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = text
  }
  return { status: res.status, body: (json ?? {}) as Record<string, unknown> }
}

/** git with nothing but PATH and the scratch global config — what a human or
 * an agent in a session runs, with nothing of ours added. */
function bare(args: string[], cwd: string) {
  const proc = Bun.spawnSync(['git', ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '/nonexistent',
      GIT_CONFIG_GLOBAL: GLOBAL_CONFIG,
      GIT_CONFIG_NOSYSTEM: '1',
    },
  })
  return {
    code: proc.exitCode,
    out: new TextDecoder().decode(proc.stdout).replace(/\n$/, ''),
    err: new TextDecoder().decode(proc.stderr).trim(),
  }
}

/** `git remote get-url origin`, or null when there is no origin. */
const originOf = (cwd: string) => {
  const r = bare(['remote', 'get-url', 'origin'], cwd)
  return r.code === 0 ? r.out : null
}

const localGetAll = (repo: string, key: string) => {
  const r = bare(['config', '--local', '--get-all', key], repo)
  return r.code === 0 ? r.out.split('\n') : null
}

async function initRepo(path: string, origin?: string): Promise<void> {
  const init = await git(['init', '-q', '-b', 'main', path])
  if (!init.ok) throw new Error(`git init failed: ${init.stderr}`)
  const commit = await git(
    ['-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '--allow-empty', '-qm', 'first'],
    path,
  )
  if (!commit.ok) throw new Error(`git commit failed: ${commit.stderr}`)
  if (origin) {
    const add = bare(['remote', 'add', 'origin', origin], path)
    if (add.code !== 0) throw new Error(`remote add failed: ${add.err}`)
  }
}

type Status = 'pending' | 'cloning' | 'ready' | 'needs_manual' | 'failed'
type Source = 'clone' | 'empty' | 'existing'

async function insertProject(
  name: string,
  status: Status,
  source: Source,
  remoteUrl: string | null,
  sshKeyId: string | null = null,
): Promise<{ id: string; slug: string; repo: string }> {
  const slug = `${name}-${randomUUID().slice(0, 8)}`
  const [row] = await db
    .insert(projects)
    .values({ name, slug, source, status, remoteUrl, sshKeyId })
    .returning()
  if (!row) throw new Error('no project row')
  return { id: row.id, slug, repo: projectRepo(slug) }
}

async function dbRow(id: string) {
  const [row] = await db.select().from(projects).where(eq(projects.id, id)).limit(1)
  return row
}

const sha = async (path: string) =>
  existsSync(path)
    ? new Bun.CryptoHasher('sha256').update(await readFile(path)).digest('hex')
    : 'missing'

const OUTER_CONFIG = join(OUTER_REPO, '.git', 'config')

async function scenario(name: string, fn: () => Promise<Record<string, unknown>>): Promise<void> {
  try {
    facts[name] = await fn()
  } catch (error) {
    facts[name] = {
      thrown: error instanceof Error ? (error.stack ?? error.message) : String(error),
    }
  }
}

async function main() {
  // --- 1. ready clone with an origin, plus a session worktree --------------
  await scenario('clone', async () => {
    const p = await insertProject('clone', 'ready', 'clone', OLD_URL)
    await initRepo(p.repo, OLD_URL)
    const wt = join(projectRoot(p.slug), 'worktrees', 'sess-1')
    const added = await addWorktree(p.repo, wt, 'agentoo/s-clone')
    const fetchBefore = localGetAll(p.repo, 'remote.origin.fetch')
    const res = await patch(p.id, { remoteUrl: NEW_SSH })
    const row = await dbRow(p.id)
    return {
      worktreeAdded: added.ok,
      originBefore: OLD_URL,
      status: res.status,
      bodyRemoteUrl: res.body.remoteUrl,
      dbRemoteUrl: row?.remoteUrl,
      repoOrigin: originOf(p.repo),
      worktreeOrigin: originOf(wt),
      urlValues: localGetAll(p.repo, 'remote.origin.url'),
      fetchBefore,
      fetchAfter: localGetAll(p.repo, 'remote.origin.fetch'),
      // A second change, back to https, must also land.
      second: await (async () => {
        const r = await patch(p.id, { remoteUrl: NEW_HTTPS })
        return {
          status: r.status,
          bodyRemoteUrl: r.body.remoteUrl,
          repoOrigin: originOf(p.repo),
          worktreeOrigin: originOf(wt),
          dbRemoteUrl: (await dbRow(p.id))?.remoteUrl,
        }
      })(),
    }
  })

  // --- 2. ready, no origin at all --------------------------------------------
  await scenario('noOrigin', async () => {
    const p = await insertProject('empty', 'ready', 'empty', null)
    await initRepo(p.repo)
    const remotesBefore = bare(['remote'], p.repo).out
    const res = await patch(p.id, { remoteUrl: NEW_HTTPS })
    return {
      remotesBefore,
      status: res.status,
      bodyRemoteUrl: res.body.remoteUrl,
      dbRemoteUrl: (await dbRow(p.id))?.remoteUrl,
      repoOrigin: originOf(p.repo),
      remotesAfter: bare(['remote'], p.repo).out,
      fetchAfter: localGetAll(p.repo, 'remote.origin.fetch'),
    }
  })

  // --- 3. adopted: repo/ is a symlink to a git repo elsewhere ---------------
  await scenario('adopted', async () => {
    const out: Record<string, unknown> = {}
    for (const variant of ['withOrigin', 'withoutOrigin'] as const) {
      const p = await insertProject(`adopted-${variant.toLowerCase()}`, 'ready', 'existing', null)
      const target = join(SCRATCH, 'operator', `real-${p.slug}`)
      await initRepo(target, variant === 'withOrigin' ? OLD_URL : undefined)
      await mkdir(projectRoot(p.slug), { recursive: true })
      await symlink(target, p.repo, 'dir')
      const res = await patch(p.id, { remoteUrl: NEW_SSH })
      out[variant] = {
        status: res.status,
        error: res.body.error,
        bodyRemoteUrl: res.body.remoteUrl,
        dbRemoteUrl: (await dbRow(p.id))?.remoteUrl,
        targetOrigin: originOf(target),
        repoStillSymlink: lstatSync(p.repo).isSymbolicLink(),
      }
    }
    return out
  })

  // --- 4. pending / cloning: 409, nothing changes ------------------------------
  await scenario('busy', async () => {
    const out: Record<string, unknown> = {}
    for (const status of ['pending', 'cloning'] as const) {
      const p = await insertProject(`busy-${status}`, status, 'clone', OLD_URL)
      await initRepo(p.repo, OLD_URL)
      const cfg = join(p.repo, '.git', 'config')
      const before = await sha(cfg)
      const res = await patch(p.id, { remoteUrl: NEW_SSH })
      const both = await patch(p.id, { remoteUrl: NEW_HTTPS, sshKeyId: null })
      out[status] = {
        status: res.status,
        error: res.body.error,
        bothStatus: both.status,
        configUnchanged: before === (await sha(cfg)),
        repoOrigin: originOf(p.repo),
        dbRemoteUrl: (await dbRow(p.id))?.remoteUrl,
      }
    }
    // A pending project whose repo/ does not exist yet: still 409, DB unchanged.
    {
      const p = await insertProject('busy-norepo', 'pending', 'clone', OLD_URL)
      const res = await patch(p.id, { remoteUrl: NEW_SSH })
      out.pendingNoRepo = { status: res.status, dbRemoteUrl: (await dbRow(p.id))?.remoteUrl }
    }
    return out
  })

  // --- 5. invalid URLs: 400, nothing changes ---------------------------------
  await scenario('invalid', async () => {
    const p = await insertProject('invalid', 'ready', 'clone', OLD_URL)
    await initRepo(p.repo, OLD_URL)
    const cfg = join(p.repo, '.git', 'config')
    const before = await sha(cfg)
    const outerBefore = await sha(OUTER_CONFIG)
    const cases: Record<string, string> = {
      ext: 'ext::sh -c x',
      extNoSpace: 'ext::sh',
      dashOption: '-oProxyCommand=x',
      uploadPack: '--upload-pack=x',
      whitespace: 'https://host.example/a b.git',
      newline: 'https://host.example/a\n[core]\n\tsshCommand=evil',
      tab: 'https://host.example/a\tb.git',
      fileUrl: 'file:///etc',
      localPath: '/etc',
      empty: '',
      tooLong: `https://host.example/${'a'.repeat(2100)}`,
    }
    const out: Record<string, unknown> = {}
    for (const [key, url] of Object.entries(cases)) {
      const res = await patch(p.id, { remoteUrl: url })
      out[key] = { status: res.status, error: res.body.error }
    }
    const text = await readFile(cfg, 'utf8')
    return {
      cases: out,
      configUnchanged: before === (await sha(cfg)),
      configMentionsEvil: text.includes('evil'),
      repoOrigin: originOf(p.repo),
      dbRemoteUrl: (await dbRow(p.id))?.remoteUrl,
      outerConfigUnchanged: outerBefore === (await sha(OUTER_CONFIG)),
    }
  })

  // --- 6. no repository on disk: DB only, never the enclosing repo ------------
  await scenario('noRepo', async () => {
    const out: Record<string, unknown> = {}
    const run = async (
      key: string,
      p: { id: string; repo: string },
      body: Record<string, unknown>,
    ) => {
      const outerBefore = await sha(OUTER_CONFIG)
      const res = await patch(p.id, body)
      const row = await dbRow(p.id)
      out[key] = {
        status: res.status,
        error: res.body.error,
        bodyRemoteUrl: res.body.remoteUrl,
        dbRemoteUrl: row?.remoteUrl,
        dbSshKeyId: row?.sshKeyId,
        outerConfigUnchanged: outerBefore === (await sha(OUTER_CONFIG)),
        outerOrigin: originOf(OUTER_REPO),
        outerSshCommand: localGetAll(OUTER_REPO, 'core.sshcommand'),
        repoExists: existsSync(p.repo),
      }
    }

    // needs_manual after a failed clone: project root exists, repo/ does not.
    {
      const p = await insertProject('nm-missing', 'needs_manual', 'clone', OLD_URL)
      await mkdir(projectRoot(p.slug), { recursive: true })
      await run('needsManualMissingRepo', p, { remoteUrl: NEW_HTTPS })
    }
    // failed, nothing at all on disk (not even the project root).
    {
      const p = await insertProject('failed-nothing', 'failed', 'clone', OLD_URL)
      await run('failedNothingOnDisk', p, { remoteUrl: NEW_HTTPS })
    }
    // repo/ is a plain directory inside the outer work tree.
    for (const status of ['ready', 'needs_manual'] as const) {
      const p = await insertProject(`plain-${status.replace('_', '-')}`, status, 'clone', OLD_URL)
      await mkdir(p.repo, { recursive: true })
      await writeFile(join(p.repo, 'README'), 'not a repo\n')
      await run(`plainDir_${status}`, p, { remoteUrl: NEW_SSH })
    }
    // Adopted folder that is not a git repo, inside the outer work tree.
    {
      const p = await insertProject('adopted-plain', 'ready', 'existing', null)
      const target = join(OUTER_REPO, 'sources', `plain-${p.slug}`)
      await mkdir(target, { recursive: true })
      await writeFile(join(target, 'notes.txt'), 'just files\n')
      await mkdir(projectRoot(p.slug), { recursive: true })
      await symlink(target, p.repo, 'dir')
      await run('adoptedNonGit', p, { remoteUrl: NEW_SSH })
    }
    // Adopted, and the folder repo/ points at has been deleted.
    {
      const p = await insertProject('adopted-dangling', 'ready', 'existing', null)
      const target = join(SCRATCH, 'operator', `gone-${p.slug}`)
      await initRepo(target, OLD_URL)
      await mkdir(projectRoot(p.slug), { recursive: true })
      await symlink(target, p.repo, 'dir')
      await rm(target, { recursive: true, force: true })
      await run('adoptedDangling', p, { remoteUrl: NEW_SSH })
    }

    // The UI's "switch to https" recovery button: remoteUrl + sshKeyId:null in
    // one PATCH, on the projects that button is actually shown for — a failed
    // clone. The outer repo has a core.sshCommand of its own here, as an
    // operator's checkout can; it must survive.
    bare(['config', '--local', 'core.sshCommand', 'ssh -i /outer/key'], OUTER_REPO)
    {
      const p = await insertProject('nm-https', 'needs_manual', 'clone', OLD_URL)
      await mkdir(projectRoot(p.slug), { recursive: true })
      await run('httpsSwitchMissingRepo', p, { remoteUrl: NEW_HTTPS, sshKeyId: null })
    }
    {
      const p = await insertProject('nm-https-plain', 'needs_manual', 'clone', OLD_URL)
      await mkdir(p.repo, { recursive: true })
      await run('httpsSwitchPlainDir', p, { remoteUrl: NEW_HTTPS, sshKeyId: null })
    }
    bare(['config', '--local', '--unset-all', 'core.sshCommand'], OUTER_REPO)
    // Leave the outer repo as found, whatever happened above.
    bare(['remote', 'remove', 'origin'], OUTER_REPO)
    return out
  })

  // --- 7. config.lock held for the whole request ------------------------------
  await scenario('lock', async () => {
    const p = await insertProject('lock', 'ready', 'clone', OLD_URL)
    await initRepo(p.repo, OLD_URL)
    const lockPath = join(p.repo, '.git', 'config.lock')
    const cfg = join(p.repo, '.git', 'config')
    await writeFile(lockPath, 'held-by-test\n')
    const before = await sha(cfg)
    const t0 = performance.now()
    const res = await patch(p.id, { remoteUrl: NEW_SSH })
    const elapsedMs = performance.now() - t0
    const lockStill = existsSync(lockPath)
    const lockContent = lockStill ? await readFile(lockPath, 'utf8') : null
    const configUnchanged = before === (await sha(cfg))
    const originDuring = originOf(p.repo)
    const dbDuring = (await dbRow(p.id))?.remoteUrl

    // Released while the helper is still backing off (backoffs sum to 300ms;
    // the first retry is at ~20ms, the last at ~300ms): the request succeeds.
    const released = (async () => {
      await Bun.sleep(60)
      await rm(lockPath, { force: true })
    })()
    await writeFile(lockPath, 'held-briefly\n')
    const midRelease = await patch(p.id, { remoteUrl: NEW_HTTPS })
    await released
    return {
      status: res.status,
      error: res.body.error,
      elapsedMs,
      lockStill,
      lockContent,
      configUnchanged,
      originDuring,
      dbDuring,
      midReleaseStatus: midRelease.status,
      midReleaseOrigin: originOf(p.repo),
      midReleaseDb: (await dbRow(p.id))?.remoteUrl,
    }
  })

  // --- 8. pushurl and other remotes untouched ---------------------------------
  await scenario('pushurl', async () => {
    const p = await insertProject('pushurl', 'ready', 'clone', OLD_URL)
    await initRepo(p.repo, OLD_URL)
    bare(['remote', 'set-url', '--push', 'origin', 'git@push-host.example:acme/widget.git'], p.repo)
    bare(['remote', 'add', 'upstream', 'https://upstream.example/acme/widget.git'], p.repo)
    bare(['config', 'branch.main.remote', 'origin'], p.repo)
    bare(['config', 'branch.main.merge', 'refs/heads/main'], p.repo)
    bare(['config', 'remote.origin.tagOpt', '--no-tags'], p.repo)
    const fetchBefore = localGetAll(p.repo, 'remote.origin.fetch')
    const res = await patch(p.id, { remoteUrl: NEW_SSH })
    return {
      status: res.status,
      url: localGetAll(p.repo, 'remote.origin.url'),
      pushurl: localGetAll(p.repo, 'remote.origin.pushurl'),
      pushUrlResolved: bare(['remote', 'get-url', '--push', 'origin'], p.repo).out,
      upstream: localGetAll(p.repo, 'remote.upstream.url'),
      upstreamFetch: localGetAll(p.repo, 'remote.upstream.fetch'),
      fetchBefore,
      fetchAfter: localGetAll(p.repo, 'remote.origin.fetch'),
      tagOpt: localGetAll(p.repo, 'remote.origin.tagopt'),
      branchRemote: localGetAll(p.repo, 'branch.main.remote'),
      branchMerge: localGetAll(p.repo, 'branch.main.merge'),
    }
  })

  // --- 9. remoteUrl + sshKeyId:null in one PATCH on a ready repo -------------
  await scenario('httpsSwitch', async () => {
    const [key] = await db
      .insert(sshKeys)
      .values({
        name: 'deploy',
        publicKey: 'ssh-ed25519 AAAAtest',
        fingerprint: 'SHA256:test',
        privateKeyPath: join(SCRATCH, 'keys', 'deploy'),
      })
      .returning()
    if (!key) throw new Error('no key row')
    const p = await insertProject('https-switch', 'ready', 'clone', OLD_URL, key.id)
    await initRepo(p.repo, OLD_URL)
    bare(['config', 'core.sshCommand', 'ssh -i /keys/deploy -o IdentitiesOnly=yes'], p.repo)
    const res = await patch(p.id, { remoteUrl: NEW_HTTPS, sshKeyId: null })
    const row = await dbRow(p.id)
    return {
      status: res.status,
      error: res.body.error,
      bodyRemoteUrl: res.body.remoteUrl,
      bodySshKeyId: res.body.sshKeyId,
      dbRemoteUrl: row?.remoteUrl,
      dbSshKeyId: row?.sshKeyId,
      repoOrigin: originOf(p.repo),
      sshCommand: localGetAll(p.repo, 'core.sshcommand'),
    }
  })

  // --- 10. name / defaultBranch only: git remotes untouched -------------------
  await scenario('unchanged', async () => {
    const p = await insertProject('unchanged', 'ready', 'clone', OLD_URL)
    await initRepo(p.repo, OLD_URL)
    const cfg = join(p.repo, '.git', 'config')
    const before = await sha(cfg)
    const branch = await patch(p.id, { defaultBranch: 'develop' })
    const afterBranch = await sha(cfg)
    const name = await patch(p.id, { name: 'Renamed Project' })
    const afterName = await sha(cfg)
    const row = await dbRow(p.id)

    // Name-only on a busy project is not a remote change and is not refused.
    const busy = await insertProject('unchanged-busy', 'cloning', 'clone', OLD_URL)
    const busyName = await patch(busy.id, { name: 'Busy Renamed' })
    // Same for an adopted project (which used to be refused only for remoteUrl).
    const adopted = await insertProject('unchanged-adopted', 'ready', 'existing', null)
    const adoptedName = await patch(adopted.id, { defaultBranch: 'trunk' })
    return {
      branchStatus: branch.status,
      branchBody: { defaultBranch: branch.body.defaultBranch, remoteUrl: branch.body.remoteUrl },
      nameStatus: name.status,
      nameBody: { name: name.body.name, remoteUrl: name.body.remoteUrl },
      configUnchangedByBranch: before === afterBranch,
      configUnchangedByName: before === afterName,
      repoOrigin: originOf(p.repo),
      db: { name: row?.name, defaultBranch: row?.defaultBranch, remoteUrl: row?.remoteUrl },
      busyNameStatus: busyName.status,
      busyName: (await dbRow(busy.id))?.name,
      adoptedStatus: adoptedName.status,
      adoptedBranch: (await dbRow(adopted.id))?.defaultBranch,
    }
  })

  // --- a git failure that is not a lock: nothing changes, no secret leaks ----
  await scenario('gitFailure', async () => {
    const p = await insertProject('multi-url', 'ready', 'clone', OLD_URL)
    await initRepo(p.repo, OLD_URL)
    // A hand-edited second url line makes `remote set-url` refuse (exit 128,
    // and git echoes the new URL back in its message).
    bare(['config', '--add', 'remote.origin.url', 'git@second.example:acme/widget.git'], p.repo)
    const cfg = join(p.repo, '.git', 'config')
    const before = await sha(cfg)
    const secretUrl = 'https://oauth2:s3cr3t-token-value@new-host.example/acme/widget.git'
    const res = await patch(p.id, { remoteUrl: secretUrl })
    return {
      status: res.status,
      error: res.body.error,
      bodyText: JSON.stringify(res.body),
      configUnchanged: before === (await sha(cfg)),
      dbRemoteUrl: (await dbRow(p.id))?.remoteUrl,
    }
  })

  // --- 404 ----------------------------------------------------------------------
  await scenario('notFound', async () => {
    const res = await patch(randomUUID(), { remoteUrl: NEW_SSH })
    return { status: res.status, error: res.body.error }
  })

  facts.outerFinal = {
    origin: originOf(OUTER_REPO),
    remotes: bare(['remote'], OUTER_REPO).out,
  }
  console.log(`__FACTS__${JSON.stringify(facts)}`)
}

main()
  .then(async () => {
    await closeDb()
    process.exit(0)
  })
  .catch(async (error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    console.log(`__ERROR__${detail}`)
    await closeDb().catch(() => {})
    process.exit(1)
  })
