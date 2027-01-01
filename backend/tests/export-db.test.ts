// GET /api/export and GET /api/export/summary through the real createApp(),
// against a real Postgres and real PROJECTS_DIR / ATTACHMENTS_DIR /
// LIBRARY_DIR. See export-db-child.ts for the installation it seeds and the
// downloads it takes; it runs in a child process for the `@/env`
// first-import-wins reason pg-cluster.ts's header explains.

import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Cluster, postgresBinDir, startTempCluster } from './pg-cluster'

const BACKEND = new URL('..', import.meta.url).pathname

type Facts = Record<string, any>

let cluster: Cluster | undefined
let facts: Facts = {}
let setupError = ''
const dataDir = await mkdtemp(join(tmpdir(), 'agentoo-export-db-'))

const hasPostgres = Boolean(postgresBinDir())

if (hasPostgres) {
  try {
    cluster = await startTempCluster(join(BACKEND, 'src/db/migrations'))
    const child = Bun.spawn(['bun', join(BACKEND, 'tests/export-db-child.ts')], {
      cwd: BACKEND,
      env: {
        ...process.env,
        DATABASE_URL: cluster.connectionString,
        REDIS_URL: 'redis://127.0.0.1:1',
        PROJECTS_DIR: join(dataDir, 'projects'),
        ATTACHMENTS_DIR: join(dataDir, 'attachments'),
        LIBRARY_DIR: join(dataDir, 'library'),
        CLAUDE_CODE_OAUTH_TOKEN: 'test-not-a-real-token',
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
  await rm(dataDir, { recursive: true, force: true })
})

const dbTest = hasPostgres ? test : test.skip

const fact = (key: string): any => {
  const value = facts[key]
  if (value === undefined)
    throw new Error(`child produced no "${key}" facts (setupError: ${setupError})`)
  return value
}

test('the scenarios ran at all', () => {
  if (!hasPostgres) {
    console.warn('No Postgres server binaries on this box; the export scenarios did not run.')
    return
  }
  expect(setupError).toBe('')
})

// --- the full export ---------------------------------------------------------------

dbTest('a bare GET is a gzip download of everything, named by timestamp', () => {
  const full = fact('full')
  expect(full.status).toBe(200)
  expect(full.headers['content-type']).toBe('application/gzip')
  expect(full.headers['cache-control']).toBe('no-store')
  expect(full.headers['content-disposition']).toMatch(
    /^attachment; filename="agentoo-export-\d{8}-\d{6}\.tar\.gz"$/,
  )
  expect(full.tarOk).toBe(true)
  expect(full.tarErr).toBe('')
  // Everything sits in one folder named like the file.
  expect(`${full.rootName}.tar.gz`).toBe(full.headers['content-disposition'].match(/"(.+)"/)[1])
})

dbTest(
  'the archive has a folder per project with sessions, assets, env, ideas and automations',
  () => {
    const { files } = fact('full')
    const { loginId, russianId, ideaId } = fact('seeded')
    const login = `2026-12-01-fix-login-urgent-${loginId.slice(0, 8)}`
    const russian = `2026-12-02-исправить-вход-${russianId.slice(0, 8)}`
    const idea = `dark-mode-${ideaId.slice(0, 8)}`

    for (const path of [
      'manifest.json',
      'projects/alpha/project.json',
      `projects/alpha/sessions/${login}.json`,
      `projects/alpha/sessions/${russian}.json`,
      `projects/alpha/assets/${login}/notes.txt`,
      `projects/alpha/assets/${login}/notes (2).txt`,
      `projects/alpha/assets/${login}/.._.._evil.txt`,
      'projects/alpha/env/.env',
      'projects/alpha/env/server/.env',
      `projects/alpha/ideas/${idea}.json`,
      `projects/alpha/ideas/${idea}/mock.txt`,
      'projects/beta/project.json',
      'system/library/agents/orchestrator.md',
      'system/library/skills/demo/SKILL.md',
      'system/library/skills/demo/notes.txt',
      'system/library/prompts/idea-to-prompt.md',
      'system/settings.json',
      'system/ssh-keys.json',
      'system/jira-connections.json',
      'system/telegram-users.json',
      'system/learning/suggestions.json',
      'system/learning/library-versions.json',
    ]) {
      expect(files).toContain(path)
    }
    expect(
      files.some((f: string) =>
        /^projects\/alpha\/automations\/nightly-check-[0-9a-f]{8}\.json$/.test(f),
      ),
    ).toBe(true)
    expect(files.filter((f: string) => f.startsWith('projects/beta/sessions/')).length).toBe(1)
  },
)

dbTest('repositories, worktrees, .git and symlinks out of the library are never exported', () => {
  const { files } = fact('full')
  expect(files.some((f: string) => /(^|\/)(repo|worktrees|\.git)(\/|$)/.test(f))).toBe(false)
  expect(files).not.toContain('system/library/agents/linked.md')
})

dbTest('no Jira token, bot token, private key path, or anything outside the library leaks', () => {
  for (const key of ['full', 'withoutFilesOrEnv', 'systemOnly', 'partial', 'assetsOnly']) {
    expect({ key, leaked: fact(key).leaked }).toEqual({ key, leaked: [] })
  }
  const c = fact('fullContents')
  expect(c.settings.telegram.configured).toBe(true)
  expect(c.settings.telegram).not.toHaveProperty('botToken')
  expect(c.sshKeys[0].publicKey).toBe('ssh-ed25519 AAAAC3Nza public-half')
  expect(c.sshKeys[0]).not.toHaveProperty('privateKeyPath')
  expect(c.jira[0].name).toBe('Acme')
  expect(c.jira[0]).not.toHaveProperty('apiToken')
})

dbTest('a session file is the same document GET /sessions/{id}/export downloads', () => {
  const c = fact('fullContents')
  expect(c.sessionDoc.kind).toBe('agentoo.session-export')
  const { exportedAt: _a, ...fromArchive } = c.sessionDoc
  const { exportedAt: _b, ...single } = c.singleExport
  expect(fromArchive).toEqual(single)
  expect(c.sessionDoc.messages.map((m: any) => m.payload)).toEqual([
    { text: 'please fix the login' },
    { message: { content: [{ type: 'text', text: 'Fixed it.' }] } },
  ])
})

dbTest('assets keep their bytes; same-named uploads are numbered, not overwritten', () => {
  const c = fact('fullContents')
  expect([c.notes, c.notes2].sort()).toEqual(['first notes\n', 'second notes!\n'])
})

dbTest('env files are exported with their content and owner-only permissions', () => {
  expect(fact('full').envSecretPresent).toBe(true)
  expect(fact('fullContents').envModeOctal).toBe('600')
})

dbTest('project, idea and automation files carry their settings and history', () => {
  const c = fact('fullContents')
  expect(c.project.kind).toBe('agentoo.project-export')
  expect(c.project.project.name).toBe('Alpha')
  expect(c.project.project).not.toHaveProperty('path')
  expect(c.project.library).toEqual({ agents: [], skills: [] })

  expect(c.idea.kind).toBe('agentoo.idea-export')
  expect(c.idea.idea.title).toBe('Dark mode')
  expect(c.idea.blocks.map((b: any) => b.text ?? b.body)).toEqual(['Use the system setting'])
  expect(c.idea.comments.map((x: any) => x.body)).toEqual(['Also the editor'])
  expect(c.idea.assets.map((a: any) => a.originalFilename)).toEqual(['mock.txt'])

  expect(c.automation.kind).toBe('agentoo.automation-export')
  expect(c.automation.automation.cron).toBe('0 3 * * *')
  expect(c.automation.runs.map((r: any) => r.status)).toEqual(['dispatched', 'failed'])
})

dbTest('the manifest indexes every file, and names what could not be exported', () => {
  const { manifest } = fact('full')
  const { loginId } = fact('seeded')
  expect(manifest.kind).toBe('agentoo.export')
  expect(manifest.include).toEqual({
    sessions: true,
    assets: true,
    envFiles: true,
    ideas: true,
    automations: true,
    system: true,
  })
  expect(manifest.counts).toMatchObject({
    projects: 2,
    sessions: 3,
    assets: 4,
    envFiles: 2,
    ideas: 1,
    automations: 1,
  })

  const alpha = manifest.projects.find((p: any) => p.slug === 'alpha')
  const login = alpha.sessions.find((s: any) => s.id === loginId)
  expect(login.file).toMatch(/^projects\/alpha\/sessions\/.+\.json$/)
  const gone = login.assets.find((a: any) => a.id === fact('goneFileId'))
  expect(gone.file).toBeNull()
  expect(login.assets.filter((a: any) => a.file !== null).length).toBe(3)
  expect(
    manifest.warnings.some(
      (w: string) =>
        w.includes('"gone.txt" of session "Fix login (urgent)"') && w.includes('missing'),
    ),
  ).toBe(true)
  // Every path the manifest names is in the archive.
  const files = new Set(fact('full').files)
  const named = [
    ...alpha.sessions.flatMap((s: any) => [s.file, ...s.assets.map((a: any) => a.file)]),
    ...alpha.envFiles,
    ...alpha.ideas.flatMap((i: any) => [i.file, ...i.assets.map((a: any) => a.file)]),
    ...alpha.automations.map((a: any) => a.file),
  ].filter((p) => p !== null)
  for (const path of named) expect(files.has(path)).toBe(true)
})

// --- choosing what goes in ---------------------------------------------------------------

dbTest('include and projects narrow the export to exactly what was asked for', () => {
  const partial = fact('partial')
  expect(partial.status).toBe(200)
  expect(partial.tarOk).toBe(true)
  const dirs = new Set(partial.files.map((f: string) => f.split('/').slice(0, 3).join('/')))
  expect([...dirs].sort()).toEqual([
    'manifest.json',
    'projects/alpha/env',
    'projects/alpha/project.json',
    'projects/alpha/sessions',
  ])
  // Assets left out: still listed in the manifest, with no file.
  const alpha = partial.manifest.projects[0]
  expect(alpha.sessions.flatMap((s: any) => s.assets).every((a: any) => a.file === null)).toBe(true)
  expect(alpha.sessions.flatMap((s: any) => s.assets).length).toBe(4)
})

dbTest('leaving out assets and env files leaves out their bytes, secrets included', () => {
  const x = fact('withoutFilesOrEnv')
  expect(x.status).toBe(200)
  expect(x.files.some((f: string) => /^projects\/[^/]+\/(assets|env)\//.test(f))).toBe(false)
  expect(x.files.some((f: string) => /^projects\/alpha\/ideas\/[^/]+\//.test(f))).toBe(false)
  expect(x.envSecretPresent).toBe(false)
  expect(x.files).toContain('system/settings.json')
})

dbTest('system alone, with no projects', () => {
  const x = fact('systemOnly')
  expect(x.status).toBe(200)
  expect(x.files.some((f: string) => f.startsWith('projects/'))).toBe(false)
  expect(x.files).toContain('system/library/agents/orchestrator.md')
  expect(x.manifest.projects).toEqual([])
})

dbTest('assets alone: the files, without the transcripts or idea documents around them', () => {
  const x = fact('assetsOnly')
  expect(x.status).toBe(200)
  expect(x.files.some((f: string) => f.includes('/sessions/'))).toBe(false)
  expect(x.files.some((f: string) => /\/ideas\/[^/]+\.json$/.test(f))).toBe(false)
  expect(x.files.some((f: string) => f.includes('/assets/'))).toBe(true)
  expect(x.files.some((f: string) => /\/ideas\/[^/]+\/mock\.txt$/.test(f))).toBe(true)
})

// --- refusals ----------------------------------------------------------------------------

dbTest('a malformed request is a 400 in the standard envelope, before any archive starts', () => {
  const e = fact('errors')
  for (const key of ['emptyInclude', 'unknownPart', 'badProjectId']) {
    expect({ key, status: e[key].status }).toEqual({ key, status: 400 })
    expect(e[key].body.error).toBe('Validation failed')
    expect(e[key].body.issues.length).toBeGreaterThan(0)
    expect(e[key].headers['content-type']).toContain('application/json')
  }
  expect(e.nothing.status).toBe(400)
  expect(e.nothing.body.error).toContain('Nothing to export')
})

dbTest('an unknown project is a 404 naming it', () => {
  const e = fact('errors')
  expect(e.unknownProject.status).toBe(404)
  expect(e.unknownProject.body.error).toBe('Project 00000000-0000-4000-8000-000000000000 not found')
})

dbTest('a client going away part way is not an error', () => {
  expect(fact('cancelled')).toEqual({ status: 200, gotBytes: true })
})

// --- the summary -------------------------------------------------------------------------

dbTest('the summary counts each part per project, files by what is still on disk', () => {
  const s = fact('summary')
  expect(s.status).toBe(200)
  const { alpha, beta } = fact('ids')
  expect(s.body.projects.map((p: any) => p.name)).toEqual(['Alpha', 'Beta'])
  const a = s.body.projects.find((p: any) => p.id === alpha)
  expect(a).toMatchObject({
    slug: 'alpha',
    sessions: 2,
    envFiles: 2,
    ideas: 1,
    automations: 1,
  })
  // 4 session uploads + 1 idea upload; the one removed from disk is still
  // 'ready' in the database until the storage check finds it.
  expect(a.assets.count).toBe(5)
  expect(a.assets.bytes).toBe(12 + 14 + 12 + 10 + 12)
  expect(s.body.projects.find((p: any) => p.id === beta)).toMatchObject({
    sessions: 1,
    assets: { count: 0, bytes: 0 },
    envFiles: 0,
    ideas: 0,
    automations: 0,
  })
})

// --- telling the reader what is missing --------------------------------------------------

dbTest('WARNINGS.txt sits at the root exactly when something could not be exported', () => {
  const full = fact('full')
  expect(full.manifest.complete).toBe(true)
  expect(full.files).toContain('WARNINGS.txt')
  expect(full.warningsTxt).toContain('Some items could not be exported')
  expect(full.warningsTxt).toContain('"gone.txt" of session "Fix login (urgent)"')
  // Nothing was missing from this one: no note at all.
  const clean = fact('withoutFilesOrEnv')
  expect(clean.manifest.warnings).toEqual([])
  expect(clean.files).not.toContain('WARNINGS.txt')
})

dbTest(
  'a failure no section catches still ends in a valid archive that says it is incomplete',
  () => {
    const x = fact('stoppedEarly')
    expect(x.status).toBe(200)
    expect(x.tarOk).toBe(true)
    expect(x.tarErr).toBe('')
    expect(x.manifest.complete).toBe(false)
    expect(x.manifest.warnings[0]).toContain('simulated crash')
    expect(x.warningsTxt).toContain('INCOMPLETE')
    // Alpha, before the failure, is whole; the system folder, after it, is absent.
    expect(x.files).toContain('projects/alpha/project.json')
    expect(x.files.some((f: string) => f.startsWith('projects/alpha/sessions/'))).toBe(true)
    expect(x.files.some((f: string) => f.startsWith('system/'))).toBe(false)
  },
)
