// Runs every database-backed scenario for "what is waiting to go with the next
// message" once, against the throwaway cluster its parent
// (attachments-waiting-db.test.ts) started, and prints what happened as JSON.
// The assertions live in the parent; see attachments-db-child.ts for why this
// is a child process.
//
// Real: Postgres, the migrations, the files and sessions routes through the real
// createApp(), sendMessage, and the attachments GC. Faked: BullMQ and ioredis
// (nothing here runs a turn), and the event bus, which records what was
// published instead of reaching for a Redis that is not there.

import { mock } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { assertDisposableTestDb } from './disposable-db-guard'

// Before anything below can reach DATABASE_URL: refuse to run unless it is a
// throwaway cluster from pg-cluster.ts (see disposable-db-guard.ts).
await assertDisposableTestDb()

mock.module('bullmq', () => ({
  Queue: class {
    async add() {
      return { id: 'job-1' }
    }
    async upsertJobScheduler() {}
    async setGlobalConcurrency() {}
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
    async publish() {
      return 0
    }
    async quit() {}
    disconnect() {}
  }
  return { default: FakeRedis, Redis: FakeRedis }
})

const B = new URL('../src', import.meta.url).pathname

type Published = { kind: string; sessionId: string; fileIds?: string[] }
let published: Published[] = []
const realEvents = await import(`${B}/lib/events.ts`)
mock.module(`${B}/lib/events.ts`, () => ({
  ...realEvents,
  publishSessionEvent: async (event: Published) => {
    published.push(event)
  },
  subscribeControl: () => () => {},
}))

const { eq, sql } = await import('drizzle-orm')
const { closeDb, db } = await import('@/db/client')
const { messages, projects, sessionFiles, sessions } = await import('@/db/schema')
const { createApp } = await import('@/app')
const { runAttachmentsGc } = await import('@/features/attachments/gc')
const { getFileForDownload, listFiles } = await import('@/features/attachments/service')
const { hasWaitingFiles } = await import('@/features/attachments/waiting')
const { sessionFileSchema } = await import('@/features/attachments/schema')
const { requireSomethingToSend } = await import('@/features/sessions/service')
const { sessionUploadsDir } = await import('@/lib/paths')

const app = createApp()
const facts: Record<string, unknown> = {}

// --- plumbing --------------------------------------------------------------------

async function http(method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    ...(body !== undefined && {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    // A 204 has no body.
  }
  return { status: res.status, text, json }
}

async function upload(sessionId: string, filename: string, body: string) {
  const form = new FormData()
  form.set('file', new File([body], filename, { type: 'text/plain' }))
  const res = await app.request(`/api/sessions/${sessionId}/files`, { method: 'POST', body: form })
  return { status: res.status, json: (await res.json()) as Record<string, unknown> }
}

const PROJECT_ID = randomUUID()

async function newSession(): Promise<string> {
  const [row] = await db
    .insert(sessions)
    .values({ projectId: PROJECT_ID, status: 'idle', orchestrator: 'orchestrator' })
    .returning({ id: sessions.id })
  if (!row) throw new Error('no session row')
  return row.id
}

type ListedFile = { id: string; originalFilename: string; waiting: boolean; status: string }
const listed = async (sessionId: string): Promise<ListedFile[]> => {
  const res = await http('GET', `/sessions/${sessionId}/files`)
  if (res.status !== 200) throw new Error(`GET files -> ${res.status}`)
  return res.json.files as ListedFile[]
}
const waitingOf = async (sessionId: string) =>
  Object.fromEntries((await listed(sessionId)).map((f) => [f.originalFilename, f.waiting]))

/** Pins a file's created_at to `base + offset µs`, so ordering against a prompt is
 * exact instead of "whichever statement ran first". */
const BASE = '2026-06-01T12:00:00.000000+00'
async function stampFile(fileId: string, offsetMicros: number) {
  await db
    .update(sessionFiles)
    .set({ createdAt: sql`${BASE}::timestamptz + (${offsetMicros}::int * interval '1 microsecond')` })
    .where(eq(sessionFiles.id, fileId))
}
async function addPrompt(
  sessionId: string,
  seq: number,
  offsetMicros: number,
  over: { pending?: boolean; type?: string } = {},
) {
  await db.insert(messages).values({
    sessionId,
    seq,
    type: over.type ?? 'prompt',
    pending: over.pending ?? true,
    payload: { text: 'x' },
    createdAt: sql`${BASE}::timestamptz + (${offsetMicros}::int * interval '1 microsecond')` as never,
  })
}

const kindsOf = (events: Published[], sessionId: string) =>
  events.filter((e) => e.sessionId === sessionId).map((e) => e.kind)

async function main() {
  await db.insert(projects).values({
    id: PROJECT_ID,
    name: 'waiting',
    slug: 'waiting',
    source: 'empty',
    status: 'ready',
  })

  // --- the truth table, one file at a time -----------------------------------------
  {
    const s = await newSession()
    const fresh = await upload(s, 'fresh.txt', 'fresh\n')
    const announced = await upload(s, 'announced.txt', 'announced\n')
    const missing = await upload(s, 'missing.txt', 'missing\n')
    const unreadable = await upload(s, 'unreadable.txt', 'unreadable\n')
    const gone = await upload(s, 'gone.txt', 'gone\n')
    await db
      .update(sessionFiles)
      .set({ announcedSeq: 3 })
      .where(eq(sessionFiles.id, String(announced.json.id)))
    await db
      .update(sessionFiles)
      .set({ status: 'missing' })
      .where(eq(sessionFiles.id, String(missing.json.id)))
    await db
      .update(sessionFiles)
      .set({ status: 'unreadable' })
      .where(eq(sessionFiles.id, String(unreadable.json.id)))
    const deleted = await http('DELETE', `/sessions/${s}/files/${gone.json.id}`)

    const rows = await listed(s)
    const asDtos = (await http('GET', `/sessions/${s}/files`)).json.files as unknown[]
    const serviceList = (await listFiles(s)).files
      .map((f) => [f.originalFilename, f.waiting])
      .sort()

    // What the download path's own DTO says, before and after an announcement.
    const download = await getFileForDownload(s, String(fresh.json.id))
    await download.stream.cancel()
    await db
      .update(sessionFiles)
      .set({ announcedSeq: 4 })
      .where(eq(sessionFiles.id, String(fresh.json.id)))
    const downloadAfter = await getFileForDownload(s, String(fresh.json.id))
    await downloadAfter.stream.cancel()

    const alone = await newSession()
    const lone = await upload(alone, 'lone.txt', 'lone\n')
    const loneBefore = await hasWaitingFiles(alone)
    await http('DELETE', `/sessions/${alone}/files/${lone.json.id}`)

    facts.truthTable = {
      uploadStatuses: [fresh, announced, missing, unreadable, gone].map((u) => u.status),
      // The 201 of a new upload already says so.
      uploadWaiting: fresh.json.waiting,
      deleteStatus: deleted.status,
      waiting: Object.fromEntries(rows.map((f) => [f.originalFilename, f.waiting])),
      listedNames: rows.map((f) => f.originalFilename).sort(),
      schemaOk: asDtos.every((d) => sessionFileSchema.safeParse(d).success),
      serviceList,
      downloadWaiting: download.dto.waiting,
      downloadWaitingAfter: downloadAfter.dto.waiting,
      loneBefore,
      loneAfterDelete: await hasWaitingFiles(alone),
    }
  }

  // --- against a queued prompt: exact to the microsecond ------------------------------
  {
    const at = async (name: string, offset: number) => {
      const s = await newSession()
      const f = await upload(s, `${name}.txt`, `${name}\n`)
      await stampFile(String(f.json.id), offset)
      return { s, id: String(f.json.id) }
    }
    const waitingAfter = async (s: string, name: string) => (await waitingOf(s))[`${name}.txt`]

    // The prompt is older than the file by one microsecond: the file arrived after it.
    const olderPrompt = await at('older', 0)
    await addPrompt(olderPrompt.s, 0, -1)
    // The same instant: the prompt claims it (>=).
    const samePrompt = await at('same', 0)
    await addPrompt(samePrompt.s, 0, 0)
    // The prompt is newer by one microsecond: the file was there first.
    const newerPrompt = await at('newer', 0)
    await addPrompt(newerPrompt.s, 0, 1)
    // A prompt that is no longer pending (its turn started) claims nothing.
    const sentPrompt = await at('sent', 0)
    await addPrompt(sentPrompt.s, 0, 1, { pending: false })
    // Pending, but not a prompt (a row of the transcript, not a message the user sent).
    const notPrompt = await at('notprompt', 0)
    await addPrompt(notPrompt.s, 0, 1, { type: 'assistant', pending: true })
    // Another session's queued prompt claims nothing here.
    const elsewhere = await at('elsewhere', 0)
    const other = await newSession()
    await addPrompt(other, 0, 1)

    // The case the rule exists for: one file on each side of the same queued prompt.
    const straddle = await newSession()
    const before = await upload(straddle, 'before.txt', 'before\n')
    const after = await upload(straddle, 'after.txt', 'after\n')
    await stampFile(String(before.json.id), 0)
    await stampFile(String(after.json.id), 10)
    await addPrompt(straddle, 0, 5)
    const straddled = await waitingOf(straddle)

    // Two queued prompts: the newer one is what counts.
    const twoPending = await newSession()
    const middle = await upload(twoPending, 'middle.txt', 'middle\n')
    await stampFile(String(middle.json.id), 5)
    await addPrompt(twoPending, 0, 1)
    await addPrompt(twoPending, 1, 9)

    facts.againstPending = {
      older: await waitingAfter(olderPrompt.s, 'older'),
      same: await waitingAfter(samePrompt.s, 'same'),
      newer: await waitingAfter(newerPrompt.s, 'newer'),
      sent: await waitingAfter(sentPrompt.s, 'sent'),
      notPrompt: await waitingAfter(notPrompt.s, 'notprompt'),
      elsewhere: await waitingAfter(elsewhere.s, 'elsewhere'),
      straddled,
      twoPending: (await waitingOf(twoPending))['middle.txt'],
      hasWaiting: {
        older: await hasWaitingFiles(olderPrompt.s),
        newer: await hasWaitingFiles(newerPrompt.s),
        straddle: await hasWaitingFiles(straddle),
        twoPending: await hasWaitingFiles(twoPending),
      },
    }
  }

  // --- sending: an empty message takes what waits, once -----------------------------
  {
    const s = await newSession()
    const noFiles = await http('POST', `/sessions/${s}/messages`, { text: '' })
    const first = await upload(s, 'task-1.txt', 'task one\n')
    const afterUpload = await waitingOf(s)
    const sendNow = await http('POST', `/sessions/${s}/messages`, { text: '' })
    const afterSend = await waitingOf(s)
    // The first is still queued (nothing runs it here): a second empty send has
    // nothing of its own to carry.
    const again = await http('POST', `/sessions/${s}/messages`, { text: '' })
    let direct = 'allowed'
    try {
      await requireSomethingToSend(s, '')
    } catch (error) {
      direct = error instanceof Error ? error.message : 'threw'
    }
    const queued = await db.select().from(messages).where(eq(messages.sessionId, s))

    // A file added after the queued prompt is the next message's.
    const second = await upload(s, 'task-2.txt', 'task two\n')
    const afterSecond = await waitingOf(s)
    const sendSecond = await http('POST', `/sessions/${s}/messages`, { text: '' })
    const afterSecondSend = await waitingOf(s)

    facts.emptySend = {
      noFiles: { status: noFiles.status, error: noFiles.json.error },
      uploadStatus: first.status,
      afterUpload,
      sendNow: sendNow.status,
      afterSend,
      again: { status: again.status, error: again.json.error },
      direct,
      promptRowsAfterAgain: queued.filter((m) => m.type === 'prompt').length,
      secondStatus: second.status,
      afterSecond,
      sendSecond: sendSecond.status,
      afterSecondSend,
    }
  }

  // --- `files` events -------------------------------------------------------------------
  {
    const s = await newSession()
    published = []
    const first = await upload(s, 'e-1.txt', 'event one\n')
    const afterStore = kindsOf(published, s)

    published = []
    const dupe = await upload(s, 'e-1-again.txt', 'event one\n')
    const afterDedupe = kindsOf(published, s)

    published = []
    const deleted = await http('DELETE', `/sessions/${s}/files/${first.json.id}`)
    const afterDelete = kindsOf(published, s)

    // A send with a file waiting: the message, then the files that left the waiting set.
    await upload(s, 'e-2.txt', 'event two\n')
    published = []
    const withWaiting = await http('POST', `/sessions/${s}/messages`, { text: 'look at the file' })
    const afterSendWithWaiting = kindsOf(published, s)

    // Nothing waiting any more: a send changes no file.
    published = []
    const nothingWaiting = await http('POST', `/sessions/${s}/messages`, { text: 'and then' })
    const afterSendNothing = kindsOf(published, s)

    // An empty send takes what waits too.
    await upload(s, 'e-3.txt', 'event three\n')
    published = []
    const empty = await http('POST', `/sessions/${s}/messages`, { text: '' })
    const afterEmptySend = kindsOf(published, s)

    // A refused empty send publishes nothing at all.
    published = []
    const refused = await http('POST', `/sessions/${s}/messages`, { text: '' })
    const afterRefused = kindsOf(published, s)

    // The GC marking a file missing changes what waits, too.
    const g = await newSession()
    const vanishing = await upload(g, 'vanishing.txt', 'soon gone\n')
    for (const name of await readdir(sessionUploadsDir(g))) {
      if (name.startsWith(String(vanishing.json.id))) await rm(join(sessionUploadsDir(g), name))
    }
    published = []
    const report = await runAttachmentsGc({ reason: 'manual' })
    const afterGc = kindsOf(published, g)
    const gcStatus = (await listed(g)).map((f) => [f.originalFilename, f.status, f.waiting])

    facts.filesEvents = {
      statuses: [first.status, dupe.status, deleted.status, withWaiting.status],
      dupeIsSameRow: dupe.json.id === first.json.id,
      afterStore,
      afterDedupe,
      afterDelete,
      afterSendWithWaiting,
      nothingWaitingStatus: nothingWaiting.status,
      afterSendNothing,
      emptyStatus: empty.status,
      afterEmptySend,
      refusedStatus: refused.status,
      afterRefused,
      afterGc,
      gcStatus,
      gcMarked: report.danglingRowsMarkedMissing,
    }
  }

  // --- POST /telegram/sessions/{id}/attached --------------------------------------------
  {
    const s = await newSession()
    const other = await newSession()
    const live = await upload(s, 'live.txt', 'live\n')
    const live2 = await upload(s, 'live-2.txt', 'live two\n')
    const dead = await upload(s, 'dead.txt', 'dead\n')
    await http('DELETE', `/sessions/${s}/files/${dead.json.id}`)
    const foreign = await upload(other, 'foreign.txt', 'foreign\n')
    const liveId = String(live.json.id)
    const live2Id = String(live2.json.id)
    const attached = (id: string, body: unknown) =>
      http('POST', `/telegram/sessions/${id}/attached`, body)
    const run = async (id: string, body: unknown) => {
      published = []
      const res = await attached(id, body)
      return { status: res.status, text: res.text, events: [...published] }
    }

    const unknownSession = await run(randomUUID(), { fileIds: [liveId] })
    const ok = await run(s, { fileIds: [live2Id, liveId] })
    const filtered = await run(s, {
      fileIds: [liveId, String(dead.json.id), String(foreign.json.id), randomUUID()],
    })
    const noneKept = await run(s, {
      fileIds: [String(dead.json.id), String(foreign.json.id), randomUUID()],
    })
    const upper = await run(s, { fileIds: [liveId.toUpperCase()] })
    const repeated = await run(s, { fileIds: [liveId, liveId, live2Id] })
    const empty = await run(s, { fileIds: [] })
    const tooMany = await run(s, { fileIds: Array.from({ length: 21 }, () => randomUUID()) })
    const notUuid = await run(s, { fileIds: ['nope'] })
    const noBody = await run(s, {})
    const badSession = await run('not-a-uuid', { fileIds: [liveId] })

    facts.attached = {
      unknownSession,
      ok,
      filtered,
      noneKept,
      upper,
      repeated,
      empty: { status: empty.status, events: empty.events },
      tooMany: { status: tooMany.status, events: tooMany.events },
      notUuid: { status: notUuid.status, events: notUuid.events },
      noBody: { status: noBody.status, events: noBody.events },
      badSession: { status: badSession.status, events: badSession.events },
      ids: { liveId, live2Id },
    }
  }
}

try {
  await main()
  console.log(`__FACTS__${JSON.stringify(facts)}`)
  await closeDb()
  process.exit(0)
} catch (error) {
  console.log(`__ERROR__${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  process.exit(1)
}
