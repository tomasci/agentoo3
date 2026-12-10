// Orchestration: DB metadata plus the storage module, kept to exactly the
// rule the brief for this feature states — bytes first, then the row, then
// the manifest. storage.ts never touches Postgres and never decides a quota;
// this is the only place that does both.

import { and, desc, eq, inArray, isNotNull, isNull, sql, sum } from 'drizzle-orm'
import { db } from '@/db/client'
import { ideaFiles, sessionFiles, sessions, storageAnomalies } from '@/db/schema'
import { env } from '@/env'
import { badRequest, conflict, isUniqueViolation, notFound } from '@/lib/errors'
import { publishSessionEvent } from '@/lib/events'
import { attachmentsManifestPath, sessionUploadsDir } from '@/lib/paths'
import { attachmentsGcQueue } from '@/queue'
import type { ManifestFile } from './manifest'
import { renderManifest } from './manifest'
import { parseFileOrigin } from './origin'
import { remediateAnomaly } from './reconcile'
import type {
  AnomalyBulkAction,
  AnomalyListQuery,
  AnomalyRemediationDto,
  FileOrigin,
  SessionFileDto,
  SessionFilesListDto,
  StorageAnomalyDto,
  StorageSummaryDto,
} from './schema'
import {
  AttachmentUploadError,
  isTextMimeType,
  deleteFile as storageDeleteFile,
  open as storageOpen,
  put as storagePut,
  writeManifest,
} from './storage'
import { type SessionFileRow, sessionFileSelection } from './waiting'

/** The row without the derived `waiting`, for what only reads the stored columns. */
type StoredFileRow = typeof sessionFiles.$inferSelect

function toDto(row: SessionFileRow): SessionFileDto {
  return {
    id: row.id,
    sessionId: row.sessionId,
    originalFilename: row.originalFilename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    checksum: row.checksum,
    status: row.status,
    lineCount: row.lineCount,
    pageCount: row.pageCount,
    origin: parseFileOrigin(row.origin),
    waiting: row.waiting,
    createdAt: row.createdAt.toISOString(),
  }
}

export function toManifestFile(row: StoredFileRow): ManifestFile {
  return {
    id: row.id,
    originalFilename: row.originalFilename,
    storedName: row.storedName,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    checksum: row.checksum,
    lineCount: row.lineCount,
    pageCount: row.pageCount,
    createdAt: row.createdAt,
    origin: parseFileOrigin(row.origin),
  }
}

async function requireSession(sessionId: string) {
  const [row] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
  if (!row) throw notFound('Session')
  return row
}

/** Non-deleted, 'ready' rows only — what an agent may actually be told about. */
async function readyFiles(sessionId: string): Promise<StoredFileRow[]> {
  return db
    .select()
    .from(sessionFiles)
    .where(
      and(
        eq(sessionFiles.sessionId, sessionId),
        isNull(sessionFiles.deletedAt),
        eq(sessionFiles.status, 'ready'),
      ),
    )
    .orderBy(sessionFiles.createdAt, sessionFiles.id)
}

/**
 * Regenerate ATTACHMENTS.md from the current DB rows. The one place this is
 * called from is this service, on every mutation — never the worker, which
 * only reads `announcedSeq` (see session-run.worker.ts). That keeps the file
 * from ever disagreeing with the database, including for a session that never
 * runs another turn after an upload.
 */
export async function regenerateManifest(sessionId: string): Promise<void> {
  const rows = await readyFiles(sessionId)
  await writeManifest(
    sessionId,
    renderManifest(sessionUploadsDir(sessionId), rows.map(toManifestFile)),
  )
}

/**
 * `regenerateManifest`, plus the nudge to clients showing what is waiting, for
 * the changes made outside an upload or a delete: the GC marking a file missing
 * (or bringing it back), a retention purge, an operator's remediation. Each of
 * those can change which files a client should be showing as waiting.
 */
export async function syncSessionFiles(sessionId: string): Promise<void> {
  await regenerateManifest(sessionId)
  await publishSessionEvent({ kind: 'files', sessionId })
}

export interface Usage {
  fileCount: number
  sizeBytes: number
}

/** Exported for features/ideas/files.ts's handoff, which needs a session's
 * current usage to pre-check the whole set of copies against its caps before
 * touching a single byte — see attachIdeaAssetsToSession. */
export async function usageFor(sessionId: string): Promise<Usage> {
  const [row] = await db
    .select({ n: sql<number>`count(*)`, bytes: sum(sessionFiles.sizeBytes) })
    .from(sessionFiles)
    .where(and(eq(sessionFiles.sessionId, sessionId), isNull(sessionFiles.deletedAt)))
  return { fileCount: Number(row?.n ?? 0), sizeBytes: Number(row?.bytes ?? 0) }
}

/**
 * Every root's byte usage combined, not session_files alone. Exported so
 * features/ideas/files.ts's own upload and handoff paths enforce the same
 * deployment-wide cap this does, from the same query.
 *
 * A handed-off asset lives on disk twice once handoff has run — once under
 * its idea, once copied into its session (see attachIdeaAssetsToSession) —
 * and legitimately occupies two blocks of real disk, so counting it twice
 * here is correct, not a bug: this cap guards actual disk space, not a count
 * of logical files. Left summing session_files alone, a brand-new idea store
 * would be invisible to this cap and would silently stop protecting a
 * growing fraction of the disk — a worse failure than double-counting ever
 * could be.
 */
export async function totalUsage(): Promise<number> {
  const [[sessionTotal], [ideaTotal]] = await Promise.all([
    db
      .select({ bytes: sum(sessionFiles.sizeBytes) })
      .from(sessionFiles)
      .where(isNull(sessionFiles.deletedAt)),
    db
      .select({ bytes: sum(ideaFiles.sizeBytes) })
      .from(ideaFiles)
      .where(isNull(ideaFiles.deletedAt)),
  ])
  return Number(sessionTotal?.bytes ?? 0) + Number(ideaTotal?.bytes ?? 0)
}

/** Exported so features/ideas/files.ts's own upload path renders the same
 * message for the same error, rather than a second copy of this mapping. */
export function uploadErrorMessage(error: AttachmentUploadError): string {
  return error.code === 'too_large'
    ? error.message
    : `Rejected: ${error.message}. Allowed types are png, jpeg, webp, gif, pdf, and plain-text formats ` +
        '(json, csv, markdown, yaml, log/plain).'
}

/** What an upload may carry beyond the bytes. */
export interface UploadOptions {
  /** Where the file came from, when it was not uploaded by hand. Saved with the
   * row when this call creates it; an identical file already in the session
   * keeps whatever origin it has (see UploadResult.deduped). */
  origin?: FileOrigin
  /** Store the file as already announced, at this prompt's seq: for a copy the
   * agent made itself (a Jira task it opened or changed), which it already
   * knows about and which must not wait in the tray for the next message. An
   * identical file already in the session is left as it is. */
  announcedSeq?: number
}

export interface UploadResult {
  file: SessionFileDto
  /** True when identical bytes were already in the session and that row is what
   * `file` is: nothing was added. */
  deduped: boolean
  /** Only meaningful with `deduped`: whether a turn has already told the agent
   * about that row. A deduped row that has not been announced is still waiting
   * for the next message, so to the caller it is as good as new. */
  announced: boolean
}

/**
 * Accept an upload for one session.
 *
 * Bytes are written before anything is checked against the database twice —
 * once cheaply up front (using a client-reported size hint, which is not
 * trustworthy, only a fast path to skip pointless I/O on an obviously
 * oversized request) and once authoritatively after the write, from the real
 * byte count `storage.put()` measured while streaming. A violation caught
 * only after the write deletes the blob it just wrote and never inserts a
 * row — order is load-bearing: an orphan blob is GC-able, an orphan row is
 * not (see storage_anomalies' dangling_row class).
 */
export async function uploadFile(
  sessionId: string,
  originalFilename: string,
  body: ReadableStream<Uint8Array>,
  declaredType: string | undefined,
  sizeHint: number | undefined,
  options: UploadOptions = {},
): Promise<SessionFileDto> {
  const { file } = await storeFile(
    sessionId,
    originalFilename,
    body,
    declaredType,
    sizeHint,
    options,
  )
  return file
}

/** `uploadFile`, saying whether it added a file or found the same bytes already
 * there. Server-side callers that care (a Jira task attached twice) use this;
 * everything else takes `uploadFile`, which is this minus the bookkeeping. */
export async function storeFile(
  sessionId: string,
  originalFilename: string,
  body: ReadableStream<Uint8Array>,
  declaredType: string | undefined,
  sizeHint: number | undefined,
  options: UploadOptions = {},
): Promise<UploadResult> {
  await requireSession(sessionId)

  const usage = await usageFor(sessionId)
  if (usage.fileCount >= env.ATTACHMENTS_SESSION_MAX_FILES) {
    throw badRequest(
      `This session already has ${usage.fileCount} files, its limit (${env.ATTACHMENTS_SESSION_MAX_FILES})`,
    )
  }
  if (sizeHint !== undefined) {
    if (sizeHint > env.ATTACHMENT_MAX_BYTES) {
      throw badRequest(`Exceeds the ${env.ATTACHMENT_MAX_BYTES}-byte per-file limit`)
    }
    if (usage.sizeBytes + sizeHint > env.ATTACHMENTS_SESSION_MAX_BYTES) {
      throw badRequest(
        `Would exceed this session's ${env.ATTACHMENTS_SESSION_MAX_BYTES}-byte limit`,
      )
    }
  }

  let stored: Awaited<ReturnType<typeof storagePut>>
  try {
    stored = await storagePut(sessionId, originalFilename, body, declaredType)
  } catch (error) {
    if (error instanceof AttachmentUploadError) throw badRequest(uploadErrorMessage(error))
    throw error
  }

  // Authoritative, post-write check: sizeHint above is a fast path only, not
  // a guard anything can actually rely on.
  const [freshUsage, freshTotal] = await Promise.all([usageFor(sessionId), totalUsage()])
  if (freshUsage.sizeBytes + stored.sizeBytes > env.ATTACHMENTS_SESSION_MAX_BYTES) {
    await storageDeleteFile(sessionId, stored.fileId)
    throw badRequest(`Would exceed this session's ${env.ATTACHMENTS_SESSION_MAX_BYTES}-byte limit`)
  }
  if (freshTotal + stored.sizeBytes > env.ATTACHMENTS_TOTAL_MAX_BYTES) {
    await storageDeleteFile(sessionId, stored.fileId)
    throw badRequest('Would exceed this deployment’s total attachment storage limit')
  }

  // Dedup within this session only: never global, never a hardlink across
  // sessions — a shared inode would break "deleting a session deletes its
  // files".
  const findExisting = async () => {
    const [existing] = await db
      .select(sessionFileSelection)
      .from(sessionFiles)
      .where(
        and(
          eq(sessionFiles.sessionId, sessionId),
          eq(sessionFiles.checksum, stored.checksum),
          isNull(sessionFiles.deletedAt),
        ),
      )
      .limit(1)
    return existing
  }
  const deduped = async (existing: SessionFileRow): Promise<UploadResult> => {
    await storageDeleteFile(sessionId, stored.fileId)
    return { file: toDto(existing), deduped: true, announced: existing.announcedSeq !== null }
  }

  const existing = await findExisting()
  if (existing) return deduped(existing)

  let row: SessionFileRow | undefined
  try {
    const inserted = await db
      .insert(sessionFiles)
      .values({
        id: stored.fileId,
        sessionId,
        originalFilename: stored.originalFilename,
        storedName: stored.storedName,
        mimeType: stored.mimeType,
        sizeBytes: stored.sizeBytes,
        checksum: stored.checksum,
        lineCount: stored.lineCount,
        pageCount: stored.pageCount,
        origin: options.origin ?? null,
        announcedSeq: options.announcedSeq ?? null,
      })
      .returning(sessionFileSelection)
    row = inserted[0]
  } catch (error) {
    // Two requests for the same bytes (a double-clicked task, say) both pass the
    // check above before either inserts; the partial unique index is what
    // stops the second, and the right answer for it is the first's row.
    if (!isUniqueViolation(error, 'session_files_session_checksum_key')) throw error
    const winner = await findExisting()
    if (!winner) throw error
    return deduped(winner)
  }
  if (!row) throw new Error('Insert returned no row')

  // Before the manifest, which can fail on the disk: the row is what a client
  // refetches, and it is already there. Only a new row changes what is waiting;
  // the deduped returns above add nothing.
  await publishSessionEvent({ kind: 'files', sessionId })
  await regenerateManifest(sessionId)
  return { file: toDto(row), deduped: false, announced: row.announcedSeq !== null }
}

export async function listFiles(sessionId: string): Promise<SessionFilesListDto> {
  await requireSession(sessionId)
  const rows = await db
    .select(sessionFileSelection)
    .from(sessionFiles)
    .where(and(eq(sessionFiles.sessionId, sessionId), isNull(sessionFiles.deletedAt)))
    .orderBy(desc(sessionFiles.createdAt))
  const usage = await usageFor(sessionId)
  return {
    files: rows.map(toDto),
    usage: {
      fileCount: usage.fileCount,
      sizeBytes: usage.sizeBytes,
      maxFiles: env.ATTACHMENTS_SESSION_MAX_FILES,
      maxSessionBytes: env.ATTACHMENTS_SESSION_MAX_BYTES,
    },
  }
}

async function requireOwnFile(sessionId: string, fileId: string): Promise<SessionFileRow> {
  const [row] = await db
    .select(sessionFileSelection)
    .from(sessionFiles)
    .where(
      and(
        eq(sessionFiles.id, fileId),
        eq(sessionFiles.sessionId, sessionId),
        isNull(sessionFiles.deletedAt),
      ),
    )
    .limit(1)
  // A file id from a different session must 404 exactly like an unknown one —
  // the WHERE above resolves by (sessionId, fileId) together, never by fileId
  // alone, which is what makes that true.
  if (!row) throw notFound('File')
  return row
}

export async function deleteFile(sessionId: string, fileId: string): Promise<void> {
  await requireOwnFile(sessionId, fileId)
  await storageDeleteFile(sessionId, fileId)
  // Soft delete: the row stays so a message that referenced it (message_files)
  // still resolves to something instead of a broken join, and so its checksum
  // can be re-added later without colliding with a row that no longer
  // represents a real file.
  await db.update(sessionFiles).set({ deletedAt: new Date() }).where(eq(sessionFiles.id, fileId))
  await publishSessionEvent({ kind: 'files', sessionId })
  await regenerateManifest(sessionId)
}

export interface FileDownload {
  dto: SessionFileDto
  sizeBytes: number
  stream: ReadableStream<Uint8Array>
}

/** Serves bytes for (sessionId, fileId). 404s rather than 500s whenever the
 * row and the disk disagree — a GC race, or an anomaly not yet detected —
 * since a human or an agent asking for a file that just vanished is not a
 * server error. */
export async function getFileForDownload(
  sessionId: string,
  fileId: string,
  range?: { start: number; end: number },
): Promise<FileDownload> {
  const row = await requireOwnFile(sessionId, fileId)
  if (row.status !== 'ready') throw notFound('File')

  const opened = await storageOpen(sessionId, fileId, range)
  if (!opened) throw notFound('File')

  return { dto: toDto(row), sizeBytes: opened.file.sizeBytes, stream: opened.stream }
}

/** How much of a text file the preview endpoint serves. The cap is on bytes
 * read, so a megabyte of file never becomes more than a megabyte of response. */
const TEXT_PREVIEW_MAX_BYTES = 1024 * 1024

/**
 * The start of a text file, for showing it in the app (a Jira task copy in the
 * composer or the transcript). Only for the types an agent would `Read` as text;
 * the rest is what the download route is for.
 */
export async function getFileText(
  sessionId: string,
  fileId: string,
): Promise<{ text: string; truncated: boolean }> {
  const row = await requireOwnFile(sessionId, fileId)
  if (row.status !== 'ready') throw notFound('File')
  if (!isTextMimeType(row.mimeType)) throw badRequest('Not a text file')

  const opened = await storageOpen(sessionId, fileId, { start: 0, end: TEXT_PREVIEW_MAX_BYTES - 1 })
  if (!opened) throw notFound('File')
  // The size on disk, not the recorded one: the cap is about what is there.
  const truncated = opened.file.sizeBytes > TEXT_PREVIEW_MAX_BYTES

  const chunks: Uint8Array[] = []
  let length = 0
  const reader = opened.stream.getReader()
  try {
    while (length < TEXT_PREVIEW_MAX_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      length += value.length
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const bytes = new Uint8Array(Math.min(length, TEXT_PREVIEW_MAX_BYTES))
  let offset = 0
  for (const chunk of chunks) {
    const piece = chunk.subarray(0, bytes.length - offset)
    bytes.set(piece, offset)
    offset += piece.length
  }

  // `stream: true` holds back an incomplete character at the end instead of
  // turning it into U+FFFD, which is what a cut in the middle of one would
  // otherwise leave behind. When the whole file was read, the end is the end,
  // and a genuinely malformed tail is replaced as usual.
  const text = new TextDecoder('utf-8').decode(bytes, { stream: truncated })
  return { text, truncated }
}

/**
 * What runner-options.ts needs to decide `additionalDirectories` and the
 * system-prompt attachments block — null for a session with nothing to grant,
 * so the caller can omit both entirely rather than pointing an agent at an
 * uploads directory that does not exist yet.
 */
export async function sessionAttachmentsSummary(
  sessionId: string,
): Promise<{ uploadsDir: string; fileCount: number; manifestPath: string } | null> {
  const rows = await readyFiles(sessionId)
  if (rows.length === 0) return null
  return {
    uploadsDir: sessionUploadsDir(sessionId),
    fileCount: rows.length,
    manifestPath: attachmentsManifestPath(sessionId),
  }
}

// --- storage / reconciliation surface --------------------------------------
//
// Summary and anomaly listing/resolution for the /api/storage/* routes. Live
// here rather than in gc.ts, which owns *finding* anomalies, not serving them
// back — one direction of data flow, one place that reads storage_anomalies
// for an API response.

function toAnomalyDto(row: typeof storageAnomalies.$inferSelect): StorageAnomalyDto {
  return {
    id: row.id,
    class: row.class,
    sessionId: row.sessionId,
    fileId: row.fileId,
    path: row.path,
    originalFilename: row.originalFilename,
    sizeBytes: row.sizeBytes,
    detail: row.detail,
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
  }
}

/**
 * Completed-job history is where "when did this last run" comes from, rather
 * than a dedicated table for two timestamps — attachmentsGcQueue already
 * keeps a bounded number of completed jobs (see queue/index.ts), and a job's
 * own `data.reason` is enough to tell a check from a cleanup.
 */
async function lastGcRunAt(matchesReason: (reason: string) => boolean): Promise<string | null> {
  const jobs = await attachmentsGcQueue.getJobs(['completed'], 0, 50)
  let latest: number | undefined
  for (const job of jobs) {
    const reason = (job.data as { reason?: string } | undefined)?.reason
    if (reason && matchesReason(reason) && typeof job.finishedOn === 'number') {
      if (latest === undefined || job.finishedOn > latest) latest = job.finishedOn
    }
  }
  return latest === undefined ? null : new Date(latest).toISOString()
}

/** BullMQ's own scheduler id for the hourly job — see ensureAttachmentsGcSchedule
 * in queue/index.ts, the one place that registers it. */
const GC_SCHEDULE_ID = 'attachments-gc-hourly'

const TOP_SESSIONS_LIMIT = 10

/** Up to the ten sessions using the most storage, largest first — the "bytes
 * per session distribution" half of the spec's summary requirement. */
async function topSessionsByBytes(): Promise<StorageSummaryDto['topSessions']> {
  const rows = await db
    .select({
      sessionId: sessionFiles.sessionId,
      bytes: sum(sessionFiles.sizeBytes),
      n: sql<number>`count(*)`,
    })
    .from(sessionFiles)
    .where(isNull(sessionFiles.deletedAt))
    .groupBy(sessionFiles.sessionId)
    .orderBy(desc(sum(sessionFiles.sizeBytes)))
    .limit(TOP_SESSIONS_LIMIT)
  return rows.map((r) => ({
    sessionId: r.sessionId,
    sizeBytes: Number(r.bytes ?? 0),
    fileCount: Number(r.n),
  }))
}

/**
 * When the scheduled reconciliation next runs.
 *
 * Read from BullMQ's own job-scheduler metadata rather than derived as
 * `lastCheckAt + ATTACHMENTS_GC_INTERVAL_MS`: a derived value would get this
 * wrong the moment someone clicks "run check now" — that manual run does not
 * reset the hourly clock, but it would move `lastCheckAt` forward and make a
 * derived next-run look like it moved too. The scheduler's own `next` is
 * authoritative regardless of how many manual or cleanup runs happened in
 * between.
 */
async function nextScheduledCheckAt(): Promise<string | null> {
  const scheduler = await attachmentsGcQueue.getJobScheduler(GC_SCHEDULE_ID)
  return scheduler?.next ? new Date(scheduler.next).toISOString() : null
}

export async function storageSummary(): Promise<StorageSummaryDto> {
  const [sessionTotals] = await db
    .select({ n: sql<number>`count(*)`, bytes: sum(sessionFiles.sizeBytes) })
    .from(sessionFiles)
    .where(isNull(sessionFiles.deletedAt))
  // Idea assets feed the same total the Storage page's cap is measured
  // against — see totalUsage's own comment on why a handed-off asset
  // legitimately counts on both roots at once. Left out, `totalBytes` here
  // would silently stop matching `maxTotalBytes`'s own denominator the
  // moment an idea store existed at all.
  const [ideaTotals] = await db
    .select({ n: sql<number>`count(*)`, bytes: sum(ideaFiles.sizeBytes) })
    .from(ideaFiles)
    .where(isNull(ideaFiles.deletedAt))
  const [sessionsAgg] = await db
    .select({ n: sql<number>`count(distinct ${sessionFiles.sessionId})` })
    .from(sessionFiles)
    .where(isNull(sessionFiles.deletedAt))
  const [openAgg] = await db
    .select({ n: sql<number>`count(*)` })
    .from(storageAnomalies)
    .where(isNull(storageAnomalies.resolvedAt))
  const [lastCheckAt, lastCleanupAt, topSessions, nextCheckAt] = await Promise.all([
    lastGcRunAt((reason) => reason !== 'cleanup'),
    lastGcRunAt((reason) => reason === 'cleanup'),
    topSessionsByBytes(),
    nextScheduledCheckAt(),
  ])

  const sessionBytes = Number(sessionTotals?.bytes ?? 0)
  const sessionFileCount = Number(sessionTotals?.n ?? 0)
  const ideaBytes = Number(ideaTotals?.bytes ?? 0)
  const ideaFileCount = Number(ideaTotals?.n ?? 0)

  return {
    totalBytes: sessionBytes + ideaBytes,
    totalFiles: sessionFileCount + ideaFileCount,
    sessionBytes,
    sessionFiles: sessionFileCount,
    ideaBytes,
    ideaFiles: ideaFileCount,
    sessionCount: Number(sessionsAgg?.n ?? 0),
    maxTotalBytes: env.ATTACHMENTS_TOTAL_MAX_BYTES,
    openAnomalies: Number(openAgg?.n ?? 0),
    lastCheckAt,
    lastCleanupAt,
    topSessions,
    nextCheckAt,
  }
}

export async function listAnomalies(query: AnomalyListQuery): Promise<StorageAnomalyDto[]> {
  const conditions = []
  if (query.class) conditions.push(eq(storageAnomalies.class, query.class))
  if (query.resolved !== undefined) {
    conditions.push(
      query.resolved ? isNotNull(storageAnomalies.resolvedAt) : isNull(storageAnomalies.resolvedAt),
    )
  }
  const rows = await db
    .select()
    .from(storageAnomalies)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(storageAnomalies.lastSeenAt))
  return rows.map(toAnomalyDto)
}

/** Appends rather than overwrites `detail`: that field already carries the
 * diagnostic gc.ts computed (a size/checksum comparison, for instance), and a
 * human's dismissal note is additional context, not a replacement for it. */
export async function resolveAnomaly(id: string, note?: string): Promise<StorageAnomalyDto> {
  const [row] = await db.select().from(storageAnomalies).where(eq(storageAnomalies.id, id)).limit(1)
  if (!row) throw notFound('Anomaly')

  const detail = note ? [row.detail, `Resolved: ${note}`].filter(Boolean).join(' — ') : row.detail
  const [updated] = await db
    .update(storageAnomalies)
    .set({ resolvedAt: new Date(), detail })
    .where(eq(storageAnomalies.id, id))
    .returning()
  if (!updated) throw new Error('Update returned no row')
  return toAnomalyDto(updated)
}

/** Only ever affects rows that are still open — resolving an already-resolved
 * row a second time is a no-op, so there is nothing for a "resolved" filter to
 * usefully narrow here (see schema.ts's anomalyBulkActionSchema). `ids`, when
 * given, is ANDed with `class` rather than replacing it — an operator who
 * selected specific rows in a filtered view expects both to apply. */
export async function bulkResolveAnomalies(action: AnomalyBulkAction): Promise<number> {
  const conditions = [isNull(storageAnomalies.resolvedAt)]
  if (action.class) conditions.push(eq(storageAnomalies.class, action.class))
  if (action.ids && action.ids.length > 0) conditions.push(inArray(storageAnomalies.id, action.ids))
  const detailSuffix = action.note ? ` — Resolved: ${action.note}` : ''
  const rows = await db
    .update(storageAnomalies)
    .set({
      resolvedAt: new Date(),
      ...(action.note && {
        detail: sql`coalesce(${storageAnomalies.detail}, '') || ${detailSuffix}`,
      }),
    })
    .where(and(...conditions))
    .returning({ id: storageAnomalies.id })
  return rows.length
}

// --- per-row and bulk-by-id remediation -------------------------------------
//
// Destructive, unlike resolve/bulkResolveAnomalies above: these delete the
// blob, row or directory an anomaly names. Both go through reconcile.ts's
// remediateAnomaly — the same per-row unit gc.ts's runCleanup uses — never a
// raw filesystem call from here, and never a second implementation of "is
// this still real".

async function requireAnomaly(id: string): Promise<typeof storageAnomalies.$inferSelect> {
  const [row] = await db.select().from(storageAnomalies).where(eq(storageAnomalies.id, id)).limit(1)
  if (!row) throw notFound('Anomaly')
  return row
}

async function remediateAndReload(
  id: string,
  mode: 'delete' | 'recheck',
): Promise<AnomalyRemediationDto> {
  const row = await requireAnomaly(id)
  if (row.resolvedAt) throw conflict('This anomaly is already resolved; nothing to act on')

  const result = await remediateAnomaly(row, mode)
  if (result.touchedSessionId) await syncSessionFiles(result.touchedSessionId)

  const [after] = await db
    .select()
    .from(storageAnomalies)
    .where(eq(storageAnomalies.id, id))
    .limit(1)
  if (!after) throw new Error(`Anomaly ${id} disappeared mid-remediation`)
  return { anomaly: toAnomalyDto(after), outcome: result.outcome, error: result.error }
}

/** Delete whatever this one anomaly's own class calls for — the blob, the
 * row, or the directory — after re-verifying it still holds. */
export async function deleteAnomalyById(id: string): Promise<AnomalyRemediationDto> {
  return remediateAndReload(id, 'delete')
}

/** "Re-run the check" on one row, without deleting anything: a finding that
 * no longer holds is resolved (it fixed itself); one that still holds stays
 * open with its lastSeenAt refreshed, exactly like a full check re-confirming it. */
export async function recheckAnomalyById(id: string): Promise<AnomalyRemediationDto> {
  return remediateAndReload(id, 'recheck')
}

/**
 * Delete every anomaly in an explicit, operator-selected id list — the
 * destructive counterpart to bulkResolveAnomalies's `ids`, for "the rows I
 * selected" rather than a class-wide sweep (that is /storage/cleanup).
 *
 * An id that is not open any more (already resolved, or never existed) is
 * silently absent from the result rather than failing the whole batch over
 * one stale selection — the caller can tell by comparing lengths if it cares.
 */
export async function deleteAnomaliesByIds(ids: string[]): Promise<AnomalyRemediationDto[]> {
  const rows = await db
    .select()
    .from(storageAnomalies)
    .where(and(inArray(storageAnomalies.id, ids), isNull(storageAnomalies.resolvedAt)))
  if (rows.length === 0) return []

  const touchedSessions = new Set<string>()
  const outcomes = new Map<string, { outcome: AnomalyRemediationDto['outcome']; error?: string }>()
  for (const row of rows) {
    const result = await remediateAnomaly(row, 'delete')
    if (result.touchedSessionId) touchedSessions.add(result.touchedSessionId)
    outcomes.set(row.id, { outcome: result.outcome, error: result.error })
  }
  for (const sessionId of touchedSessions) await syncSessionFiles(sessionId)

  const after = await db
    .select()
    .from(storageAnomalies)
    .where(
      inArray(
        storageAnomalies.id,
        rows.map((r) => r.id),
      ),
    )
  const afterById = new Map(after.map((r) => [r.id, r]))

  return rows.map((row) => {
    const fresh = afterById.get(row.id) ?? row
    const outcome = outcomes.get(row.id)
    return {
      anomaly: toAnomalyDto(fresh),
      outcome: outcome?.outcome ?? 'failed',
      error: outcome?.error,
    }
  })
}
