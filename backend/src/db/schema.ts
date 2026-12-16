import { relations, sql } from 'drizzle-orm'
import {
  type AnyPgColumn,
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import type { FileOrigin } from '@/features/attachments/schema'
import type {
  JiraActionContext,
  JiraActionKind,
  JiraActionResult,
  JiraActionState,
  StoredJiraRequest,
} from '@/features/jira/actions-schema'
import type { RequestedMode } from '@/features/sessions/schema'

// --- projects -----------------------------------------------------------------

// A project is cloned from a remote, adopted from a folder in SOURCES_DIR, or
// created empty. All three end up as one directory under PROJECTS_DIR.
export const projectSourceEnum = pgEnum('project_source', ['clone', 'existing', 'empty'])

// 'needs_manual' is the interesting one: a private-repo clone failed, and the
// user has to authenticate over SSH themselves before we can continue.
export const projectStatusEnum = pgEnum('project_status', [
  'pending',
  'cloning',
  'ready',
  'needs_manual',
  'failed',
])

export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    // Directory name under PROJECTS_DIR. Derived from the name, kept stable.
    slug: text('slug').notNull(),
    source: projectSourceEnum('source').notNull(),
    // For 'existing': the folder name under SOURCES_DIR it was adopted from.
    // Kept so the sources listing can mark it as taken.
    sourceName: text('source_name'),
    // Null for 'existing' projects that have no remote configured.
    remoteUrl: text('remote_url'),
    // Which key to authenticate the clone with. Null uses ssh's own defaults.
    sshKeyId: uuid('ssh_key_id').references(() => sshKeys.id, { onDelete: 'set null' }),
    defaultBranch: text('default_branch'),
    status: projectStatusEnum('status').notNull().default('pending'),
    // Populated when status is 'needs_manual' or 'failed'.
    lastError: text('last_error'),
    // Commands we hand the user to run over SSH to resolve auth themselves.
    recoveryCommands: jsonb('recovery_commands').$type<string[]>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('projects_slug_key').on(t.slug), index('projects_status_idx').on(t.status)],
)

// --- ssh keys -----------------------------------------------------------------

// Only the public half is stored. The private key lives on disk at 0600 and its
// path is recorded here, so a database dump never contains key material and the
// API has nothing private to leak.
export const sshKeys = pgTable(
  'ssh_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    comment: text('comment'),
    publicKey: text('public_key').notNull(),
    fingerprint: text('fingerprint').notNull(),
    privateKeyPath: text('private_key_path').notNull(),
    // Result of the last connectivity test, so the UI can say whether the key
    // has actually been authorised on the host yet.
    lastTestedAt: timestamp('last_tested_at', { withTimezone: true }),
    lastTestHost: text('last_test_host'),
    lastTestOk: boolean('last_test_ok'),
    lastTestMessage: text('last_test_message'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('ssh_keys_name_key').on(t.name)],
)

// --- library assignments ------------------------------------------------------

// Agents and skills are markdown in LIBRARY_DIR, not rows. This table records
// only which of them a project uses, so the prompt bodies stay in files where
// they can be edited and diffed.
export const libraryKindEnum = pgEnum('library_kind', ['agent', 'skill'])

export const projectLibraryItems = pgTable(
  'project_library_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    kind: libraryKindEnum('kind').notNull(),
    // Library item name, e.g. 'orchestrator' or 'testing'.
    name: text('name').notNull(),
    // Per-project overrides applied on top of the file's frontmatter
    // (model, effort, tools, maxTurns). Null means use the file as-is.
    overrides: jsonb('overrides').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('project_library_items_key').on(t.projectId, t.kind, t.name),
    index('project_library_items_project_idx').on(t.projectId),
  ],
)

// --- sessions -----------------------------------------------------------------

export const sessionStatusEnum = pgEnum('session_status', [
  'idle',
  'queued',
  'running',
  'interrupted',
  'completed',
  'failed',
])

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    title: text('title'),
    status: sessionStatusEnum('status').notNull().default('idle'),

    // Which agent drives the main thread. Must be a role:orchestrator agent.
    orchestrator: text('orchestrator'),

    // Git isolation. Null on non-git projects, where sessions share repo/.
    worktreePath: text('worktree_path'),
    branch: text('branch'),

    // What the worktree above was actually cut from. All three stay null on
    // the shared-checkout path (worktree creation failed, or the project is
    // not a git repo at all) — a base branch on a session that never got its
    // own worktree would describe code it is not actually running.
    baseBranch: text('base_branch'),
    baseSha: text('base_sha'),
    // Why the base may be stale: no remote, the network being down, a
    // rejected key, or the branch missing from the remote. Its own column
    // rather than lastError, because session-run.worker.ts clears lastError
    // to null at the start of every turn — this note would last one turn and
    // then silently vanish.
    baseNote: text('base_note'),

    // The Agent SDK's own session id, needed to resume after a worker restart.
    sdkSessionId: text('sdk_session_id'),

    // Caps for this session, passed through to the SDK.
    maxBudgetUsd: integer('max_budget_usd'),
    lastError: text('last_error'),

    // Rolling totals across every turn, from each run's result message.
    totalCostUsd: doublePrecision('total_cost_usd').notNull().default(0),
    // Next seq to hand out. Kept on the session so a turn can allocate without
    // a max(seq) scan, and so gaps never appear after a failed insert.
    nextSeq: integer('next_seq').notNull().default(0),

    // Touched by a timer inside a running turn. Proves the *worker process* is
    // alive and holding the turn — not that the agent itself is making
    // progress. Exists because updatedAt freezes the moment the turn is
    // claimed, so a healthy 40-minute turn and a worker that died mid-turn
    // are otherwise indistinguishable from the row alone.
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),

    // When a turn last ended with a result for the operator to look at — set
    // to now() by every write that moves status to 'completed', 'failed' or
    // 'interrupted' (session-run.worker.ts's setStatus, turn-reconcile's own
    // direct write), and left untouched by a move to 'idle'/'queued'/'running'.
    // Null on every session that predates this column: there is no backfill,
    // deliberately, so an upgrade does not retroactively declare a pile of old
    // sessions "unchecked" (see "Unchecked results" in backend/README.md).
    settledAt: timestamp('settled_at', { withTimezone: true }),
    // When the operator last opened this session (POST /sessions/{id}/seen).
    // Same no-backfill reasoning as settledAt above.
    seenAt: timestamp('seen_at', { withTimezone: true }),
    // The operator's own "come back to this" mark (PUT/DELETE
    // /sessions/{id}/flag). Unlike `unchecked` above, nothing ever clears it
    // on its own — not opening the session, not a new turn — because the
    // point is a reminder that outlives having already looked.
    flaggedAt: timestamp('flagged_at', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('sessions_project_idx').on(t.projectId),
    index('sessions_status_idx').on(t.status),
    // Only 'running' sessions have a heartbeat worth scanning for — a stalled
    // watchdog query over every idle/completed session would be pure waste.
    index('sessions_heartbeat_idx').on(t.heartbeatAt).where(sql`${t.status} = 'running'`),
  ],
)

// --- messages -----------------------------------------------------------------

// A board switches on this exhaustively, so it is a pgEnum rather than text: an
// unconstrained column that silently gained a fourteenth value is how a card
// ends up stuck in a column forever instead of the switch failing loudly.
export const turnOutcomeEnum = pgEnum('turn_outcome', [
  'completed',
  'stopped_turn_limit',
  'stopped_api_error',
  'stopped_execution_error',
  'stopped_over_budget',
  'failed',
  'stalled',
  'continuing',
  'drained',
  'interrupted',
  'unknown',
  'abandoned',
  'stranded',
])

// What became of a prompt sent while a turn was already running and handed to
// that turn rather than waiting for its own. A pgEnum for the same reason
// turn_outcome is one: the transcript switches on it exhaustively.
//   steering  — pushed into the running turn, the agent has not read it yet
//   delivered — the agent read it inside that turn
//   unread    — the run stopped (Stop, a failure) before the agent read it; it
//               stays in history and never runs on its own
export const promptDeliveryEnum = pgEnum('prompt_delivery', ['steering', 'delivered', 'unread'])

// Every SDK message, verbatim. This is the source of truth for history, not the
// JSONL files Claude Code writes to disk: those are keyed to filesystem paths
// and are an internal format.
export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    // Monotonic per session, so the stream can be replayed in order and a
    // reconnecting client can ask for everything after a known point.
    seq: integer('seq').notNull(),
    // SDK message type: 'assistant' | 'user' | 'system' | 'result' | ... plus
    // two of ours: 'prompt' for a message the human typed, and
    // 'compact_context' for the summary a compacted session starts from (seq 0,
    // never pending; see features/sessions/compaction.ts). The SDK never emits
    // either, so they cannot be confused.
    type: text('type').notNull(),
    // True on a 'prompt' row that no turn has answered yet. This is the queue of
    // messages sent while a turn was already running.
    pending: boolean('pending').notNull().default(false),
    // Set when the message came from inside a subagent's context.
    parentToolUseId: text('parent_tool_use_id'),
    // Collapsed-row heading, derived from the SDK's own signals at write time
    // (task_started.description, task_progress.summary, tool_use_summary) and
    // stored so history renders identically without re-deriving it.
    title: text('title'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    // The prompt whose turn wrote this row, stamped by the worker at insert.
    // Seq alone cannot say: a message sent mid-turn is a prompt row with a seq
    // in the middle of the running turn's events, and a background task can
    // report after its turn closed. Null on a prompt row itself, on anything
    // written outside a turn, and on every row from before this column.
    //
    // No foreign key on purpose: both rows always belong to the same session
    // and go with it on its cascade, and an ON DELETE action here would need
    // its own index to keep session deletes from scanning the table per row —
    // the cost continuesMessageId below documents.
    turnId: uuid('turn_id'),

    // The five columns below are meaningful only on a 'prompt' row — the same
    // "nullable and only meaningful for one type" shape `pending` above and
    // session_files.announcedSeq already have.
    //
    // Stamped when a turn claims this prompt.
    turnStartedAt: timestamp('turn_started_at', { withTimezone: true }),
    // Null means no verdict has been rendered yet — that null-ness *is* the
    // state machine. Nothing derives a turn's state from timestamp
    // arithmetic against turnStartedAt; it is read as present-or-absent only.
    turnEndedAt: timestamp('turn_ended_at', { withTimezone: true }),
    turnOutcome: turnOutcomeEnum('turn_outcome'),
    // The human-readable sentence. Its own column rather than a read of
    // sessions.lastError, because the next turn's claim resets lastError to
    // null — exactly the trap sessions.baseNote already documents above, and
    // for the same reason.
    turnDetail: text('turn_detail'),
    // Set on an auto-continuation prompt to point at the prompt whose turn
    // spawned it, so a continuation chain is reconstructible from the
    // transcript alone, with no live observer required.
    continuesMessageId: uuid('continues_message_id').references((): AnyPgColumn => messages.id, {
      onDelete: 'set null',
    }),
    // A prompt sent mid-turn and handed to the running turn instead of getting
    // a turn of its own (see promptDeliveryEnum above). Null on every prompt
    // that ran — or waits to run — as its own turn, and on every other row.
    delivery: promptDeliveryEnum('delivery'),
    // The prompt whose running turn this one was handed to. No foreign key,
    // for the reason turnId gives: same session, same cascade.
    steeredIntoId: uuid('steered_into_id'),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('messages_session_seq_key').on(t.sessionId, t.seq),
    // Finding turns that were claimed but never rendered a verdict.
    index('messages_turn_open_idx')
      .on(t.sessionId)
      .where(sql`${t.turnStartedAt} is not null and ${t.turnEndedAt} is null`),
    // Finding abandoned prompts. Also helps the existing pendingFor query,
    // which scans today.
    index('messages_pending_idx').on(t.sessionId).where(sql`${t.pending}`),
    // The usage page (features/system/usage.ts) reads only the single newest
    // rate_limit_event row to report observed plan-limit utilization. Without
    // this, that lookup would seq-scan the whole table — ~160k rows and
    // growing, with no other index on `type` — on every request.
    index('messages_rate_limit_idx').on(t.createdAt).where(sql`${t.type} = 'rate_limit_event'`),
    // Backs the ON DELETE SET NULL above. Without it, every deleted message
    // made Postgres scan the whole table for rows continuing it, so deleting
    // a project with ~170k messages took hours. Partial: only auto-continuation
    // prompts set this column, and the set-null lookup (`= <id>`) never
    // matches a null, so the index can skip the null majority entirely.
    index('messages_continues_message_idx')
      .on(t.continuesMessageId)
      .where(sql`${t.continuesMessageId} is not null`),
    // A session's prompts, newest first: what every stream connect asks for
    // (recentTurns, sessions/service.ts) and what the Telegram bot's catch-up
    // reads. Prompts are a sliver of a session's rows, so without this the
    // walk back over messages_session_seq_key reads every tool call and result
    // in between, on every connect of every tab. Partial, for the same reason.
    index('messages_prompt_seq_idx').on(t.sessionId, t.seq).where(sql`${t.type} = 'prompt'`),
  ],
)

// --- session files --------------------------------------------------------

// 'missing' is set by the GC job when a row's blob is gone from disk (a
// dangling row — see storage_anomalies below); the manifest and the per-turn
// announcement both omit it, so an agent is never pointed at a Read that will
// fail. 'unreadable' exists for a file that later turns out to be unopenable
// (e.g. corrupt on disk); nothing sets it at upload time today.
export const sessionFileStatusEnum = pgEnum('session_file_status', [
  'ready',
  'missing',
  'unreadable',
])

// One row per uploaded file. Bytes live on disk (see features/attachments/
// storage.ts); this is metadata only — Postgres never holds a blob.
export const sessionFiles = pgTable(
  'session_files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    // The name the human uploaded. Never used to build a path — see
    // storedName — so it can hold anything, including characters that would
    // be unsafe on disk.
    originalFilename: text('original_filename').notNull(),
    // The on-disk basename: `<file-uuid>-<sanitized-name>`. Generated, never
    // derived from user input directly, which is what keeps a `.claude`
    // subdirectory from ever being possible inside an uploads dir (see the
    // `.claude` trap in runner-options.ts).
    storedName: text('stored_name').notNull(),
    // Sniffed from content server-side, never the client's declared type and
    // never the extension alone. See features/attachments/sniff.ts.
    mimeType: text('mime_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    checksum: text('checksum').notNull(),
    status: sessionFileStatusEnum('status').notNull().default('ready'),
    // Line count for text-ish files, page count for PDFs — computed once
    // while the upload streams to disk (or, for PDFs, in one bounded extra
    // read right after) and cached here. The alternative — recomputing them
    // by re-reading every file's bytes each time ATTACHMENTS.md regenerates,
    // which happens on every upload and delete — would turn every mutation
    // into an O(session size) disk read.
    lineCount: integer('line_count'),
    pageCount: integer('page_count'),
    // Null until a turn has told the agent about this file. Set once, at
    // announcement time, by session-run.worker.ts — never diffed from a
    // timestamp, which would break on an interrupted turn, the auto-recovery
    // continuation path, or several messages queued during a long turn.
    announcedSeq: integer('announced_seq'),
    // Where the file came from when a person did not upload it by hand (today:
    // a Jira task saved as Markdown). Null for an ordinary upload. Read back
    // through parseFileOrigin, never cast: it is JSON, and a row written by a
    // version that knew more kinds than this one must degrade to "no origin".
    origin: jsonb('origin').$type<FileOrigin>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // Soft delete: a user-deleted file keeps its row so a past message that
    // referenced it (see message_files) still resolves to something instead
    // of a broken join, and so its checksum can be re-uploaded later without
    // colliding with a row that no longer represents a real file.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [
    index('session_files_session_idx').on(t.sessionId),
    // Dedup is scoped to a session, and only among files still present — a
    // deleted file's checksum must not block re-adding the same content
    // later. A partial unique index expresses that at the database level
    // rather than only in the service layer's check-then-insert.
    uniqueIndex('session_files_session_checksum_key')
      .on(t.sessionId, t.checksum)
      .where(sql`${t.deletedAt} is null`),
  ],
)

// Which turn first surfaced a file to the agent — "attached at turn N" made
// explicit, for the UI paperclip, and the one place a message can still name
// a file whose row was later hard-deleted (gc.ts's cleanup can remove a
// dangling_row or a checksum_mismatch outright — see reconcile.ts). Populated
// by session-run.worker.ts when it stamps announcedSeq, linking the prompt
// message that carried the announcement to every file it just announced. The
// worker itself never reads this table back — it reads announcedSeq on the
// file row to decide what is new. One consumer per fact.
//
// `fileId` is nullable, ON DELETE SET NULL rather than cascade: a cascade
// here is what used to leave a message with nothing at all to say about an
// attachment whose row cleanup later removed (acceptance criterion 11 — "a
// message referencing an attachment whose row was cleaned up still renders,
// showing a 'file removed' placeholder" — had no way to hold with the link
// itself gone too). `originalFilename` is denormalised alongside it for the
// same reason: once fileId is null, it is the only thing left that can still
// say *which* file this was — nullable because a schema migration cannot
// retroactively know a name for a link created before this column existed.
export const messageFiles = pgTable(
  'message_files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    fileId: uuid('file_id').references(() => sessionFiles.id, { onDelete: 'set null' }),
    originalFilename: text('original_filename'),
    // Denormalised next to originalFilename for the same reason: once fileId is
    // null this is all that still says the chip was Jira task AB-1234 and not
    // just a file with a similar name. Copied from session_files.origin when
    // the turn announces the file.
    origin: jsonb('origin').$type<FileOrigin>(),
  },
  (t) => [
    index('message_files_message_idx').on(t.messageId),
    // Only meaningful while fileId is still live: several links for the same
    // message legitimately end up with a null fileId once cleanup clears it,
    // and Postgres already treats NULLs as distinct in a unique index, so the
    // WHERE is what keeps the original one-link-per-file guarantee for the
    // case that still matters without also forbidding that.
    uniqueIndex('message_files_message_file_key')
      .on(t.messageId, t.fileId)
      .where(sql`${t.fileId} is not null`),
    // Backs fileId's ON DELETE SET NULL: the key above leads with messageId,
    // so it cannot answer "which links point at this file" for a deleted
    // session_files row (one per attachment of every deleted session).
    index('message_files_file_idx').on(t.fileId),
  ],
)

// --- storage anomalies -----------------------------------------------------

// Two storage roots now feed this table (sessions, ideas), each producing
// anomalies keyed either by path or by row:
//   orphan_blob             bytes on disk with no DB row, either root
//   dangling_row            a session_files row whose blob is missing
//   orphan_session_dir      a session storage-root dir with no matching
//                           session row
//   checksum_mismatch       a session_files row's size/checksum disagrees
//                           with the file on disk
//   orphan_idea_dir         an idea storage-root dir with no matching idea row
//   idea_dangling_row       an idea_files row whose blob is missing
//   idea_checksum_mismatch  an idea_files row's size/checksum disagrees with
//                           the file on disk
//
// orphan_blob generalises across both roots unchanged, because it is keyed on
// `path` and paths are globally unique regardless of which root they live
// under. The two row-keyed classes per root cannot generalise the same way:
// they are keyed on (class, fileId) and remediation deletes from a specific
// table (session_files vs idea_files), so each root needs its own class to
// discriminate. Carrying that in `class` rather than in a new column is the
// cheapest place to put it — class is already half of both unique keys below
// and half of every remediation branch in gc.ts.
export const storageAnomalyClassEnum = pgEnum('storage_anomaly_class', [
  'orphan_blob',
  'dangling_row',
  'orphan_session_dir',
  'checksum_mismatch',
  'orphan_idea_dir',
  'idea_dangling_row',
  'idea_checksum_mismatch',
])

// Persisted rather than computed on page load, so the page is instant and so
// an anomaly seen on three consecutive runs reads differently from one seen
// once mid-upload. Not deleted when it disappears — resolvedAt is set instead
// — so a flapping problem stays visible in history.
//
// sessionId and fileId carry no foreign key on purpose: for the orphan
// classes (orphan_blob, orphan_session_dir, orphan_idea_dir) the whole point
// is that the session, idea or file they'd reference may not exist any more,
// or never matched one to begin with.
export const storageAnomalies = pgTable(
  'storage_anomalies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    class: storageAnomalyClassEnum('class').notNull(),
    sessionId: uuid('session_id'),
    fileId: uuid('file_id'),
    path: text('path'),
    originalFilename: text('original_filename'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    detail: text('detail'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [
    index('storage_anomalies_class_idx').on(t.class),
    index('storage_anomalies_session_idx').on(t.sessionId),
    // Two upsert keys, one per identity a class is found by: orphan_blob and
    // orphan_session_dir are filesystem-keyed (no row, so path is what
    // repeats across runs); dangling_row and checksum_mismatch are row-keyed
    // (path may be absent or wrong, so fileId is what repeats). Postgres
    // never treats two NULLs as colliding in a unique index, so a class that
    // truly always leaves the other column NULL can never spuriously conflict
    // on it. That does NOT cover orphan_blob: gc.ts fills fileId in for every
    // blob whose on-disk name carries a uuid prefix, which is the normal
    // case, not the NULL one — so two orphan blobs that share a file id under
    // different paths satisfy this index and collide on class_file_key. See
    // upsertAnomaly in gc.ts for how that collision is arbitrated.
    uniqueIndex('storage_anomalies_class_path_key').on(t.class, t.path),
    uniqueIndex('storage_anomalies_class_file_key').on(t.class, t.fileId),
  ],
)

// --- ideas ----------------------------------------------------------------------

// A per-project kanban board. Dropping a card into 'selected_for_development'
// is what a background sweep watches for to start a handoff; every other
// status is either not yet ready for that (backlog, todo) or already past it
// (in_progress_dev, verification, done).
export const ideaStatusEnum = pgEnum('idea_status', [
  'backlog',
  'todo',
  'selected_for_development',
  'in_progress_dev',
  'verification',
  'done',
])

export const ideas = pgTable(
  'ideas',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    status: ideaStatusEnum('status').notNull().default('backlog'),
    // Where this card sits within its column — board placement, nothing to do
    // with block reading order (see idea_blocks.seq below). A plain float so
    // a drag lands between its new neighbours at their midpoint, and moving
    // one card never has to renumber the rest of the column.
    boardPosition: doublePrecision('board_position').notNull(),
    // Set at handoff, when the idea is picked off 'selected_for_development'
    // and a session is created for it; null before that. ON DELETE SET NULL:
    // deleting the session must not delete the idea — the card keeps its
    // history (its runs, prompts, comments) even once the session backing it
    // is gone.
    sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    // These three mirror what createSession accepts, because the session is
    // created lazily at handoff rather than when the idea is — they have to
    // be chosen up front, on the card, before there is a session to hold them.
    orchestrator: text('orchestrator'),
    baseBranch: text('base_branch'),
    maxBudgetUsd: integer('max_budget_usd'),
    // Next seq to hand out for this idea's blocks. Modelled deliberately on
    // sessions.nextSeq above, for the identical reason: kept on the row so an
    // insert can allocate without a max(seq) scan, and so a failed insert
    // never leaves a gap that a reader would mistake for a missing block.
    nextSeq: integer('next_seq').notNull().default(0),
    // Why a handoff could not proceed (prompt generation failed, no session
    // could be created, ...) — surfaced on the card so the user knows why it
    // is stuck rather than it silently not advancing.
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('ideas_project_idx').on(t.projectId),
    // The board's only read shape: every idea for a project, grouped by
    // column and ordered within it.
    index('ideas_project_status_idx').on(t.projectId, t.status, t.boardPosition),
    // Backs sessionId's ON DELETE SET NULL, which runs once per deleted session.
    index('ideas_session_idx').on(t.sessionId),
  ],
)

// A container the user drops blocks into on the canvas; it becomes a heading
// when the canvas is serialized into a prompt.
export const ideaGroups = pgTable(
  'idea_groups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ideaId: uuid('idea_id')
      .notNull()
      .references(() => ideas.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    title: text('title').notNull(),
    x: doublePrecision('x').notNull().default(0),
    y: doublePrecision('y').notNull().default(0),
    w: doublePrecision('w'),
    h: doublePrecision('h'),
  },
  (t) => [index('idea_groups_idea_idx').on(t.ideaId)],
)

export const ideaBlockKindEnum = pgEnum('idea_block_kind', [
  'note',
  'requirement',
  'example',
  'link',
  'image',
])

// `seq` is reading order, and is what the prompt serializer sorts by; `x`/`y`
// are presentation only, and the serializer never sees them. A single column
// cannot be both a place on a plane and a place in a sequence — if it tried,
// nudging a card four pixels would silently reorder the generated prompt.
export const ideaBlocks = pgTable(
  'idea_blocks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ideaId: uuid('idea_id')
      .notNull()
      .references(() => ideas.id, { onDelete: 'cascade' }),
    // ON DELETE SET NULL: deleting a group must not delete the blocks it
    // contains — they fall back to ungrouped rather than disappearing.
    groupId: uuid('group_id').references(() => ideaGroups.id, { onDelete: 'set null' }),
    seq: integer('seq').notNull(),
    kind: ideaBlockKindEnum('kind').notNull(),
    body: text('body').notNull(),
    meta: jsonb('meta').$type<Record<string, unknown>>(),
    x: doublePrecision('x').notNull().default(0),
    y: doublePrecision('y').notNull().default(0),
    w: doublePrecision('w'),
    h: doublePrecision('h'),
  },
  (t) => [
    // Mirrors messages_session_seq_key above: one reading-order slot per idea.
    uniqueIndex('idea_blocks_idea_seq_key').on(t.ideaId, t.seq),
    index('idea_blocks_idea_idx').on(t.ideaId),
    // Backs groupId's ON DELETE SET NULL, which runs once per deleted group.
    index('idea_blocks_group_idx').on(t.groupId),
  ],
)

export const ideaComments = pgTable(
  'idea_comments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ideaId: uuid('idea_id')
      .notNull()
      .references(() => ideas.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // Set when a follow-up prompt has folded this comment in — stamped at
    // enqueue time, in the same transaction that computes that prompt's
    // digest, so a comment can never be folded-in-but-unmarked or
    // marked-but-unfolded.
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (t) => [index('idea_comments_idea_idx').on(t.ideaId)],
)

export const ideaPromptKindEnum = pgEnum('idea_prompt_kind', ['initial', 'followup'])

export const ideaPromptStatusEnum = pgEnum('idea_prompt_status', ['pending', 'ready', 'failed'])

export const ideaPrompts = pgTable(
  'idea_prompts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ideaId: uuid('idea_id')
      .notNull()
      .references(() => ideas.id, { onDelete: 'cascade' }),
    kind: ideaPromptKindEnum('kind').notNull(),
    // The exact deterministic serialization of the canvas the model was
    // given — stored so a regeneration is reproducible, and so the worker
    // never has to re-read the canvas to know what a past prompt was built
    // from.
    sourceDigest: text('source_digest').notNull(),
    generatedTitle: text('generated_title'),
    generatedText: text('generated_text'),
    // Decisions the generator made on the user's behalf. Agents in this
    // system cannot stop mid-turn to ask, so whatever the canvas left
    // underspecified gets recorded here instead of silently guessed.
    assumptions: jsonb('assumptions').$type<string[]>(),
    model: text('model'),
    costUsd: doublePrecision('cost_usd'),
    status: ideaPromptStatusEnum('status').notNull().default('pending'),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [index('idea_prompts_idea_idx').on(t.ideaId)],
)

export const ideaRunStatusEnum = pgEnum('idea_run_status', [
  'generating',
  'dispatching',
  'running',
  'closed',
])

export const ideaRunOutcomeEnum = pgEnum('idea_run_outcome', [
  'finished',
  'needs_attention',
  'interrupted',
  'superseded',
  'session_deleted',
])

// One row per handoff of an idea into a session — the durable record that
// answers "has the work for this idea stopped, and how".
export const ideaRuns = pgTable(
  'idea_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ideaId: uuid('idea_id')
      .notNull()
      .references(() => ideas.id, { onDelete: 'cascade' }),
    sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    promptId: uuid('prompt_id').references(() => ideaPrompts.id, { onDelete: 'set null' }),
    // messages cascade-deletes with its session, so cascading here too would
    // erase this attribution record whenever a session is deleted — the same
    // reasoning already written on message_files.fileId above.
    promptMessageId: uuid('prompt_message_id').references(() => messages.id, {
      onDelete: 'set null',
    }),
    kind: ideaPromptKindEnum('kind').notNull(),
    status: ideaRunStatusEnum('status').notNull().default('generating'),
    outcome: ideaRunOutcomeEnum('outcome'),
    detail: text('detail'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => [
    index('idea_runs_idea_idx').on(t.ideaId),
    index('idea_runs_session_idx').on(t.sessionId),
    // These two back the ON DELETE SET NULL on promptId and promptMessageId.
    // promptMessageId's runs once per deleted message, so without an index
    // every message deleted alongside a session scanned this whole table.
    index('idea_runs_prompt_idx').on(t.promptId),
    index('idea_runs_prompt_message_idx').on(t.promptMessageId),
    // Makes two concurrent handoffs of one idea impossible in the database,
    // rather than in a check-then-insert race: at most one row per idea may
    // have a null endedAt at a time. The same pattern as
    // session_files_session_checksum_key and message_files_message_file_key
    // above — a partial unique index encoding "only while this is still the
    // live one".
    uniqueIndex('idea_runs_open_key').on(t.ideaId).where(sql`${t.endedAt} is null`),
  ],
)

// Idea-owned uploaded assets — structurally a mirror of session_files above;
// read its comments first, since the same reasoning applies field for field
// with ideaId standing in for sessionId. Deliberately no announcedSeq:
// announcement is a session concept, and an idea's files are copied into the
// session created at handoff and announced from there, not from this table.
export const ideaFiles = pgTable(
  'idea_files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ideaId: uuid('idea_id')
      .notNull()
      .references(() => ideas.id, { onDelete: 'cascade' }),
    originalFilename: text('original_filename').notNull(),
    storedName: text('stored_name').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    checksum: text('checksum').notNull(),
    // Reuses session_file_status rather than a near-identical second enum:
    // the three states mean exactly the same thing here, and a duplicate
    // enum would just be two vocabularies for one concept.
    status: sessionFileStatusEnum('status').notNull().default('ready'),
    lineCount: integer('line_count'),
    pageCount: integer('page_count'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [
    index('idea_files_idea_idx').on(t.ideaId),
    // Mirrors session_files_session_checksum_key above.
    uniqueIndex('idea_files_idea_checksum_key')
      .on(t.ideaId, t.checksum)
      .where(sql`${t.deletedAt} is null`),
  ],
)

// --- automations ------------------------------------------------------------
//
// Per-project, cron-scheduled prompts. Every firing creates a BRAND-NEW
// session — never a reuse or an append of an earlier automation-created one,
// even if that one is still open or running — so there is no `sessionId`
// column here the way `ideas.sessionId` lazily holds one: the session-linking
// pattern is instead `automationRuns` below, which mirrors `ideaRuns` above on
// purpose (read that table's own header first; the two are structurally the
// same idea — "one row per time this thing dispatched into a session" — with
// a sweep in place of a board move as the trigger). See backend/README.md's
// own "Automations" section for the scheduler story this table feeds.

export const automationRunStatusEnum = pgEnum('automation_run_status', [
  'dispatching',
  'dispatched',
  'failed',
])

export const automations = pgTable(
  'automations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    prompt: text('prompt').notNull(),
    // A standard 5-field cron expression — the single source of truth for
    // this automation's schedule. No preset columns ("every day at",
    // "every hour"): a preset is a UI convenience for building this string,
    // never a second representation of the schedule for this table to keep
    // in sync with it.
    cron: text('cron').notNull(),
    // The IANA zone `cron` is evaluated in — a schedule with no zone is
    // ambiguous the moment a host or an operator crosses one.
    timezone: text('timezone').notNull(),
    paused: boolean('paused').notNull().default(false),
    // These three mirror what createSession accepts, same reasoning as
    // ideas.orchestrator/baseBranch/maxBudgetUsd above: the session is
    // created lazily, at each firing, rather than once up front, so they
    // have to live here instead of on a session row that does not exist yet.
    // Unlike an idea, though, createSession refuses to create a session
    // with no orchestrator at all (features/sessions/service.ts), and an
    // automation has no human in the loop to hit that 400 and fix it on the
    // next click — so orchestrator is required here, not nullable.
    orchestrator: text('orchestrator').notNull(),
    baseBranch: text('base_branch'),
    maxBudgetUsd: integer('max_budget_usd'),
    // The next due instant, or null exactly while paused — "paused" is a
    // WHERE clause, not a second flag the sweep has to cross-check against
    // this column. See backend/README.md's "Automations" section for why a
    // stored next_run_at (rather than re-deriving it from cron on every
    // tick) is what lets an edit or a delete take effect with no Redis
    // reconciliation of its own.
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    // The scheduled instant of the most recent firing — not "whenever the
    // sweep happened to run", the same distinction learningRuns.windowEnd
    // draws against "whenever the worker got around to it".
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('automations_project_idx').on(t.projectId),
    // The sweep's one read shape: every automation due to fire, right now,
    // that is not paused. A plain index on next_run_at would also have to
    // filter paused rows out of every row it returned; this partial index
    // means a paused automation is never even in the index for that query to
    // find, not merely excluded from its result.
    index('automations_due_idx').on(t.nextRunAt).where(sql`${t.paused} = false`),
  ],
)

// One row per firing — the durable session link, mirroring idea_runs above
// field for field (see that table's own comment for why that shape, not a
// fresh one, is the right model here). `scheduledFor` is this run's own
// identity within its automation: automation_runs_occurrence_key below is
// what makes "fire this exact cron occurrence twice" a database-level
// impossibility rather than a check-then-insert race the sweep would have to
// get right on its own.
export const automationRuns = pgTable(
  'automation_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    automationId: uuid('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    // ON DELETE SET NULL: deleting a session must not delete the run record
    // that explains what it was for — same reasoning as idea_runs.sessionId.
    sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    // messages cascade-deletes with its session, so cascading here too would
    // erase this attribution record whenever a session is deleted — mirrors
    // idea_runs.promptMessageId's identical comment above.
    promptMessageId: uuid('prompt_message_id').references(() => messages.id, {
      onDelete: 'set null',
    }),
    // The cron occurrence this run fired for — the due instant read at claim
    // time, never "now": see automation_runs_occurrence_key below.
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }).notNull(),
    // Snapshot of the prompt actually sent, taken from the automation row at
    // the moment this run claimed it — not a live join to automations.prompt,
    // which a later edit would otherwise rewrite retroactively under this
    // row's feet.
    prompt: text('prompt').notNull(),
    status: automationRunStatusEnum('status').notNull().default('dispatching'),
    // A human-readable sentence, set only when status = 'failed'.
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('automation_runs_automation_idx').on(t.automationId),
    index('automation_runs_session_idx').on(t.sessionId),
    // Backs promptMessageId's ON DELETE SET NULL, which runs once per deleted
    // message — the same reason as idea_runs_prompt_message_idx.
    index('automation_runs_prompt_message_idx').on(t.promptMessageId),
    // The database-level guard against firing one occurrence twice — two
    // sweeps landing on the same due automation at once (or a redelivered
    // tick) always converge on exactly one INSERT succeeding and the other
    // catching a clean unique-violation skip (lib/errors.ts's
    // isUniqueViolation), the identical discipline idea_runs_open_key
    // documents for a different race.
    uniqueIndex('automation_runs_occurrence_key').on(t.automationId, t.scheduledFor),
  ],
)

// --- system settings -----------------------------------------------------

// A small key/value store for admin-configurable overrides, plus small bits
// of server-side state, that do not merit a column or a table of their own —
// see features/system/settings.ts for the key that lives here today
// (max_concurrent_sessions), and features/notifications/schema.ts for
// notifications_read_through, the single read-through watermark the in-app
// notifications bell persists (there being no users/auth in this app, "per
// installation" is as granular as its read state gets), and
// features/updates/schema.ts for update_check, what the worker's hourly
// "is a newer release out" check last found and which version it has already
// announced in that bell. "No row" means "use
// the built-in default" rather than an invalid state, following the same
// absent-means-default model features/system/prompts.ts already uses for a
// saved-file-vs-fallback prompt: a reset deletes the row instead of writing
// the default value back into it, so the default stays one thing (a constant
// in the code / an env var) rather than a copy that can drift from it.
export const systemSettings = pgTable('system_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

// --- learning: runs, suggestions, versions ---------------------------------
//
// A background job reviews every session in a rolling 24h window
// and proposes library changes. Nothing here ever writes agents/skills
// directly — see library_suggestions below — this is purely "what the job
// found" plus the human decision over it.

export const learningRunTriggerEnum = pgEnum('learning_run_trigger', ['scheduled', 'manual'])

export const learningRunStatusEnum = pgEnum('learning_run_status', [
  'queued',
  'running',
  'completed',
  'failed',
])

// One row per learning job run, across every project (the job is global, not
// per-project — see backend/README.md's feature description). `windowStart`/
// `windowEnd` are the 24h of session activity this run actually reviewed,
// recorded on the row rather than derived from createdAt so a late-firing
// scheduled run (worker was down, a prior run overran) still reports the
// window it reviewed, not the window it merely started in.
export const learningRuns = pgTable(
  'learning_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    trigger: learningRunTriggerEnum('trigger').notNull(),
    status: learningRunStatusEnum('status').notNull().default('queued'),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    windowEnd: timestamp('window_end', { withTimezone: true }).notNull(),
    sessionsAnalyzed: integer('sessions_analyzed').notNull().default(0),
    suggestionsCreated: integer('suggestions_created').notNull().default(0),
    duplicatesSkipped: integer('duplicates_skipped').notNull().default(0),
    costUsd: doublePrecision('cost_usd').notNull().default(0),
    error: text('error'),
    // Together, these two let features/learning/stale.ts's reconcileLostJobs
    // tell three situations with the same surface shape ('queued', BullMQ job
    // missing) apart, which plain `createdAt` cannot: a row whose enqueue was
    // never even attempted (only reachable by a row inserted some other way
    // than createLearningRun — today, only a test fixture) is lost
    // immediately; a row whose enqueue call already confirmed success is also
    // lost immediately the moment its job disappears (nothing to race against
    // any more — the job existed and is now gone, full stop); only a row in
    // between — an attempt recorded, no confirmation yet — gets a grace
    // period, for the gap between createLearningRun's own INSERT and its
    // enqueue call actually reaching Redis (a concurrent sweep could land in
    // that exact gap) or, further out, a worker that crashed inside it.
    //
    // Set once, in the exact same INSERT that creates the row — never by
    // anything else — so there is no gap in which a concurrent sweep could
    // observe the row at all without this already being set.
    enqueueAttemptedAt: timestamp('enqueue_attempted_at', { withTimezone: true }),
    // Set by a follow-up UPDATE, only once `enqueueLearningRun` itself has
    // returned successfully — i.e. only once BullMQ has actually confirmed
    // the job exists. Never unset again.
    enqueuedAt: timestamp('enqueued_at', { withTimezone: true }),
    // The learning run's own liveness signal, mirroring sessions.heartbeatAt
    // — nothing reads it yet, but the column belongs on the row that will
    // need it, not bolted on by a later migration.
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // At most one run may be queued or running at a time, enforced by
    // Postgres rather than a check-then-insert race (the identical reasoning
    // idea_runs_open_key and session_files_session_checksum_key already give
    // above). The indexed expression is a constant, not a column: every row
    // that matches the WHERE collides on the same key regardless of its own
    // id, trigger or window, which is what makes this a *table-wide* "at most
    // one active row" rule rather than one scoped per some column's value. A
    // partial unique index on `status` alone would not do this — two rows,
    // one 'queued' and one 'running', have different values of `status` and
    // would not collide with each other at all.
    uniqueIndex('learning_runs_single_active_key')
      .on(sql`(true)`)
      .where(sql`${t.status} in ('queued', 'running')`),
    index('learning_runs_status_idx').on(t.status),
  ],
)

export const librarySuggestionActionEnum = pgEnum('library_suggestion_action', ['create', 'modify'])

export const librarySuggestionStatusEnum = pgEnum('library_suggestion_status', [
  'pending',
  'applied',
  'rejected',
])

// One row per proposed library change. Nothing here ever touches a library
// file by itself — applying one runs through the same createAgent/
// updateAgent/createSkill/updateSkill path a human editing the Library UI
// would (features/learning/suggestions.ts), so every invariant that already
// holds for a hand-edited item still holds for a model-proposed one.
export const librarySuggestions = pgTable(
  'library_suggestions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // ON DELETE SET NULL, not CASCADE: a suggestion outlives the run that
    // proposed it — a human may review and act on it long after the run
    // itself has aged out of whatever retention policy learning_runs ends up
    // with.
    runId: uuid('run_id').references(() => learningRuns.id, { onDelete: 'set null' }),
    kind: libraryKindEnum('kind').notNull(),
    action: librarySuggestionActionEnum('action').notNull(),
    // The target's name for 'modify', the name to create for 'create' —
    // either way, the filename/directory this suggestion is about.
    name: text('name').notNull(),
    title: text('title').notNull(),
    // Why: what pattern, in which sessions, this is meant to address — shown
    // to the reviewer, never parsed.
    rationale: text('rationale').notNull(),
    // Plain ids, no FK: a session can be deleted (and routinely is, per
    // backend/README.md's retention story) without invalidating a suggestion
    // that cites it — the suggestion should outlive the sessions it was
    // drawn from. getSuggestion/listSuggestions resolve whichever of these
    // still exist in one batched query rather than failing on the rest.
    sourceSessionIds: jsonb('source_session_ids').$type<string[]>().notNull().default([]),
    // The structured proposed definition: an agent body or a skill body,
    // exactly createAgentSchema/createSkillSchema minus `name` (the column
    // above already carries that). Re-validated against those schemas at
    // apply time, below, since this came from a model, not a form.
    proposed: jsonb('proposed').$type<Record<string, unknown>>().notNull(),
    // For 'modify': the target's full markdown at proposal time, snapshotted
    // so the reviewer's diff — and the `stale` check in listSuggestions — has
    // something fixed to compare the live file against. Null for 'create',
    // which has no "before".
    baseMarkdown: text('base_markdown'),
    status: librarySuggestionStatusEnum('status').notNull().default('pending'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    // Which library_item_versions row this suggestion produced, once applied.
    appliedVersion: integer('applied_version'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('library_suggestions_status_idx').on(t.status)],
)

export const libraryVersionSourceEnum = pgEnum('library_version_source', ['snapshot', 'suggestion'])

// The edit history of a library item, keyed by (kind, name) rather than by
// suggestion: a 'snapshot' row can exist with no suggestion behind it at all
// (a manual edit made outside this flow, captured the next time a suggestion
// for that same item is applied — see recordVersion in
// features/learning/versions.ts for the rule that produces these).
export const libraryItemVersions = pgTable(
  'library_item_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: libraryKindEnum('kind').notNull(),
    name: text('name').notNull(),
    // 1-based, per (kind, name) — not a global sequence.
    version: integer('version').notNull(),
    // The full file content: an agent's .md, or a skill's SKILL.md. Always
    // read back from disk after a write rather than re-rendered, so history
    // matches the file byte-for-byte (see recordVersion).
    markdown: text('markdown').notNull(),
    source: libraryVersionSourceEnum('source').notNull(),
    // Null for a 'snapshot' row, which was captured as a side effect rather
    // than produced by any one suggestion; ON DELETE SET NULL for the same
    // reason library_suggestions.runId is — the version history outlives the
    // suggestion that produced it.
    suggestionId: uuid('suggestion_id').references(() => librarySuggestions.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('library_item_versions_key').on(t.kind, t.name, t.version),
    index('library_item_versions_name_idx').on(t.kind, t.name),
  ],
)

// --- session compactions ------------------------------------------------------
//
// "Compact session": one source session's whole conversation is condensed into
// a summary, and a NEW session starts from it (features/sessions/compaction.ts).
// This row is the operation, not the result: it exists so the request can
// return at once while a worker spends minutes and money, and so a polling UI
// has something to read when it fails. The result is the new session, linked
// by resultSessionId once it exists.
//
// Nothing here is guarded by the bulk-delete triggers (migration 0015): these
// rows are derived and cheap to lose, the only way one is deleted is a session
// going away (cascade, or result_session_id's set null), and the guard exists
// for data that cannot be recreated.

export const sessionCompactionStatusEnum = pgEnum('session_compaction_status', [
  'pending',
  'running',
  'succeeded',
  'failed',
])

export const sessionCompactions = pgTable(
  'session_compactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // The session being compacted. It is only ever read: see compaction.ts for
    // why nothing in this feature may write to it.
    sourceSessionId: uuid('source_session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    status: sessionCompactionStatusEnum('status').notNull().default('pending'),
    // How the summary was made: 'sdk_compact' (Claude Code's own /compact on a
    // fork of the source's conversation) or 'transcript_summary' (a one-shot
    // call over the stored transcript). Null until a summary exists. Text
    // rather than an enum: the set is the summarizer's to extend, and a
    // migration per method would buy nothing — the API schema is what pins it.
    method: text('method'),
    // SET NULL, not CASCADE: deleting the session this produced must not take
    // the record that the compaction happened (and what it cost) with it.
    resultSessionId: uuid('result_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    error: text('error'),
    // What the summarizing calls cost, success or not. A failed attempt has
    // still spent money, and no session exists to carry it, so this column is
    // where it is recorded.
    costUsd: doublePrecision('cost_usd').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    // At most one compaction per source may be pending or running, enforced by
    // Postgres rather than a check-then-insert race — the same reasoning as
    // learning_runs_single_active_key, but keyed per source session rather
    // than table-wide. A double-click, or the button and the banner both
    // firing, converges on one row.
    uniqueIndex('session_compactions_active_key')
      .on(t.sourceSessionId)
      .where(sql`${t.status} in ('pending', 'running')`),
    // Back the two ON DELETE foreign keys above (see migration 0014 for why a
    // cascade without an index is a scan per deleted row). The partial unique
    // index cannot serve a cascade: its predicate is not implied by
    // `source_session_id = $1`.
    index('session_compactions_source_idx').on(t.sourceSessionId),
    index('session_compactions_result_idx').on(t.resultSessionId),
  ],
)

// --- telegram ------------------------------------------------------------------
//
// The bot's side of the Telegram integration (features/telegram/): who may talk
// to it, and which Telegram topic is which session. Private chats run in
// Threaded Mode — one topic is one session, the root chat is a lobby — so the
// binding is (chat, thread) <-> session. In a private chat the user id and the
// chat id are the same number, which is why telegram_topics.chat_id references
// the user table directly.
//
// Written only through features/telegram/bindings.ts. The bot's token and its
// poller state are not here: they are system_settings keys (see
// features/telegram/settings.ts).

// The allowlist. Membership is the whole access model: a row means that Telegram
// user may drive sessions through the bot; no row means the bot ignores them.
export const telegramUsers = pgTable('telegram_users', {
  // Telegram's own id: more than 32 bits but at most 52, so a JS number is exact.
  telegramUserId: bigint('telegram_user_id', { mode: 'number' }).primaryKey(),
  // The operator's note ("my phone"), for telling rows apart in the UI.
  label: text('label'),
  // Which mode a message from this user is sent in unless the topic says
  // otherwise. Text rather than an enum, like session_compactions.method: the
  // legal values are requestedModeSchema's (features/sessions/schema.ts: auto,
  // code, qa), which is what the API pins. 'auto' is the default for a user
  // added from now on (migration 0020); rows that already exist keep the mode
  // they have, since that was somebody's choice.
  defaultMode: text('default_mode').$type<RequestedMode>().notNull().default('auto'),
  // Written by the bot from Telegram's first/last name and username, never by
  // the operator, so the UI can show who a numeric id actually is.
  displayName: text('display_name'),
  // Telegram's `from.language_code`, written by the bot on every update, so a
  // message the bot sends unprompted (a relayed answer, an allowlist notice)
  // can be in the user's language. Null until they have written once, and the
  // bot treats null as English.
  languageCode: text('language_code'),
  // Set by the bot when Telegram answers 403 (the user blocked it), cleared on
  // that user's next update. Kept rather than deleting the row: a block says
  // nothing about whether the operator still wants this user allowed.
  unreachableAt: timestamp('unreachable_at', { withTimezone: true }),
  // Whether the bot opens a topic in this user's chat for every session created
  // anywhere (web, Telegram, idea handoff, compaction). Per allowlist row, not a
  // global switch: agentoo has no accounts, and one phone's notifications are
  // not another's. Off by default, so nothing changes for an existing install.
  autoLink: boolean('auto_link').notNull().default(false),
  // Whether sessions started by an automation count too. Only read while
  // auto_link is on, and off by default because a busy schedule would otherwise
  // fill the chat with a topic per firing.
  autoLinkAutomations: boolean('auto_link_automations').notNull().default(false),
  // When auto_link last went from off to on. Only sessions created at or after
  // it are linked, so turning the option on never backfills old sessions. Left
  // in place when it is turned off again (the next switch-on overwrites it), and
  // null while it has never been on.
  autoLinkSince: timestamp('auto_link_since', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export const telegramTopics = pgTable(
  'telegram_topics',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // CASCADE: removing someone from the allowlist drops their bindings with
    // them. The sessions themselves are untouched.
    chatId: bigint('chat_id', { mode: 'number' })
      .notNull()
      .references(() => telegramUsers.telegramUserId, { onDelete: 'cascade' }),
    messageThreadId: bigint('message_thread_id', { mode: 'number' }).notNull(),
    // SET NULL, not CASCADE: deleting a session leaves this row behind as a
    // tombstone, so the bot still knows which chat and topic to tell. It finds
    // these by `session_id is null`, posts a notice in the topic that it is no
    // longer linked, then drops the row. It never closes or deletes the topic
    // itself: that chat history is the user's to keep or delete.
    sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'set null' }),
    // The mode this topic's messages are sent in. Text for the same reason as
    // telegram_users.default_mode, with the same legal values and the same
    // default for a topic made from now on (migration 0020). The bot always
    // writes it explicitly (the user's default, or what the user picked), so the
    // default only matters for a row inserted any other way.
    mode: text('mode').$type<RequestedMode>().notNull().default('auto'),
    // The highest session message seq already relayed to this topic. -1, not 0,
    // for "nothing yet": seqs start at 0 (the first prompt of a fresh session
    // is seq 0), so a 0 here would mean "the first message is already
    // relayed" and catch-up after bot downtime would skip that first turn.
    // No default: a binding always starts from the session's current position
    // (bindTopic), never from a guess.
    lastRelayedSeq: integer('last_relayed_seq').notNull(),
    // The live status message of the turn running in this topic, and the seq of
    // that turn's prompt. Persisted so a restart (or a settings change, which
    // rebuilds the bot) can take the message over instead of leaving it saying
    // "Working" forever: the prompt seq is where the transcript is replayed from
    // to rebuild what it shows. Both null while nothing is running; set and
    // cleared together. Not a foreign key: it names a message in Telegram.
    statusMessageId: bigint('status_message_id', { mode: 'number' }),
    statusPromptSeq: integer('status_prompt_seq'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // An incoming message names (chat, thread); this is how it finds its
    // session. Its leading column also backs the chat_id cascade above.
    uniqueIndex('telegram_topics_chat_thread_key').on(t.chatId, t.messageThreadId),
    // A session has at most one topic per chat. Null session_ids (tombstones)
    // never collide: Postgres treats nulls as distinct in a unique index.
    uniqueIndex('telegram_topics_chat_session_key').on(t.chatId, t.sessionId),
    // Backs the ON DELETE SET NULL above, and the lookup of "which topics
    // mirror this session" the outbound relay does on every message (see
    // migration 0014 for why a cascade without an index is a scan per row).
    index('telegram_topics_session_idx').on(t.sessionId),
  ],
)

// --- jira ---------------------------------------------------------------------

// One Jira site plus the credential agentoo uses on it. Global, like ssh_keys:
// two projects on the same site share one row, so a renewed token is renewed
// once. features/jira/ is the only code that reads api_token, and no response
// has a field for it — this API has no authentication and every agent session
// can call it, so a token that reached a response would reach every session.
//
// The token sits in the clear in this column, as the Telegram bot token does in
// system_settings: the app has to present it to Jira, so it cannot be hashed,
// and a key to encrypt it with would have to live next to it.
export const jiraConnections = pgTable('jira_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  // 'cloud' is the only kind there is. A column rather than an assumption so
  // Jira Data Center, if it ever comes, is a new value and not a migration.
  kind: text('kind').notNull().default('cloud'),
  // The site's origin (https://acme.atlassian.net): no path, no trailing slash.
  baseUrl: text('base_url').notNull(),
  email: text('email').notNull(),
  apiToken: text('api_token').notNull(),
  // A scoped API token is refused by the site itself and only works through
  // Atlassian's gateway (api.atlassian.com/ex/jira/<cloudId>). Verification
  // finds out which this connection needs and records it, so every later call
  // goes the right way without asking again.
  cloudId: text('cloud_id'),
  useGateway: boolean('use_gateway').notNull().default(false),
  // Who the token belongs to, from the last successful check.
  accountId: text('account_id'),
  accountName: text('account_name'),
  lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
  // Why the last check, or a call that used this connection, was refused. Null
  // once a check succeeds.
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

// A project's Jira: which connection, and the scope its task picker is limited
// to. One row per project, absent for a project with no Jira. A row whose
// connection_id is null means the same thing: the connection it pointed at was
// deleted, and the scope is kept so pointing the project at another one does
// not mean typing it again.
export const projectJira = pgTable(
  'project_jira',
  {
    projectId: uuid('project_id')
      .primaryKey()
      .references(() => projects.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id').references(() => jiraConnections.id, {
      onDelete: 'set null',
    }),
    // Jira project keys (AB, CD). Empty means every project on the site.
    projectKeys: text('project_keys').array().notNull().default(sql`'{}'::text[]`),
    // An extra JQL filter ANDed onto every list and search. No ORDER BY: the
    // task picker supplies its own.
    defaultJql: text('default_jql'),
    // Whether the agent may change Jira for this project at all (create, edit,
    // assign, move, comment). Reading is never turned off with this.
    agentChanges: boolean('agent_changes').notNull().default(true),
    // The team's own rules for the agent, in their words: which project and
    // issue type a backend bug goes to, the template a description follows,
    // the language tasks are written in. Put into the agent's prompt as given.
    agentInstructions: text('agent_instructions'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Backs connection_id's ON DELETE SET NULL, and the per-connection project
    // count on the Jira page (see migration 0014 for why a cascade without an
    // index is a scan per row).
    index('project_jira_connection_idx').on(t.connectionId),
  ],
)

// What the agent did in Jira from a session, and the drafts waiting for a
// person: one row per task it opened and per change it asked for. A draft is
// the request itself, stored before it is sent (features/jira/actions.ts), so
// editing a draft is editing this row's `request`, and sending it is running
// that request. The transcript shows each row under the turn that made it.
export const jiraActions = pgTable(
  'jira_actions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    // The prompt whose turn made it, as messages.turnId (and with no foreign
    // key for the same reason). Null when no turn was running.
    turnId: uuid('turn_id'),
    kind: text('kind').$type<JiraActionKind>().notNull(),
    state: text('state').$type<JiraActionState>().notNull(),
    // Validated against actions-schema.ts on the way in, and again on the way
    // out (a row written by another version must not reach Jira unchecked).
    request: jsonb('request').$type<StoredJiraRequest>().notNull(),
    result: jsonb('result').$type<JiraActionResult>(),
    // The task and the people it names, as words for the card: taken when the
    // request was checked, never refreshed.
    context: jsonb('context').$type<JiraActionContext>(),
    // Why sending a draft failed the last time; cleared when it is sent.
    error: text('error'),
    sentBy: text('sent_by').$type<'agent' | 'user'>(),
    // A person sent, edited or discarded this draft since the agent last
    // heard: the next turn tells it (actions.ts takeJiraNews), the way it is
    // told about files attached since. Cleared when it is told.
    newsForAgent: boolean('news_for_agent').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    doneAt: timestamp('done_at', { withTimezone: true }),
  },
  (t) => [
    // The session's list, oldest first; also backs the session_id cascade.
    index('jira_actions_session_idx').on(t.sessionId, t.createdAt),
    // What the next turn has to be told, found without reading the whole list.
    index('jira_actions_news_idx').on(t.sessionId).where(sql`${t.newsForAgent}`),
  ],
)

// A Jira draft's card in a Telegram topic: the message that shows it, with its
// Send and Discard buttons (features/telegram/jira-cards.ts). Kept so the card
// can follow the draft wherever it changes (sent from the app, revised by the
// agent, edited on its page) and be edited in place, also after the bot
// restarts. One live card per draft per topic: when the agent revises a draft
// in a later turn, the card is posted again under that turn's answer and this
// row moves to the new message (the old one is told it was replaced).
export const telegramJiraCards = pgTable(
  'telegram_jira_cards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    topicId: uuid('topic_id')
      .notNull()
      .references(() => telegramTopics.id, { onDelete: 'cascade' }),
    actionId: uuid('action_id')
      .notNull()
      .references(() => jiraActions.id, { onDelete: 'cascade' }),
    // The turn whose answer the card was posted under: the cards a "Send all"
    // button counts are the ones of the same turn.
    turnId: uuid('turn_id').notNull(),
    messageId: integer('message_id').notNull(),
    // What the message shows now (text and buttons), so a card whose draft did
    // not change in a way it displays is not edited for nothing.
    shown: text('shown').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('telegram_jira_cards_topic_action_key').on(t.topicId, t.actionId),
    // Backs the action_id cascade.
    index('telegram_jira_cards_action_idx').on(t.actionId),
  ],
)

// --- relations ----------------------------------------------------------------

export const projectsRelations = relations(projects, ({ one, many }) => ({
  sessions: many(sessions),
  libraryItems: many(projectLibraryItems),
  sshKey: one(sshKeys, { fields: [projects.sshKeyId], references: [sshKeys.id] }),
  ideas: many(ideas),
  automations: many(automations),
}))

export const sshKeysRelations = relations(sshKeys, ({ many }) => ({
  projects: many(projects),
}))

export const jiraConnectionsRelations = relations(jiraConnections, ({ many }) => ({
  projects: many(projectJira),
}))

export const projectJiraRelations = relations(projectJira, ({ one }) => ({
  project: one(projects, { fields: [projectJira.projectId], references: [projects.id] }),
  connection: one(jiraConnections, {
    fields: [projectJira.connectionId],
    references: [jiraConnections.id],
  }),
}))

export const projectLibraryItemsRelations = relations(projectLibraryItems, ({ one }) => ({
  project: one(projects, { fields: [projectLibraryItems.projectId], references: [projects.id] }),
}))

export const sessionsRelations = relations(sessions, ({ one, many }) => ({
  project: one(projects, { fields: [sessions.projectId], references: [projects.id] }),
  messages: many(messages),
  files: many(sessionFiles),
  ideas: many(ideas),
}))

export const messagesRelations = relations(messages, ({ one, many }) => ({
  session: one(sessions, { fields: [messages.sessionId], references: [sessions.id] }),
  files: many(messageFiles),
}))

export const sessionFilesRelations = relations(sessionFiles, ({ one, many }) => ({
  session: one(sessions, { fields: [sessionFiles.sessionId], references: [sessions.id] }),
  messages: many(messageFiles),
}))

export const messageFilesRelations = relations(messageFiles, ({ one }) => ({
  message: one(messages, { fields: [messageFiles.messageId], references: [messages.id] }),
  file: one(sessionFiles, { fields: [messageFiles.fileId], references: [sessionFiles.id] }),
}))

export const ideasRelations = relations(ideas, ({ one, many }) => ({
  project: one(projects, { fields: [ideas.projectId], references: [projects.id] }),
  session: one(sessions, { fields: [ideas.sessionId], references: [sessions.id] }),
  groups: many(ideaGroups),
  blocks: many(ideaBlocks),
  comments: many(ideaComments),
  prompts: many(ideaPrompts),
  runs: many(ideaRuns),
  files: many(ideaFiles),
}))

export const ideaGroupsRelations = relations(ideaGroups, ({ one, many }) => ({
  idea: one(ideas, { fields: [ideaGroups.ideaId], references: [ideas.id] }),
  blocks: many(ideaBlocks),
}))

export const ideaBlocksRelations = relations(ideaBlocks, ({ one }) => ({
  idea: one(ideas, { fields: [ideaBlocks.ideaId], references: [ideas.id] }),
  group: one(ideaGroups, { fields: [ideaBlocks.groupId], references: [ideaGroups.id] }),
}))

export const ideaCommentsRelations = relations(ideaComments, ({ one }) => ({
  idea: one(ideas, { fields: [ideaComments.ideaId], references: [ideas.id] }),
}))

export const ideaPromptsRelations = relations(ideaPrompts, ({ one, many }) => ({
  idea: one(ideas, { fields: [ideaPrompts.ideaId], references: [ideas.id] }),
  runs: many(ideaRuns),
}))

export const ideaRunsRelations = relations(ideaRuns, ({ one }) => ({
  idea: one(ideas, { fields: [ideaRuns.ideaId], references: [ideas.id] }),
  session: one(sessions, { fields: [ideaRuns.sessionId], references: [sessions.id] }),
  prompt: one(ideaPrompts, { fields: [ideaRuns.promptId], references: [ideaPrompts.id] }),
  promptMessage: one(messages, { fields: [ideaRuns.promptMessageId], references: [messages.id] }),
}))

export const ideaFilesRelations = relations(ideaFiles, ({ one }) => ({
  idea: one(ideas, { fields: [ideaFiles.ideaId], references: [ideas.id] }),
}))

export const automationsRelations = relations(automations, ({ one, many }) => ({
  project: one(projects, { fields: [automations.projectId], references: [projects.id] }),
  runs: many(automationRuns),
}))

export const automationRunsRelations = relations(automationRuns, ({ one }) => ({
  automation: one(automations, {
    fields: [automationRuns.automationId],
    references: [automations.id],
  }),
  session: one(sessions, { fields: [automationRuns.sessionId], references: [sessions.id] }),
  promptMessage: one(messages, {
    fields: [automationRuns.promptMessageId],
    references: [messages.id],
  }),
}))

export const learningRunsRelations = relations(learningRuns, ({ many }) => ({
  suggestions: many(librarySuggestions),
}))

export const librarySuggestionsRelations = relations(librarySuggestions, ({ one, many }) => ({
  run: one(learningRuns, { fields: [librarySuggestions.runId], references: [learningRuns.id] }),
  versions: many(libraryItemVersions),
}))

export const libraryItemVersionsRelations = relations(libraryItemVersions, ({ one }) => ({
  suggestion: one(librarySuggestions, {
    fields: [libraryItemVersions.suggestionId],
    references: [librarySuggestions.id],
  }),
}))
