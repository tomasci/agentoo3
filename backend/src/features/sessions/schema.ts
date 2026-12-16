import { z } from 'zod'
import { promptDeliveryEnum, turnOutcomeEnum } from '@/db/schema'
import { fileOriginSchema, sessionFileStatusSchema } from '@/features/attachments/schema'
import { checkBranchName } from '@/lib/branch-name'

export const sessionStatusSchema = z.enum([
  'idle',
  'queued',
  'running',
  'interrupted',
  'completed',
  'failed',
])

export const sessionSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  ideaId: z
    .string()
    .uuid()
    .nullable()
    .openapi({
      description:
        'The idea this session was handed off from — set on ideas.session_id at handoff, ' +
        'joined in the reverse direction (see that column in db/schema.ts). Null for a session ' +
        'created directly, without an idea behind it.',
    }),
  automationId: z
    .string()
    .uuid()
    .nullable()
    .openapi({
      description:
        'The project automation that created this session — joined in the reverse direction ' +
        'from automation_runs.session_id (see db/schema.ts), the same shape as ideaId just above. ' +
        'Null for a session created directly, or handed off from an idea, without an automation ' +
        'behind it.',
    }),
  title: z.string().nullable(),
  status: sessionStatusSchema,
  orchestrator: z.string().nullable(),
  // Null when the project is not a git repository: those sessions share the
  // project directory instead, and the UI says so.
  worktreePath: z.string().nullable(),
  branch: z.string().nullable(),
  baseBranch: z
    .string()
    .nullable()
    .openapi({ description: "Branch this session's worktree was cut from, or null without one" }),
  baseSha: z.string().nullable().openapi({ description: 'Commit the worktree started from' }),
  baseNote: z
    .string()
    .nullable()
    .openapi({
      description:
        'Set when the base branch could not be brought up to date before this session started ' +
        '(no remote, network down, rejected key, missing branch on the remote, ...); the session ' +
        'still started, from whatever the local branch already had',
    }),
  // Where an agent would actually run, worktree or shared checkout.
  workingDir: z.string(),
  isolated: z.boolean().openapi({ description: 'False when sessions share the project directory' }),
  sdkSessionId: z.string().nullable(),
  maxBudgetUsd: z.number().int().nullable(),
  lastError: z.string().nullable(),
  messageCount: z.number().int(),
  totalCostUsd: z.number(),
  pendingPrompts: z
    .number()
    .int()
    .openapi({
      description:
        'Messages waiting for a turn of their own: sent while a turn ran in a different mode, ' +
        'so they could not go into it',
    }),
  settledAt: z
    .string()
    .nullable()
    .openapi({
      description:
        'When a turn last ended with a result for the operator to look at — set by every write ' +
        "that moves status to 'completed', 'failed' or 'interrupted'. Null for a session that " +
        'has never settled, including every session created before this field existed (no ' +
        'backfill — see "Unchecked results" in backend/README.md).',
    }),
  seenAt: z
    .string()
    .nullable()
    .openapi({
      description:
        'When the operator last opened this session (POST /sessions/{id}/seen). Null if never ' +
        'opened, including every session created before this field existed.',
    }),
  flaggedAt: z
    .string()
    .nullable()
    .openapi({
      description:
        'When the operator flagged this session (PUT /sessions/{id}/flag), or null when it is ' +
        'not flagged. Only DELETE /sessions/{id}/flag clears it — opening the session or a new ' +
        'turn leaves it alone.',
    }),
  unchecked: z.boolean().openapi({
    description:
      'A result is waiting that the operator has not looked at: settledAt is set, status is ' +
      'not queued or running, and seenAt is null or older than settledAt.',
  }),
  lastMessageAt: z
    .string()
    .nullable()
    .openapi({
      description:
        "ISO-8601 timestamp of the newest message in this session (that message's createdAt), " +
        'of any type — agent and tool output count, and so does a prompt still waiting in the ' +
        'queue. Null when the session has no messages yet. Deliberately independent of ' +
        'updatedAt, which renames and settings edits also bump.',
    }),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type SessionDto = z.infer<typeof sessionSchema>

/**
 * A window the "recent" list of the sessions overview looks back over. Its
 * own schema, not inlined at the route: getSessionsOverview (service.ts)
 * takes this exact type, so the query-param validator and the service
 * signature cannot drift apart on what counts as a legal window.
 */
export const sessionsOverviewWindowSchema = z.enum(['1d', '3d', '7d'])
export type SessionsOverviewWindow = z.infer<typeof sessionsOverviewWindowSchema>

/**
 * A SessionDto plus which project it belongs to — the overview spans every
 * project at once, unlike every other session endpoint, which is already
 * scoped to one. Named via `.openapi('OverviewSession', ...)` (rather than
 * left inline like the rest of this file's schemas) so kubb emits it as one
 * shared type instead of three structurally-identical inline ones, one per
 * list below.
 */
export const overviewSessionSchema = sessionSchema
  .extend({ projectName: z.string() })
  .openapi('OverviewSession', {
    description: 'A session, plus the name of the project it belongs to.',
  })
export type OverviewSessionDto = z.infer<typeof overviewSessionSchema>

export const sessionsOverviewSchema = z.object({
  running: z.array(overviewSessionSchema).openapi({
    description:
      "status in ('running', 'queued'), across every project, newest activity first. Not " +
      'limited by window.',
  }),
  unchecked: z.array(overviewSessionSchema).openapi({
    description:
      'unchecked === true (see SessionDto.unchecked), newest result first. Not limited by window.',
  }),
  recent: z.array(overviewSessionSchema).openapi({
    description:
      'updatedAt within window, every status, newest first, capped at 200 rows. May repeat a ' +
      'session already listed under running or unchecked — that overlap is intended.',
  }),
  window: sessionsOverviewWindowSchema,
})
export type SessionsOverviewDto = z.infer<typeof sessionsOverviewSchema>

/**
 * A role:orchestrator agent's name, shared between create and update.
 *
 * `.trim()` runs before `.min(1)`, so a whitespace-only value ("   ", or a
 * stray "\t\n ") fails the length check the same as an empty string instead
 * of slipping through as "non-empty" — sendMessage's own guard further down
 * this feature only checks truthiness, so a session that reached this schema
 * with an orchestrator that is technically a non-empty string but entirely
 * whitespace would never be caught there, and would run with a blank one.
 * The trim is also what makes a value like "  lead  " persist as "lead"
 * rather than whatever whitespace the client happened to send.
 *
 * Exported (not module-private, unlike most of this file's small helpers):
 * features/automations/schema.ts reuses it verbatim rather than restating
 * the same trim-then-length rule a second time for an automation's own
 * orchestrator field.
 */
export const orchestratorName = z.string().trim().min(1).max(64)

export const createSessionSchema = z.object({
  // `.trim()` runs before the length checks, for the same reason as
  // orchestratorName above: "   " fails `.min(1)` instead of being stored as a
  // blank title, and "  Fix login  " persists as "Fix login". The 200 limit
  // therefore applies to the trimmed value.
  title: z.string().trim().min(1).max(200).optional(),
  // Required, not optional: a session with no orchestrator can never run a
  // turn (sendMessage's own guard, service.ts), so refusing to create one is
  // cheaper than creating a session that can only ever 400 on its first
  // message.
  orchestrator: orchestratorName.openapi({
    description: 'Name of a role:orchestrator agent from the library',
  }),
  maxBudgetUsd: z
    .number()
    .int()
    .positive()
    .max(1000)
    .optional()
    .openapi({ description: 'Hard spend cap for this session, passed to the SDK' }),
  baseBranch: z
    .string()
    .optional()
    .refine((v) => v === undefined || checkBranchName(v).ok, {
      // `error` rather than the static `message` used elsewhere in this
      // file: it is only invoked once the refine above has already failed,
      // so recomputing checkBranchName here is what surfaces the specific
      // reason ("may not start with -", "is too long", ...) to the client
      // instead of a generic "Invalid input".
      error: (issue) => {
        const check = checkBranchName(String(issue.input))
        return check.ok ? undefined : check.reason
      },
    })
    .openapi({
      description:
        "Cut this session's worktree from this branch instead of the project default, for " +
        'this session only. Never written back to the project.',
    }),
})
export type CreateSessionInput = z.infer<typeof createSessionSchema>

export const updateSessionSchema = z
  .object({
    // Trimmed like createSessionSchema.title (see there): a rename to
    // whitespace is a 400 rather than a blank title.
    title: z.string().trim().min(1).max(200).optional(),
    // Optional (may be left unchanged) but, unlike create, not nullable: a
    // session that already has an orchestrator must not be able to lose it
    // through an update, only swap it for another one.
    orchestrator: orchestratorName.optional(),
    maxBudgetUsd: z.number().int().positive().max(1000).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' })
export type UpdateSessionInput = z.infer<typeof updateSessionSchema>

/** One attachment a message carried, resolved from message_files joined to
 * session_files — see message_files in db/schema.ts for why id can be null. */
export const messageFileSchema = z.object({
  id: z
    .string()
    .uuid()
    .nullable()
    .openapi({
      description:
        "Null once this file's row has been hard-deleted (storage cleanup can remove a " +
        'dangling_row or a checksum_mismatch outright) — the message still records that a file ' +
        'was here even though there is nothing left to fetch it by',
    }),
  originalFilename: z
    .string()
    .nullable()
    .openapi({
      description:
        'The name at announcement time, kept even after the file row is gone. Null only for a ' +
        'link written before this field existed, whose file has since also disappeared.',
    }),
  mimeType: z.string().nullable().openapi({ description: 'Null when id is null — see id' }),
  sizeBytes: z.number().int().nullable().openapi({ description: 'Null when id is null — see id' }),
  status: sessionFileStatusSchema
    .nullable()
    .openapi({ description: 'Null when id is null — see id' }),
  origin: fileOriginSchema.nullable().openapi({
    description:
      'Set for a Jira task copy. Copied onto the link when the turn announced it, like ' +
      'originalFilename, so the chip still says which task this was after the file is gone.',
  }),
})
export type MessageFileDto = z.infer<typeof messageFileSchema>

export const sessionMessageSchema = z.object({
  id: z.string().uuid(),
  sessionId: z.string().uuid(),
  // Position in the transcript. Dense, gapless and unique per session, so a
  // reconnecting client asks for everything after the last seq it holds.
  seq: z.number().int(),
  type: z.string().openapi({
    description:
      "SDK message type, or one of ours: 'prompt' for a message the human typed, and " +
      "'compact_context' for the summary a compacted session starts from. A compact_context " +
      'message is always seq 0 and never pending, and its payload is { summary, ' +
      'sourceSessionId, sourceTitle, sourceTotalCostUsd, sourceBranch, method } — see ' +
      'POST /sessions/{id}/compactions.',
  }),
  // Set when the message came from inside a subagent, and equal to the
  // tool_use id of the Task call that started it. This is what nests the
  // transcript.
  parentToolUseId: z.string().nullable(),
  title: z.string().nullable().openapi({ description: 'Heading for the collapsed row' }),
  // Optional as well as nullable: a browser still holding JS from before this
  // field existed must not start rejecting pages, and a new browser talking to
  // an instance still finishing a rollout gets none at all.
  turnId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .openapi({
      description:
        'The prompt whose turn wrote this message (that prompt is listed in the page envelope ' +
        '`turns`). Null on a prompt itself, on anything written outside a turn, and on every ' +
        'message stored before turns were recorded per message.',
    }),
  pending: z.boolean(),
  // Optional as well as nullable, for the rollout reason turnId gives.
  delivery: z
    .enum(promptDeliveryEnum.enumValues)
    .nullable()
    .optional()
    .openapi({
      description:
        'Set on a prompt sent while a turn was running and handed to that turn instead of ' +
        "running as its own: 'steering' while the agent has not read it yet, 'delivered' once " +
        "it has (inside the turn steeredIntoId names), 'unread' when the run stopped first — " +
        'Stop, or a failure — so the agent never saw it and it never runs on its own. Null on ' +
        'every other message, including a prompt that runs, or waits to run, as its own turn.',
    }),
  steeredIntoId: z.string().uuid().nullable().optional().openapi({
    description: 'The prompt whose running turn this prompt was handed to (see delivery)',
  }),
  payload: z.unknown().openapi({ description: 'The SDK message, verbatim' }),
  files: z.array(messageFileSchema).openapi({
    description:
      'Attachments linked to this prompt, from before attachments belonged to the session as a ' +
      'whole: a prompt that started a turn used to carry whatever had been attached since the ' +
      'last one. Nothing links new files to a message any more, so this is empty on every ' +
      'message written since — see message_files in db/schema.ts',
  }),
  createdAt: z.string(),
})
export type SessionMessageDto = z.infer<typeof sessionMessageSchema>

// A backward page is always handed back ascending, same as the after-mode
// (whole-transcript) response — one ordering for the whole endpoint, so a
// client never re-sorts depending on which cursor it used.
/**
 * One turn: a prompt being worked on, from the moment a worker claimed it to
 * the verdict it ended with. Read off the prompt row's own turn columns (see
 * db/schema.ts), so the transcript can show how long a turn took and how it
 * ended without the prompt itself being in the loaded window.
 */
export const sessionTurnSchema = z
  .object({
    id: z.string().uuid().openapi({ description: 'The prompt message this turn answered' }),
    promptSeq: z.number().int(),
    startedAt: z.string().nullable().openapi({
      description: 'When a worker claimed the prompt. Null while it is still waiting.',
    }),
    endedAt: z.string().nullable().openapi({
      description: 'When the turn ended. Null while it runs, or before it started.',
    }),
    outcome: z
      .enum(turnOutcomeEnum.enumValues)
      .nullable()
      .openapi({
        description:
          "How the turn ended. 'continuing' and 'drained' are followed by another turn on the " +
          'same session; everything else is that conversation coming to rest.',
      }),
    detail: z.string().nullable().openapi({
      description: 'Why it ended the way it did, in a sentence, when there is something to say.',
    }),
  })
  .openapi('SessionTurn')
export type SessionTurnDto = z.infer<typeof sessionTurnSchema>

export const messagePageSchema = z.object({
  messages: z.array(sessionMessageSchema),
  // Optional for the same rollout reason as `turnId` above.
  turns: z
    .array(sessionTurnSchema)
    .optional()
    .openapi({
      description:
        'Every turn this page touches: the prompts in it, and the turns its other messages ' +
        'name in `turnId` — including a turn whose prompt is older than the page.',
    }),
  hasOlder: z.boolean().openapi({
    description:
      'Whether messages exist below the oldest one in this page, i.e. there is another ' +
      'backward page to fetch with before=messages[0].seq. Computed honestly for both bounded ' +
      'modes — a before page, and limit alone for an initial load — and always false for the ' +
      'unbounded after response (including the whole-transcript default), since nothing is held ' +
      'back there for this flag to report on.',
  }),
})
export type SessionMessagePageDto = z.infer<typeof messagePageSchema>

/**
 * How the agent treats one message. Per message, not per session: the same
 * session (same SDK resume, same context) can take a Code turn, then a Q&A
 * one, then a Code one again. Its own schema so the stored prompt payload, the
 * worker and the runner options all share one definition of the legal values.
 *
 * This is what a turn actually *runs* in, so it has no 'auto': by the time a
 * turn starts, auto has been resolved to one of these two (auto-mode.ts), and
 * keeping it out of this type is what makes handing an unresolved 'auto' to
 * `optionsFor` a type error rather than a turn that silently runs as Code.
 * 'qa' is still the stored value even though the UI calls it Talk: every
 * prompt row and Telegram binding written before the rename says 'qa'.
 */
export const turnModeSchema = z.enum(['code', 'qa']).openapi({
  description:
    "'code' (default): the agent works normally. 'qa' (shown as Talk): answer-only — the turn " +
    'runs read-only and the agent is told to just reply to the message, not act on it.',
})
export type TurnMode = z.infer<typeof turnModeSchema>

/**
 * The mode a message is *sent* with: a turn mode, or 'auto' to have a small
 * model pick one when the message's turn starts (auto-mode.ts). Separate from
 * `turnModeSchema` for the reason given there.
 */
export const requestedModeSchema = z.enum(['auto', 'code', 'qa']).openapi({
  description:
    "'auto': a small model reads the message (and the agent's previous reply) when its turn " +
    "starts and picks 'code' or 'qa', falling back to 'qa' whenever it is unsure or the call " +
    "fails. 'code' and 'qa' run as described on turnModeSchema.",
})
export type RequestedMode = z.infer<typeof requestedModeSchema>

/**
 * What auto mode decided for one prompt, stored on its payload as
 * `modeDecision` next to the resolved `mode`, so the transcript can say what
 * was picked and why. `verdict` is the router's own answer; 'failed' means the
 * call itself did not produce one (timeout, credential, malformed output) and
 * the turn fell back to Talk.
 */
export const modeVerdictSchema = z.enum(['make_changes', 'read_only', 'unclear', 'failed'])
export type ModeVerdict = z.infer<typeof modeVerdictSchema>

export const modeDecisionSchema = z.object({
  verdict: modeVerdictSchema,
  reason: z.string(),
})
export type ModeDecisionPayload = z.infer<typeof modeDecisionSchema>

export const sendMessageSchema = z.object({
  // Never empty: a file or a task is attached to the session the moment it is
  // added, not carried by a message, so a message with no text has nothing to
  // say. Blank is rejected the same as empty.
  text: z
    .string()
    .max(100_000)
    .refine((t) => t.trim() !== '', { message: 'Write a message' }),
  // Optional with a default, so a body that is just { text } — every client
  // written before this field existed, and the API's own automation callers —
  // keeps parsing, and as Code. Auto is opted into, never defaulted here.
  mode: requestedModeSchema.default('code'),
})
export type SendMessageInput = z.infer<typeof sendMessageSchema>

// --- compaction ----------------------------------------------------------------

export const sessionCompactionStatusSchema = z.enum(['pending', 'running', 'succeeded', 'failed'])

/**
 * How a compaction's summary was produced: Claude Code's own `/compact` run on
 * a fork of the source conversation, or a one-shot summary of the transcript
 * stored in the database (what is used when there is no conversation to fork).
 */
export const compactionMethodSchema = z.enum(['sdk_compact', 'transcript_summary'])
export type CompactionMethod = z.infer<typeof compactionMethodSchema>

export const sessionCompactionSchema = z
  .object({
    id: z.string().uuid(),
    sourceSessionId: z.string(),
    status: sessionCompactionStatusSchema,
    method: compactionMethodSchema.nullable().openapi({
      description: 'How the summary was made. Null until a summary exists.',
    }),
    resultSessionId: z
      .string()
      .nullable()
      .openapi({
        description:
          'The new session, set once the compaction has succeeded. Null otherwise, and again ' +
          'if that session is later deleted.',
      }),
    error: z.string().nullable().openapi({ description: "Why it failed, when status is 'failed'" }),
    costUsd: z.number().openapi({
      description:
        'What the summarizing model calls cost, whether or not they succeeded. On success the ' +
        "same amount is also added to the new session's totalCostUsd; on failure this is the " +
        'only place it is recorded.',
    }),
    createdAt: z.string(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
  })
  .openapi('SessionCompaction')
export type SessionCompactionDto = z.infer<typeof sessionCompactionSchema>

/**
 * The payload of a `compact_context` message: what a compacted session starts
 * from. Written by the compaction worker, read back by the session worker on a
 * session's first turn to seed the conversation (turn-mode.ts's
 * withCompactedContext).
 *
 * Parsed when read, not cast: it is JSON from the database, and a row this
 * cannot make sense of must mean "no seed", not an exception in the middle of
 * claiming a turn. Only `summary` and `sourceSessionId` are required for that
 * reason — the rest is framing, and `.catch` keeps a malformed framing field
 * from discarding a perfectly good summary.
 */
export const compactContextPayloadSchema = z.object({
  summary: z.string().min(1),
  sourceSessionId: z.string().min(1),
  sourceTitle: z.string().nullable().catch(null),
  sourceTotalCostUsd: z.number().catch(0),
  sourceBranch: z.string().nullable().catch(null),
  method: compactionMethodSchema.catch('transcript_summary'),
})
export type CompactContextPayload = z.infer<typeof compactContextPayloadSchema>

// No zod schema for these: the export is assembled from already-parsed
// SessionDto/SessionMessageDto values, so a validation pass here would just be
// checking our own output. Types only.
export type SessionExportMessage = {
  seq: number
  type: string
  parentToolUseId: string | null
  title: string | null
  pending: boolean
  createdAt: string
  payload: unknown
}

export type SessionExport = {
  kind: 'agentoo.session-export'
  formatVersion: 1
  exportedAt: string
  generator: { app: 'agentoo'; version: string }
  session: {
    id: string
    projectId: string
    projectName: string
    title: string | null
    status: SessionDto['status']
    orchestrator: string | null
    branch: string | null
    isolated: boolean
    maxBudgetUsd: number | null
    totalCostUsd: number
    lastError: string | null
    messageCount: number
    createdAt: string
    updatedAt: string
  }
  messages: SessionExportMessage[]
}
