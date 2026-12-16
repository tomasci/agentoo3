import {
  and,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  lt,
  max,
  sql,
} from 'drizzle-orm'
import { db } from '@/db/client'
import { sanitizeForDb } from '@/db/sanitize'
import {
  automationRuns,
  ideas,
  messageFiles,
  messages,
  projects,
  sessionFiles,
  sessions,
} from '@/db/schema'
import { env } from '@/env'
import { parseFileOrigin } from '@/features/attachments/origin'
import { deleteSessionFiles } from '@/features/attachments/storage'
import { listScopeContainers } from '@/features/docker/containers'
import { removeEditor } from '@/features/editor/container'
import { materializeEnvFiles } from '@/features/env-files/materialize'
import { keyPathFor } from '@/features/ssh-keys/service'
import { badRequest, conflict, notFound } from '@/lib/errors'
import { publishControl, publishSessionEvent } from '@/lib/events'
import {
  addWorktree,
  dirExists,
  ensureDir,
  isGitRepo,
  removeWorktree,
  revParse,
  trackUpstream,
} from '@/lib/git'
import { logger } from '@/lib/logger'
import { projectRepo, projectRoot, projectWorktree } from '@/lib/paths'
import { gitSshCommand } from '@/lib/ssh'
import { VERSION } from '@/lib/version'
import { enqueueSessionRun } from '@/queue'
import type { BaseBranchPlan } from './base-branch'
import { planBaseBranch } from './base-branch'
import type {
  CreateSessionInput,
  MessageFileDto,
  OverviewSessionDto,
  RequestedMode,
  SessionDto,
  SessionExport,
  SessionMessageDto,
  SessionMessagePageDto,
  SessionsOverviewDto,
  SessionsOverviewWindow,
  SessionTurnDto,
  UpdateSessionInput,
} from './schema'

type MessageRow = typeof messages.$inferSelect

/**
 * The one place a Drizzle `messages` row becomes the shape that crosses the
 * wire. Every publish site (here, the worker's `appendMessage`) and every
 * read path (`listMessages`, `listMessagePage`, `messageDto`) goes through
 * this, so a live SSE frame and a replayed one are never distinguishable by
 * which keys they happen to carry — see `SessionEvent.message` in lib/events.ts.
 */
export function toMessageDto(row: MessageRow, files: MessageFileDto[] = []): SessionMessageDto {
  return {
    id: row.id,
    sessionId: row.sessionId,
    seq: row.seq,
    type: row.type,
    parentToolUseId: row.parentToolUseId,
    title: row.title,
    turnId: row.turnId,
    pending: row.pending,
    delivery: row.delivery,
    steeredIntoId: row.steeredIntoId,
    payload: row.payload,
    files,
    createdAt: row.createdAt.toISOString(),
  }
}

/**
 * Attachments each message in `messageIds` carried, keyed by message id.
 *
 * Two selects rather than one join: message_files carries its own
 * denormalised originalFilename precisely for the case a join would lose —
 * `fileId` gone (ON DELETE SET NULL) — so the live session_files row is only
 * ever an *enrichment* of what the link row already knows, not the only
 * source of it. A message with no attachments never reaches the second
 * query at all, which is the common case for almost every row in a
 * transcript.
 */
async function filesForMessages(messageIds: string[]): Promise<Map<string, MessageFileDto[]>> {
  const byMessage = new Map<string, MessageFileDto[]>()
  if (messageIds.length === 0) return byMessage

  const links = await db
    .select()
    .from(messageFiles)
    .where(inArray(messageFiles.messageId, messageIds))
  if (links.length === 0) return byMessage

  const liveIds = [...new Set(links.map((l) => l.fileId).filter((id): id is string => id !== null))]
  const liveRows =
    liveIds.length === 0
      ? []
      : await db.select().from(sessionFiles).where(inArray(sessionFiles.id, liveIds))
  const liveById = new Map(liveRows.map((r) => [r.id, r]))

  for (const link of links) {
    const live = link.fileId ? liveById.get(link.fileId) : undefined
    const dto: MessageFileDto = {
      id: link.fileId,
      originalFilename: live?.originalFilename ?? link.originalFilename,
      mimeType: live?.mimeType ?? null,
      sizeBytes: live?.sizeBytes ?? null,
      status: live?.status ?? null,
      // The link's own copy first, for the reason originalFilename has one: it
      // is what survives the file. The live row is the fallback for a link made
      // before the link carried an origin.
      origin: parseFileOrigin(link.origin) ?? parseFileOrigin(live?.origin),
    }
    const existing = byMessage.get(link.messageId)
    if (existing) existing.push(dto)
    else byMessage.set(link.messageId, [dto])
  }
  return byMessage
}

/**
 * One message, in exactly the shape `listMessages`/`listMessagePage` return it
 * for the same row — the one place a caller outside this module needs a
 * single row's `files` freshly resolved rather than a whole page.
 *
 * Its one caller is `runTurn` (queue/session-run.worker.ts), which uses it to
 * re-publish a prompt right after the transaction that links its attachments
 * commits: the copy a client got at send time was published before any
 * `message_files` row existed, so it is missing exactly what this resolves.
 * Returning the same DTO shape here is what lets a client merging that SSE
 * event and a client that instead refetches converge on identical state.
 */
export async function messageDto(messageId: string): Promise<SessionMessageDto | null> {
  const [row] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1)
  if (!row) return null
  const filesByMessage = await filesForMessages([row.id])
  return toMessageDto(row, filesByMessage.get(row.id))
}

// --- turns ------------------------------------------------------------------

/** The turn columns of a prompt row, and nothing else: a page asks for these
 * for up to a hundred turns, and a prompt's payload is not needed for any of
 * them. */
const turnColumns = {
  id: messages.id,
  seq: messages.seq,
  turnStartedAt: messages.turnStartedAt,
  turnEndedAt: messages.turnEndedAt,
  turnOutcome: messages.turnOutcome,
  turnDetail: messages.turnDetail,
}

type TurnRow = {
  id: string
  seq: number
  turnStartedAt: Date | null
  turnEndedAt: Date | null
  turnOutcome: SessionTurnDto['outcome']
  turnDetail: string | null
}

export function toTurnDto(row: TurnRow): SessionTurnDto {
  return {
    id: row.id,
    promptSeq: row.seq,
    startedAt: row.turnStartedAt?.toISOString() ?? null,
    endedAt: row.turnEndedAt?.toISOString() ?? null,
    outcome: row.turnOutcome,
    detail: row.turnDetail,
  }
}

/**
 * The turns a page of messages touches: every prompt in it, plus every turn
 * one of its other messages names. The second half is why this exists — a
 * long turn runs past a page, and the page holding its tail has to be able to
 * say how long that turn took and how it ended without its prompt.
 *
 * Scoped to `sessionId` as well as the ids, so a `turnId` that somehow named
 * another session's prompt could never pull that session's turn in.
 */
async function turnsForRows(sessionId: string, rows: MessageRow[]): Promise<SessionTurnDto[]> {
  const ids = new Set<string>()
  for (const row of rows) {
    if (row.type === 'prompt') ids.add(row.id)
    else if (row.turnId) ids.add(row.turnId)
  }
  if (ids.size === 0) return []
  const found = await db
    .select(turnColumns)
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.type, 'prompt'),
        inArray(messages.id, [...ids]),
      ),
    )
    .orderBy(messages.seq)
  return found.map(toTurnDto)
}

/** One prompt's turn, as a page would list it; null when the row is gone. */
export async function turnDto(promptMessageId: string): Promise<SessionTurnDto | null> {
  const [row] = await db
    .select(turnColumns)
    .from(messages)
    .where(and(eq(messages.id, promptMessageId), eq(messages.type, 'prompt')))
    .limit(1)
  return row ? toTurnDto(row) : null
}

/**
 * The newest `limit` turns that have started, newest last.
 *
 * Sent to a stream as it connects: a turn that started or ended while the
 * browser was disconnected announced it on a channel nobody was listening to,
 * and the message replay that closes the gap only covers messages. Only one
 * turn runs at a time per session, so the newest few are the only ones a
 * reconnecting tab can be holding stale.
 */
export async function recentTurns(sessionId: string, limit = 20): Promise<SessionTurnDto[]> {
  const rows = await db
    .select(turnColumns)
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.type, 'prompt'),
        isNotNull(messages.turnStartedAt),
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(limit)
  return rows.reverse().map(toTurnDto)
}

type SessionRow = typeof sessions.$inferSelect

/**
 * What makes a session "unchecked", as one SQL expression: a turn left a
 * result (settledAt set), the session isn't mid-turn, and the operator
 * hasn't looked since (or never has). Defined once and reused two ways below
 * — selected as the computed `unchecked` column everywhere a SessionDto is
 * built (toDto just reads it off the row, never recomputes it), and reused
 * verbatim as the WHERE clause for the overview's own "unchecked" list — so
 * the two can never disagree about which sessions qualify.
 */
const uncheckedSql = sql<boolean>`(
  ${sessions.settledAt} is not null
  and ${sessions.status} not in ('queued', 'running')
  and (${sessions.seenAt} is null or ${sessions.seenAt} < ${sessions.settledAt})
)`

/**
 * Every column on `sessions`, plus the computed `unchecked` flag above. The
 * one selection every query that builds a SessionDto uses (listSessions,
 * getSession, and the overview's own three queries further down), so a row
 * handed to toDto always carries exactly what it needs.
 */
const sessionColumns = { ...getTableColumns(sessions), unchecked: uncheckedSql }

/** What one grouped pass over a session's `messages` rows yields — see messageStatsFor. */
interface MessageStats {
  count: number
  lastMessageAt: Date | null
}

const NO_MESSAGES: MessageStats = { count: 0, lastMessageAt: null }

function toDto(
  row: SessionRow & { unchecked: boolean },
  repoPath: string,
  stats: MessageStats,
  ideaId: string | null,
  automationId: string | null,
  pendingPrompts = 0,
): SessionDto {
  return {
    id: row.id,
    projectId: row.projectId,
    ideaId,
    automationId,
    title: row.title,
    status: row.status,
    orchestrator: row.orchestrator,
    worktreePath: row.worktreePath,
    branch: row.branch,
    baseBranch: row.baseBranch,
    baseSha: row.baseSha,
    baseNote: row.baseNote,
    // A session without a worktree still has to run somewhere.
    workingDir: row.worktreePath ?? repoPath,
    isolated: row.worktreePath !== null,
    sdkSessionId: row.sdkSessionId,
    maxBudgetUsd: row.maxBudgetUsd,
    lastError: row.lastError,
    messageCount: stats.count,
    totalCostUsd: row.totalCostUsd,
    pendingPrompts,
    settledAt: row.settledAt ? row.settledAt.toISOString() : null,
    seenAt: row.seenAt ? row.seenAt.toISOString() : null,
    flaggedAt: row.flaggedAt ? row.flaggedAt.toISOString() : null,
    unchecked: row.unchecked,
    lastMessageAt: stats.lastMessageAt ? stats.lastMessageAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

async function requireProject(projectId: string) {
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1)
  if (!project) throw notFound('Project')
  return project
}

/** Pending prompt counts, so the UI can say how many messages are waiting. */
async function pendingFor(sessionIds: string[]): Promise<Map<string, number>> {
  if (sessionIds.length === 0) return new Map()
  const rows = await db
    .select({ sessionId: messages.sessionId, n: count() })
    .from(messages)
    .where(and(inArray(messages.sessionId, sessionIds), eq(messages.pending, true)))
    .groupBy(messages.sessionId)
  return new Map(rows.map((r) => [r.sessionId, Number(r.n)]))
}

/**
 * Message count and newest-message time per session, from the one grouped
 * query — the second aggregate rides along on a scan the count already pays
 * for, rather than costing a query per session.
 *
 * Over every `messages` row regardless of type or `pending`, deliberately:
 * agent and tool output, and a prompt still queued behind a running turn, all
 * count as the session having been chatted in. A session with no rows is
 * simply absent from the map; callers fall back to NO_MESSAGES.
 */
async function messageStatsFor(sessionIds: string[]): Promise<Map<string, MessageStats>> {
  if (sessionIds.length === 0) return new Map()
  const rows = await db
    .select({ sessionId: messages.sessionId, n: count(), lastMessageAt: max(messages.createdAt) })
    .from(messages)
    .where(inArray(messages.sessionId, sessionIds))
    .groupBy(messages.sessionId)
  return new Map(
    rows.map((r) => [r.sessionId, { count: Number(r.n), lastMessageAt: r.lastMessageAt }]),
  )
}

/**
 * Idea each session was handed off from, keyed by session id.
 *
 * The FK lives on ideas.sessionId, not the other way around — deliberately:
 * deleting a session must not delete the idea it came from, only null out the
 * idea's own link (see that column's comment in db/schema.ts). So the session
 * DTO's ideaId is a reverse lookup rather than a column read, same shape as
 * ideaSchema's own sessionStatus does it in the other direction.
 */
async function ideaIdsFor(sessionIds: string[]): Promise<Map<string, string>> {
  if (sessionIds.length === 0) return new Map()
  const rows = await db
    .select({ sessionId: ideas.sessionId, id: ideas.id })
    .from(ideas)
    .where(inArray(ideas.sessionId, sessionIds))
  return new Map(
    rows
      .filter((r): r is { sessionId: string; id: string } => r.sessionId !== null)
      .map((r) => [r.sessionId, r.id]),
  )
}

/**
 * The automation that created each session, keyed by session id —
 * structurally identical to `ideaIdsFor` just above, with the forward link
 * living on `automation_runs.session_id` instead of `ideas.session_id`: each
 * firing creates a brand-new session (features/automations/scheduler.ts), so
 * there is no `automations.sessionId` column the other direction either, and
 * `SessionDto.automationId` is a reverse lookup for the identical reason
 * `ideaId` already is one.
 */
async function automationIdsFor(sessionIds: string[]): Promise<Map<string, string>> {
  if (sessionIds.length === 0) return new Map()
  const rows = await db
    .select({ sessionId: automationRuns.sessionId, automationId: automationRuns.automationId })
    .from(automationRuns)
    .where(inArray(automationRuns.sessionId, sessionIds))
  return new Map(
    rows
      .filter((r): r is { sessionId: string; automationId: string } => r.sessionId !== null)
      .map((r) => [r.sessionId, r.automationId]),
  )
}

/**
 * A project's sessions, newest activity first: `lastMessageAt ?? createdAt`
 * descending, then `createdAt` descending. A session nobody has written to yet
 * sorts by when it was created.
 *
 * Sorted here, after the aggregates come back, because the activity time is a
 * `messages` aggregate rather than a `sessions` column — the SQL `order by`
 * below only fixes the order of otherwise-equal keys, since Array.sort is
 * stable. Not `updatedAt`: renaming a session or editing its settings bumps
 * that, and neither should move a session to the top.
 */
export async function listSessions(projectId: string): Promise<SessionDto[]> {
  const project = await requireProject(projectId)
  const rows = await db
    .select(sessionColumns)
    .from(sessions)
    .where(eq(sessions.projectId, projectId))
    .orderBy(desc(sessions.createdAt))
  const ids = rows.map((r) => r.id)
  const [stats, pending, ideaIds, automationIds] = await Promise.all([
    messageStatsFor(ids),
    pendingFor(ids),
    ideaIdsFor(ids),
    automationIdsFor(ids),
  ])
  const repo = projectRepo(project.slug)
  const dtos = rows.map((r) =>
    toDto(
      r,
      repo,
      stats.get(r.id) ?? NO_MESSAGES,
      ideaIds.get(r.id) ?? null,
      automationIds.get(r.id) ?? null,
      pending.get(r.id) ?? 0,
    ),
  )
  const activityMs = (s: SessionDto) => Date.parse(s.lastMessageAt ?? s.createdAt)
  return dtos.sort(
    (a, b) => activityMs(b) - activityMs(a) || Date.parse(b.createdAt) - Date.parse(a.createdAt),
  )
}

export async function getSession(id: string): Promise<SessionDto> {
  const [row] = await db.select(sessionColumns).from(sessions).where(eq(sessions.id, id)).limit(1)
  if (!row) throw notFound('Session')
  const project = await requireProject(row.projectId)
  const [stats, pending, ideaIds, automationIds] = await Promise.all([
    messageStatsFor([row.id]),
    pendingFor([row.id]),
    ideaIdsFor([row.id]),
    automationIdsFor([row.id]),
  ])
  return toDto(
    row,
    projectRepo(project.slug),
    stats.get(row.id) ?? NO_MESSAGES,
    ideaIds.get(row.id) ?? null,
    automationIds.get(row.id) ?? null,
    pending.get(row.id) ?? 0,
  )
}

/**
 * Record that the operator opened this session. Idempotent (setting seenAt to
 * "now" again changes nothing an unchecked reader cares about), and
 * deliberately leaves updatedAt alone: that column is "last activity"
 * elsewhere in this feature (the reconciler, the overview's own `recent`
 * list), and opening a session to look at it is not activity.
 */
export async function markSessionSeen(id: string): Promise<SessionDto> {
  const [row] = await db
    .update(sessions)
    .set({ seenAt: new Date() })
    .where(eq(sessions.id, id))
    .returning({ id: sessions.id })
  if (!row) throw notFound('Session')
  return getSession(id)
}

/**
 * Flag or unflag a session. Flagging one that is already flagged keeps its
 * original flaggedAt (coalesce) so a repeated PUT is a true no-op. Leaves
 * updatedAt alone for the same reason markSessionSeen does: a flag is the
 * operator's bookkeeping, not activity in the session.
 */
export async function setSessionFlag(id: string, flagged: boolean): Promise<SessionDto> {
  const [row] = await db
    .update(sessions)
    .set({ flaggedAt: flagged ? sql`coalesce(${sessions.flaggedAt}, now())` : null })
    .where(eq(sessions.id, id))
    .returning({ id: sessions.id })
  if (!row) throw notFound('Session')
  return getSession(id)
}

/** ms per overview window, keyed by the query param's own literal values. */
const OVERVIEW_WINDOW_MS: Record<SessionsOverviewWindow, number> = {
  '1d': 24 * 60 * 60 * 1000,
  '3d': 3 * 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
}

/** `recent`'s own cap: `running` and `unchecked` are naturally small — sessions
 * currently in flight, or with an unread result — but `recent` matches on
 * time alone and could otherwise return the whole table on a busy install, so
 * it gets its own bound. `running` and `unchecked` are not capped at all. */
const OVERVIEW_RECENT_LIMIT = 200

/** sessionColumns, plus which project a row belongs to: the overview spans
 * every project at once, unlike every other session query in this file, which
 * is always already scoped to one. */
const overviewColumns = {
  ...sessionColumns,
  projectName: projects.name,
  projectSlug: projects.slug,
}

type OverviewRow = SessionRow & { unchecked: boolean; projectName: string; projectSlug: string }

function toOverviewDto(
  row: OverviewRow,
  stats: MessageStats,
  ideaId: string | null,
  automationId: string | null,
  pendingPrompts: number,
): OverviewSessionDto {
  return {
    ...toDto(row, projectRepo(row.projectSlug), stats, ideaId, automationId, pendingPrompts),
    projectName: row.projectName,
  }
}

/**
 * Sessions across every project, split into the three lists the System tab's
 * dashboard shows: running now, unchecked results, and recent activity.
 *
 * Three independent queries, not one deduped set: `recent` is allowed, and
 * expected, to repeat a session `running` or `unchecked` already listed — a
 * running session is also recent activity. `running` and
 * `unchecked` ignore `window` entirely; only `recent` is bounded by it, and
 * separately capped at OVERVIEW_RECENT_LIMIT rows regardless of window.
 *
 * messageCount/lastMessageAt/pendingPrompts/ideaId are batched once across the
 * union of every row from all three lists — the same
 * messageStatsFor/pendingFor/ideaIdsFor listSessions itself uses — so a dashboard spanning every project in the
 * system never costs an N+1.
 */
export async function getSessionsOverview(
  window: SessionsOverviewWindow,
): Promise<SessionsOverviewDto> {
  const since = new Date(Date.now() - OVERVIEW_WINDOW_MS[window])

  const [runningRows, uncheckedRows, recentRows] = await Promise.all([
    db
      .select(overviewColumns)
      .from(sessions)
      .innerJoin(projects, eq(projects.id, sessions.projectId))
      .where(inArray(sessions.status, ['running', 'queued']))
      .orderBy(desc(sessions.updatedAt)),
    db
      .select(overviewColumns)
      .from(sessions)
      .innerJoin(projects, eq(projects.id, sessions.projectId))
      .where(uncheckedSql)
      .orderBy(desc(sessions.settledAt)),
    db
      .select(overviewColumns)
      .from(sessions)
      .innerJoin(projects, eq(projects.id, sessions.projectId))
      .where(gte(sessions.updatedAt, since))
      .orderBy(desc(sessions.updatedAt))
      .limit(OVERVIEW_RECENT_LIMIT),
  ])

  const allRows = [...runningRows, ...uncheckedRows, ...recentRows]
  const ids = [...new Set(allRows.map((r) => r.id))]
  const [stats, pending, ideaIds, automationIds] = await Promise.all([
    messageStatsFor(ids),
    pendingFor(ids),
    ideaIdsFor(ids),
    automationIdsFor(ids),
  ])

  const dto = (row: OverviewRow) =>
    toOverviewDto(
      row,
      stats.get(row.id) ?? NO_MESSAGES,
      ideaIds.get(row.id) ?? null,
      automationIds.get(row.id) ?? null,
      pending.get(row.id) ?? 0,
    )

  return {
    running: runningRows.map(dto),
    unchecked: uncheckedRows.map(dto),
    recent: recentRows.map(dto),
    window,
  }
}

/**
 * Just enough of an unchecked session for the notifications bell
 * (features/notifications/service.ts) to list it — never the full
 * SessionDto (its message counts, pending prompts, idea lookup), which a
 * poll from every open tab has no use for. `uncheckedSql` stays private to
 * this file; this and `sessionSummariesFor` just below are its only two
 * exports, so neither the bell's membership nor an automation run's own
 * `unchecked` flag (features/automations/service.ts) can ever drift from
 * what the System tab's own `unchecked` list considers unchecked.
 */
export interface UncheckedSessionHead {
  id: string
  projectId: string
  projectName: string
  title: string | null
  status: SessionDto['status']
  settledAt: Date
}

export async function listUncheckedSessionHeads(limit: number): Promise<UncheckedSessionHead[]> {
  const rows = await db
    .select({
      id: sessions.id,
      projectId: sessions.projectId,
      projectName: projects.name,
      title: sessions.title,
      status: sessions.status,
      settledAt: sessions.settledAt,
    })
    .from(sessions)
    .innerJoin(projects, eq(projects.id, sessions.projectId))
    .where(uncheckedSql)
    .orderBy(desc(sessions.settledAt))
    .limit(limit)
  // uncheckedSql's own first clause is `settledAt is not null`, so this is
  // never actually null here — only the column's declared type says it could be.
  return rows.map((row) => ({ ...row, settledAt: row.settledAt as Date }))
}

/** Just enough of an arbitrary set of sessions for AutomationRunDto's own
 * `session` field (features/automations/schema.ts) — one batched query for
 * however many runs a page of `GET /automations/{id}/runs` carries, never one
 * lookup per run. Unlike `listUncheckedSessionHeads` above this does not
 * filter by `uncheckedSql`, only selects it: a dispatched run's session is
 * shown whether or not it happens to be unchecked right now. */
export interface SessionSummary {
  id: string
  title: string | null
  status: SessionDto['status']
  totalCostUsd: number
  unchecked: boolean
}

export async function sessionSummariesFor(
  sessionIds: string[],
): Promise<Map<string, SessionSummary>> {
  if (sessionIds.length === 0) return new Map()
  const rows = await db
    .select({
      id: sessions.id,
      title: sessions.title,
      status: sessions.status,
      totalCostUsd: sessions.totalCostUsd,
      unchecked: uncheckedSql,
    })
    .from(sessions)
    .where(inArray(sessions.id, sessionIds))
  return new Map(rows.map((row) => [row.id, row]))
}

/**
 * The three facts docker/scope.ts needs to resolve a session's own worktree —
 * never the whole session row, so that module (and anything else outside
 * this feature that only needs "where does this session run") does not reach
 * for `@/db/client` directly (see docker/service.ts's own comment on why).
 */
export async function getSessionLocation(
  id: string,
): Promise<{ id: string; projectId: string; worktreePath: string | null }> {
  const [row] = await db
    .select({ id: sessions.id, projectId: sessions.projectId, worktreePath: sessions.worktreePath })
    .from(sessions)
    .where(eq(sessions.id, id))
    .limit(1)
  if (!row) throw notFound('Session')
  return row
}

/**
 * The docker system listing's own batch lookup (features/docker/system.ts):
 * every session belonging to one of `projectIds`, with just the columns that
 * feature's owner resolver needs (see `resolveContainerOwners`,
 * docker/system.ts) — never the whole session row, for the same reason
 * `getSessionLocation` above stays narrow.
 *
 * One query for however many projects matched a candidate slug, not one
 * query per container: that endpoint is polled every 5s, and an N+1 there
 * would scale with the number of *containers* on the box, not the number of
 * projects.
 */
export interface SessionOwnerRow {
  id: string
  projectId: string
  title: string | null
  branch: string | null
  worktreePath: string | null
}

export async function listSessionsForProjects(projectIds: string[]): Promise<SessionOwnerRow[]> {
  if (projectIds.length === 0) return []
  return db
    .select({
      id: sessions.id,
      projectId: sessions.projectId,
      title: sessions.title,
      branch: sessions.branch,
      worktreePath: sessions.worktreePath,
    })
    .from(sessions)
    .where(inArray(sessions.projectId, projectIds))
}

/** Short, readable, and unique enough for a branch name. */
export const branchFor = (sessionId: string) => `agentoo/s-${sessionId.slice(0, 8)}`

/**
 * What only an internal caller may ask of createSession — deliberately not on
 * `CreateSessionInput`, so nothing on the HTTP surface can reach it.
 */
export interface CreateSessionOptions {
  /**
   * Whether to bring `input.baseBranch` up to date from `origin` before cutting
   * the worktree. Defaults to true, which is what every caller but compaction
   * wants; false cuts from the branch's local ref and never touches the network
   * (see planBaseBranch).
   */
  fetchBase?: boolean
  /**
   * Called with the new session's id the moment its row exists, before any of
   * the worktree work that can still throw. A caller that must not leave a
   * session behind when it fails has no other way to learn the id of one this
   * function threw out of.
   */
  onRowInserted?: (sessionId: string) => void
}

/**
 * Start a session, on its own git worktree where that is possible.
 *
 * A worktree is what lets two sessions work on the same project at once without
 * fighting over the working tree.
 *
 * It is attempted whenever the project is a git repository, including one with
 * no commits: git 2.48+ infers `--orphan` there and produces a perfectly usable
 * checkout, so refusing on an unborn HEAD would deny isolation to a new project
 * for no reason. Older git does fail that case, which is why the result is
 * checked rather than assumed — the fallback is to share the checkout, reported
 * as isolated=false because it changes whether concurrent sessions are safe.
 *
 * Which branch that worktree is cut from is resolved by planBaseBranch before
 * any of this runs, and has to be: a branch that resolves to nothing at all is
 * a 400, and that has to happen before the session row exists, not after.
 */
export async function createSession(
  projectId: string,
  input: CreateSessionInput,
  options: CreateSessionOptions = {},
): Promise<SessionDto> {
  // Checked before requireProject, and before anything else in this function
  // touches the filesystem or the database: createSessionSchema already
  // requires this at the HTTP boundary, but an internal caller (e.g.
  // features/ideas/handoff.ts) reaches this function directly, bypassing zod
  // entirely. A session with no orchestrator can never run a turn (see
  // sendMessage's own guard below), so nothing gets to create one — not a
  // git worktree, not a row — regardless of caller.
  if (!input.orchestrator || input.orchestrator.trim() === '') {
    throw badRequest('orchestrator is required to create a session')
  }

  const project = await requireProject(projectId)
  if (project.status !== 'ready') {
    throw conflict(`Project is "${project.status}"; it has to finish setup first`)
  }

  const repo = projectRepo(project.slug)
  if (!(await dirExists(repo))) throw badRequest(`${repo} is missing`)

  const isRepo = await isGitRepo(repo)
  if (input.baseBranch && !isRepo) {
    throw badRequest('This project is not a git repository; there is no branch to start from')
  }

  let plan: BaseBranchPlan = { ok: true, branch: null, startPoint: null }
  if (isRepo) {
    // Resolved the same way queue/project-setup.worker.ts resolves it for
    // configureRepoSsh: without this, fetchBranch authenticates with no key
    // at all, which fails every time for a private repo with a project key
    // and reads as a permanently degraded feature rather than an occasional one.
    const keyPath = await keyPathFor(project.sshKeyId)
    plan = await planBaseBranch(
      repo,
      { override: input.baseBranch, projectDefault: project.defaultBranch },
      {
        sshCommand: keyPath ? gitSshCommand(keyPath) : undefined,
        ...(options.fetchBase === false && { fetch: false }),
      },
    )
    if (!plan.ok) throw badRequest(plan.reason)
  }

  const [row] = await db
    .insert(sessions)
    .values({
      projectId,
      title: input.title ?? null,
      orchestrator: input.orchestrator,
      maxBudgetUsd: input.maxBudgetUsd ?? null,
      status: 'idle',
    })
    .returning()
  if (!row) throw new Error('Insert returned no row')
  options.onRowInserted?.(row.id)

  if (isRepo) {
    const path = projectWorktree(project.slug, row.id)
    const name = branchFor(row.id)
    await ensureDir(`${projectRoot(project.slug)}/worktrees`)

    const result = await addWorktree(repo, path, name, plan.startPoint ?? undefined)
    if (result.ok) {
      // Point the new branch at whatever it was cut from, so `git pull` inside
      // the session has a tracking ref instead of stopping with "no tracking
      // information for the current branch". Cutting from a remote-tracking
      // start point already sets this via git's own autoSetupMerge, but a
      // local-ref or bare-HEAD start point does not, so this always runs
      // rather than only on the paths that need it.
      if (plan.branch) {
        const tracked = await trackUpstream(path, 'origin', plan.branch)
        if (!tracked.ok) {
          // Normal for a project with no remote, or before the first fetch.
          logger.debug(`No upstream for ${name}: ${tracked.stderr}`)
        }
      }

      // .env files are git-ignored by convention, so a brand-new worktree
      // otherwise starts with none at all — this is what a project's stored
      // env files (features/env-files) exist to fix. Best-effort by its own
      // design (see that function's own comment): never allowed to fail
      // session creation, so its result is not even checked here.
      await materializeEnvFiles(project.slug, path)

      await db
        .update(sessions)
        .set({
          worktreePath: path,
          branch: name,
          baseBranch: plan.branch,
          baseSha: (await revParse(path, 'HEAD')) ?? null,
          baseNote: plan.note ?? null,
          updatedAt: new Date(),
        })
        .where(eq(sessions.id, row.id))
      logger.info(`Session ${row.id} on worktree ${path} (${name})`)
    } else {
      // Do not fail the session over it: sharing the checkout still works. On
      // older git this is the unborn-HEAD case; otherwise it is usually a stale
      // worktree registration. The base-branch columns stay null: a baseBranch
      // on a session that ended up sharing the checkout would claim a worktree
      // that does not exist actually runs from it.
      logger.warn(`Could not create a worktree for session ${row.id}: ${result.stderr}`)
      await db
        .update(sessions)
        .set({
          // result.stderr is raw process output.
          lastError: sanitizeForDb(`Worktree unavailable: ${result.stderr}`),
          updatedAt: new Date(),
        })
        .where(eq(sessions.id, row.id))
    }
  } else {
    logger.info(`Session ${row.id} shares ${repo} (not a git repository)`)
  }

  return getSession(row.id)
}

export async function updateSession(id: string, input: UpdateSessionInput): Promise<SessionDto> {
  const [row] = await db.select().from(sessions).where(eq(sessions.id, id)).limit(1)
  if (!row) throw notFound('Session')

  await db
    .update(sessions)
    .set({
      ...(input.title !== undefined && { title: input.title }),
      ...(input.orchestrator !== undefined && { orchestrator: input.orchestrator }),
      ...(input.maxBudgetUsd !== undefined && { maxBudgetUsd: input.maxBudgetUsd }),
      updatedAt: new Date(),
    })
    .where(eq(sessions.id, id))

  // After the row commits, and only for a title that was actually sent: the
  // other two fields have no live reader, and an unconditional publish would
  // announce a rename on a change of budget. A failure to publish costs a
  // listener its live title, not the rename, so it never fails the request —
  // `publishSessionEvent` swallows and logs it.
  if (input.title !== undefined) {
    await publishSessionEvent({ kind: 'session', sessionId: id, title: input.title })
  }

  return getSession(id)
}

/**
 * Delete a session and remove its worktree.
 *
 * The branch is deliberately left behind: it holds whatever the agent did, and
 * deleting a session should not silently discard work. Messages and
 * session_files rows go with the session through the cascade.
 */
export async function deleteSession(id: string): Promise<void> {
  const [row] = await db.select().from(sessions).where(eq(sessions.id, id)).limit(1)
  if (!row) throw notFound('Session')
  if (row.status === 'running') {
    throw conflict('Session is running; interrupt it before deleting')
  }

  const project = await requireProject(row.projectId)

  // Gated on DOCKER_ENABLED so a deployment with docker off pays nothing for
  // this check. The docker feature keeps no table of its own — the running
  // daemon is the only record of a session's containers (see
  // docker/names.ts's own header) — so this has to ask it directly, right
  // before the worktree it would otherwise orphan is removed. Any container
  // state counts, not just running: an exited container still pins the name,
  // network and volumes docker made for it. This refuses rather than
  // best-effort `compose down`, deliberately: every docker mutation in this
  // feature runs on the worker, never in a request handler, and enqueuing one
  // here would race the `removeWorktree` (`git worktree remove --force`)
  // below. `listScopeContainers` already answers `[]` when the daemon is
  // unreachable or `docker` itself is missing, so a down daemon never makes a
  // session undeletable — only its own containers do.
  if (env.DOCKER_ENABLED && row.worktreePath) {
    const containers = await listScopeContainers({ slug: project.slug, sessionId: row.id })
    if (containers.length > 0) {
      throw conflict(
        "This session's docker stack still has containers; clean it up on the Docker page before deleting",
      )
    }
  }

  // Best-effort, and NOT gated on DOCKER_ENABLED/EDITOR_ENABLED — unlike the
  // container gate above, an editor container only ever carries this
  // feature's own `com.agentoo.editor=1` label (never `com.agentoo.project`),
  // so it can never be what that gate just checked, and there is nothing left
  // to race: `docker rm -f` here, `git worktree remove --force` next, in that
  // order, so the worktree files the editor had bind-mounted are gone before
  // git itself touches them. A missing `docker` binary or a down daemon just
  // fails this call fast (see cli.ts's own MISSING_BINARY_EXIT_CODE path) —
  // it must never make a session undeletable, the same discipline the gate
  // above already documents. The runtime dir (its socket) is deliberately
  // left for the reaper's own sweep (features/editor/reaper.ts) rather than
  // removed here too — one less filesystem op on the delete path, and the
  // reaper already has to handle an orphaned runtime dir for the project
  // deletion path, which skips this function entirely.
  if (row.worktreePath) {
    try {
      const result = await removeEditor({ slug: project.slug, sessionId: row.id })
      if (!result.ok && !/no such container/i.test(result.stderr)) {
        logger.warn(`Could not remove the editor for session ${row.id}: ${result.stderr}`)
      }
    } catch (error) {
      logger.warn(`Could not remove the editor for session ${row.id}: ${String(error)}`)
    }
  }

  if (row.worktreePath) {
    const result = await removeWorktree(projectRepo(project.slug), row.worktreePath)
    if (!result.ok) {
      logger.warn(`Could not remove worktree ${row.worktreePath}: ${result.stderr}`)
    } else {
      logger.info(`Removed worktree ${row.worktreePath}; branch ${row.branch} kept`)
    }
  }

  // Same treatment as the worktree above: idempotent, and must not fail the
  // session deletion if the directory is already gone. The DB rows cascade
  // off the delete below regardless of whether this succeeds.
  try {
    await deleteSessionFiles(id)
  } catch (error) {
    logger.warn(`Could not remove attachments for session ${id}: ${String(error)}`)
  }

  await db.delete(sessions).where(eq(sessions.id, id))
}

// --- running ------------------------------------------------------------------

/**
 * Append a prompt and make sure the agent gets it.
 *
 * The message is always recorded, as a pending prompt. What happens next
 * depends on the session: a conditional update moves an idle session to
 * 'queued' and a turn starts on it; a busy one is told a message arrived, and
 * the running turn takes it in — the agent reads it as soon as the tool calls
 * it is running finish (see `steerPending` in session-run.worker.ts). A message
 * whose mode differs from the running turn's stays pending and gets a turn of
 * its own after that one. That is why this never rejects a message for being
 * too early.
 *
 * Never empty: files and Jira tasks belong to the session from the moment they
 * are attached, so a message has nothing to carry but its text. The route's
 * schema rejects a blank one; this says the same to every other caller.
 *
 * `mode` belongs to this one message: a Q&A message runs read-only and a Code
 * one right after it runs normally, in the same session. 'auto' is stored as
 * sent and resolved to one of the two when the message's turn starts
 * (auto-mode.ts), not here: see that file for why. Other callers (idea
 * handoff, automations) omit it and stay Code.
 */
export async function sendMessage(
  sessionId: string,
  text: string,
  mode: RequestedMode = 'code',
): Promise<SessionMessageDto> {
  const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
  if (!session) throw notFound('Session')
  if (text.trim() === '') throw badRequest('Write a message')

  const project = await requireProject(session.projectId)
  if (project.status !== 'ready') {
    throw conflict(`Project is "${project.status}"; it has to finish setup first`)
  }
  if (!session.orchestrator) {
    throw badRequest('This session has no orchestrator. Choose one before sending a message.')
  }

  const [seqRow] = await db
    .update(sessions)
    .set({ nextSeq: sql`${sessions.nextSeq} + 1`, updatedAt: new Date() })
    .where(eq(sessions.id, sessionId))
    .returning({ seq: sessions.nextSeq })
  if (!seqRow) throw notFound('Session')

  const [row] = await db
    .insert(messages)
    .values({
      sessionId,
      seq: seqRow.seq - 1,
      type: 'prompt',
      pending: true,
      title: null,
      // No `mode` key at all for Code, not `mode: 'code'`: that is what every
      // row written before modes existed looks like, and what turnModeOf
      // reads as Code. The UI renders `text` alone, so Q&A's instruction is
      // added to the prompt by the worker and never appears in the transcript.
      payload: sanitizeForDb(mode === 'code' ? { text } : { text, mode }),
    })
    .returning()
  if (!row) throw new Error('Insert returned no row')

  // toMessageDto's default files=[] is correct here, not a shortcut: nothing
  // links a file to a message any more.
  await publishSessionEvent({
    kind: 'message',
    sessionId,
    seq: row.seq,
    message: toMessageDto(row),
  })

  // Start a turn only if nothing is already running.
  const [started] = await db
    .update(sessions)
    .set({ status: 'queued', updatedAt: new Date() })
    .where(
      and(
        eq(sessions.id, sessionId),
        inArray(sessions.status, ['idle', 'completed', 'failed', 'interrupted']),
      ),
    )
    .returning()

  if (started) {
    await enqueueSessionRun({ sessionId })
    await publishSessionEvent({ kind: 'status', sessionId, status: 'queued' })
  } else {
    // Something is running (or about to): hand it the message. Best-effort —
    // a lost nudge leaves the message pending, and a turn that ends with a
    // pending message gives it a turn of its own, so it is late, never lost.
    // A turn still starting takes in whatever is pending once it is running,
    // nudged or not.
    try {
      await publishControl(sessionId, { kind: 'steer' })
    } catch (error) {
      logger.warn(`Could not hand message ${row.id} to session ${sessionId}: ${String(error)}`)
    }
  }

  return toMessageDto(row)
}

/** Ask a running turn to stop. The worker holds the AbortController, not us. */
export async function interruptSession(sessionId: string): Promise<SessionDto> {
  const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
  if (!session) throw notFound('Session')
  if (session.status !== 'running' && session.status !== 'queued') {
    throw conflict(`Session is "${session.status}", not running`)
  }
  await publishControl(sessionId, { kind: 'interrupt' })
  logger.info(`Requested an interrupt for session ${sessionId}`)
  return getSession(sessionId)
}

export async function listMessages(sessionId: string, after = -1): Promise<SessionMessageDto[]> {
  const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
  if (!session) throw notFound('Session')

  const rows = await db
    .select()
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), gt(messages.seq, after)))
    .orderBy(messages.seq)

  const filesByMessage = await filesForMessages(rows.map((r) => r.id))
  return rows.map((r) => toMessageDto(r, filesByMessage.get(r.id)))
}

/** Backward page size when a bounded mode is given without an explicit `limit`. */
const DEFAULT_PAGE_SIZE = 100

/**
 * The most rows a bounded page grows to while rounding out the turns it cut.
 *
 * Measured on real transcripts (1,222 turns, December 2026): a turn's median
 * is ~50 rows, its 95th percentile ~1,800, the largest ~8,100 — and the 95th
 * is already ~8 MB of JSON. 2,000 delivers ~96% of turns whole in one request;
 * the rest still arrive 2,000 rows at a time rather than the 100 they used to,
 * without one 50 MB turn becoming one 50 MB response.
 */
export const MAX_PAGE_ROWS = 2000

/** Whether the session has any row older than `seq`. */
async function olderExists(sessionId: string, seq: number): Promise<boolean> {
  const [row] = await db
    .select({ seq: messages.seq })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), lt(messages.seq, seq)))
    .limit(1)
  return row !== undefined
}

/**
 * The prompt a row from before `turnId` existed belongs to: the newest prompt
 * below it. That is the frontend's own rule for such rows (`legacyOwner` in
 * lib/turns.ts) once the pending and start-time checks it also makes drop out,
 * and they always do here — no old prompt is still pending, and no old prompt
 * has a recorded start.
 */
async function legacyOwnerSeq(sessionId: string, seq: number): Promise<number | null> {
  const [row] = await db
    .select({ seq: messages.seq })
    .from(messages)
    .where(
      and(eq(messages.sessionId, sessionId), eq(messages.type, 'prompt'), lt(messages.seq, seq)),
    )
    .orderBy(desc(messages.seq))
    .limit(1)
  return row?.seq ?? null
}

/**
 * Grows a backward page down to whole turns, so a page never ends partway
 * through one: its oldest row is the prompt of every turn any of its rows
 * belongs to.
 *
 * Without this, a turn longer than a page came back a slice at a time, and
 * each slice only added steps to a work block the reader saw collapsed at the
 * top of the transcript — nothing visibly changed until the slice holding the
 * prompt finally arrived, so scrolling up looked stuck for several requests.
 *
 * Every turn its rows name, not just the oldest row's: turns interleave by
 * seq. A message sent mid-turn is a prompt row in the middle of the running
 * turn's events, so a page that ends exactly on that prompt still holds the
 * earlier turn's tail; a background task can report into a later turn's
 * stretch. Hence the loop — what one extension pulls in can name a turn older
 * still.
 *
 * Stops at MAX_PAGE_ROWS, keeping the newest rows that fit: a turn too big for
 * it is still cut, and its block offers "Load earlier steps" as before.
 *
 * `rows` is newest first, as the page query returned it, and so is the
 * result.
 */
async function roundOutTurns(
  sessionId: string,
  rows: MessageRow[],
  hasOlder: boolean,
): Promise<{ rows: MessageRow[]; turns: SessionTurnDto[]; hasOlder: boolean }> {
  const turns = new Map<string, SessionTurnDto>()
  const learnTurns = async (batch: MessageRow[]) => {
    for (const turn of await turnsForRows(sessionId, batch)) turns.set(turn.id, turn)
  }
  await learnTurns(rows)

  const page = [...rows]
  let grew = false
  let cut = false
  // Nothing older left means every prompt the page's rows can name is in it.
  while (hasOlder) {
    const oldest = page.at(-1)
    if (!oldest) break
    let reach = oldest.seq
    for (const turn of turns.values()) reach = Math.min(reach, turn.promptSeq)
    if (oldest.type !== 'prompt' && !oldest.turnId) {
      const owner = await legacyOwnerSeq(sessionId, oldest.seq)
      if (owner !== null) reach = Math.min(reach, owner)
    }
    if (reach >= oldest.seq) break

    const room = MAX_PAGE_ROWS - page.length
    if (room <= 0) {
      cut = true
      break
    }
    const more = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          gte(messages.seq, reach),
          lt(messages.seq, oldest.seq),
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(room + 1)
    const taken = more.slice(0, room)
    if (taken.length === 0) break
    page.push(...taken)
    grew = true
    await learnTurns(taken)
    if (more.length > room) {
      cut = true
      break
    }
  }

  // The first query's extra row only spoke for the page as it was then. A
  // second look is safe where a COUNT(*) beside the page query would not be:
  // seq only ever grows, so nothing new can appear below a row already read.
  const oldestSeq = page.at(-1)?.seq
  if (cut) hasOlder = true
  else if (grew && oldestSeq !== undefined) hasOlder = await olderExists(sessionId, oldestSeq)

  return {
    rows: page,
    turns: [...turns.values()].sort((a, b) => a.promptSeq - b.promptSeq),
    hasOlder,
  }
}

/**
 * A page of a session's transcript, always ascending by seq — a client never
 * has to re-sort depending on which cursor it asked with.
 *
 * Three modes, chosen by which of `after`/`before`/`limit` showed up:
 *
 * - `after` (or neither cursor and no `limit`): unbounded, exactly what
 *   listMessages itself returns. A client that already holds a prefix asks
 *   for what follows it; `limit` does not apply — "after" already means
 *   "unbounded" — so it is ignored rather than silently truncating a
 *   reconnecting client's catch-up.
 * - `before`: the backward page a scrollback UI wants once it already has a
 *   seq to anchor on — the newest slice below one it has not seen yet.
 * - `limit` alone, with neither cursor: the newest messages. This is the
 *   initial-load case: opening a session has no seq to anchor on yet, only
 *   how many messages it wants, so it cannot use `before` — and unbounded
 *   `after` would defeat the entire point of paginating. Without this mode
 *   `limit` would be a parameter callers can set that this function silently
 *   ignores, which is worse than not having it.
 *
 * Both bounded modes share one query, `ORDER BY seq DESC LIMIT limit + 1`
 * (index-friendly off messages_session_seq_key, the same index `after` uses),
 * differing only in whether a `seq < before` condition is present, and both
 * reverse before returning so the wire format is ascending regardless of which
 * cursor asked for it. The extra row is how hasOlder is known from the one
 * query that already ran, rather than a second COUNT(*) racing against it.
 *
 * `limit` is where a bounded page starts, not where it has to end: the page
 * then grows down to whole turns (see roundOutTurns), so it can come back
 * longer than `limit`, up to MAX_PAGE_ROWS.
 *
 * `after` and `before` point in opposite directions on one cursor; there is no
 * coherent meaning for both at once, so combining them is refused up front,
 * before the session lookup even runs.
 */
export async function listMessagePage(
  sessionId: string,
  opts: { after?: number; before?: number; limit?: number },
): Promise<SessionMessagePageDto> {
  if (opts.after !== undefined && opts.before !== undefined) {
    throw badRequest('after and before are opposite directions; send only one')
  }

  const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
  if (!session) throw notFound('Session')

  const bounded =
    opts.before !== undefined || (opts.after === undefined && opts.limit !== undefined)
  if (bounded) {
    const limit = opts.limit ?? DEFAULT_PAGE_SIZE
    const rows = await db
      .select()
      .from(messages)
      .where(
        opts.before !== undefined
          ? and(eq(messages.sessionId, sessionId), lt(messages.seq, opts.before))
          : eq(messages.sessionId, sessionId),
      )
      .orderBy(desc(messages.seq))
      .limit(limit + 1)

    const rounded = await roundOutTurns(sessionId, rows.slice(0, limit), rows.length > limit)
    const page = rounded.rows.reverse()
    const filesByMessage = await filesForMessages(page.map((r) => r.id))
    return {
      messages: page.map((r) => toMessageDto(r, filesByMessage.get(r.id))),
      turns: rounded.turns,
      hasOlder: rounded.hasOlder,
    }
  }

  // Unbounded: `after` mode itself, or neither cursor and no `limit` at all —
  // the original whole-transcript contract, preserved exactly.
  const rows = await db
    .select()
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), gt(messages.seq, opts.after ?? -1)))
    .orderBy(messages.seq)
  const filesByMessage = await filesForMessages(rows.map((r) => r.id))
  return {
    messages: rows.map((r) => toMessageDto(r, filesByMessage.get(r.id))),
    turns: await turnsForRows(sessionId, rows),
    hasOlder: false,
  }
}

// --- export ---------------------------------------------------------------

/**
 * Assemble the full transcript as a self-contained document.
 *
 * sdkSessionId, worktreePath and workingDir are left out on purpose: the first
 * is an Agent SDK resume handle that means nothing off the host that produced
 * it and points at on-disk state the recipient does not have, and the other
 * two are absolute server paths that would leak PROJECTS_DIR and the project
 * slug into a file people paste into issues. branch stays — it is a git ref
 * the UI already shows. baseBranch, baseSha and baseNote are left out: the
 * session block here is an exact, tested field set (see
 * session-export.test.ts's "carries exactly the documented fields"), so
 * widening it is a decision made deliberately per field, not a side effect of
 * adding a column. Per-message id/sessionId are dropped the same way:
 * the row uuid identifies nothing outside this database, sessionId only
 * repeats session.id, and seq is already the stable identity within the
 * export. Built field-by-field rather than by spreading the DTOs, because a
 * spread would silently let any of this back in the next time a field is
 * added upstream.
 */
export async function exportSession(id: string): Promise<SessionExport> {
  const session = await getSession(id)
  const project = await requireProject(session.projectId)
  const transcript = await listMessages(id)

  return {
    kind: 'agentoo.session-export',
    formatVersion: 1,
    exportedAt: new Date().toISOString(),
    generator: { app: 'agentoo', version: VERSION },
    session: {
      id: session.id,
      projectId: session.projectId,
      projectName: project.name,
      title: session.title,
      status: session.status,
      orchestrator: session.orchestrator,
      branch: session.branch,
      isolated: session.isolated,
      maxBudgetUsd: session.maxBudgetUsd,
      totalCostUsd: session.totalCostUsd,
      lastError: session.lastError,
      messageCount: session.messageCount,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    },
    messages: transcript.map((m) => ({
      seq: m.seq,
      type: m.type,
      parentToolUseId: m.parentToolUseId,
      title: m.title,
      pending: m.pending,
      createdAt: m.createdAt,
      // Verbatim: extended thinking, tool_use/tool_result blocks and the
      // result message's cost/usage all live inside this payload rather than
      // as columns, so this is the only thing that satisfies "all prompts,
      // thinking, answers and tool activity". Do not reshape it.
      payload: m.payload,
    })),
  }
}

/**
 * `agentoo-session-<slug>-<id8>.json`, always matching /^[a-z0-9-]+\.json$/ so
 * the Content-Disposition header needs no quoting escape and no RFC 5987
 * filename*.
 *
 * Deliberately not `toSlug` from `@/lib/paths`: its `slug || 'project'`
 * fallback is right for a directory name but wrong here. A Cyrillic title (the
 * app ships an `ru` locale, so this happens) strips to empty under NFKD and
 * would produce `agentoo-session-project-<id8>.json`, naming the wrong noun —
 * so an empty stem here just drops out of the filename instead.
 */
export function sessionExportFileName(session: { id: string; title: string | null }): string {
  const stem = (session.title ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '')
  const id8 = session.id.slice(0, 8).toLowerCase()
  return stem ? `agentoo-session-${stem}-${id8}.json` : `agentoo-session-${id8}.json`
}
