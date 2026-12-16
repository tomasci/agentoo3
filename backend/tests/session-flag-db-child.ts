// Gathers every database-backed fact for session-flag.test.ts, once, against
// the throwaway cluster its parent started, and prints them as JSON — the same
// child/parent split as sessions-last-message-db-child.ts: the child builds
// fixtures and records what the API answered; every assertion lives in the
// parent.
//
// Real: Postgres, the migrations, every sessions route through the real
// createApp(). Faked: the SDK, BullMQ, ioredis and the event bus — nothing
// here runs a turn or needs Redis.

import { mock } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { assertDisposableTestDb } from './disposable-db-guard'

// Before anything below can reach DATABASE_URL: refuse to run unless it is a
// throwaway cluster from pg-cluster.ts (see disposable-db-guard.ts).
await assertDisposableTestDb()

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: () => (async function* () {})(),
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY: '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__',
}))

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

const B = new URL('../src', import.meta.url).pathname

const realEvents = await import(`${B}/lib/events.ts`)
mock.module(`${B}/lib/events.ts`, () => ({
  ...realEvents,
  publishSessionEvent: async () => {},
  subscribeControl: () => () => {},
}))

mock.module(`${B}/features/sessions/runner-options.ts`, () => ({
  optionsFor: async () => ({ cwd: tmpdir() }),
}))

const { eq } = await import('drizzle-orm')
const { closeDb, db } = await import('@/db/client')
const { projects, sessions } = await import('@/db/schema')
const { projectRepo } = await import('@/lib/paths')
const { createApp } = await import('@/app')

const app = createApp()
const facts: Record<string, unknown> = {}

/** Far enough back that a write bumping updatedAt to now() cannot hide. */
const OLD = new Date('2026-01-01T00:00:00.000Z')

type Dto = { id: string; flaggedAt?: string | null; updatedAt: string; seenAt: string | null }

async function http(method: string, path: string) {
  const res = await app.request(`/api${path}`, { method })
  const text = await res.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = text
  }
  return { status: res.status, body: json }
}

async function newProject() {
  const slug = `flag-${randomUUID().slice(0, 8)}`
  const [row] = await db
    .insert(projects)
    .values({ name: 'Flag', slug, source: 'empty', status: 'ready' })
    .returning()
  if (!row) throw new Error('no project row')
  await mkdir(projectRepo(slug), { recursive: true })
  return row.id
}

// settledAt now and never seen: the overview's `unchecked` list, which is the
// one that ignores updatedAt — `recent` would not list an OLD one.
async function newSession(projectId: string, title: string) {
  const [row] = await db
    .insert(sessions)
    .values({
      projectId,
      title,
      status: 'completed',
      settledAt: new Date(),
      createdAt: OLD,
      updatedAt: OLD,
    })
    .returning({ id: sessions.id })
  if (!row) throw new Error('no session row')
  return row.id
}

const dbFlaggedAt = async (id: string) => {
  const [row] = await db
    .select({ flaggedAt: sessions.flaggedAt })
    .from(sessions)
    .where(eq(sessions.id, id))
  return row?.flaggedAt ? row.flaggedAt.toISOString() : null
}

const pick = (res: { status: number; body: unknown }) => {
  const dto = res.body as Dto
  return { status: res.status, flaggedAt: dto.flaggedAt, updatedAt: dto.updatedAt }
}

async function main() {
  const projectId = await newProject()
  const target = await newSession(projectId, 'Target')
  const neighbour = await newSession(projectId, 'Neighbour')

  const fresh = await http('GET', `/sessions/${target}`)
  facts.fresh = { ...pick(fresh), hasKey: 'flaggedAt' in (fresh.body as object) }

  const put = await http('PUT', `/sessions/${target}/flag`)
  facts.put = { ...pick(put), db: await dbFlaggedAt(target) }

  // A beat later, so a second now() could not equal the first by accident.
  await Bun.sleep(20)
  const again = await http('PUT', `/sessions/${target}/flag`)
  facts.putAgain = { ...pick(again), db: await dbFlaggedAt(target) }

  const list = await http('GET', `/projects/${projectId}/sessions`)
  const rows = list.body as Dto[]
  facts.list = {
    status: list.status,
    target: rows.find((r) => r.id === target)?.flaggedAt,
    neighbour: rows.find((r) => r.id === neighbour)?.flaggedAt,
  }

  const overview = await http('GET', '/sessions/overview?window=7d')
  const unchecked = (overview.body as { unchecked: Dto[] }).unchecked
  facts.overview = {
    status: overview.status,
    target: unchecked.find((r) => r.id === target)?.flaggedAt,
  }

  const seen = await http('POST', `/sessions/${target}/seen`)
  facts.seen = { ...pick(seen), seenAt: (seen.body as Dto).seenAt }

  const del = await http('DELETE', `/sessions/${target}/flag`)
  facts.delete = { ...pick(del), db: await dbFlaggedAt(target) }

  const delAgain = await http('DELETE', `/sessions/${target}/flag`)
  facts.deleteAgain = { ...pick(delAgain), db: await dbFlaggedAt(target) }

  const missing = randomUUID()
  facts.missing = {
    put: (await http('PUT', `/sessions/${missing}/flag`)).status,
    delete: (await http('DELETE', `/sessions/${missing}/flag`)).status,
  }
  facts.badId = {
    put: (await http('PUT', '/sessions/not-a-uuid/flag')).status,
    delete: (await http('DELETE', '/sessions/not-a-uuid/flag')).status,
  }

  facts.neighbourAfter = { db: await dbFlaggedAt(neighbour) }

  type Schema = { properties?: Record<string, { nullable?: boolean }>; required?: string[] }
  type Op = { responses?: Record<string, { content?: { 'application/json'?: { schema?: Schema } } }> }
  const doc = (await http('GET', '/openapi.json')).body as {
    paths?: Record<string, Record<string, Op>>
  }
  const flagPath = doc.paths?.['/api/sessions/{id}/flag'] ?? {}
  const answers = (op: Op | undefined) => {
    const schema = op?.responses?.['200']?.content?.['application/json']?.schema
    return {
      nullable: schema?.properties?.flaggedAt?.nullable ?? null,
      required: (schema?.required ?? []).includes('flaggedAt'),
    }
  }
  facts.openapi = {
    methods: Object.keys(flagPath).sort(),
    put: answers(flagPath.put),
    delete: answers(flagPath.delete),
    get: answers(doc.paths?.['/api/sessions/{id}']?.get),
  }
  facts.old = OLD.toISOString()
}

main()
  .then(async () => {
    console.log(`__FACTS__${JSON.stringify(facts)}`)
    await closeDb()
    process.exit(0)
  })
  .catch(async (error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    console.log(`__ERROR__${detail}`)
    await closeDb().catch(() => {})
    process.exit(1)
  })
