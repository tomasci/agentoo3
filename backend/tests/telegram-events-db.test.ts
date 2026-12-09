// The producers of the `turn`, `session` and reconciler `status` events,
// against a real Postgres and observed through subscribeAllSessions over a
// real ioredis connection to fake-redis.ts. See telegram-events-db-child.ts
// for the fixtures, and notifications-db.test.ts for the child/parent split.

import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { join } from 'node:path'
import { type Cluster, postgresBinDir, startTempCluster } from './pg-cluster'

const BACKEND = new URL('..', import.meta.url).pathname

type Facts = Record<string, any>

let cluster: Cluster | undefined
let facts: Facts = {}
let setupError = ''

const hasPostgres = Boolean(postgresBinDir())

if (hasPostgres) {
  try {
    cluster = await startTempCluster(join(BACKEND, 'src/db/migrations'))
    const child = Bun.spawn(['bun', join(BACKEND, 'tests/telegram-events-db-child.ts')], {
      cwd: BACKEND,
      env: {
        ...process.env,
        DATABASE_URL: cluster.connectionString,
        // Overwritten by the child with its own in-process fake Redis before
        // anything parses `@/env`; dead here so nothing could reach a real one.
        REDIS_URL: 'redis://127.0.0.1:1',
        PROJECTS_DIR: `/tmp/agentoo-telegram-events-db-projects-${process.pid}`,
        ATTACHMENTS_DIR: `/tmp/agentoo-telegram-events-db-attachments-${process.pid}`,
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
})

const dbTest = hasPostgres ? test : test.skip

const fact = <T = Record<string, any>>(key: string): T => {
  const value = facts[key]
  if (value === undefined)
    throw new Error(`child produced no "${key}" facts (setupError: ${setupError})`)
  return value as T
}

test('the scenarios ran at all', () => {
  if (!hasPostgres) {
    console.warn(
      'No Postgres server binaries on this box; the telegram event producer scenarios did not run.',
    )
    return
  }
  expect(setupError).toBe('')
  expect(Object.keys(facts).sort()).toEqual(['endTurn', 'reconcile', 'rename'])
})

// --- endTurn ------------------------------------------------------------------

dbTest(
  'endTurn publishes one `turn` event carrying the prompt’s seq and the stored (sanitised) detail',
  () => {
    const f = fact('endTurn')
    expect(f.firstResult).toBe(true)
    expect(f.storedOutcome).toBe('stopped_api_error')
    expect(f.storedDetail).not.toContain('\u0000')
    expect(f.firstEvents).toEqual([
      {
        kind: 'turn',
        sessionId: f.sessionId,
        promptMessageId: f.promptId,
        promptSeq: 3,
        outcome: 'stopped_api_error',
        detail: f.storedDetail,
      },
      // The same ending for the web transcript, with the timestamps the
      // `turn` event does not carry.
      {
        kind: 'turns',
        sessionId: f.sessionId,
        turns: [
          expect.objectContaining({
            id: f.promptId,
            promptSeq: 3,
            endedAt: expect.any(String),
            outcome: 'stopped_api_error',
            detail: f.storedDetail,
          }),
        ],
      },
    ])
  },
)

dbTest(
  'a repeat endTurn on an already-ended prompt returns false, publishes nothing, and keeps the first verdict',
  () => {
    const f = fact('endTurn')
    expect(f.repeatResult).toBe(false)
    expect(f.repeatEvents).toEqual([])
    expect(f.outcomeAfterRepeat).toBe('stopped_api_error')
  },
)

dbTest('endTurn with no detail publishes detail: null', () => {
  const f = fact('endTurn')
  expect(f.noDetailEvents).toEqual([
    {
      kind: 'turn',
      sessionId: f.sessionId,
      promptMessageId: f.noDetailPromptId,
      promptSeq: 5,
      outcome: 'completed',
      detail: null,
    },
    {
      kind: 'turns',
      sessionId: f.sessionId,
      turns: [
        expect.objectContaining({
          id: f.noDetailPromptId,
          promptSeq: 5,
          endedAt: expect.any(String),
          outcome: 'completed',
          detail: null,
        }),
      ],
    },
  ])
})

dbTest('endTurn on an unknown prompt returns false and publishes nothing', () => {
  const f = fact('endTurn')
  expect(f.missingResult).toBe(false)
  expect(f.missingEvents).toEqual([])
  // Two real endings (the first and the no-detail one), two queue jobs.
  expect(f.enqueuedCount).toBe(2)
})

// --- updateSession --------------------------------------------------------------

dbTest('a rename publishes `session` with the trimmed title', () => {
  const f = fact('rename')
  expect(f.rename.result).toBe(200)
  expect(f.rename.events).toEqual([{ kind: 'session', sessionId: f.sessionId, title: 'Новое имя' }])
})

dbTest('an update without `title` publishes nothing', () => {
  const f = fact('rename')
  expect(f.budget).toEqual({ result: 200, events: [] })
  expect(f.budgetNull).toEqual({ result: 200, events: [] })
})

dbTest('a rejected rename (blank title) publishes nothing', () => {
  const f = fact('rename')
  expect(f.invalid).toEqual({ result: 400, events: [] })
})

dbTest('sending the current title again still announces it (title was in the input)', () => {
  const f = fact('rename')
  expect(f.sameTitle.result).toBe(200)
  expect(f.sameTitle.events).toEqual([
    { kind: 'session', sessionId: f.sessionId, title: 'Новое имя' },
  ])
})

dbTest('a title alongside other fields publishes exactly one `session` event', () => {
  const f = fact('rename')
  expect(f.directEvents).toEqual([{ kind: 'session', sessionId: f.sessionId, title: 'Direct' }])
  expect(f.storedTitle).toBe('Direct')
})

dbTest('renaming a session that does not exist is a 404 and publishes nothing', () => {
  expect(fact('rename').missing).toEqual({ result: 404, events: [] })
})

// --- reconcileStrandedTurns ---------------------------------------------------------

dbTest(
  'the reconciler publishes a `stranded` turn and `status: failed` with the stored lastError',
  () => {
    const f = fact('reconcile')
    expect(f.recovered).toBe(1)
    expect(f.storedStatus).toBe('failed')
    expect(f.promptOutcome).toBe('stranded')
    expect(typeof f.storedLastError).toBe('string')
    expect(f.storedLastError).toContain('Stranded')
    // Order-independent: events.ts promises no order between a `turn` and the
    // `status` of the same moment.
    expect(f.strandedEvents).toHaveLength(3)
    expect(f.strandedEvents).toContainEqual({
      kind: 'turns',
      sessionId: f.sessionId,
      turns: [
        expect.objectContaining({
          id: f.promptId,
          promptSeq: 2,
          endedAt: expect.any(String),
          outcome: 'stranded',
          detail: f.promptDetail,
        }),
      ],
    })
    expect(f.strandedEvents).toContainEqual({
      kind: 'turn',
      sessionId: f.sessionId,
      promptMessageId: f.promptId,
      promptSeq: 2,
      outcome: 'stranded',
      detail: f.promptDetail,
    })
    expect(f.strandedEvents).toContainEqual({
      kind: 'status',
      sessionId: f.sessionId,
      status: 'failed',
      lastError: f.storedLastError,
    })
  },
)

dbTest(
  'the reconciler leaves a session with a fresh heartbeat alone, and a rerun publishes nothing',
  () => {
    const f = fact('reconcile')
    expect(f.healthyEvents).toEqual([])
    expect(f.recoveredAgain).toBe(0)
    expect(f.eventsOnRerun).toBe(0)
  },
)
