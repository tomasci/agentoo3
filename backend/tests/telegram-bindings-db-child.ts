// features/telegram/bindings.ts against the throwaway Postgres its parent
// (telegram-bindings-db.test.ts) started: migration 0017's tables, indexes and
// foreign keys, bindTopic's starting cursor and conflicts, tombstones,
// the allowlist cascade, advanceCursor, and endedTurnsSince's turn windows.
// Prints what happened as JSON; every assertion lives in the parent. Same
// child/parent split as notifications-db-child.ts, for the same reason:
// `@/env` parses DATABASE_URL once, at first import.
//
// Fixture messages go straight into `messages` with explicit seqs and
// timestamps: endedTurnsSince decides turn membership by time, so the
// interleavings below have to be exact rather than whatever a real turn's
// timing happened to produce.

import { mock } from 'bun:test'
import { assertDisposableTestDb } from './disposable-db-guard'

// Before anything below can reach DATABASE_URL: refuse to run unless it is a
// throwaway cluster from pg-cluster.ts (see disposable-db-guard.ts).
await assertDisposableTestDb()

mock.module('bullmq', () => ({
  Queue: class {
    async add() {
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

const { randomUUID } = await import('node:crypto')
const { eq, sql } = await import('drizzle-orm')
const { closeDb, db } = await import('@/db/client')
const { messages, projects, sessions, telegramTopics, telegramUsers } = await import('@/db/schema')
const bindings = await import('@/features/telegram/bindings')

const facts: Record<string, unknown> = {}

type Outcome<T> =
  | { ok: true; value: T }
  | { ok: false; name: string; message: string; code?: string }

async function attempt<T>(fn: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    const e = error as { name?: string; message?: string; code?: string; cause?: { code?: string } }
    return {
      ok: false,
      name: e?.name ?? 'unknown',
      message: e?.message ?? String(error),
      code: e?.code ?? e?.cause?.code,
    }
  }
}

async function newProject(): Promise<string> {
  const [row] = await db
    .insert(projects)
    .values({
      name: 'tg',
      slug: `tg-${randomUUID().slice(0, 8)}`,
      source: 'empty',
      status: 'ready',
    })
    .returning()
  if (!row) throw new Error('no project row')
  return row.id
}

async function newSession(projectId: string): Promise<string> {
  const [row] = await db
    .insert(sessions)
    .values({ projectId, orchestrator: 'orchestrator', status: 'completed' })
    .returning()
  if (!row) throw new Error('no session row')
  return row.id
}

type Msg = Partial<typeof messages.$inferInsert> & { seq: number; type: string }

async function addMessages(sessionId: string, rows: Msg[]): Promise<Record<number, string>> {
  const ids: Record<number, string> = {}
  for (const row of rows) {
    const [inserted] = await db
      .insert(messages)
      .values({ sessionId, payload: {}, ...row })
      .returning({ id: messages.id })
    if (!inserted) throw new Error('no message row')
    ids[row.seq] = inserted.id
  }
  return ids
}

const topicRow = async (id: string) =>
  (await db.select().from(telegramTopics).where(eq(telegramTopics.id, id)).limit(1))[0] ?? null

async function main() {
  const projectId = await newProject()
  const CHAT_A = 7_000_000_001
  const CHAT_B = 7_000_000_002
  await bindings.addUser({ telegramUserId: CHAT_A })
  await bindings.addUser({ telegramUserId: CHAT_B })

  // --- 1. migration 0017 -----------------------------------------------------
  {
    const indexes = (await db.execute(sql`
      select indexname, indexdef from pg_indexes
       where tablename = 'telegram_topics' order by indexname`)) as unknown as {
      indexname: string
      indexdef: string
    }[]
    const fks = (await db.execute(sql`
      select conname, confdeltype::text as on_delete, confrelid::regclass::text as target
        from pg_constraint
       where conrelid = 'telegram_topics'::regclass and contype = 'f'
       order by conname`)) as unknown as { conname: string; on_delete: string; target: string }[]
    const tables = (await db.execute(sql`
      select tablename from pg_tables
       where schemaname = 'public' and tablename like 'telegram_%' order by 1`)) as unknown as {
      tablename: string
    }[]
    facts.migration = {
      tables: tables.map((t) => t.tablename),
      uniqueIndexes: indexes
        .filter((i) => i.indexdef.startsWith('CREATE UNIQUE INDEX'))
        .map((i) => i.indexname),
      foreignKeys: fks.map((f) => ({ target: f.target, onDelete: f.on_delete })),
    }
  }

  // --- 2. bindTopic's starting cursor ----------------------------------------
  {
    const withMessages = await newSession(projectId)
    // Not contiguous on purpose: max(seq), not a count.
    await addMessages(withMessages, [
      { seq: 0, type: 'prompt' },
      { seq: 1, type: 'assistant' },
      { seq: 7, type: 'result' },
    ])
    const empty = await newSession(projectId)
    const bound = await bindings.bindTopic(CHAT_A, 100, withMessages, 'code')
    const boundEmpty = await bindings.bindTopic(CHAT_A, 101, empty, 'qa')
    facts.cursorStart = {
      withMessages: bound.lastRelayedSeq,
      empty: boundEmpty.lastRelayedSeq,
      emptyMode: boundEmpty.mode,
    }
  }

  // --- 3. idempotence and conflicts ------------------------------------------
  {
    const s1 = await newSession(projectId)
    const s2 = await newSession(projectId)
    const first = await bindings.bindTopic(CHAT_A, 200, s1, 'code')
    const again = await attempt(() => bindings.bindTopic(CHAT_A, 200, s1, 'code'))
    const threadTaken = await attempt(() => bindings.bindTopic(CHAT_A, 200, s2, 'code'))
    const sessionTaken = await attempt(() => bindings.bindTopic(CHAT_A, 201, s1, 'code'))
    const otherChatSameSession = await attempt(() => bindings.bindTopic(CHAT_B, 200, s1, 'code'))
    const rowsForS1 = await db.select().from(telegramTopics).where(eq(telegramTopics.sessionId, s1))
    const thread201 = await bindings.findByThread(CHAT_A, 201)

    // The indexes themselves, bypassing bindTopic.
    const rawThreadDup = await attempt(() =>
      db.insert(telegramTopics).values({
        chatId: CHAT_A,
        messageThreadId: 200,
        sessionId: s2,
        lastRelayedSeq: -1,
      }),
    )
    const rawSessionDup = await attempt(() =>
      db.insert(telegramTopics).values({
        chatId: CHAT_A,
        messageThreadId: 299,
        sessionId: s1,
        lastRelayedSeq: -1,
      }),
    )

    facts.conflicts = {
      againOk: again.ok,
      againSameId: again.ok && again.value.id === first.id,
      threadTaken: threadTaken.ok ? 'ok' : threadTaken.name,
      threadTakenMessage: threadTaken.ok ? null : threadTaken.message,
      sessionTaken: sessionTaken.ok ? 'ok' : sessionTaken.name,
      otherChatSameSession: otherChatSameSession.ok ? 'ok' : otherChatSameSession.name,
      rowsForS1: rowsForS1.length,
      thread201Exists: thread201 !== null,
      rawThreadDup: rawThreadDup.ok ? 'ok' : rawThreadDup.code,
      rawSessionDup: rawSessionDup.ok ? 'ok' : rawSessionDup.code,
    }
  }

  // --- 4. deleting a session leaves a tombstone ------------------------------
  {
    const doomed1 = await newSession(projectId)
    const doomed2 = await newSession(projectId)
    const survivor = await newSession(projectId)
    const t1 = await bindings.bindTopic(CHAT_B, 300, doomed1, 'code')
    const t2 = await bindings.bindTopic(CHAT_B, 301, doomed2, 'code')
    const t3 = await bindings.bindTopic(CHAT_B, 302, survivor, 'code')
    // Two in one chat: tombstones (null session_id) must not collide on the
    // (chat_id, session_id) unique index.
    const del = await attempt(() => db.delete(sessions).where(eq(sessions.id, doomed1)))
    const del2 = await attempt(() => db.delete(sessions).where(eq(sessions.id, doomed2)))
    const tombstones = await bindings.listTombstones()
    const live = await bindings.listBindings()
    const bound = await bindings.boundSessionIds()
    const rebindTombstonedThread = await attempt(() =>
      bindings.bindTopic(CHAT_B, 300, survivor, 'code'),
    )
    const after1 = await topicRow(t1.id)
    facts.tombstone = {
      deleteOk: del.ok && del2.ok,
      deleteError: del.ok ? null : del.message,
      row1SessionId: after1?.sessionId,
      row1Cursor: after1?.lastRelayedSeq,
      tombstoneIds: tombstones.map((t) => t.id).sort(),
      expectedTombstoneIds: [t1.id, t2.id].sort(),
      liveHasTombstone: live.some((t) => t.id === t1.id || t.id === t2.id),
      liveHasSurvivor: live.some((t) => t.id === t3.id),
      boundHasDeleted: bound.has(doomed1) || bound.has(doomed2),
      boundHasSurvivor: bound.has(survivor),
      rebindTombstonedThread: rebindTombstonedThread.ok ? 'ok' : rebindTombstonedThread.name,
    }
  }

  // --- 5. removing a user cascades their topics ------------------------------
  {
    const CHAT_C = 7_000_000_003
    await bindings.addUser({ telegramUserId: CHAT_C, label: '  phone  ' })
    const s = await newSession(projectId)
    const s2 = await newSession(projectId)
    await bindings.bindTopic(CHAT_C, 1, s, 'code')
    await bindings.bindTopic(CHAT_C, 2, s2, 'code')
    // A topic of another user on the same session must survive.
    const other = await bindings.bindTopic(CHAT_A, 500, s, 'code')
    const before = await db.select().from(telegramTopics).where(eq(telegramTopics.chatId, CHAT_C))
    const removed = await bindings.removeUser(CHAT_C)
    const removedAgain = await bindings.removeUser(CHAT_C)
    const after = await db.select().from(telegramTopics).where(eq(telegramTopics.chatId, CHAT_C))
    const sessionStill = await db.select().from(sessions).where(eq(sessions.id, s))
    facts.cascade = {
      before: before.length,
      removed,
      removedAgain,
      after: after.length,
      otherSurvives: (await topicRow(other.id)) !== null,
      sessionSurvives: sessionStill.length === 1,
      userGone:
        (await db.select().from(telegramUsers).where(eq(telegramUsers.telegramUserId, CHAT_C)))
          .length === 0,
    }
  }

  // --- 6. advanceCursor is monotonic -----------------------------------------
  {
    const s = await newSession(projectId)
    await addMessages(s, [
      { seq: 0, type: 'prompt' },
      { seq: 1, type: 'assistant' },
      { seq: 2, type: 'result' },
      { seq: 3, type: 'prompt' },
      { seq: 4, type: 'assistant' },
    ])
    const topic = await bindings.bindTopic(CHAT_A, 600, s, 'code')
    const trail: number[] = [topic.lastRelayedSeq]
    for (const seq of [10, 3, 10, 9, -1, 11]) {
      await bindings.advanceCursor(topic.id, seq)
      trail.push((await topicRow(topic.id))?.lastRelayedSeq ?? Number.NaN)
    }
    facts.cursor = { trail }
  }

  // --- 7. endedTurnsSince ----------------------------------------------------
  {
    const s = await newSession(projectId)
    const T = Date.now() - 60 * 60_000
    const at = (seconds: number) => new Date(T + seconds * 1000)
    const assistant = (text: string) => ({
      message: { content: [{ type: 'text', text }] },
    })
    // Turn 1 (P1, seq 0) runs 0s..40s. P2 is typed at 5s, while turn 1 is
    // still running, so its seq (2) sits inside turn 1's span of seqs. Turn 2
    // (P2) is claimed at 50s. P3 (seq 9) ended without ever starting
    // (abandoned); P4 (seq 10) is still running.
    const ids = await addMessages(s, [
      {
        seq: 0,
        type: 'prompt',
        createdAt: at(0),
        turnStartedAt: at(0),
        turnEndedAt: at(40),
        turnOutcome: 'completed',
        payload: { text: 'q1' },
      },
      { seq: 1, type: 'assistant', createdAt: at(1), payload: assistant('turn one, thinking') },
      {
        seq: 2,
        type: 'prompt',
        createdAt: at(5),
        pending: false,
        turnStartedAt: at(50),
        turnEndedAt: at(90),
        turnOutcome: 'stopped_turn_limit',
        turnDetail: 'hit the limit',
        payload: { text: 'q2' },
      },
      // A subagent's own result inside turn 1, which must not be taken as
      // turn 1's answer.
      {
        seq: 3,
        type: 'result',
        createdAt: at(6),
        parentToolUseId: 'toolu_1',
        payload: { result: 'SUBAGENT RESULT' },
      },
      { seq: 4, type: 'assistant', createdAt: at(10), payload: assistant('turn one, final words') },
      { seq: 5, type: 'result', createdAt: at(39), payload: { result: 'ANSWER ONE' } },
      { seq: 6, type: 'assistant', createdAt: at(51), payload: assistant('turn two, first') },
      {
        seq: 7,
        type: 'assistant',
        createdAt: at(60),
        payload: {
          message: {
            content: [
              { type: 'text', text: 'turn two, part A' },
              { type: 'tool_use', id: 'x' },
              { type: 'text', text: 'part B' },
            ],
          },
        },
      },
      // Turn 2's result carries no text (an error result), so its answer
      // falls back to the last main-thread assistant message with text.
      {
        seq: 8,
        type: 'result',
        createdAt: at(89),
        payload: { subtype: 'error_max_turns', is_error: true },
      },
      {
        seq: 9,
        type: 'prompt',
        createdAt: at(95),
        turnEndedAt: at(96),
        turnOutcome: 'abandoned',
        payload: { text: 'q3' },
      },
      {
        seq: 10,
        type: 'prompt',
        createdAt: at(100),
        turnStartedAt: at(100),
        payload: { text: 'q4' },
      },
      {
        seq: 11,
        type: 'assistant',
        createdAt: at(101),
        payload: assistant('turn four, still going'),
      },
    ])
    const shape = (turns: Awaited<ReturnType<typeof bindings.endedTurnsSince>>) =>
      turns.map((t) => ({
        seq: t.promptSeq,
        id: t.promptMessageId,
        outcome: t.outcome,
        detail: t.detail,
        finalText: t.finalText,
      }))
    facts.ended = {
      ids,
      fromStart: shape(await bindings.endedTurnsSince(s, -1)),
      afterFirst: shape(await bindings.endedTurnsSince(s, 0)),
      afterSecond: shape(await bindings.endedTurnsSince(s, 2)),
      afterAll: shape(await bindings.endedTurnsSince(s, 11)),
      otherSession: shape(await bindings.endedTurnsSince(await newSession(projectId), -1)),
    }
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
