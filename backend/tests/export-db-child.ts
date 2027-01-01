// The data export end to end: the real createApp(), a throwaway Postgres, a
// real PROJECTS_DIR, ATTACHMENTS_DIR and LIBRARY_DIR on disk. Seeds an
// installation with something of everything — sessions with uploads, env
// files, an idea with a file, an automation with runs, a library, and the
// secrets that must never leave (a Jira token, a Telegram bot token, an SSH
// private key path) — then downloads exports with different choices, extracts
// each with GNU tar, and reports what came out. Spawned by export-db.test.ts;
// every assertion lives there.

import { mock } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assertDisposableTestDb } from './disposable-db-guard'

await assertDisposableTestDb()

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
    async publish() {
      return 0
    }
  }
  return { default: FakeRedis, Redis: FakeRedis }
})

// File uploads publish to the session event bus; nothing listens here.
const realEvents = await import('@/lib/events')
mock.module(`${new URL('../src', import.meta.url).pathname}/lib/events.ts`, () => ({
  ...realEvents,
  publishSessionEvent: async () => {},
}))

const { closeDb, db } = await import('@/db/client')
const schema = await import('@/db/schema')
const { env } = await import('@/env')
const { uploadFile } = await import('@/features/attachments/service')
const { putEnvFile } = await import('@/features/env-files/service')
const { uploadIdeaFile } = await import('@/features/ideas/files')
const { createIdea, createIdeaBlock, createIdeaComment } = await import('@/features/ideas/service')
const { writeTelegramSettings } = await import('@/features/telegram/settings')
const { sessionUploadsDir } = await import('@/lib/paths')
const { createApp } = await import('@/app')

const app = createApp()
const facts: Record<string, unknown> = {}
const work = await mkdtemp(join(tmpdir(), 'agentoo-export-out-'))

// Must never appear anywhere in an archive. Kept in sync with the parent.
const SECRETS = {
  jira: 'JIRA-API-TOKEN-5b1e9c',
  telegram: '123456:TELEGRAM-BOT-TOKEN-a7f3d2',
  sshPrivatePath: '/nonexistent/keys/PRIVATE-KEY-PATH-9d8c',
  outsideLibrary: 'OUTSIDE-LIBRARY-CONTENT-3c4b',
  gitInternals: 'GIT-INTERNALS-CONTENT-77e1',
}
const ENV_SECRET = 'ENV-FILE-VALUE-42aa'

const streamOf = (body: string | Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      controller.enqueue(typeof body === 'string' ? new TextEncoder().encode(body) : body)
      controller.close()
    },
  })

async function listFiles(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...(await listFiles(join(dir, entry.name), rel)))
    else out.push(rel)
  }
  return out.sort()
}

type Download = {
  status: number
  headers: Record<string, string>
  /** The JSON error body of a non-200. */
  body: unknown
  /** Set for a 200: the extracted tree. */
  root?: string
  files?: string[]
  tarOk?: boolean
  tarErr?: string
  manifest?: any
  /** Which secrets (by key) any extracted file contained. */
  leaked?: string[]
  envSecretPresent?: boolean
  /** WARNINGS.txt at the archive root, when there is one. */
  warningsTxt?: string | null
}

let downloads = 0
async function download(query: string): Promise<Download> {
  const res = await app.request(`/api/export${query}`)
  const headers = Object.fromEntries(res.headers.entries())
  if (res.status !== 200) {
    return { status: res.status, headers, body: await res.json().catch(() => null) }
  }
  const bytes = new Uint8Array(await res.arrayBuffer())
  const n = ++downloads
  const file = join(work, `export-${n}.tar.gz`)
  await writeFile(file, bytes)
  const dest = join(work, `x-${n}`)
  await mkdir(dest)
  const tar = Bun.spawn(['tar', '-xzf', file, '-C', dest], { stderr: 'pipe' })
  const [tarErr, code] = await Promise.all([new Response(tar.stderr).text(), tar.exited])

  const top = await readdir(dest)
  const root = top[0] ?? ''
  const files = top.length === 1 ? await listFiles(join(dest, root)) : []
  const leaked: string[] = []
  let envSecretPresent = false
  for (const rel of files) {
    const text = await readFile(join(dest, root, rel), 'latin1')
    for (const [key, secret] of Object.entries(SECRETS)) {
      if (text.includes(secret) && !leaked.includes(key)) leaked.push(key)
    }
    if (text.includes(ENV_SECRET)) envSecretPresent = true
  }
  const manifestText = files.includes('manifest.json')
    ? await readFile(join(dest, root, 'manifest.json'), 'utf8')
    : null
  return {
    status: res.status,
    headers,
    body: null,
    root: join(dest, root),
    files,
    tarOk: code === 0 && top.length === 1,
    tarErr,
    manifest: manifestText ? JSON.parse(manifestText) : null,
    warningsTxt: files.includes('WARNINGS.txt')
      ? await readFile(join(dest, root, 'WARNINGS.txt'), 'utf8')
      : null,
    leaked,
    envSecretPresent,
  }
}

/** A download's facts without its local paths. */
const summarise = ({ root: _, ...rest }: Download) => ({ ...rest, rootName: _?.split('/').pop() })

async function main() {
  // --- the library on disk -----------------------------------------------------
  const lib = env.LIBRARY_DIR
  await mkdir(join(lib, 'agents'), { recursive: true })
  await mkdir(join(lib, 'skills/demo'), { recursive: true })
  await mkdir(join(lib, 'prompts'), { recursive: true })
  await mkdir(join(lib, '.git'), { recursive: true })
  await writeFile(join(lib, 'agents/orchestrator.md'), '---\nrole: orchestrator\n---\nLead.\n')
  await writeFile(join(lib, 'skills/demo/SKILL.md'), '---\nname: demo\n---\nDo it.\n')
  await writeFile(join(lib, 'skills/demo/notes.txt'), 'extra file\n')
  await writeFile(join(lib, 'prompts/idea-to-prompt.md'), 'Turn ideas into prompts.\n')
  await writeFile(join(lib, '.git/config'), `${SECRETS.gitInternals}\n`)
  const outside = join(work, 'outside.md')
  await writeFile(outside, `${SECRETS.outsideLibrary}\n`)
  await symlink(outside, join(lib, 'agents/linked.md'))

  // --- system rows, secrets included -------------------------------------------
  await db.insert(schema.jiraConnections).values({
    name: 'Acme',
    baseUrl: 'https://acme.atlassian.net',
    email: 'ops@acme.test',
    apiToken: SECRETS.jira,
  })
  await writeTelegramSettings({ botToken: SECRETS.telegram, botUsername: 'acme_bot' })
  await db.insert(schema.telegramUsers).values({ telegramUserId: 4242, label: 'my phone' })
  await db.insert(schema.sshKeys).values({
    name: 'github',
    publicKey: 'ssh-ed25519 AAAAC3Nza public-half',
    fingerprint: 'SHA256:abc',
    privateKeyPath: SECRETS.sshPrivatePath,
  })
  await db.insert(schema.libraryItemVersions).values({
    kind: 'agent',
    name: 'orchestrator',
    version: 1,
    markdown: 'version one\n',
    source: 'snapshot',
  })

  // --- projects ------------------------------------------------------------------
  const [alpha] = await db
    .insert(schema.projects)
    .values({ name: 'Alpha', slug: 'alpha', source: 'empty', status: 'ready' })
    .returning()
  const [beta] = await db
    .insert(schema.projects)
    .values({ name: 'Beta', slug: 'beta', source: 'empty', status: 'ready' })
    .returning()
  if (!alpha || !beta) throw new Error('no project rows')
  facts.ids = { alpha: alpha.id, beta: beta.id }

  // Alpha: two sessions, one with uploads and a transcript.
  const [login] = await db
    .insert(schema.sessions)
    .values({
      projectId: alpha.id,
      title: 'Fix login (urgent)',
      status: 'completed',
      orchestrator: 'orchestrator',
      nextSeq: 2,
      createdAt: new Date('2026-12-01T10:00:00Z'),
      updatedAt: new Date('2026-12-01T11:00:00Z'),
    })
    .returning()
  const [russian] = await db
    .insert(schema.sessions)
    .values({
      projectId: alpha.id,
      title: 'Исправить вход',
      status: 'idle',
      createdAt: new Date('2026-12-02T10:00:00Z'),
    })
    .returning()
  if (!login || !russian) throw new Error('no session rows')
  await db.insert(schema.messages).values([
    { sessionId: login.id, seq: 0, type: 'prompt', payload: { text: 'please fix the login' } },
    {
      sessionId: login.id,
      seq: 1,
      type: 'assistant',
      payload: { message: { content: [{ type: 'text', text: 'Fixed it.' }] } },
    },
  ])

  // Two uploads with one name (uploads dedupe by content, not name), a name
  // that tries to climb out of its folder, and one whose blob then vanishes.
  await uploadFile(login.id, 'notes.txt', streamOf('first notes\n'), undefined, 12)
  await uploadFile(login.id, 'notes.txt', streamOf('second notes!\n'), undefined, 14)
  await uploadFile(login.id, '../../evil.txt', streamOf('not so evil\n'), undefined, 12)
  const gone = await uploadFile(login.id, 'gone.txt', streamOf('soon gone\n'), undefined, 10)
  const goneDir = sessionUploadsDir(login.id)
  for (const name of await readdir(goneDir)) {
    if (name.startsWith(gone.id)) await rm(join(goneDir, name))
  }
  facts.goneFileId = gone.id

  await putEnvFile(alpha.id, { path: '.env', content: `TOKEN=${ENV_SECRET}\n` })
  await putEnvFile(alpha.id, { path: 'server/.env', content: 'PORT=3000\n' })

  const idea = await createIdea(alpha.id, { title: 'Dark mode' })
  await createIdeaBlock(idea.id, { kind: 'note', text: 'Use the system setting' })
  await createIdeaComment(idea.id, { body: 'Also the editor' })
  await uploadIdeaFile(idea.id, 'mock.txt', streamOf('mockup text\n'), undefined, 12)

  const [automation] = await db
    .insert(schema.automations)
    .values({
      projectId: alpha.id,
      name: 'Nightly check',
      prompt: 'Run the checks',
      cron: '0 3 * * *',
      timezone: 'UTC',
      orchestrator: 'orchestrator',
    })
    .returning()
  if (!automation) throw new Error('no automation row')
  await db.insert(schema.automationRuns).values([
    {
      automationId: automation.id,
      scheduledFor: new Date('2026-12-01T03:00:00Z'),
      prompt: 'Run the checks',
      status: 'dispatched',
      sessionId: login.id,
    },
    {
      automationId: automation.id,
      scheduledFor: new Date('2026-12-02T03:00:00Z'),
      prompt: 'Run the checks',
      status: 'failed',
      error: 'no worker',
    },
  ])
  facts.seeded = { loginId: login.id, russianId: russian.id, ideaId: idea.id }

  // Beta: one empty session.
  await db.insert(schema.sessions).values({ projectId: beta.id, title: 'Setup', status: 'idle' })

  // --- downloads ---------------------------------------------------------------------
  const full = await download('')
  facts.full = summarise(full)
  if (full.root && full.files) {
    const sessionFile = full.files.find((f) => f.startsWith('projects/alpha/sessions/2026-12-01'))
    const single = await app.request(`/api/sessions/${login.id}/export`)
    facts.fullContents = {
      sessionFile,
      sessionDoc: sessionFile
        ? JSON.parse(await readFile(join(full.root, sessionFile), 'utf8'))
        : null,
      singleExport: await single.json(),
      notes: await readFile(
        join(
          full.root,
          'projects/alpha/assets/2026-12-01-fix-login-urgent-' +
            login.id.slice(0, 8) +
            '/notes.txt',
        ),
        'utf8',
      ).catch(() => null),
      notes2: await readFile(
        join(
          full.root,
          'projects/alpha/assets/2026-12-01-fix-login-urgent-' +
            login.id.slice(0, 8) +
            '/notes (2).txt',
        ),
        'utf8',
      ).catch(() => null),
      project: JSON.parse(await readFile(join(full.root, 'projects/alpha/project.json'), 'utf8')),
      idea: JSON.parse(
        await readFile(
          join(full.root, `projects/alpha/ideas/dark-mode-${idea.id.slice(0, 8)}.json`),
          'utf8',
        ),
      ),
      automation: JSON.parse(
        await readFile(
          join(
            full.root,
            `projects/alpha/automations/nightly-check-${automation.id.slice(0, 8)}.json`,
          ),
          'utf8',
        ),
      ),
      settings: JSON.parse(await readFile(join(full.root, 'system/settings.json'), 'utf8')),
      sshKeys: JSON.parse(await readFile(join(full.root, 'system/ssh-keys.json'), 'utf8')),
      jira: JSON.parse(await readFile(join(full.root, 'system/jira-connections.json'), 'utf8')),
      envModeOctal: Bun.spawnSync(['stat', '-c', '%a', join(full.root, 'projects/alpha/env/.env')])
        .stdout.toString()
        .trim(),
    }
  }

  facts.partial = summarise(await download(`?include=sessions,envFiles&projects=${alpha.id}`))
  facts.withoutFilesOrEnv = summarise(await download('?include=sessions,ideas,automations,system'))
  facts.systemOnly = summarise(await download('?include=system&projects='))
  facts.assetsOnly = summarise(await download(`?include=assets&projects=${alpha.id}`))

  // --- refusals ------------------------------------------------------------------------
  facts.errors = {
    emptyInclude: await download('?include='),
    unknownPart: await download('?include=sessions,repositories'),
    badProjectId: await download('?projects=not-a-uuid'),
    unknownProject: await download('?projects=00000000-0000-4000-8000-000000000000'),
    nothing: await download('?include=sessions&projects='),
  }

  // --- a client that goes away part way ---------------------------------------------
  {
    const res = await app.request('/api/export')
    const reader = res.body?.getReader()
    const first = await reader?.read()
    await reader?.cancel()
    facts.cancelled = { status: res.status, gotBytes: (first?.value?.length ?? 0) > 0 }
  }

  // --- the summary -----------------------------------------------------------------------
  const summaryRes = await app.request('/api/export/summary')
  facts.summary = { status: summaryRes.status, body: await summaryRes.json() }

  // --- a failure no section catches ----------------------------------------------------
  // getProjectLibrary is normally awaited with a .catch; throwing synchronously
  // gets past that, into exportArchive's own backstop. Alpha sorts before
  // Beta, so Alpha is complete and everything from Beta on is not.
  {
    const library = await import('@/features/library/service')
    const original = library.getProjectLibrary
    mock.module(
      `${new URL('../src', import.meta.url).pathname}/features/library/service.ts`,
      () => ({
        ...library,
        getProjectLibrary: (projectId: string) => {
          if (projectId === beta.id) throw new Error('simulated crash')
          return original(projectId)
        },
      }),
    )
    facts.stoppedEarly = summarise(await download(''))
  }

  console.log(`__FACTS__${JSON.stringify(facts)}`)
}

main()
  .then(async () => {
    await closeDb()
    await rm(work, { recursive: true, force: true })
    process.exit(0)
  })
  .catch(async (error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    console.log(`__ERROR__${detail}`)
    await closeDb().catch(() => {})
    await rm(work, { recursive: true, force: true }).catch(() => {})
    process.exit(1)
  })
