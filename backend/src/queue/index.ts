import { Queue } from 'bullmq'
import IORedis from 'ioredis'
import { env } from '@/env'

export const QUEUE_PROJECT_SETUP = 'project-setup'
export const QUEUE_SESSION_RUN = 'session-run'
export const QUEUE_ATTACHMENTS_GC = 'attachments-gc'
export const QUEUE_TURN_ENDED = 'turn-ended'
export const QUEUE_TURN_RECONCILE = 'turn-reconcile'
export const QUEUE_IDEA_PROMPT = 'idea-prompt'
export const QUEUE_IDEA_HANDOFF_SWEEP = 'idea-handoff-sweep'
export const QUEUE_AUTOMATION_SWEEP = 'automation-sweep'
export const QUEUE_DOCKER_OP = 'docker-op'
export const QUEUE_EDITOR_OP = 'editor-op'
// Scheduled Postgres backups — see features/backups/service.ts.
export const QUEUE_DB_BACKUP = 'db-backup'
// The learning-schedule queue: the daily tick that decides *whether* a
// learning run is due and calls createLearningRun (features/learning/runs.ts)
// if so. See queue/learning-schedule.worker.ts for the reconcile loop that
// upserts/removes its one BullMQ job scheduler, and for the trigger job's own
// processor.
export const QUEUE_LEARNING_SCHEDULE = 'learning-schedule'
// One compaction of one session into a new one — see
// features/sessions/compaction.ts and queue/session-compaction.worker.ts.
export const QUEUE_SESSION_COMPACTION = 'session-compaction'
// The hourly "is a newer release out" check — see features/updates/service.ts
// and queue/update-check.worker.ts.
export const QUEUE_UPDATE_CHECK = 'update-check'

/** The one job scheduler id this queue ever registers — see
 * queue/learning-schedule.worker.ts's `reconcileLearningSchedule`. */
export const LEARNING_DAILY_SCHEDULER_ID = 'learning-daily'

export interface ProjectSetupJob {
  projectId: string
}

export interface SessionRunJob {
  sessionId: string
}

/**
 * A learning run, queued on `sessionRunQueue` itself (job name 'learning'),
 * not a queue of its own — see enqueueLearningRun below for why.
 */
export interface LearningRunJob {
  learningRunId: string
}

/**
 * The job the daily job scheduler produces (name `'trigger'`, on
 * `learningScheduleQueue` below) — carries nothing beyond `reason`, the same
 * shape `TurnReconcileJob`/`IdeaHandoffSweepJob` already use for a job whose
 * entire point is "the schedule ticked", not any payload of its own. The
 * processor (queue/learning-schedule.worker.ts) reads the *scheduled* fire
 * time off the job's own BullMQ `opts` (`prevMillis`), not off this type.
 */
export interface LearningScheduleTriggerJob {
  reason: 'scheduled'
}

export interface AttachmentsGcJob {
  // 'scheduled' is the hourly upsertJobScheduler tick; 'manual' is the UI's
  // "run check now"; 'cleanup' resolves what the last check found rather than
  // scanning again — see gc.ts for why those are two different passes.
  reason: 'scheduled' | 'manual' | 'cleanup'
}

/**
 * Pure session vocabulary, on purpose: this is the fact "prompt M's turn
 * stopped, and how", nothing about who cares. The one consumer today
 * (features/ideas/handoff.ts's `handleTurnEnded`, registered in
 * queue/idea-handoff.worker.ts) lives entirely outside session-run.worker.ts
 * and reads only this payload — this file must never grow a second, idea-
 * shaped field just because that consumer exists. Even with a consumer
 * registered, the durable fact still lives in `messages.turn_outcome`, which
 * is what the reconciler and every other reader answer from; this queue is
 * only ever a nudge for something that wants to react the moment a turn ends
 * instead of polling for it.
 */
export interface TurnEndedJob {
  sessionId: string
  promptMessageId: string
  outcome: string
}

export interface TurnReconcileJob {
  reason: 'scheduled'
}

/**
 * The worker never reads anything about the canvas itself — see the header
 * comment on features/ideas/prompt-service.ts for why `promptId` is the only
 * thing this job carries, and why that is load-bearing rather than incidental.
 */
export interface IdeaPromptJob {
  promptId: string
}

/**
 * Only the row id: what to compact, and from which session, is read off the
 * `session_compactions` row when the job runs — never trusted from a queue
 * payload that could be stale or redelivered.
 */
export interface SessionCompactionJob {
  compactionId: string
}

export interface IdeaHandoffSweepJob {
  reason: 'scheduled'
}

/** The project-automations sweep's own tick — see
 * features/automations/scheduler.ts's `sweepAutomations` for the body this
 * runs on every fire, and backend/README.md's "Automations" section for why
 * it is a DB-driven sweep rather than one BullMQ job scheduler per
 * automation. */
export interface AutomationSweepJob {
  reason: 'scheduled'
}

/**
 * One docker mutation: `compose up/stop/restart/down`, or the plain-Dockerfile
 * equivalent (`build`/`run`/`stop`/`restart`/`rm`). Everything the worker
 * needs to build the exact argv is here — paths already resolved and checked
 * with `assertInsideProjects` by the route (see features/docker/service.ts),
 * because the worker re-validates rather than trusting a queue payload (see
 * app.ts's own comment on why: a queue payload is data, from a process that
 * may not be this one).
 *
 * `sessionId` (null at repo scope) is what the worker rebuilds a
 * `DockerScopeRef` from for every naming/label/env call it makes — see
 * features/docker/scope.ts for how it was resolved, and names.ts for why the
 * two fields always travel together rather than a single scoped name.
 * `projectPath` is the directory this operation actually runs in: the
 * project's repo/ checkout at repo scope, a session's own worktree once one
 * is in play — never the repo path unconditionally.
 */
export interface DockerOpJob {
  operationId: string
  projectId: string
  sessionId: string | null
  slug: string
  mode: 'compose' | 'dockerfile'
  kind: 'up' | 'stop' | 'restart' | 'down'
  services: string[]
  projectPath: string
  composeProjectName?: string
  composeFiles?: { base: string; override?: string }
  build?: boolean
  forceRecreate?: boolean
  removeOrphans?: boolean
  removeVolumes?: boolean
  removeImages?: boolean
  dockerfileAbsPath?: string
  containerPort?: number
  hostPort?: number
  protocol?: 'tcp' | 'udp'
}

// BullMQ requires maxRetriesPerRequest: null on the connection it blocks on.
export const redisConnection = () =>
  new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null, enableReadyCheck: false })

export const projectSetupQueue = new Queue<ProjectSetupJob>(QUEUE_PROJECT_SETUP, {
  connection: redisConnection(),
  defaultJobOptions: {
    // A clone that fails on auth will fail again immediately; the user has to
    // intervene, so retrying is pointless noise.
    attempts: 1,
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 100 },
  },
})

export async function enqueueProjectSetup(job: ProjectSetupJob) {
  return projectSetupQueue.add('setup', job)
}

/**
 * `Queue<SessionRunJob | LearningRunJob>` rather than `Queue<SessionRunJob>`:
 * a learning run (job name 'learning', enqueueLearningRun below) shares this
 * exact queue rather than getting one of its own, deliberately — the whole
 * point is that it is subject to the identical global concurrency cap
 * (session-concurrency.ts's setGlobalConcurrency) as a session turn, and
 * waits behind running sessions the same way a queued turn does, rather than
 * bypassing that cap on a queue of its own. The processor that actually
 * switches on job name/data shape lives in session-run.worker.ts — the type
 * here only widens to admit both job shapes, so they can be enqueued without
 * breaking `SessionRunJob`-typed callers.
 */
export const sessionRunQueue = new Queue<SessionRunJob | LearningRunJob>(QUEUE_SESSION_RUN, {
  connection: redisConnection(),
  defaultJobOptions: {
    // A turn is not idempotent: it has already written files and spent tokens
    // by the time anything can fail. Re-running it would double both.
    attempts: 1,
    removeOnComplete: { count: 200 },
    removeOnFail: { count: 200 },
  },
})

export async function enqueueSessionRun(job: SessionRunJob, opts?: { delayMs?: number }) {
  // One BullMQ group per session would be neater, but that is a Pro feature.
  // Ordering is enforced instead by the session's own status: a turn is only
  // claimed out of 'queued', and the claim is a conditional UPDATE. `delayMs`
  // exists for the one case that claim cannot resolve by itself: a
  // non-isolated session blocked behind a same-project sibling that already
  // holds the shared working tree (see the claim in session-run.worker.ts) has
  // nothing that wakes it when that sibling finishes, so it re-enqueues itself
  // after a short delay instead of spinning immediately.
  return sessionRunQueue.add(
    'turn',
    job,
    opts?.delayMs !== undefined ? { delay: opts.delayMs } : undefined,
  )
}

/**
 * A learning run, enqueued as job name 'learning' on `sessionRunQueue` — see
 * that export's own comment for why it is this queue and not a dedicated one.
 * The worker-side processor for this job name lives in
 * session-run.worker.ts; nothing here consumes it yet.
 *
 * `jobId` is deterministic (`learning-<runId>`), not a random id: BullMQ
 * treats adding a job whose id already exists as a no-op (it returns the
 * existing job rather than creating a second one), which is what makes a
 * double call to this function — createLearningRun's own insert succeeding
 * twice for the same run id should never be possible, but a retried HTTP
 * request or a redelivered learning-schedule tick both could — safe to repeat
 * rather than something that needs its own idempotency check above it.
 */
export async function enqueueLearningRun(job: LearningRunJob) {
  return sessionRunQueue.add('learning', job, { jobId: `learning-${job.learningRunId}` })
}

/**
 * The daily schedule's own queue — `concurrency: 1` on its worker
 * (queue/learning-schedule.worker.ts), since there is only ever one job
 * scheduler to manage and one trigger to process at a time; nothing about
 * this queue's cadence has anything to do with `WORKER_CONCURRENCY`, the same
 * reasoning every other queue here gives for its own independent knob.
 *
 * `attempts: 1`: a trigger job's whole body is "read the scheduled time off
 * this job, then call createLearningRun" — a few small, idempotent-by-
 * construction reads and one insert that is itself guarded by
 * learning_runs_single_active_key, nothing a retry would do differently.
 */
export const learningScheduleQueue = new Queue<LearningScheduleTriggerJob>(
  QUEUE_LEARNING_SCHEDULE,
  {
    connection: redisConnection(),
    defaultJobOptions: {
      attempts: 1,
      removeOnComplete: { count: 50 },
      removeOnFail: { count: 50 },
    },
  },
)

// A third queue rather than a second job type on session-run: gc walks the
// whole storage tree, not one session, and concurrency: 1 below only makes
// sense scoped to its own queue — sharing session-run's queue would tie its
// concurrency to WORKER_CONCURRENCY, which this deliberately does not.
export const attachmentsGcQueue = new Queue<AttachmentsGcJob>(QUEUE_ATTACHMENTS_GC, {
  connection: redisConnection(),
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: { count: 50 },
    removeOnFail: { count: 50 },
  },
})

export async function enqueueAttachmentsGc(job: AttachmentsGcJob) {
  return attachmentsGcQueue.add('gc', job)
}

/**
 * Register the hourly schedule. Idempotent by construction — BullMQ's
 * `upsertJobScheduler` replaces the existing schedule by this id rather than
 * adding a second one — so calling this on every worker boot is correct and
 * self-healing rather than something that needs its own "already scheduled"
 * check.
 */
export async function ensureAttachmentsGcSchedule() {
  await attachmentsGcQueue.upsertJobScheduler(
    'attachments-gc-hourly',
    { every: env.ATTACHMENTS_GC_INTERVAL_MS },
    { name: 'gc', data: { reason: 'scheduled' } },
  )
}

// Announcing a turn ended is a pure notification over data already durably
// written to `messages` by the time it fires (see endTurn in
// session-run.worker.ts, which enqueues this strictly after its own row
// commits) — replaying a dropped delivery costs nothing beyond a redundant
// read of a row that is already correct. That is what earns this
// `attempts: 3`, unlike session-run's deliberate `attempts: 1`: a turn itself
// cannot be safely retried because it has already spent tokens and edited
// files by the time it can fail, but this is bookkeeping over a fact that is
// already true on disk.
export const turnEndedQueue = new Queue<TurnEndedJob>(QUEUE_TURN_ENDED, {
  connection: redisConnection(),
  defaultJobOptions: {
    attempts: 3,
    removeOnComplete: { count: 200 },
    removeOnFail: { count: 200 },
  },
})

export async function enqueueTurnEnded(job: TurnEndedJob) {
  return turnEndedQueue.add('turn-ended', job)
}

/**
 * How often the scheduled sweep below runs. A file-local constant, not
 * `env.ts` — a parallel track owns that file right now — and deliberately its
 * own queue rather than a ride on `attachments-gc`'s hourly one: that cadence
 * is three orders of magnitude too coarse for a stranded turn (whose entire
 * value is being caught within a couple of missed heartbeats, not within the
 * hour), and reusing it would couple a session-liveness sweep to an unrelated
 * filesystem scan for no reason beyond "a schedule already existed".
 * `concurrency: 1` on the worker that consumes this queue is for the same
 * reason `attachments-gc`'s is: the sweep below scans across every session,
 * not one, so its concurrency has nothing to do with `WORKER_CONCURRENCY`.
 */
const TURN_RECONCILE_INTERVAL_MS = 45_000

export const turnReconcileQueue = new Queue<TurnReconcileJob>(QUEUE_TURN_RECONCILE, {
  connection: redisConnection(),
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: { count: 50 },
    removeOnFail: { count: 50 },
  },
})

export async function enqueueTurnReconcile(job: TurnReconcileJob) {
  return turnReconcileQueue.add('reconcile', job)
}

/**
 * Register the sweep's own schedule. Idempotent by construction, exactly like
 * `ensureAttachmentsGcSchedule` above — safe, and correct, to call on every
 * worker boot.
 */
export async function ensureTurnReconcileSchedule() {
  await turnReconcileQueue.upsertJobScheduler(
    'turn-reconcile-sweep',
    { every: TURN_RECONCILE_INTERVAL_MS },
    { name: 'reconcile', data: { reason: 'scheduled' } },
  )
}

/**
 * A fourth queue rather than a job type shared with anything else, for the
 * same two reasons `attachmentsGcQueue` gets its own above. First,
 * `idea-prompt.worker.ts`'s own `concurrency` is `IDEA_PROMPT_CONCURRENCY`,
 * deliberately not `WORKER_CONCURRENCY` — a one-shot, tool-less
 * structured-output call over a few paragraphs of canvas text takes seconds,
 * nothing like a session turn's minutes of tool use, so tying its concurrency
 * to the session knob would either starve it behind long-running turns or let
 * a burst of idea prompts crowd sessions out. Second, it is a different kind
 * of work entirely: no git worktree, no tools, no plugin directory — see
 * features/ideas/prompt-service.ts for the call itself.
 *
 * `attempts: 1`, for the same reason `sessionRunQueue` states for its own: a
 * generation that failed halfway has already spent whatever the model call
 * cost by the time anything can fail, and BullMQ retrying the job would spend
 * it again. `runIdeaPrompt` itself never throws on an ordinary failure — it
 * writes `status: 'failed'` and returns — so this `attempts: 1` is a backstop
 * for the failure modes that function cannot catch (the process dying, the
 * database going away mid-write), not the expected path.
 */
export const ideaPromptQueue = new Queue<IdeaPromptJob>(QUEUE_IDEA_PROMPT, {
  connection: redisConnection(),
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: { count: 200 },
    removeOnFail: { count: 200 },
  },
})

export async function enqueueIdeaPrompt(job: IdeaPromptJob) {
  return ideaPromptQueue.add('generate', job)
}

/**
 * Its own queue, for the reasons `ideaPromptQueue` gives, and with its own
 * concurrency (`SESSION_COMPACTION_CONCURRENCY`): a compaction is one long
 * model call over an entire conversation, so it shares neither a duration nor
 * a resource with a session turn or an idea prompt.
 *
 * `attempts: 1`, for the same reason `sessionRunQueue` and `ideaPromptQueue`
 * state: by the time a compaction can fail it may already have spent money, and
 * a retry would spend it again. `runSessionCompaction` records every failure it
 * can foresee on the row itself and never throws, so this is the backstop for
 * the process dying mid-call — which the API's staleness check on the row
 * (features/sessions/compaction.ts) turns into a visible failure instead of a
 * compaction that reads "running" forever.
 */
export const sessionCompactionQueue = new Queue<SessionCompactionJob>(QUEUE_SESSION_COMPACTION, {
  connection: redisConnection(),
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: { count: 200 },
    removeOnFail: { count: 200 },
  },
})

export async function enqueueSessionCompaction(job: SessionCompactionJob) {
  return sessionCompactionQueue.add('compact', job)
}

/**
 * How often the idea-handoff sweep (features/ideas/handoff.ts's
 * `sweepIdeaHandoffs`) runs — short on purpose, unlike `attachments-gc`'s
 * hourly cadence: the whole point of a claim-based sweep instead of a hook on
 * `POST /ideas/{id}/move` is that a card dropped into "selected for
 * development" gets picked up within one tick of that move, not within the
 * hour. A fifth queue rather than a ride on `turn-reconcile`'s existing
 * schedule, for the same reason every other queue here gets its own: this
 * scans the ideas board, not sessions, and ties its own cadence to nothing
 * else. `concurrency: 1` on the worker that consumes this (see
 * queue/idea-handoff.worker.ts) is for the same reason `turn-reconcile`'s is
 * — the sweep scans across every project's board, not one card, so its
 * concurrency has nothing to do with `WORKER_CONCURRENCY`.
 */
const IDEA_HANDOFF_SWEEP_INTERVAL_MS = 10_000

export const ideaHandoffSweepQueue = new Queue<IdeaHandoffSweepJob>(QUEUE_IDEA_HANDOFF_SWEEP, {
  connection: redisConnection(),
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: { count: 50 },
    removeOnFail: { count: 50 },
  },
})

export async function enqueueIdeaHandoffSweep(job: IdeaHandoffSweepJob) {
  return ideaHandoffSweepQueue.add('sweep', job)
}

/**
 * Register the sweep's own schedule. Idempotent by construction, exactly like
 * `ensureAttachmentsGcSchedule` and `ensureTurnReconcileSchedule` above — safe,
 * and correct, to call on every worker boot.
 */
export async function ensureIdeaHandoffSweepSchedule() {
  await ideaHandoffSweepQueue.upsertJobScheduler(
    'idea-handoff-sweep',
    { every: IDEA_HANDOFF_SWEEP_INTERVAL_MS },
    { name: 'sweep', data: { reason: 'scheduled' } },
  )
}

/**
 * How often the automation sweep (features/automations/scheduler.ts's
 * `sweepAutomations`) runs — short, like the idea-handoff sweep just above
 * and for the identical reason: paused is a WHERE clause and an edit takes
 * effect on the row's next read, but a schedule that comes due still has to
 * wait for a tick to notice, so that tick had better be short. A sixth queue
 * rather than a ride on any existing schedule, for the same reason every
 * other one here gets its own: this scans the automations table, not
 * sessions or the ideas board, and ties its own cadence to nothing else.
 * `concurrency: 1` on the worker that consumes this (see
 * queue/automation-sweep.worker.ts) is for the same reason
 * `idea-handoff-sweep`'s is — the sweep scans across every project's
 * automations, not one row, so its concurrency has nothing to do with
 * `WORKER_CONCURRENCY`.
 */
const AUTOMATION_SWEEP_INTERVAL_MS = 15_000

export const automationSweepQueue = new Queue<AutomationSweepJob>(QUEUE_AUTOMATION_SWEEP, {
  connection: redisConnection(),
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: { count: 50 },
    removeOnFail: { count: 50 },
  },
})

export async function enqueueAutomationSweep(job: AutomationSweepJob) {
  return automationSweepQueue.add('sweep', job)
}

/**
 * Register the sweep's own schedule. Idempotent by construction, exactly
 * like `ensureIdeaHandoffSweepSchedule` above — safe, and correct, to call on
 * every worker boot.
 */
export async function ensureAutomationSweepSchedule() {
  await automationSweepQueue.upsertJobScheduler(
    'automation-sweep',
    { every: AUTOMATION_SWEEP_INTERVAL_MS },
    { name: 'sweep', data: { reason: 'scheduled' } },
  )
}

/**
 * One queue for every docker mutation, across every project — not one queue
 * per project. Per-project serialization is enforced by the Redis lock in
 * features/docker/operations.ts (`claimOperationLock`), the same
 * claim-don't-check discipline `session-run.worker.ts`'s `claimTurn` uses,
 * so a second queue per project would add nothing but bookkeeping.
 *
 * `attempts: 1`, for the same reason `sessionRunQueue` and `ideaPromptQueue`
 * both give theirs: by the time a `compose up` or `docker run` can fail, it
 * has already talked to the daemon and may have created real containers —
 * retrying blind would risk doubling that, not undoing it. An operator who
 * wants to try again clicks the button again, same as a session's own retry
 * story.
 */
export const dockerOpQueue = new Queue<DockerOpJob>(QUEUE_DOCKER_OP, {
  connection: redisConnection(),
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 100 },
  },
})

export async function enqueueDockerOp(job: DockerOpJob) {
  return dockerOpQueue.add('run', job)
}

/**
 * One start job carries only ids — never a resolved path, never a slug — the
 * worker (features/editor/lifecycle.ts) re-resolves the scope itself via
 * `resolveDockerScope`, exactly like `DockerOpJob` above and for the same
 * reason: a queue payload is data written by a process that may not be this
 * one, and the worktree it names may have been removed in the time between
 * the route enqueuing this and the worker picking it up.
 *
 * A second variant on the same queue, not a second queue, is what the
 * design's own "own queue... runs both start jobs and the reap job" note
 * asks for: this queue's `concurrency: 1` is what keeps a start and a reap
 * sweep from ever running against the same container at once.
 */
export type EditorOpJob =
  | { kind: 'start'; operationId: string; projectId: string; sessionId: string }
  | { kind: 'reap'; reason: 'scheduled' | 'boot' }

/**
 * How often the reap sweep (features/editor/reaper.ts) runs on its own
 * schedule — a file-local constant, like `TURN_RECONCILE_INTERVAL_MS` above,
 * not an env var: nothing about this cadence is a deployment's to tune, only
 * this feature's own cleanup story.
 */
const EDITOR_REAP_INTERVAL_MS = 300_000

export const editorOpQueue = new Queue<EditorOpJob>(QUEUE_EDITOR_OP, {
  connection: redisConnection(),
  defaultJobOptions: {
    // Same reasoning as `dockerOpQueue`'s own `attempts: 1`: by the time a
    // start can fail, it may already have created a real container (or
    // partially pulled a real image) — retrying blind risks doubling that,
    // not undoing it. A user who wants to try again clicks Start again.
    attempts: 1,
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 100 },
  },
})

export async function enqueueEditorStart(job: Extract<EditorOpJob, { kind: 'start' }>) {
  return editorOpQueue.add('start', job)
}

export async function enqueueEditorReap(job: Extract<EditorOpJob, { kind: 'reap' }>) {
  return editorOpQueue.add('reap', job)
}

/** Idempotent by construction — see `ensureAttachmentsGcSchedule`'s own
 * comment above — safe, and correct, to call on every worker boot. */
export async function ensureEditorReapSchedule() {
  await editorOpQueue.upsertJobScheduler(
    'editor-reap-sweep',
    { every: EDITOR_REAP_INTERVAL_MS },
    { name: 'reap', data: { kind: 'reap', reason: 'scheduled' } },
  )
}

/**
 * A job on the database-backup queue: `'scheduled'` from the daily job
 * scheduler below, `'boot'` from the worker's start-up catch-up (src/
 * worker.ts). The reason is what decides whether a run may skip itself — see
 * SKIP_IF_NEWER_THAN_MS in features/backups/service.ts.
 */
export interface DbBackupJob {
  reason: 'scheduled' | 'boot'
}

/** The one job scheduler id the backup queue ever registers. */
export const DB_BACKUP_SCHEDULER_ID = 'db-backup-daily'

/**
 * 02:30 UTC, every day: a fixed UTC time, not an admin setting. Picked to be
 * quiet: night in Europe and the Americas, and an hour and a half clear of
 * the session-learning run on either side (01:00 on the production box, 04:00
 * by default — features/learning/schedule.ts). A dump would not block that
 * run anyway; it is a read-only snapshot, but there is no reason to have the
 * two compete for the disk.
 */
export const DB_BACKUP_CRON = '30 2 * * *'

/**
 * Its own queue, for the reason every queue here has one: a dump has nothing
 * to do with any other queue's work or cadence. `concurrency: 1` on its
 * worker (queue/db-backup.worker.ts) only covers one process; what actually
 * keeps two dumps from overlapping is the advisory lock runDbBackup holds.
 *
 * Unlike most queues here, a failed backup is retried: a dump has no side
 * effects beyond its own file, and without a retry one blip (Postgres
 * restarting at 02:30) costs a whole day of backups. The processor throws
 * BullMQ's UnrecoverableError for the failures a retry cannot fix (pg_dump
 * missing or older than the server, or too little free disk space for the
 * dump), so those are logged once, not thrice.
 */
export const dbBackupQueue = new Queue<DbBackupJob>(QUEUE_DB_BACKUP, {
  connection: redisConnection(),
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 5 * 60_000 },
    removeOnComplete: { count: 50 },
    removeOnFail: { count: 50 },
  },
})

export async function enqueueDbBackup(job: DbBackupJob) {
  return dbBackupQueue.add('backup', job)
}

/**
 * Registers the daily backup, or removes it when BACKUPS_ENABLED is off (so
 * a schedule left over from before the switch was flipped stops producing
 * jobs). Idempotent by construction, like `ensureAttachmentsGcSchedule`
 * above: safe, and correct, to call on every worker boot.
 */
export async function ensureDbBackupSchedule(enabled: boolean = env.BACKUPS_ENABLED) {
  if (!enabled) {
    await dbBackupQueue.removeJobScheduler(DB_BACKUP_SCHEDULER_ID)
    return
  }
  await dbBackupQueue.upsertJobScheduler(
    DB_BACKUP_SCHEDULER_ID,
    { pattern: DB_BACKUP_CRON, tz: 'UTC' },
    { name: 'backup', data: { reason: 'scheduled' } },
  )
}

/**
 * A job on the update-check queue: `'scheduled'` from the hourly job scheduler
 * below, `'boot'` from the worker's start-up check (src/worker.ts). The reason
 * is what decides whether a run may skip itself — see
 * SKIP_IF_CHECKED_WITHIN_MS in features/updates/service.ts. (A manual check
 * from the UI never goes through this queue: POST /updates/check runs inline.)
 */
export interface UpdateCheckJob {
  reason: 'scheduled' | 'boot'
}

/** The one job scheduler id the update-check queue ever registers. */
export const UPDATE_CHECK_SCHEDULER_ID = 'update-check-hourly'

/**
 * A file-local constant, like `TURN_RECONCILE_INTERVAL_MS` above, not an env
 * var: the cadence is this feature's own, and nothing about it is a
 * deployment's to tune — a raw.githubusercontent.com file is served through a
 * CDN that caches for minutes anyway, so polling faster would only see the same
 * answer.
 */
const UPDATE_CHECK_INTERVAL_MS = 3_600_000

/**
 * How long after the worker starts its one boot check runs. Not immediate: the
 * worker is still bringing up its other queues, and a box that has only just
 * booted may not have a network route yet — a few seconds' grace costs nothing
 * for a check nobody is waiting on.
 */
export const UPDATE_CHECK_BOOT_DELAY_MS = 30_000

/**
 * Its own queue, for the reason every queue here has one: a version fetch has
 * nothing to do with any other queue's work or cadence, and `concurrency: 1`
 * on its worker (queue/update-check.worker.ts) is scoped to it alone.
 *
 * `attempts: 1`: the check records its own failure on the stored state and the
 * next hourly tick is the retry — a BullMQ retry would only fetch the same
 * file again seconds after it failed.
 */
export const updateCheckQueue = new Queue<UpdateCheckJob>(QUEUE_UPDATE_CHECK, {
  connection: redisConnection(),
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: { count: 50 },
    removeOnFail: { count: 50 },
  },
})

export async function enqueueUpdateCheck(job: UpdateCheckJob, opts?: { delayMs?: number }) {
  // No jobId, on purpose: removeOnComplete keeps recent completed jobs, and
  // BullMQ treats adding a job whose id still exists as a no-op, so a fixed id
  // would swallow the boot check on every restart after the first.
  return updateCheckQueue.add(
    'check',
    job,
    opts?.delayMs !== undefined ? { delay: opts.delayMs } : undefined,
  )
}

/**
 * Registers the hourly check. Idempotent by construction, like
 * `ensureAttachmentsGcSchedule` above: safe, and correct, to call on every
 * worker boot.
 *
 * BullMQ fires a first-time `every` scheduler immediately, and one whose slot
 * passed while the worker was down fires at once on return. That is why the
 * boot check is a separate job with its own 5-minute skip window rather than
 * relying on this: whichever of the two lands second sees a fresh successful
 * check and does nothing, so a restart never fetches twice.
 */
export async function ensureUpdateCheckSchedule() {
  await updateCheckQueue.upsertJobScheduler(
    UPDATE_CHECK_SCHEDULER_ID,
    { every: UPDATE_CHECK_INTERVAL_MS },
    { name: 'check', data: { reason: 'scheduled' } },
  )
}
