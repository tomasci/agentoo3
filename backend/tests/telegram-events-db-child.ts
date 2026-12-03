// The producers of the event kinds the Telegram bot follows, against the
// throwaway Postgres its parent (telegram-events-db.test.ts) started, observed
// the way the bot observes them: through subscribeAllSessions, over a real
// ioredis connection to fake-redis.ts running inside this process.
//
//   endTurn                 -> { kind: 'turn' }, once per turn, never on a repeat
//   PATCH /api/sessions/:id -> { kind: 'session' }, only when `title` is sent
//   reconcileStrandedTurns  -> { kind: 'turn', outcome: 'stranded' } and
//                              { kind: 'status', status: 'failed', lastError }
//
// Real: Postgres, the migrations, lib/events, ioredis, endTurn, updateSession
// and the sessions router, the reconciler. Faked: BullMQ (enqueueTurnEnded's
// queue; its adds are recorded) and the Claude Agent SDK, which nothing here
// drives. Prints facts as JSON; the parent asserts.

import { mock } from 'bun:test'
import { listen } from 'bun'
import { assertDisposableTestDb } from './disposable-db-guard'

// Before anything below can reach DATABASE_URL: refuse to run unless it is a
// throwaway cluster from pg-cluster.ts (see disposable-db-guard.ts).
await assertDisposableTestDb()

// The fake Redis has to be up, and REDIS_URL pointing at it, before anything
// imports `@/env`, which parses process.env exactly once.
const { startFakeRedis } = await import('./fake-redis')
const probe = listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
const redisPort = probe.port
probe.stop(true)
const fakeRedis = startFakeRedis(redisPort)
process.env.REDIS_URL = `redis://127.0.0.1:${redisPort}`

const enqueued: unknown[] = []
mock.module('bullmq', () => ({
  Queue: class {
    async add(_name: string, data: unknown) {
      enqueued.push(data)
      return { id: 'job' }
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

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: () => ({
    async *[Symbol.asyncIterator]() {},
  }),
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY: '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__',
}))

const { randomUUID } = await import('node:crypto')
const { eq } = await import('drizzle-orm')
const { closeDb, db } = await import('@/db/client')
const { messages, projects, sessions } = await import('@/db/schema')
const events = await import('@/lib/events')
const { endTurn, HEARTBEAT_INTERVAL_MS } = await import('@/queue/session-run.worker')
const { reconcileStrandedTurns } = await import('@/queue/turn-reconcile.worker')
const { updateSession } = await import('@/features/sessions/service')
const { createApp } = await import('@/app')

const app = createApp()
const facts: Record<string, unknown> = {}
const received: { sessionId: string; event: Record<string, unknown> }[] = []
const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms))

const unsubscribe = events.subscribeAllSessions(
  () => true,
  (sessionId, event) => received.push({ sessionId, event: event as Record<string, unknown> }),
)

/** Events received for `sessionId` while `fn` ran (plus a settle). */
async function eventsDuring<T>(
  sessionId: string,
  fn: () => Promise<T>,
): Promise<{ result: T; events: Record<string, unknown>[] }> {
  const start = received.length
  const result = await fn()
  await settle()
  return {
    result,
    events: received
      .slice(start)
      .filter((r) => r.sessionId === sessionId)
      .map((r) => r.event),
  }
}

async function newProject(): Promise<string> {
  const [row] = await db
    .insert(projects)
    .values({
      name: 'ev',
      slug: `ev-${randomUUID().slice(0, 8)}`,
      source: 'empty',
      status: 'ready',
    })
    .returning()
  if (!row) throw new Error('no project row')
  return row.id
}

async function newSession(
  projectId: string,
  values: Partial<typeof sessions.$inferInsert> = {},
): Promise<string> {
  const [row] = await db
    .insert(sessions)
    .values({ projectId, orchestrator: 'orchestrator', status: 'running', ...values })
    .returning()
  if (!row) throw new Error('no session row')
  return row.id
}

async function newPrompt(
  sessionId: string,
  seq: number,
  values: Partial<typeof messages.$inferInsert> = {},
): Promise<string> {
  const [row] = await db
    .insert(messages)
    .values({ sessionId, seq, type: 'prompt', payload: { text: 'hi' }, ...values })
    .returning({ id: messages.id })
  if (!row) throw new Error('no message row')
  return row.id
}

const promptRow = async (id: string) =>
  (await db.select().from(messages).where(eq(messages.id, id)).limit(1))[0]
const sessionRow = async (id: string) =>
  (await db.select().from(sessions).where(eq(sessions.id, id)).limit(1))[0]

async function main() {
  await settle(300) // the PSUBSCRIBE handshake
  const projectId = await newProject()

  // --- 1. endTurn publishes one `turn` event, and only when it ended the turn
  {
    const s = await newSession(projectId)
    // Earlier seqs exist so promptSeq is not trivially 0.
    await newPrompt(s, 0, {
      turnStartedAt: new Date(),
      turnEndedAt: new Date(),
      turnOutcome: 'completed',
    })
    const prompt = await newPrompt(s, 3, { turnStartedAt: new Date() })
    const first = await eventsDuring(s, () =>
      endTurn(prompt, 'stopped_api_error', 'API said no\u0000 (with a NUL)'),
    )
    const row = await promptRow(prompt)
    const repeat = await eventsDuring(s, () => endTurn(prompt, 'completed', 'second verdict'))
    const rowAfterRepeat = await promptRow(prompt)

    const noDetailPrompt = await newPrompt(s, 5, { turnStartedAt: new Date() })
    const noDetail = await eventsDuring(s, () => endTurn(noDetailPrompt, 'completed'))

    const missing = await eventsDuring(s, () => endTurn(randomUUID(), 'completed', 'x'))

    facts.endTurn = {
      sessionId: s,
      promptId: prompt,
      firstResult: first.result,
      firstEvents: first.events,
      storedDetail: row?.turnDetail,
      storedOutcome: row?.turnOutcome,
      repeatResult: repeat.result,
      repeatEvents: repeat.events,
      outcomeAfterRepeat: rowAfterRepeat?.turnOutcome,
      noDetailPromptId: noDetailPrompt,
      noDetailEvents: noDetail.events,
      missingResult: missing.result,
      missingEvents: missing.events,
      enqueuedCount: enqueued.length,
    }
  }

  // --- 2. renames publish `session`, other updates do not --------------------
  {
    const s = await newSession(projectId, { status: 'completed', title: 'Old' })
    const patch = (body: unknown) =>
      app.request(`/api/sessions/${s}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      })
    const rename = await eventsDuring(
      s,
      async () => (await patch({ title: '  Новое имя  ' })).status,
    )
    const budget = await eventsDuring(s, async () => (await patch({ maxBudgetUsd: 5 })).status)
    const budgetNull = await eventsDuring(
      s,
      async () => (await patch({ maxBudgetUsd: null })).status,
    )
    const invalid = await eventsDuring(s, async () => (await patch({ title: '   ' })).status)
    const sameTitle = await eventsDuring(
      s,
      async () => (await patch({ title: 'Новое имя' })).status,
    )
    const direct = await eventsDuring(s, () =>
      updateSession(s, { title: 'Direct', maxBudgetUsd: 7 }),
    )
    const missingId = randomUUID()
    const missing = await eventsDuring(
      missingId,
      async () =>
        (
          await app.request(`/api/sessions/${missingId}`, {
            method: 'PATCH',
            body: JSON.stringify({ title: 'Ghost' }),
            headers: { 'content-type': 'application/json' },
          })
        ).status,
    )
    facts.rename = {
      sessionId: s,
      rename: rename,
      budget: budget,
      budgetNull: budgetNull,
      invalid: invalid,
      sameTitle: sameTitle,
      directEvents: direct.events,
      storedTitle: (await sessionRow(s))?.title,
      missing,
    }
  }

  // --- 3. the stranded-turn reconciler publishes `turn` and `status: failed` -
  {
    const longAgo = new Date(Date.now() - HEARTBEAT_INTERVAL_MS * 10)
    const stranded = await newSession(projectId, { heartbeatAt: longAgo, updatedAt: longAgo })
    const strandedPrompt = await newPrompt(stranded, 2, { turnStartedAt: longAgo })
    const healthy = await newSession(projectId, { heartbeatAt: new Date() })
    await newPrompt(healthy, 0, { turnStartedAt: new Date() })

    const start = received.length
    const recovered = await reconcileStrandedTurns()
    await settle()
    const all = received.slice(start)
    const row = await sessionRow(stranded)
    const prompt = await promptRow(strandedPrompt)

    const startAgain = received.length
    const recoveredAgain = await reconcileStrandedTurns()
    await settle()

    facts.reconcile = {
      sessionId: stranded,
      promptId: strandedPrompt,
      recovered,
      strandedEvents: all.filter((r) => r.sessionId === stranded).map((r) => r.event),
      healthyEvents: all.filter((r) => r.sessionId === healthy).map((r) => r.event),
      storedStatus: row?.status,
      storedLastError: row?.lastError,
      promptOutcome: prompt?.turnOutcome,
      promptDetail: prompt?.turnDetail,
      recoveredAgain,
      eventsOnRerun: received.slice(startAgain).length,
    }
  }

  console.log(`__FACTS__${JSON.stringify(facts)}`)
}

main()
  .then(async () => {
    unsubscribe()
    await closeDb()
    fakeRedis.stop()
    process.exit(0)
  })
  .catch(async (error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    console.log(`__ERROR__${detail}`)
    await closeDb().catch(() => {})
    process.exit(1)
  })
