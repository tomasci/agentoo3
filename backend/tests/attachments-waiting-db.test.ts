// "Waiting to go with the next message" against a real Postgres: the one answer
// every client shows (SessionFileDto.waiting), the empty send that takes it, the
// `files` events that tell a client to refetch it, and the endpoint the Telegram
// task picker calls once it has attached.
//
// The scenarios run once, in a child process (attachments-waiting-db-child.ts)
// with its own DATABASE_URL and ATTACHMENTS_DIR, against a cluster this file
// initdb's into /tmp and throws away afterwards — see pg-cluster.ts for why. The
// child gathers facts; every assertion lives here.

import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { type Cluster, postgresBinDir, startTempCluster } from './pg-cluster'

const BACKEND = new URL('..', import.meta.url).pathname
const ATTACHMENTS_DIR = `/tmp/agentoo-waiting-test-attachments-${process.pid}`
const PROJECTS_DIR = `/tmp/agentoo-waiting-test-projects-${process.pid}`

type Facts = Record<string, Record<string, unknown>>

let cluster: Cluster | undefined
let facts: Facts = {}
let setupError = ''

const hasPostgres = Boolean(postgresBinDir())

if (hasPostgres) {
  try {
    cluster = await startTempCluster(join(BACKEND, 'src/db/migrations'))
    const child = Bun.spawn(['bun', join(BACKEND, 'tests/attachments-waiting-db-child.ts')], {
      cwd: BACKEND,
      env: {
        ...process.env,
        DATABASE_URL: cluster.connectionString,
        ATTACHMENTS_DIR,
        PROJECTS_DIR,
        // Never dialled: the child fakes ioredis, bullmq and the event bus.
        REDIS_URL: 'redis://127.0.0.1:1',
        CLAUDE_CODE_OAUTH_TOKEN: 'test-not-a-real-token',
        LOG_LEVEL: '1',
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
  await rm(ATTACHMENTS_DIR, { recursive: true, force: true })
  await rm(PROJECTS_DIR, { recursive: true, force: true })
})

/** Skipped, loudly, only when the box has no Postgres server installed at all. */
const dbTest = hasPostgres ? test : test.skip

const fact = <T = Record<string, unknown>>(key: string): T => {
  const value = facts[key]
  if (!value) throw new Error(`child produced no "${key}" facts (setupError: ${setupError})`)
  return value as T
}

dbTest('the scenarios ran at all', () => {
  expect(setupError).toBe('')
})

// --- the truth table ----------------------------------------------------------------

type TruthTable = {
  uploadStatuses: number[]
  uploadWaiting: boolean
  deleteStatus: number
  waiting: Record<string, boolean>
  listedNames: string[]
  schemaOk: boolean
  serviceList: [string, boolean][]
  downloadWaiting: boolean
  downloadWaitingAfter: boolean
  loneBefore: boolean
  loneAfterDelete: boolean
}

dbTest('a ready, unannounced file is waiting, and its upload answer says so', () => {
  const f = fact<TruthTable>('truthTable')
  expect(f.uploadStatuses).toEqual([201, 201, 201, 201, 201])
  expect(f.uploadWaiting).toBe(true)
  expect(f.waiting['fresh.txt']).toBe(true)
})

dbTest('an announced, missing or unreadable file is not waiting', () => {
  const f = fact<TruthTable>('truthTable')
  expect(f.waiting['announced.txt']).toBe(false)
  expect(f.waiting['missing.txt']).toBe(false)
  expect(f.waiting['unreadable.txt']).toBe(false)
})

dbTest('a deleted file is not listed, and a session with only deleted files has nothing waiting', () => {
  const f = fact<TruthTable>('truthTable')
  expect(f.deleteStatus).toBe(204)
  expect(f.listedNames).not.toContain('gone.txt')
  expect(f.loneBefore).toBe(true)
  expect(f.loneAfterDelete).toBe(false)
})

dbTest('the files list carries waiting on every row, in the declared schema', () => {
  const f = fact<TruthTable>('truthTable')
  expect(f.schemaOk).toBe(true)
  expect(f.serviceList).toEqual(
    [
      ['fresh.txt', true],
      ['announced.txt', false],
      ['missing.txt', false],
      ['unreadable.txt', false],
    ].sort() as [string, boolean][],
  )
})

dbTest("the download path's DTO carries it too, and it follows the announcement", () => {
  const f = fact<TruthTable>('truthTable')
  expect(f.downloadWaiting).toBe(true)
  expect(f.downloadWaitingAfter).toBe(false)
})

// --- against a message that was sent and is still queued ------------------------------

type AgainstPending = {
  older: boolean
  same: boolean
  newer: boolean
  sent: boolean
  notPrompt: boolean
  elsewhere: boolean
  straddled: Record<string, boolean>
  twoPending: boolean
  hasWaiting: Record<string, boolean>
}

dbTest('a file created after the queued prompt is waiting (it is for the next message)', () => {
  expect(fact<AgainstPending>('againstPending').older).toBe(true)
})

dbTest('a file created before the queued prompt is not: that prompt takes it', () => {
  const f = fact<AgainstPending>('againstPending')
  expect(f.newer).toBe(false)
  // The same instant counts as claimed, to the microsecond: a millisecond
  // compare in the application would have tied these.
  expect(f.same).toBe(false)
})

dbTest('only a pending prompt of this session claims anything', () => {
  const f = fact<AgainstPending>('againstPending')
  expect(f.sent).toBe(true)
  expect(f.notPrompt).toBe(true)
  expect(f.elsewhere).toBe(true)
})

dbTest('one file on each side of a queued prompt: only the later one waits', () => {
  const f = fact<AgainstPending>('againstPending')
  expect(f.straddled).toEqual({ 'before.txt': false, 'after.txt': true })
})

dbTest('with two prompts queued, the newer one is the one that counts', () => {
  expect(fact<AgainstPending>('againstPending').twoPending).toBe(false)
})

dbTest('the session-level answer is the same definition', () => {
  expect(fact<AgainstPending>('againstPending').hasWaiting).toEqual({
    older: true,
    newer: false,
    straddle: true,
    twoPending: false,
  })
})

// --- sending ------------------------------------------------------------------------------

type EmptySend = {
  noFiles: { status: number; error: string }
  uploadStatus: number
  afterUpload: Record<string, boolean>
  sendNow: number
  afterSend: Record<string, boolean>
  again: { status: number; error: string }
  direct: string
  promptRowsAfterAgain: number
  secondStatus: number
  afterSecond: Record<string, boolean>
  sendSecond: number
  afterSecondSend: Record<string, boolean>
}

dbTest('an empty message with nothing waiting is a 400', () => {
  const f = fact<EmptySend>('emptySend')
  expect(f.noFiles).toEqual({ status: 400, error: 'Write a message or attach a file or task' })
})

dbTest('an empty message takes the waiting file, which then stops waiting', () => {
  const f = fact<EmptySend>('emptySend')
  expect(f.uploadStatus).toBe(201)
  expect(f.afterUpload).toEqual({ 'task-1.txt': true })
  expect(f.sendNow).toBe(201)
  expect(f.afterSend).toEqual({ 'task-1.txt': false })
})

dbTest('a second empty send while the first is still queued is a 400, not an empty message', () => {
  const f = fact<EmptySend>('emptySend')
  expect(f.again).toEqual({ status: 400, error: 'Write a message or attach a file or task' })
  expect(f.direct).toBe('Write a message or attach a file or task')
  expect(f.promptRowsAfterAgain).toBe(1)
})

dbTest('a file added after the queued message is the next one’s, and can be sent on its own', () => {
  const f = fact<EmptySend>('emptySend')
  expect(f.secondStatus).toBe(201)
  expect(f.afterSecond).toEqual({ 'task-1.txt': false, 'task-2.txt': true })
  expect(f.sendSecond).toBe(201)
  expect(f.afterSecondSend).toEqual({ 'task-1.txt': false, 'task-2.txt': false })
})

// --- files events ---------------------------------------------------------------------------

type FilesEvents = {
  statuses: number[]
  dupeIsSameRow: boolean
  afterStore: string[]
  afterDedupe: string[]
  afterDelete: string[]
  afterSendWithWaiting: string[]
  nothingWaitingStatus: number
  afterSendNothing: string[]
  emptyStatus: number
  afterEmptySend: string[]
  refusedStatus: number
  afterRefused: string[]
  afterGc: string[]
  gcStatus: [string, string, boolean][]
  gcMarked: number
}

dbTest('storing a new file publishes files, once', () => {
  const f = fact<FilesEvents>('filesEvents')
  expect(f.statuses.slice(0, 2)).toEqual([201, 201])
  expect(f.afterStore).toEqual(['files'])
})

dbTest('the same bytes again change nothing and publish nothing', () => {
  const f = fact<FilesEvents>('filesEvents')
  expect(f.dupeIsSameRow).toBe(true)
  expect(f.afterDedupe).toEqual([])
})

dbTest('deleting a file publishes files', () => {
  const f = fact<FilesEvents>('filesEvents')
  expect(f.statuses[2]).toBe(204)
  expect(f.afterDelete).toEqual(['files'])
})

dbTest('a send with files waiting publishes the message, then files', () => {
  const f = fact<FilesEvents>('filesEvents')
  expect(f.statuses[3]).toBe(201)
  expect(f.afterSendWithWaiting.filter((k) => k !== 'status')).toEqual(['message', 'files'])
})

dbTest('a send with nothing waiting publishes no files event', () => {
  const f = fact<FilesEvents>('filesEvents')
  expect(f.nothingWaitingStatus).toBe(201)
  expect(f.afterSendNothing).not.toContain('files')
  expect(f.afterSendNothing).toContain('message')
})

dbTest('an empty send publishes files; a refused one publishes nothing', () => {
  const f = fact<FilesEvents>('filesEvents')
  expect(f.emptyStatus).toBe(201)
  expect(f.afterEmptySend.filter((k) => k !== 'status')).toEqual(['message', 'files'])
  expect(f.refusedStatus).toBe(400)
  expect(f.afterRefused).toEqual([])
})

dbTest('the GC marking a file missing publishes files, and the file stops waiting', () => {
  const f = fact<FilesEvents>('filesEvents')
  expect(f.gcMarked).toBeGreaterThanOrEqual(1)
  expect(f.afterGc).toEqual(['files'])
  expect(f.gcStatus).toEqual([['vanishing.txt', 'missing', false]])
})

// --- POST /telegram/sessions/{id}/attached ------------------------------------------------------

type Reply = {
  status: number
  text: string
  events: { kind: string; sessionId: string; fileIds?: string[] }[]
}
type Attached = {
  unknownSession: Reply
  ok: Reply
  filtered: Reply
  noneKept: Reply
  upper: Reply
  repeated: Reply
  empty: Pick<Reply, 'status' | 'events'>
  tooMany: Pick<Reply, 'status' | 'events'>
  notUuid: Pick<Reply, 'status' | 'events'>
  noBody: Pick<Reply, 'status' | 'events'>
  badSession: Pick<Reply, 'status' | 'events'>
  ids: { liveId: string; live2Id: string }
}

dbTest('an unknown session is a 404 and publishes nothing', () => {
  const f = fact<Attached>('attached')
  expect(f.unknownSession.status).toBe(404)
  expect(JSON.parse(f.unknownSession.text)).toEqual({ error: 'Session not found' })
  expect(f.unknownSession.events).toEqual([])
})

dbTest('the files of the session are passed on, in the order the page sent them', () => {
  const f = fact<Attached>('attached')
  expect(f.ok.status).toBe(204)
  expect(f.ok.text).toBe('')
  expect(f.ok.events).toHaveLength(1)
  expect(f.ok.events[0]).toMatchObject({
    kind: 'telegram_attached',
    fileIds: [f.ids.live2Id, f.ids.liveId],
  })
})

dbTest('a deleted file, another session’s file and an unknown id are dropped', () => {
  const f = fact<Attached>('attached')
  expect(f.filtered.status).toBe(204)
  expect(f.filtered.events.map((e) => e.fileIds)).toEqual([[f.ids.liveId]])
})

dbTest('when no id is left nothing is published, and the answer is still 204', () => {
  const f = fact<Attached>('attached')
  expect(f.noneKept.status).toBe(204)
  expect(f.noneKept.events).toEqual([])
})

dbTest('ids are matched whatever their case, and each is passed on once', () => {
  const f = fact<Attached>('attached')
  expect(f.upper.events.map((e) => e.fileIds)).toEqual([[f.ids.liveId]])
  expect(f.repeated.events.map((e) => e.fileIds)).toEqual([[f.ids.liveId, f.ids.live2Id]])
})

dbTest('a body that is not 1 to 20 uuids is a 400 before anything is looked up', () => {
  const f = fact<Attached>('attached')
  for (const reply of [f.empty, f.tooMany, f.notUuid, f.noBody, f.badSession]) {
    expect(reply.status).toBe(400)
    expect(reply.events).toEqual([])
  }
})
