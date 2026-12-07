// features/telegram/bindings.ts against the throwaway Postgres its parent
// (telegram-bindings-db.test.ts) started: migration 0017's tables, indexes and
// foreign keys, bindTopic's starting cursor and conflicts, tombstones,
// the allowlist cascade, advanceCursor, endedTurnsSince's turn windows,
// migration 0018's status message columns with their three functions, and
// migration 0020's Auto default (the new defaults, and no existing row changed).
// Prints what happened as JSON; every assertion lives in the parent. Same
// child/parent split as notifications-db-child.ts, for the same reason:
// `@/env` parses DATABASE_URL once, at first import.
//
// Fixture messages go straight into `messages` with explicit seqs and
// timestamps: endedTurnsSince decides turn membership by time, so the
// interleavings below have to be exact rather than whatever a real turn's
// timing happened to produce.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mock } from 'bun:test'
import postgres from 'postgres'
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

  // --- 8. the status message (migration 0018) --------------------------------
  {
    const columns = (await db.execute(sql`
      select column_name, data_type, is_nullable, column_default
        from information_schema.columns
       where table_name = 'telegram_topics'
         and column_name in ('status_message_id', 'status_prompt_seq')
       order by column_name`)) as unknown as {
      column_name: string
      data_type: string
      is_nullable: string
      column_default: string | null
    }[]

    const s = await newSession(projectId)
    const fresh = await bindings.bindTopic(CHAT_A, 800, s, 'code')
    const freshRow = await topicRow(fresh.id)
    const other = await bindings.bindTopic(CHAT_B, 800, s, 'code')

    // Above 2^31: the column is a bigint, read back as a number.
    const BIG = 2 ** 40 + 7
    await bindings.setStatusMessage(fresh.id, BIG, 12)
    const afterSet = await topicRow(fresh.id)
    const viaFind = await bindings.findTopicById(fresh.id)
    const viaList = (await bindings.listBindings()).find((t) => t.id === fresh.id)
    const viaSession = (await bindings.bindingsForSession(s)).find((t) => t.id === fresh.id)
    const otherAfterSet = await topicRow(other.id)

    // Last write wins (a re-post).
    await bindings.setStatusMessage(fresh.id, 501, 13)
    const afterReset = await topicRow(fresh.id)

    // A stale clear (an older message id) must not erase the newer one.
    await bindings.clearStatusMessage(fresh.id, BIG)
    const afterStaleClear = await topicRow(fresh.id)
    await bindings.clearStatusMessage(fresh.id, 501)
    const afterMatchingClear = await topicRow(fresh.id)
    await bindings.setStatusMessage(fresh.id, 502, 14)
    await bindings.clearStatusMessage(fresh.id)
    const afterUnconditionalClear = await topicRow(fresh.id)
    // Clearing what is already clear, or an unknown topic, is a no-op, not an error.
    const clearAgain = await attempt(() => bindings.clearStatusMessage(fresh.id, 502))
    const clearUnknown = await attempt(() => bindings.clearStatusMessage(randomUUID()))
    const setUnknown = await attempt(() => bindings.setStatusMessage(randomUUID(), 1, 1))

    // dropBinding with a status stored still drops the row, and only it.
    await bindings.setStatusMessage(other.id, 900, 3)
    await bindings.dropBinding(other.id)
    const droppedGone = (await topicRow(other.id)) === null
    const freshStill = (await topicRow(fresh.id)) !== null

    // A tombstone keeps whatever status it had; it is listed as a tombstone.
    const doomed = await newSession(projectId)
    const doomedTopic = await bindings.bindTopic(CHAT_B, 801, doomed, 'code')
    await bindings.setStatusMessage(doomedTopic.id, 4242, 2)
    const del = await attempt(() => db.delete(sessions).where(eq(sessions.id, doomed)))
    const tomb = await topicRow(doomedTopic.id)
    const tombListed = (await bindings.listTombstones()).some((t) => t.id === doomedTopic.id)
    const tombLive = (await bindings.listBindings()).some((t) => t.id === doomedTopic.id)

    // openTurnPromptSeq: the oldest prompt that is waiting, or claimed and unfinished, within a day.
    const q = await newSession(projectId)
    const none = await bindings.openTurnPromptSeq(q)
    const now = Date.now()
    const ago = (ms: number) => new Date(now - ms)
    await addMessages(q, [
      // Ended: not open.
      { seq: 0, type: 'prompt', createdAt: ago(60_000), turnStartedAt: ago(60_000), turnEndedAt: ago(50_000), turnOutcome: 'completed' },
      // Too old to be a live turn, though it never ended.
      { seq: 1, type: 'prompt', createdAt: ago(2 * 86_400_000), turnStartedAt: ago(2 * 86_400_000) },
      // Neither waiting nor claimed (pending false, never started): not open.
      { seq: 2, type: 'prompt', createdAt: ago(40_000), pending: false },
      // An assistant message: not a prompt.
      { seq: 3, type: 'assistant', createdAt: ago(39_000) },
    ])
    const onlyClosed = await bindings.openTurnPromptSeq(q)
    await addMessages(q, [
      { seq: 5, type: 'prompt', createdAt: ago(20_000), pending: true },
    ])
    const pendingOnly = await bindings.openTurnPromptSeq(q)
    await addMessages(q, [
      { seq: 4, type: 'prompt', createdAt: ago(30_000), pending: false, turnStartedAt: ago(30_000) },
    ])
    const claimedAndPending = await bindings.openTurnPromptSeq(q)
    const otherSession = await bindings.openTurnPromptSeq(await newSession(projectId))

    // firstPromptAfter: the first prompt past a seq, whatever its age or state.
    // Session r: an ended turn three days old (0..2), a turn two days old that
    // never ended (3..5, past openTurnPromptSeq's horizon), a waiting prompt (7).
    const r = await newSession(projectId)
    await addMessages(r, [
      { seq: 0, type: 'prompt', createdAt: ago(3 * 86_400_000), turnStartedAt: ago(3 * 86_400_000), turnEndedAt: ago(3 * 86_400_000 - 5_000), turnOutcome: 'completed' },
      { seq: 1, type: 'assistant', createdAt: ago(3 * 86_400_000 - 1_000) },
      { seq: 2, type: 'result', createdAt: ago(3 * 86_400_000 - 2_000) },
      { seq: 3, type: 'prompt', createdAt: ago(2 * 86_400_000), turnStartedAt: ago(2 * 86_400_000) },
      { seq: 4, type: 'assistant', createdAt: ago(2 * 86_400_000 - 1_000) },
      { seq: 5, type: 'user', createdAt: ago(2 * 86_400_000 - 2_000) },
      { seq: 7, type: 'prompt', createdAt: ago(1_000), pending: true },
    ])
    // Another session whose prompts are past every seq of r's.
    const other2 = await newSession(projectId)
    await addMessages(other2, [{ seq: 10, type: 'prompt', createdAt: ago(1_000), pending: true }])
    const empty = await newSession(projectId)
    const firstAfter = {
      fromStart: await bindings.firstPromptAfter(r, -1),
      // Cursor 0: 1 and 2 are that turn's own messages; the answer is 3, two days old.
      afterEndedTurn: await bindings.firstPromptAfter(r, 0),
      afterItsResult: await bindings.firstPromptAfter(r, 2),
      strictlyAfter: await bindings.firstPromptAfter(r, 3),
      afterLast: await bindings.firstPromptAfter(r, 7),
      openTurnMissesIt: await bindings.openTurnPromptSeq(r),
      otherSessionOwn: await bindings.firstPromptAfter(other2, -1),
      emptySession: await bindings.firstPromptAfter(empty, -1),
      unknownSession: await bindings.firstPromptAfter(randomUUID(), -1),
    }

    // A status stored without a prompt seq (neither lookup could name one).
    await bindings.setStatusMessage(fresh.id, 600, null)
    const nullSeq = await topicRow(fresh.id)
    await bindings.clearStatusMessage(fresh.id, 600)

    facts.statusMessage = {
      columns: columns.map((c) => ({
        name: c.column_name,
        type: c.data_type,
        nullable: c.is_nullable,
        default: c.column_default,
      })),
      fresh: { id: freshRow?.statusMessageId, seq: freshRow?.statusPromptSeq },
      bindTopicReturned: { id: fresh.statusMessageId, seq: fresh.statusPromptSeq },
      big: BIG,
      afterSet: { id: afterSet?.statusMessageId, seq: afterSet?.statusPromptSeq },
      viaFind: { id: viaFind?.statusMessageId, seq: viaFind?.statusPromptSeq },
      viaList: { id: viaList?.statusMessageId, seq: viaList?.statusPromptSeq },
      viaSession: { id: viaSession?.statusMessageId, seq: viaSession?.statusPromptSeq },
      otherAfterSet: { id: otherAfterSet?.statusMessageId, seq: otherAfterSet?.statusPromptSeq },
      afterReset: { id: afterReset?.statusMessageId, seq: afterReset?.statusPromptSeq },
      afterStaleClear: { id: afterStaleClear?.statusMessageId, seq: afterStaleClear?.statusPromptSeq },
      afterMatchingClear: { id: afterMatchingClear?.statusMessageId, seq: afterMatchingClear?.statusPromptSeq },
      afterUnconditionalClear: {
        id: afterUnconditionalClear?.statusMessageId,
        seq: afterUnconditionalClear?.statusPromptSeq,
      },
      cursorUntouched: afterUnconditionalClear?.lastRelayedSeq === fresh.lastRelayedSeq,
      noOps: { clearAgain: clearAgain.ok, clearUnknown: clearUnknown.ok, setUnknown: setUnknown.ok },
      droppedGone,
      freshStill,
      tombstone: {
        deleteOk: del.ok,
        sessionId: tomb?.sessionId,
        id: tomb?.statusMessageId,
        seq: tomb?.statusPromptSeq,
        listed: tombListed,
        live: tombLive,
      },
      openTurn: { none, onlyClosed, pendingOnly, claimedAndPending, otherSession },
      firstAfter,
      nullSeq: { id: nullSeq?.statusMessageId, seq: nullSeq?.statusPromptSeq },
    }
  }

  // --- 9. Auto as the default mode, through the bindings functions ---------------
  {
    const columnDefaults = (await db.execute(sql`
      select table_name, column_name, column_default from information_schema.columns
       where (table_name = 'telegram_users' and column_name = 'default_mode')
          or (table_name = 'telegram_topics' and column_name = 'mode')
       order by table_name`)) as unknown as {
      table_name: string
      column_name: string
      column_default: string | null
    }[]

    // A user added with nothing but an id: the mode is whatever the column says.
    const AUTO_USER = 7_000_000_010
    const added = await bindings.addUser({ telegramUserId: AUTO_USER })
    const viaGet = await bindings.getUser(AUTO_USER)

    // Every legal value is stored and read back, for the user and for a topic.
    const userModes: string[] = []
    for (const mode of ['code', 'qa', 'auto'] as const) {
      const updated = await bindings.updateUser(AUTO_USER, { defaultMode: mode })
      userModes.push(`${mode}->${updated?.defaultMode}`)
    }
    const s1 = await newSession(projectId)
    const boundAuto = await bindings.bindTopic(AUTO_USER, 900, s1, 'auto')
    const topicModes: string[] = [`bind:${boundAuto.mode}`]
    for (const mode of ['qa', 'code', 'auto'] as const) {
      await bindings.setTopicMode(boundAuto.id, mode)
      topicModes.push(`${mode}->${(await topicRow(boundAuto.id))?.mode}`)
    }

    // A topic inserted without a mode takes the column default.
    const s2 = await newSession(projectId)
    const [raw] = await db
      .insert(telegramTopics)
      .values({ chatId: AUTO_USER, messageThreadId: 901, sessionId: s2, lastRelayedSeq: -1 })
      .returning()

    facts.autoMode = {
      columnDefaults: columnDefaults.map((c) => ({
        table: c.table_name,
        column: c.column_name,
        default: c.column_default,
      })),
      addedMode: added.defaultMode,
      viaGetMode: viaGet?.defaultMode,
      userModes,
      topicModes,
      rawInsertMode: raw?.mode,
    }
  }

  // --- 10. migration 0020 over a database that already has rows -------------------
  // Built the way an upgrade is: a fresh database, every migration before 0020,
  // rows written under the old defaults, then 0020's own file. Only the two
  // defaults may move; what anyone has (chosen or merely defaulted) stays.
  {
    const migrations = join(import.meta.dir, '../src/db/migrations')
    const journal = JSON.parse(readFileSync(join(migrations, 'meta/_journal.json'), 'utf8')) as {
      entries: { tag: string }[]
    }
    const at = journal.entries.findIndex((entry) => entry.tag.startsWith('0020_'))
    if (at === -1) throw new Error('no migration 0020 in the journal')
    const before = journal.entries.slice(0, at).map((entry) => entry.tag)
    const the0020 = journal.entries[at]?.tag as string

    const databaseUrl = new URL(process.env.DATABASE_URL as string)
    databaseUrl.pathname = '/postgres'
    const admin = postgres(databaseUrl.toString(), { max: 1, onnotice: () => {} })
    const STAGE = 'telegram_stage_before_0020'
    await admin.unsafe(`drop database if exists ${STAGE}`)
    await admin.unsafe(`create database ${STAGE}`)
    databaseUrl.pathname = `/${STAGE}`
    const stage = postgres(databaseUrl.toString(), { max: 1, onnotice: () => {} })
    try {
      // The files as written, run whole: the simple protocol takes a script, and
      // the statement-breakpoint markers are comments to it.
      for (const tag of before) await stage.unsafe(readFileSync(join(migrations, `${tag}.sql`), 'utf8'))

      const defaults = async () => {
        const rows = await stage<{ t: string; d: string }[]>`
          select table_name as t, column_default as d from information_schema.columns
           where (table_name = 'telegram_users' and column_name = 'default_mode')
              or (table_name = 'telegram_topics' and column_name = 'mode')
           order by table_name`
        return Object.fromEntries(rows.map((r) => [r.t, r.d]))
      }
      const users = async () =>
        (await stage<{ id: string; mode: string }[]>`
          select telegram_user_id::text as id, default_mode as mode
            from telegram_users order by telegram_user_id`).map((r) => `${r.id}=${r.mode}`)
      // Tombstone-shaped topics (no session): enough for the mode, and no fixtures to build.
      const topics = async () =>
        (await stage<{ chat: string; thread: string; mode: string }[]>`
          select chat_id::text as chat, message_thread_id::text as thread, mode
            from telegram_topics order by chat_id, message_thread_id`).map(
          (r) => `${r.chat}/${r.thread}=${r.mode}`,
        )

      const defaultsBefore = await defaults()
      // 10 never chose (so has the old default), 11 chose Q&A, 12 chose Code.
      await stage`insert into telegram_users (telegram_user_id) values (10)`
      await stage`insert into telegram_users (telegram_user_id, default_mode) values (11, 'qa'), (12, 'code')`
      await stage`insert into telegram_topics (chat_id, message_thread_id, last_relayed_seq) values (10, 1, -1)`
      await stage`insert into telegram_topics (chat_id, message_thread_id, last_relayed_seq, mode) values (10, 2, -1, 'qa'), (11, 1, -1, 'code')`
      const usersBefore = await users()
      const topicsBefore = await topics()

      const sqlOf0020 = readFileSync(join(migrations, `${the0020}.sql`), 'utf8')
      await stage.unsafe(sqlOf0020)

      const defaultsAfter = await defaults()
      const usersAfter = await users()
      const topicsAfter = await topics()

      // Rows made now.
      await stage`insert into telegram_users (telegram_user_id) values (13)`
      await stage`insert into telegram_topics (chat_id, message_thread_id, last_relayed_seq) values (13, 1, -1)`
      const usersNew = (await users()).filter((row) => row.startsWith('13='))
      const topicsNew = (await topics()).filter((row) => row.startsWith('13/'))

      facts.migration0020 = {
        appliedAfter: before.length,
        sqlStatements: sqlOf0020.split('--> statement-breakpoint').length,
        sqlWritesRows: /\b(update|delete|insert|truncate)\b/i.test(sqlOf0020),
        defaultsBefore,
        defaultsAfter,
        usersBefore,
        usersAfter,
        topicsBefore,
        topicsAfter,
        usersNew,
        topicsNew,
      }
    } finally {
      await stage.end({ timeout: 5 })
      await admin.unsafe(`drop database if exists ${STAGE}`)
      await admin.end({ timeout: 5 })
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
