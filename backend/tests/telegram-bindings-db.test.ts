// features/telegram/bindings.ts against a real Postgres: migration 0017, the
// starting relay cursor, both unique indexes and the BindingConflictError
// bindTopic raises for them, tombstones left by a deleted session, the
// allowlist cascade, advanceCursor's monotonicity, and endedTurnsSince's
// per-turn answers when a second prompt lands mid-turn, and migration 0018's
// status message (setStatusMessage, clearStatusMessage, openTurnPromptSeq), and
// migration 0020's Auto default (new users and topics get it, existing rows keep
// the mode they have). See
// telegram-bindings-db-child.ts for every fixture behind each fact below, and
// notifications-db.test.ts for the child/parent split.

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
    const child = Bun.spawn(['bun', join(BACKEND, 'tests/telegram-bindings-db-child.ts')], {
      cwd: BACKEND,
      env: {
        ...process.env,
        DATABASE_URL: cluster.connectionString,
        // Deliberately dead, and never dialled: the child fakes ioredis and bullmq.
        REDIS_URL: 'redis://127.0.0.1:1',
        PROJECTS_DIR: `/tmp/agentoo-telegram-bindings-db-projects-${process.pid}`,
        ATTACHMENTS_DIR: `/tmp/agentoo-telegram-bindings-db-attachments-${process.pid}`,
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

/** Skipped, loudly, only when the box has no Postgres server installed at all. */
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
      'No Postgres server binaries on this box; the telegram bindings scenarios did not run.',
    )
    return
  }
  expect(setupError).toBe('')
  expect(Object.keys(facts).sort()).toEqual(
    [
      'cascade',
      'conflicts',
      'cursor',
      'cursorStart',
      'ended',
      'autoMode',
      'migration',
      'migration0020',
      'statusMessage',
      'tombstone',
    ].sort(),
  )
})

// --- migration 0017 -----------------------------------------------------------

dbTest('migration 0017 creates both tables, both unique indexes and both foreign keys', () => {
  const f = fact('migration')
  // telegram_jira_cards is migration 0024's (the Jira draft cards); the rest of
  // this test is about 0017's two.
  expect(f.tables).toEqual(['telegram_jira_cards', 'telegram_topics', 'telegram_users'])
  expect(f.uniqueIndexes.sort()).toEqual(
    [
      'telegram_topics_chat_session_key',
      'telegram_topics_chat_thread_key',
      'telegram_topics_pkey',
    ].sort(),
  )
  // confdeltype: 'c' cascade, 'n' set null.
  expect(f.foreignKeys).toContainEqual({ target: 'telegram_users', onDelete: 'c' })
  expect(f.foreignKeys).toContainEqual({ target: 'sessions', onDelete: 'n' })
  expect(f.foreignKeys.length).toBe(2)
})

// --- bindTopic ----------------------------------------------------------------

dbTest('bindTopic starts the cursor at the session’s max seq (not its message count)', () => {
  expect(fact('cursorStart').withMessages).toBe(7)
})

dbTest('bindTopic starts the cursor at -1 for a session with no messages', () => {
  const f = fact('cursorStart')
  expect(f.empty).toBe(-1)
  expect(f.emptyMode).toBe('qa')
})

dbTest('binding the same thread to the same session again returns the existing row', () => {
  const f = fact('conflicts')
  expect(f.againOk).toBe(true)
  expect(f.againSameId).toBe(true)
})

dbTest('a thread already bound to another session is a BindingConflictError', () => {
  const f = fact('conflicts')
  expect(f.threadTaken).toBe('BindingConflictError')
  expect(f.threadTakenMessage).toContain('Thread 200')
})

dbTest(
  'a session already bound to another thread in the same chat is a BindingConflictError, and nothing is inserted',
  () => {
    const f = fact('conflicts')
    expect(f.sessionTaken).toBe('BindingConflictError')
    expect(f.thread201Exists).toBe(false)
  },
)

dbTest('the same session may have a topic in a different chat', () => {
  const f = fact('conflicts')
  expect(f.otherChatSameSession).toBe('ok')
  expect(f.rowsForS1).toBe(2)
})

dbTest(
  'the database itself enforces unique (chat_id, message_thread_id) and (chat_id, session_id)',
  () => {
    const f = fact('conflicts')
    expect(f.rawThreadDup).toBe('23505')
    expect(f.rawSessionDup).toBe('23505')
  },
)

// --- tombstones -----------------------------------------------------------------

dbTest('deleting a session nulls its topics’ session_id and keeps the row', () => {
  const f = fact('tombstone')
  expect(f.deleteError).toBeNull()
  expect(f.deleteOk).toBe(true)
  expect(f.row1SessionId).toBeNull()
  expect(f.row1Cursor).toBe(-1)
})

dbTest(
  'listTombstones returns exactly the orphaned topics; two tombstones in one chat coexist',
  () => {
    const f = fact('tombstone')
    expect(f.tombstoneIds).toEqual(f.expectedTombstoneIds)
  },
)

dbTest('tombstones are excluded from listBindings and boundSessionIds', () => {
  const f = fact('tombstone')
  expect(f.liveHasTombstone).toBe(false)
  expect(f.liveHasSurvivor).toBe(true)
  expect(f.boundHasDeleted).toBe(false)
  expect(f.boundHasSurvivor).toBe(true)
})

dbTest('a tombstoned thread cannot be re-bound to a different session', () => {
  expect(fact('tombstone').rebindTombstonedThread).toBe('BindingConflictError')
})

// --- allowlist cascade ----------------------------------------------------------

dbTest('removing a user deletes their topics, and only theirs; the sessions survive', () => {
  const f = fact('cascade')
  expect(f.before).toBe(2)
  expect(f.removed).toBe(true)
  expect(f.after).toBe(0)
  expect(f.userGone).toBe(true)
  expect(f.otherSurvives).toBe(true)
  expect(f.sessionSurvives).toBe(true)
})

dbTest('removing a user who is not there reports false', () => {
  expect(fact('cascade').removedAgain).toBe(false)
})

// --- advanceCursor ----------------------------------------------------------------

dbTest('advanceCursor only ever moves forward', () => {
  // Start at 4 (max seq), then 10, 3, 10, 9, -1, 11.
  expect(fact('cursor').trail).toEqual([4, 10, 10, 10, 10, 10, 11])
})

// --- endedTurnsSince ----------------------------------------------------------------

dbTest(
  'endedTurnsSince returns only ended prompts, ordered by seq, each with its own answer',
  () => {
    const f = fact('ended')
    expect(f.fromStart).toEqual([
      { seq: 0, id: f.ids['0'], outcome: 'completed', detail: null, finalText: 'ANSWER ONE' },
      {
        seq: 2,
        id: f.ids['2'],
        outcome: 'stopped_turn_limit',
        detail: 'hit the limit',
        finalText: 'turn two, part A\n\npart B',
      },
      { seq: 9, id: f.ids['9'], outcome: 'abandoned', detail: null, finalText: null },
    ])
  },
)

dbTest('a prompt that arrived mid-turn does not take the previous turn’s answer', () => {
  const f = fact('ended')
  const second = f.fromStart.find((t: { seq: number }) => t.seq === 2)
  expect(second?.finalText).not.toContain('ANSWER ONE')
  const first = f.fromStart.find((t: { seq: number }) => t.seq === 0)
  expect(first?.finalText).not.toContain('turn two')
  expect(first?.finalText).not.toBe('SUBAGENT RESULT')
})

dbTest('endedTurnsSince honours the cursor', () => {
  const f = fact('ended')
  expect(f.afterFirst.map((t: { seq: number }) => t.seq)).toEqual([2, 9])
  expect(f.afterSecond.map((t: { seq: number }) => t.seq)).toEqual([9])
  expect(f.afterAll).toEqual([])
  expect(f.otherSession).toEqual([])
})

// --- the status message (migration 0018) ---------------------------------------------

dbTest('migration 0018 adds status_message_id (bigint) and status_prompt_seq (integer), both nullable, no default', () => {
  expect(fact('statusMessage').columns).toEqual([
    { name: 'status_message_id', type: 'bigint', nullable: 'YES', default: null },
    { name: 'status_prompt_seq', type: 'integer', nullable: 'YES', default: null },
  ])
})

dbTest('a new binding has no status message', () => {
  const f = fact('statusMessage')
  expect(f.fresh).toEqual({ id: null, seq: null })
  expect(f.bindTopicReturned).toEqual({ id: null, seq: null })
})

dbTest('setStatusMessage stores the id (beyond 32 bits) and the prompt seq; every read returns them', () => {
  const f = fact('statusMessage')
  const want = { id: f.big, seq: 12 }
  expect(f.afterSet).toEqual(want)
  expect(f.viaFind).toEqual(want)
  expect(f.viaList).toEqual(want)
  expect(f.viaSession).toEqual(want)
  // Another chat's topic for the same session is untouched.
  expect(f.otherAfterSet).toEqual({ id: null, seq: null })
})

dbTest('setStatusMessage again replaces both (a re-post)', () => {
  expect(fact('statusMessage').afterReset).toEqual({ id: 501, seq: 13 })
})

dbTest('clearStatusMessage with onlyMessageId: a stale id clears nothing, the current one clears both', () => {
  const f = fact('statusMessage')
  expect(f.afterStaleClear).toEqual({ id: 501, seq: 13 })
  expect(f.afterMatchingClear).toEqual({ id: null, seq: null })
})

dbTest('clearStatusMessage without onlyMessageId clears whatever is stored, and leaves the cursor', () => {
  const f = fact('statusMessage')
  expect(f.afterUnconditionalClear).toEqual({ id: null, seq: null })
  expect(f.cursorUntouched).toBe(true)
})

dbTest('clearing twice, or an unknown topic, and setting an unknown topic, are no-ops', () => {
  expect(fact('statusMessage').noOps).toEqual({ clearAgain: true, clearUnknown: true, setUnknown: true })
})

dbTest('dropBinding still drops a topic with a status stored, and only that topic', () => {
  const f = fact('statusMessage')
  expect(f.droppedGone).toBe(true)
  expect(f.freshStill).toBe(true)
})

dbTest('a deleted session still leaves a tombstone (its status columns kept), listed as one', () => {
  expect(fact('statusMessage').tombstone).toEqual({
    deleteOk: true,
    sessionId: null,
    id: 4242,
    seq: 2,
    listed: true,
    live: false,
  })
})

dbTest('openTurnPromptSeq: the oldest waiting or claimed-unfinished prompt of the last day, else null', () => {
  expect(fact('statusMessage').openTurn).toEqual({
    none: null,
    // Ended, two days old, neither pending nor started, or not a prompt: none is open.
    onlyClosed: null,
    pendingOnly: 5,
    // A claimed prompt older than the waiting one wins.
    claimedAndPending: 4,
    otherSession: null,
  })
})

dbTest('firstPromptAfter: the first prompt past the seq, with no age horizon, in that session only', () => {
  expect(fact('statusMessage').firstAfter).toEqual({
    fromStart: 0,
    // Not cursor + 1 (an assistant message of the relayed turn): the next prompt,
    // two days old and so beyond openTurnPromptSeq.
    afterEndedTurn: 3,
    afterItsResult: 3,
    strictlyAfter: 7,
    afterLast: null,
    openTurnMissesIt: 7,
    otherSessionOwn: 10,
    emptySession: null,
    unknownSession: null,
  })
})

dbTest('setStatusMessage stores a null prompt seq', () => {
  expect(fact('statusMessage').nullSeq).toEqual({ id: 600, seq: null })
})

// --- Auto as the default mode (migration 0020) ----------------------------------------

dbTest('both mode columns default to auto in the migrated schema', () => {
  expect(fact('autoMode').columnDefaults).toEqual([
    { table: 'telegram_topics', column: 'mode', default: "'auto'::text" },
    { table: 'telegram_users', column: 'default_mode', default: "'auto'::text" },
  ])
})

dbTest('a user added with only an id has the Auto default mode', () => {
  const f = fact('autoMode')
  expect(f.addedMode).toBe('auto')
  expect(f.viaGetMode).toBe('auto')
})

dbTest('a topic inserted without a mode has the Auto default mode', () => {
  expect(fact('autoMode').rawInsertMode).toBe('auto')
})

dbTest('auto, code and qa are all stored and read back, for a user and for a topic', () => {
  const f = fact('autoMode')
  expect(f.userModes).toEqual(['code->code', 'qa->qa', 'auto->auto'])
  expect(f.topicModes).toEqual(['bind:auto', 'qa->qa', 'code->code', 'auto->auto'])
})

dbTest('migration 0020 over existing rows: both defaults move to auto, and not one row changes', () => {
  const f = fact('migration0020')
  expect(f.defaultsBefore).toEqual({ telegram_topics: "'code'::text", telegram_users: "'code'::text" })
  expect(f.defaultsAfter).toEqual({ telegram_topics: "'auto'::text", telegram_users: "'auto'::text" })
  // 10 and its first topic never chose, so they hold the old default: 'code'.
  // That is somebody's current behaviour, and it stays.
  expect(f.usersBefore).toEqual(['10=code', '11=qa', '12=code'])
  expect(f.topicsBefore).toEqual(['10/1=code', '10/2=qa', '11/1=code'])
  expect(f.usersAfter).toEqual(f.usersBefore)
  expect(f.topicsAfter).toEqual(f.topicsBefore)
})

dbTest('after migration 0020 a new user and a new topic are auto', () => {
  const f = fact('migration0020')
  expect(f.usersNew).toEqual(['13=auto'])
  expect(f.topicsNew).toEqual(['13/1=auto'])
})

dbTest('migration 0020 is the two SET DEFAULTs and nothing that touches rows', () => {
  const f = fact('migration0020')
  expect(f.sqlStatements).toBe(2)
  expect(f.sqlWritesRows).toBe(false)
  // Applied on a database holding every migration before it, no more.
  expect(f.appliedAfter).toBe(20)
})
