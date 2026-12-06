// What the bot reads to link sessions it did not create itself: which sessions
// are new, where they came from, and which compactions have finished. Reads
// only; nothing here writes to the sessions, automations or compactions tables,
// which belong to their own features (see features/sessions and
// features/automations, whose write order the bot's grace period is built on).
//
// Both scans walk a table by `(timestamp, id)` and are told where they stopped,
// rather than asking for "everything not yet linked": a session carries no mark
// saying the bot has seen it, and adding one would mean a write to a table the
// bot does not own. The position is kept in the poller's state (settings.ts).
//
// The timestamp is compared at the millisecond. Postgres keeps microseconds and
// a JS Date does not, so a watermark taken from a Date and compared with the raw
// column would sit just below the very row it came from, and that row would be
// returned again by every scan, forever.
//
// `until` is the one comparison that stays exact to the microsecond (a row made
// 0.7 ms after it is still inside the grace period), and that is why a scan
// returns a prefix of the `(millisecond, id)` order rather than every row that
// is old enough. Within a millisecond the order is by id, so a row that is not
// yet old enough can sort before one that is. Returning the later one would move
// the watermark past the earlier, which would then never come back; so the scan
// stops at the first row still inside the grace period (see settledPrefix).

import { and, asc, eq, inArray, isNotNull, isNull, type SQL, sql } from 'drizzle-orm'
import { type AnyPgColumn, alias } from 'drizzle-orm/pg-core'
import { db } from '@/db/client'
import { automationRuns, automations, sessionCompactions, sessions } from '@/db/schema'
import type { CompactionWatermark, SessionWatermark } from './settings'

const toMillisecond = (column: AnyPgColumn) => sql`date_trunc('milliseconds', ${column})`

/** The millisecond `until` falls in, whole: the bound for a query. Which of the
 * rows in it are old enough is `isSettled`'s to say. */
const withinMillisecond = (column: AnyPgColumn, until: Date) =>
  sql`${toMillisecond(column)} <= ${until.toISOString()}::timestamptz`

/** Whether the row is no later than `until`, to the microsecond. */
const isSettled = (column: AnyPgColumn, until: Date) =>
  sql<boolean>`${column} <= ${until.toISOString()}::timestamptz`

/** The rows up to the first one that is not settled. They are in
 * `(millisecond, id)` order, so everything after an unsettled row waits with it,
 * even if it is old enough itself: see the note at the top. */
function settledPrefix<Row extends { settled: boolean }>(rows: Row[]): Row[] {
  const held = rows.findIndex((row) => !row.settled)
  return held === -1 ? rows : rows.slice(0, held)
}

// --- new sessions --------------------------------------------------------------

export interface NewSession {
  id: string
  projectId: string
  title: string | null
  createdAt: Date
}

/**
 * Up to `limit` sessions created after `after` and no later than `until`,
 * oldest first. `until` is how the caller leaves a session alone for a while
 * after it appears (see autolink.ts for why), and `(created_at, id)` is a total
 * order, so two sessions created in the same millisecond are neither skipped nor
 * repeated. Fewer than are old enough when one that is not yet sorts ahead of
 * them in its millisecond: they come with it, once it is.
 */
export async function listSessionsAfter(
  after: SessionWatermark,
  until: Date,
  limit: number,
): Promise<NewSession[]> {
  const rows = await db
    .select({
      id: sessions.id,
      projectId: sessions.projectId,
      title: sessions.title,
      createdAt: sessions.createdAt,
      settled: isSettled(sessions.createdAt, until),
    })
    .from(sessions)
    .where(
      and(
        sql`(${toMillisecond(sessions.createdAt)}, ${sessions.id}) > (${after.createdAt}::timestamptz, ${after.id}::uuid)`,
        withinMillisecond(sessions.createdAt, until),
      ),
    )
    .orderBy(toMillisecond(sessions.createdAt), asc(sessions.id))
    .limit(limit)
  return settledPrefix(rows).map(({ settled: _, ...session }) => session)
}

// --- where a session came from ---------------------------------------------------

/** Which of `sessionIds` an automation created: those named by a run's
 * `session_id`. One query for the whole batch. */
export async function automationSessionIds(sessionIds: string[]): Promise<Set<string>> {
  if (sessionIds.length === 0) return new Set()
  const rows = await db
    .select({ sessionId: automationRuns.sessionId })
    .from(automationRuns)
    .where(inArray(automationRuns.sessionId, sessionIds))
  return new Set(rows.flatMap((row) => (row.sessionId === null ? [] : [row.sessionId])))
}

/** An automation firing that has claimed its occurrence and not yet recorded the
 * session it made. */
export interface OpenDispatch {
  projectId: string
  startedAt: Date
}

/**
 * The automation runs still `dispatching` with no session recorded, and the
 * project each belongs to. The scheduler inserts a run (in the claim
 * transaction) before it creates the session, and writes `session_id` only after
 * `createSession` has returned, which includes cutting a git worktree. Until
 * then a session of that project cannot be told from an ordinary one, however
 * old its row is: this is the precise "an origin may still be on its way".
 *
 * Runs older than an hour are left out. The scheduler fails a `dispatching` run
 * after ten minutes, so anything older is a row nothing is working on.
 */
export function openAutomationDispatches(): Promise<OpenDispatch[]> {
  return db
    .select({ projectId: automations.projectId, startedAt: automationRuns.startedAt })
    .from(automationRuns)
    .innerJoin(automations, eq(automations.id, automationRuns.automationId))
    .where(
      and(
        eq(automationRuns.status, 'dispatching'),
        isNull(automationRuns.sessionId),
        sql`${automationRuns.startedAt} > now() - interval '1 hour'`,
      ),
    )
}

// --- compactions ------------------------------------------------------------------

/** A compaction that succeeded: the session it started, and the one it came from. */
export interface FinishedCompaction {
  id: string
  sourceSessionId: string
  sourceTitle: string | null
  resultSessionId: string
  resultProjectId: string
  resultTitle: string | null
  resultCreatedAt: Date
  finishedAt: Date
}

const sourceSession = alias(sessions, 'source_session')

/** The join both compaction reads share. Inner joins, on purpose: a compaction
 * whose result was deleted has a null `result_session_id` and nothing left to
 * link, and one whose source was deleted is gone with it (cascade). `settled` is
 * what the scan reads to tell which rows are old enough (see isSettled); a read
 * that has no `until` takes the default and every row is. */
function finishedCompactions(settled: SQL<boolean> = sql<boolean>`true`) {
  return db
    .select({
      id: sessionCompactions.id,
      sourceSessionId: sessionCompactions.sourceSessionId,
      sourceTitle: sourceSession.title,
      resultSessionId: sessions.id,
      resultProjectId: sessions.projectId,
      resultTitle: sessions.title,
      resultCreatedAt: sessions.createdAt,
      finishedAt: sessionCompactions.finishedAt,
      settled,
    })
    .from(sessionCompactions)
    .innerJoin(sessions, eq(sessions.id, sessionCompactions.resultSessionId))
    .innerJoin(sourceSession, eq(sourceSession.id, sessionCompactions.sourceSessionId))
}

type FinishedRow = Awaited<ReturnType<typeof finishedCompactions>>[number]

/** `finished_at` is only ever null on a compaction that did not succeed, which
 * the queries exclude; a row that somehow has none is dropped rather than made up. */
function toFinished({ settled: _, ...row }: FinishedRow): FinishedCompaction[] {
  return row.finishedAt === null ? [] : [{ ...row, finishedAt: row.finishedAt }]
}

/**
 * Up to `limit` compactions that succeeded after `after` and no later than
 * `until`, oldest first. Keyed on `finished_at`, the write that records the
 * result session, so a compaction is seen only once everything it points at
 * exists. The source session is not read here: whether it has topics is the
 * bot's own table.
 */
export async function listFinishedCompactionsAfter(
  after: CompactionWatermark,
  until: Date,
  limit: number,
): Promise<FinishedCompaction[]> {
  const rows = await finishedCompactions(isSettled(sessionCompactions.finishedAt, until))
    .where(
      and(
        eq(sessionCompactions.status, 'succeeded'),
        isNotNull(sessionCompactions.finishedAt),
        sql`(${toMillisecond(sessionCompactions.finishedAt)}, ${sessionCompactions.id}) > (${after.finishedAt}::timestamptz, ${after.id}::uuid)`,
        withinMillisecond(sessionCompactions.finishedAt, until),
      ),
    )
    .orderBy(toMillisecond(sessionCompactions.finishedAt), asc(sessionCompactions.id))
    .limit(limit)
  return settledPrefix(rows).flatMap(toFinished)
}

/** The compaction that produced `resultSessionId`, or null if none did. What
 * says, for the "Open compacted session here" button, which session that
 * session continues. */
export async function findCompactionByResult(
  resultSessionId: string,
): Promise<FinishedCompaction | null> {
  const [row] = await finishedCompactions()
    .where(
      and(
        eq(sessionCompactions.status, 'succeeded'),
        eq(sessionCompactions.resultSessionId, resultSessionId),
        isNotNull(sessionCompactions.finishedAt),
      ),
    )
    .limit(1)
  return row ? (toFinished(row)[0] ?? null) : null
}
