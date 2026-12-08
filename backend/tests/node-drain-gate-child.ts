// What a draining node does with each kind of request, against a REAL Postgres
// and a REAL redis-server with real BullMQ: the three the gate refuses (a
// compaction, a docker operation, an editor start), and the one it must not
// (sending a message, which has to be accepted and wait in the paused queue).
// Prints what happened as JSON; the parent (node-drain-gate.test.ts) asserts.
//
// Both the services and the HTTP layer are driven: the services to see what
// they throw and what they leave behind (rows, queued jobs, docker commands),
// the real app to see the 503 body a client actually receives.
//
// Faked: only the Agent SDK, which nothing here reaches. A child because `@/env`
// is parsed once per process and the shared test process has bullmq and ioredis
// mocked by other files.

import { mock } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { assertDisposableTestDb } from './disposable-db-guard'
import { assertDisposableTestRedis } from './disposable-redis-guard'

await assertDisposableTestDb()
await assertDisposableTestRedis()

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: () => (async function* () {})(),
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY: '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__',
}))

const { eq, sql } = await import('drizzle-orm')
const { closeDb, db } = await import('@/db/client')
const { projects, sessionCompactions, sessions, systemSettings } = await import('@/db/schema')
const { createApp } = await import('@/app')
const queueIndex = await import('@/queue')
const drain = await import('@/queue/drain')
const { assertNotDraining, invalidateNodeDrainGate } = await import('@/node/drain-gate')
const { NODE_DRAIN_KEY, readNodeDrainRecord } = await import('@/node/drain-record')
const { createSessionCompaction } = await import('@/features/sessions/compaction')
const { requestDockerUp, requestDockerStop, requestDockerRestart, requestDockerDown } =
  await import('@/features/docker/service')
const { requestEditorStart, requestEditorStop } = await import('@/features/editor/service')
const { sendMessage } = await import('@/features/sessions/service')

const app = createApp()
const facts: Record<string, unknown> = {}

// --- fixtures ----------------------------------------------------------------------

async function newProject() {
  const [row] = await db
    .insert(projects)
    .values({
      name: 'gate',
      slug: `gate-${randomUUID().slice(0, 8)}`,
      source: 'empty',
      status: 'ready',
    })
    .returning()
  if (!row) throw new Error('no project row')
  return row.id
}

async function newSession(projectId: string) {
  const [row] = await db
    .insert(sessions)
    .values({ projectId, orchestrator: 'orchestrator', status: 'idle' })
    .returning()
  if (!row) throw new Error('no session row')
  return row.id
}

/** A docker CLI that records every call; none is expected. */
function recordingCli() {
  const calls: string[][] = []
  return {
    calls,
    cli: {
      async run(args: string[]) {
        calls.push(args)
        return { ok: false, stdout: '', stderr: 'unexpected docker call', exitCode: 1 }
      },
      stream() {
        throw new Error('unexpected docker stream')
      },
    },
  }
}

const jobTotals = async (queue: { getJobCounts: (...t: string[]) => Promise<Record<string, number>> }) =>
  Object.values(await queue.getJobCounts('active', 'waiting', 'delayed', 'prioritized', 'paused')).reduce(
    (a, b) => a + b,
    0,
  )

/** What a thrown error looks like, as far as a client could tell. */
async function outcome(run: () => Promise<unknown>) {
  try {
    const value = await run()
    return { threw: false, value }
  } catch (error) {
    const e = error as { name?: string; status?: number; code?: string; message?: string }
    return { threw: true, name: e.name, status: e.status, code: e.code, message: e.message }
  }
}

const json = (res: Response) => res.json() as Promise<Record<string, unknown>>

async function main() {
  const projectId = await newProject()
  const compactionSession = await newSession(projectId)
  const stopSession = await newSession(projectId)
  const messageSession = await newSession(projectId)
  const httpMessageSession = await newSession(projectId)
  const httpCompactionSession = await newSession(projectId)

  // --- not draining: nothing is refused -----------------------------------------------
  facts.before = { gate: await outcome(() => assertNotDraining()) }

  // --- draining -------------------------------------------------------------------------
  await drain.beginNodeDrain({ owner: 'update-gate-test', reason: 'update' })
  facts.gate = await outcome(() => assertNotDraining())

  const docker = recordingCli()
  const compactionQueue = queueIndex.sessionCompactionQueue
  const dockerQueue = queueIndex.dockerOpQueue
  const editorQueue = queueIndex.editorOpQueue

  facts.compaction = {
    result: await outcome(() => createSessionCompaction(compactionSession)),
    rows: (await db.select().from(sessionCompactions)).length,
    jobs: await jobTotals(compactionQueue),
    // The same refusal for a session that does not exist: the gate is first.
    unknownSession: await outcome(() => createSessionCompaction(randomUUID())),
  }

  facts.docker = {
    up: await outcome(() => requestDockerUp(projectId, undefined, {}, docker.cli)),
    stop: await outcome(() => requestDockerStop(projectId, undefined, {}, docker.cli)),
    restart: await outcome(() => requestDockerRestart(projectId, undefined, {}, docker.cli)),
    down: await outcome(() => requestDockerDown(projectId, undefined, {}, docker.cli)),
    dockerCalls: docker.calls.length,
    jobs: await jobTotals(dockerQueue),
  }

  const editor = recordingCli()
  facts.editor = {
    start: await outcome(() => requestEditorStart(projectId, stopSession, editor.cli)),
    dockerCalls: editor.calls.length,
    jobs: await jobTotals(editorQueue),
    // Stopping is what a drain wants; it must not be refused as draining.
    stop: await outcome(() => requestEditorStop(projectId, stopSession, editor.cli)),
  }

  // --- the HTTP envelope ------------------------------------------------------------------
  const compactionRes = await app.request(`/api/sessions/${httpCompactionSession}/compactions`, {
    method: 'POST',
  })
  const dockerRes = await app.request(`/api/projects/${projectId}/docker/up`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  const editorRes = await app.request(
    `/api/projects/${projectId}/sessions/${stopSession}/editor/start`,
    { method: 'POST' },
  )
  facts.http = {
    compaction: { status: compactionRes.status, body: await json(compactionRes) },
    docker: { status: dockerRes.status, body: await json(dockerRes) },
    editor: { status: editorRes.status, body: await json(editorRes) },
  }

  // --- what must NOT be refused: a message is accepted and waits -----------------------------
  const sessionQueue = queueIndex.sessionRunQueue
  const before = await sessionQueue.getJobCounts('active', 'waiting')
  const sent = await outcome(() => sendMessage(messageSession, 'hello during a drain'))
  const [afterRow] = await db.select().from(sessions).where(eq(sessions.id, messageSession))
  const httpSent = await app.request(`/api/sessions/${httpMessageSession}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello over http during a drain' }),
  })
  const [afterHttpRow] = await db.select().from(sessions).where(eq(sessions.id, httpMessageSession))
  await Bun.sleep(500)
  const status = await drain.nodeDrainStatus()
  facts.message = {
    countsBefore: before,
    sent: { threw: sent.threw },
    sessionStatus: afterRow?.status,
    http: { status: httpSent.status, sessionStatus: afterHttpRow?.status },
    countsAfter: await sessionQueue.getJobCounts('active', 'waiting'),
    drain: { running: status.running, waiting: status.waiting, ready: status.ready },
  }

  // --- drain over: the same calls are no longer refused ----------------------------------------
  const ended = await drain.endNodeDrain('update-gate-test')
  const afterCompaction = await outcome(() => createSessionCompaction(compactionSession))
  const afterDocker = await outcome(() => requestDockerUp(projectId, undefined, {}, docker.cli))
  const afterEditor = await outcome(() => requestEditorStart(projectId, stopSession, editor.cli))
  facts.after = {
    ended,
    gate: await outcome(() => assertNotDraining()),
    compaction: afterCompaction.threw
      ? afterCompaction
      : {
          threw: false,
          status: (afterCompaction.value as { status: string }).status,
          rows: (await db.select().from(sessionCompactions)).length,
          jobs: await jobTotals(compactionQueue),
        },
    docker: afterDocker,
    editor: afterEditor,
  }

  // --- the two-second cache ---------------------------------------------------------------------
  // The record is written and deleted with SQL, behind the gate's back, as another
  // process would; only the clock (or an explicit invalidate) lets the gate see it.
  const record = { owner: 'someone-else', reason: 'manual', startedAt: new Date().toISOString() }
  invalidateNodeDrainGate()
  const cache: Record<string, unknown> = {}
  cache.freshBefore = (await outcome(() => assertNotDraining())).threw
  await db.insert(systemSettings).values({ key: NODE_DRAIN_KEY, value: record })
  cache.rightAfterInsert = (await outcome(() => assertNotDraining())).threw
  await Bun.sleep(2150)
  cache.afterTtl = (await outcome(() => assertNotDraining())).threw
  await db.delete(systemSettings).where(eq(systemSettings.key, NODE_DRAIN_KEY))
  cache.rightAfterDelete = (await outcome(() => assertNotDraining())).threw
  await Bun.sleep(2150)
  cache.afterDeleteTtl = (await outcome(() => assertNotDraining())).threw
  await db.insert(systemSettings).values({ key: NODE_DRAIN_KEY, value: record })
  invalidateNodeDrainGate()
  cache.afterInvalidate = (await outcome(() => assertNotDraining())).threw
  await db.delete(systemSettings).where(eq(systemSettings.key, NODE_DRAIN_KEY))
  invalidateNodeDrainGate()

  // A record this build cannot read is not a drain to the gate.
  await db
    .insert(systemSettings)
    .values({ key: NODE_DRAIN_KEY, value: { owner: 'x', reason: 'from-the-future', startedAt: 'soon' } })
  invalidateNodeDrainGate()
  cache.unreadableRecordThrows = (await outcome(() => assertNotDraining())).threw
  cache.unreadableRecordReadsAs = await readNodeDrainRecord()
  await db.execute(sql`delete from system_settings where key = ${NODE_DRAIN_KEY}`)
  invalidateNodeDrainGate()
  facts.cache = cache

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
