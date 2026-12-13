// Which turn every message belongs to, and what the API and the stream say
// about each turn — gathered against a real Postgres, through a real
// `runTurn`. The web transcript's work blocks are built from exactly these
// facts: `turnId` on each message, `turns` on each page, `turns` events live.
//
// Faked, as in turn-outcome-truth-db-child.ts and for the same reasons: the
// SDK's `query` (nothing may reach Anthropic), `runner-options` (it shells out
// to git), BullMQ and Redis (not running). Publishing is captured rather than
// dropped, because what the stream announces is half of what is under test.
//
// The child gathers facts; every assertion lives in turn-records-db.test.ts.

import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { mock } from 'bun:test'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { assertDisposableTestDb } from './disposable-db-guard'

await assertDisposableTestDb()

/** What the next `query()` does: yields these, running each function in
 * between (a message the operator sends mid-turn), or throws. */
let script: (SDKMessage | (() => Promise<void>) | Error)[] = []

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: () =>
    (async function* () {
      for (const step of script) {
        if (step instanceof Error) throw step
        if (typeof step === 'function') await step()
        else yield step
      }
    })(),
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

type Published = { kind: string; sessionId: string; [key: string]: unknown }
const published: Published[] = []

const realEvents = await import(`${B}/lib/events.ts`)
mock.module(`${B}/lib/events.ts`, () => ({
  ...realEvents,
  publishSessionEvent: async (event: Published) => {
    published.push(JSON.parse(JSON.stringify(event)) as Published)
  },
  subscribeControl: () => () => {},
}))

mock.module(`${B}/features/sessions/runner-options.ts`, () => ({
  optionsFor: async () => ({ cwd: tmpdir() }),
}))

const { asc, eq } = await import('drizzle-orm')
const { closeDb, db } = await import('@/db/client')
const { messages, projects, sessions } = await import('@/db/schema')
const { listMessagePage, MAX_PAGE_ROWS, recentTurns, sendMessage, turnDto } = await import(
  '@/features/sessions/service'
)
const { runTurn } = await import('@/queue/session-run.worker')

const facts: Record<string, unknown> = {}
const PROJECT_ID = randomUUID()

const sdk = (m: Record<string, unknown>) =>
  ({ uuid: randomUUID(), session_id: 'sdk-1', parent_tool_use_id: null, ...m }) as unknown as SDKMessage

const toolCall = (id: string) =>
  sdk({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: '/tmp/a.ts' } }],
    },
  })
const toolAnswer = (id: string) =>
  sdk({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x' }] },
    tool_use_result: { type: 'text', file: { numLines: 1 } },
  })
const reply = (text: string) =>
  sdk({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })
const done = () =>
  sdk({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'done',
    num_turns: 1,
    duration_ms: 1,
    duration_api_ms: 1,
    total_cost_usd: 0,
    usage: {},
    modelUsage: {},
    permission_denials: [],
  })

async function newSession(): Promise<string> {
  const [row] = await db
    .insert(sessions)
    .values({
      projectId: PROJECT_ID,
      status: 'idle',
      orchestrator: 'orchestrator',
      worktreePath: `/tmp/agentoo-turn-records-wt-${randomUUID()}`,
    })
    .returning()
  if (!row) throw new Error('no session row')
  return row.id
}

const rowsOf = (sessionId: string) =>
  db
    .select()
    .from(messages)
    .where(eq(messages.sessionId, sessionId))
    .orderBy(asc(messages.seq))

const eventsFor = (sessionId: string, kind: string) =>
  published.filter((e) => e.sessionId === sessionId && e.kind === kind)

async function main() {
  await db
    .insert(projects)
    .values({ id: PROJECT_ID, name: 'demo', slug: 'demo', source: 'empty', status: 'ready' })

  // --- one ordinary turn ---------------------------------------------------------
  {
    const sessionId = await newSession()
    const prompt = await sendMessage(sessionId, 'read it')
    script = [toolCall('t1'), toolAnswer('t1'), reply('All read.'), done()]
    await runTurn({ sessionId })

    const rows = await rowsOf(sessionId)
    facts.stamped = rows.map((r) => ({ type: r.type, seq: r.seq, turnId: r.turnId }))
    facts.promptId = prompt.id
    facts.publishedTurnIds = eventsFor(sessionId, 'message').map((e) => {
      const message = e.message as { type: string; turnId?: unknown }
      // `in`, not `??`: a null turnId is a real value here, an absent key is not.
      return { type: message.type, turnId: 'turnId' in message ? message.turnId : 'missing' }
    })
    facts.turnsEvents = eventsFor(sessionId, 'turns').map((e) =>
      (e.turns as Record<string, unknown>[]).map((t) => ({
        id: t.id,
        started: typeof t.startedAt === 'string',
        ended: typeof t.endedAt === 'string',
        outcome: t.outcome,
      })),
    )

    // The whole transcript in one page: the prompt is in it, so its turn is.
    const full = await listMessagePage(sessionId, { limit: 100 })
    facts.fullPageTurns = full.turns
    // Asked for the last two messages only: they are the turn's tail, so the
    // page grows down to the turn's prompt instead of cutting it.
    const tail = await listMessagePage(sessionId, { limit: 2 })
    facts.tailPage = {
      seqs: tail.messages.map((m) => m.seq),
      hasOlder: tail.hasOlder,
      turns: tail.turns,
    }
    facts.afterModeTurns = (await listMessagePage(sessionId, { after: 1 })).turns?.map((t) => t.id)
    facts.turnDtoOfPrompt = await turnDto(prompt.id)
    const nonPrompt = rows.find((r) => r.type === 'assistant')
    facts.turnDtoOfNonPrompt = nonPrompt ? await turnDto(nonPrompt.id) : 'no assistant row'
  }

  // --- a message sent while a turn runs ------------------------------------------
  {
    const sessionId = await newSession()
    const first = await sendMessage(sessionId, 'first')
    let second = ''
    script = [
      toolCall('a1'),
      // The operator sends another message mid-turn: a prompt row whose seq
      // sits in the middle of this turn's events.
      async () => {
        second = (await sendMessage(sessionId, 'and also this')).id
      },
      toolAnswer('a1'),
      reply('First done.'),
      done(),
    ]
    await runTurn({ sessionId })
    // The queued one runs next, as its own turn.
    script = [toolCall('b1'), toolAnswer('b1'), reply('Second done.'), done()]
    await runTurn({ sessionId })

    const rows = await rowsOf(sessionId)
    facts.midTurn = {
      first: first.id,
      second,
      rows: rows.map((r) => ({ type: r.type, seq: r.seq, turnId: r.turnId, id: r.id })),
      outcomes: rows
        .filter((r) => r.type === 'prompt')
        .map((r) => ({ id: r.id, outcome: r.turnOutcome })),
    }
    facts.recent = (await recentTurns(sessionId)).map((t) => ({
      id: t.id,
      outcome: t.outcome,
      promptSeq: t.promptSeq,
    }))
    facts.recentLimited = (await recentTurns(sessionId, 1)).map((t) => t.id)
    // A page starting exactly on the second prompt still holds the first
    // turn's tail, which was written after it — so it grows to the first.
    const secondSeq = rows.find((r) => r.id === second)?.seq ?? -1
    const fromSecond = await listMessagePage(sessionId, { limit: rows.length - secondSeq })
    facts.midTurnPage = {
      secondSeq,
      seqs: fromSecond.messages.map((m) => m.seq),
      hasOlder: fromSecond.hasOlder,
      turns: fromSecond.turns?.map((t) => t.id),
    }
  }

  // --- a turn that fails ---------------------------------------------------------
  {
    const sessionId = await newSession()
    const prompt = await sendMessage(sessionId, 'break')
    script = [toolCall('f1'), new Error('the CLI fell over')]
    await runTurn({ sessionId })
    const rows = await rowsOf(sessionId)
    facts.failed = {
      promptId: prompt.id,
      rows: rows.map((r) => ({ type: r.type, turnId: r.turnId })),
      lastTurns: eventsFor(sessionId, 'turns')
        .at(-1)
        ?.turns as Record<string, unknown>[] | undefined,
    }
  }

  // --- a turn too long for one page --------------------------------------------------
  //
  // Written straight into the table: a real `runTurn` thousands of steps long
  // would only make this slower. What is under test is the page query.
  {
    const sessionId = await newSession()
    // Leaves more than a base page (100) for the second request, so that one
    // has to grow to reach the prompt.
    const steps = MAX_PAGE_ROWS + 300
    const shortId = randomUUID()
    const longId = randomUUID()
    const rows: (typeof messages.$inferInsert)[] = [
      { id: shortId, sessionId, seq: 0, type: 'prompt', payload: { text: 'short' } },
      { sessionId, seq: 1, type: 'assistant', turnId: shortId, payload: {} },
      { id: longId, sessionId, seq: 2, type: 'prompt', payload: { text: 'long' } },
    ]
    for (let i = 0; i < steps; i++) {
      rows.push({ sessionId, seq: 3 + i, type: 'assistant', turnId: longId, payload: { i } })
    }
    await db.insert(messages).values(rows)

    const pages: { seqs: number[]; hasOlder: boolean; turns: string[] }[] = []
    let page = await listMessagePage(sessionId, { limit: 100 })
    for (;;) {
      pages.push({
        seqs: page.messages.map((m) => m.seq),
        hasOlder: page.hasOlder,
        turns: page.turns?.map((t) => t.id) ?? [],
      })
      if (!page.hasOlder || pages.length > 5) break
      page = await listMessagePage(sessionId, { before: page.messages[0]?.seq, limit: 100 })
    }
    facts.longTurn = { max: MAX_PAGE_ROWS, lastSeq: 2 + steps, shortId, longId, pages }
  }

  // --- rows from before turnId existed ------------------------------------------------
  {
    const sessionId = await newSession()
    await db.insert(messages).values([
      { sessionId, seq: 0, type: 'prompt', payload: { text: 'one' } },
      { sessionId, seq: 1, type: 'assistant', payload: {} },
      { sessionId, seq: 2, type: 'assistant', payload: {} },
      { sessionId, seq: 3, type: 'prompt', payload: { text: 'two' } },
      ...[4, 5, 6, 7].map((seq) => ({ sessionId, seq, type: 'assistant', payload: {} })),
    ])
    const page = await listMessagePage(sessionId, { limit: 2 })
    facts.legacyPage = { seqs: page.messages.map((m) => m.seq), hasOlder: page.hasOlder }
  }

  // --- a prompt nobody has claimed yet ---------------------------------------------
  {
    const sessionId = await newSession()
    await sendMessage(sessionId, 'waiting')
    facts.unclaimedRecent = await recentTurns(sessionId)
    facts.unclaimedPageTurns = (await listMessagePage(sessionId, { limit: 10 })).turns?.map(
      (t) => ({ started: t.startedAt !== null, ended: t.endedAt !== null }),
    )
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
