// The decisions behind auto-linking, as pure functions of plain values: who a
// session is linked for, whether its origin might still be on its way, what
// counts as a user the bot cannot reach, and how long to wait before a retry.
// Kept apart from the scan (autolink.ts) so each can be checked on its own, and
// so the scan and the compaction notes (compaction-links.ts) share one rule
// instead of each keeping a copy that drifts.

import type { TelegramUser } from './bindings'
import { TelegramApiError } from './client'
import type { OpenDispatch } from './new-sessions'

/**
 * How long a session is left alone after it appears before the bot looks at it.
 *
 * Two things can still be moving when a session row has just been written, and
 * a link made too early gets one of them wrong:
 *  - The write that says where it came from. Both origin markers are written
 *    AFTER the session row, so a session read too soon is indistinguishable from
 *    an ordinary one. features/automations/scheduler.ts inserts the run (in its
 *    claim transaction), then calls createSession, then writes
 *    `automation_runs.session_id`; createSession inserts the session row first
 *    and only then cuts a git worktree, so the gap is as long as the worktree
 *    takes. A wrong guess would link an automation session for a user who
 *    excluded automations, and it cannot be taken back. The compaction marker is
 *    not an issue here: compactions are announced from their own row, which is
 *    written last (see `finishedAt` in new-sessions.ts), not from the session.
 *  - A session started from Telegram is bound by /new within the same flow that
 *    created it (a worktree and a topic, normally a second or two). A grace
 *    longer than that means the scan usually finds it bound and has nothing to do.
 *
 * Fifteen seconds covers both in the ordinary case and a few ticks of the
 * supervisor (5 s), at the price that a topic appears 15 to 20 seconds after
 * the session. A grace cannot bound the worktree, though, so a slow one is
 * covered by the precise check `awaitsOrigin` instead of a bigger number.
 */
export const GRACE_MS = 15_000

/** The longest a session is held back for an automation dispatch that has not
 * recorded it yet. The scheduler fails a run still `dispatching` after ten
 * minutes (STALE_DISPATCH_AFTER_MS in features/automations/scheduler.ts), so
 * past that the run is dead and the session has no origin to wait for. Without
 * a bound a worker that died mid-dispatch would hold every later session up. */
export const MAX_ORIGIN_WAIT_MS = 10 * 60_000

/** Sessions (or compactions) looked at per tick. */
export const BATCH_SIZE = 50

/** Tries at one session in all, the first included, before it is given up on. */
export const MAX_ATTEMPTS = 5

/** The wait after the first failed try; each failure doubles it (5, 10, 20, 40
 * s), the same shape as outbound.ts's summary retries. */
export const RETRY_BASE_MS = 5_000

/** How long one pass may keep starting new sessions. A flood of them (a schedule
 * that fires for many projects at once) is spread over ticks rather than holding
 * the supervisor, whose other upkeep shares its pass. */
export const PASS_BUDGET_MS = 20_000

/** Where a scan starts when it has never run: before every UUID, so a session
 * created in the very millisecond of the starting time is not skipped. */
export const NIL_UUID = '00000000-0000-0000-0000-000000000000'

/** The wait before try number `attempts + 1`, after `attempts` failures. */
export const retryDelayMs = (attempts: number): number => RETRY_BASE_MS * 2 ** (attempts - 1)

type Opted = Pick<
  TelegramUser,
  'autoLink' | 'autoLinkAutomations' | 'autoLinkSince' | 'unreachableAt'
>

/**
 * Whether a session is linked for `user` without their asking: auto-linking is
 * on, they can be written to, and the session was created at or after the
 * moment they switched it on (so switching it on never backfills). A session an
 * automation started also needs their automations option.
 *
 * Both the ordinary scan and the compaction notes decide with this, so a
 * session is never linked by one and called "not eligible" by the other.
 */
export function wantsAutoLink(
  user: Opted,
  session: { createdAt: Date },
  fromAutomation: boolean,
): boolean {
  if (!user.autoLink || user.unreachableAt !== null) return false
  // On with no stamp is only a hand-edited row; nothing is eligible rather than
  // everything (see bindings.updateUser).
  if (user.autoLinkSince === null) return false
  if (session.createdAt.getTime() < user.autoLinkSince.getTime()) return false
  return !fromAutomation || user.autoLinkAutomations
}

/**
 * Whether `session`, which no automation run names, might still turn out to be
 * one: an automation of its project claimed its occurrence before the session
 * was created and has not recorded a session yet, so this could be the one it is
 * about to record. True means "hold it back and look again next tick".
 *
 * It errs towards waiting (another session of that project, made by hand in the
 * same seconds, waits too, and is linked a few seconds later), never towards
 * linking. Bounded by MAX_ORIGIN_WAIT_MS.
 */
export function awaitsOrigin(
  session: { projectId: string; createdAt: Date },
  dispatches: readonly OpenDispatch[],
  nowMs: number,
): boolean {
  if (nowMs - session.createdAt.getTime() >= MAX_ORIGIN_WAIT_MS) return false
  return dispatches.some(
    (dispatch) =>
      dispatch.projectId === session.projectId &&
      dispatch.startedAt.getTime() <= session.createdAt.getTime(),
  )
}

/**
 * Whether Telegram's refusal means the user cannot be written to at all: they
 * blocked the bot (403), or have never started it (a 400 "chat not found", which
 * is what Telegram answers for a user the bot has no chat with). Neither is a
 * failure to retry; the user is marked unreachable and skipped, and a message
 * from them clears it.
 */
export function isUnreachableError(error: unknown): boolean {
  return (
    error instanceof TelegramApiError &&
    (error.isBlocked || (error.code === 400 && /chat not found/i.test(error.description)))
  )
}
