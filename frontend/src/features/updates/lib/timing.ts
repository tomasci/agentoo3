// The page's clocks, all in one place so the numbers the brief names are not
// scattered through components and hooks.

/** How often the page asks for the state while something is in flight. */
export const POLL_MS = 2_000
/** The longest a failing poll waits before the next one. */
export const POLL_BACKOFF_CAP_MS = 15_000
/** How long a check the reader asked for may take before the page gives up on it. */
export const CHECK_TIMEOUT_MS = 120_000
/** How long an update the reader asked for may take to show up as a run. */
export const RUN_START_TIMEOUT_MS = 120_000
/** How long the API may stay unreachable during an update before the page
 *  stops calling it expected and says it is taking longer than it should. */
export const RESTART_WINDOW_MS = 5 * 60_000
/** A request file this old, still sitting there, means nothing is reading it. */
export const STALE_TRIGGER_MS = 60_000

/**
 * The wait before the next poll after `failures` failed ones in a row: the
 * normal interval while things work, then growing by half each time, capped.
 * An API that is mid-restart does not need asking every two seconds, and one
 * that is down for good should not be hammered by every open tab.
 */
export function pollDelayMs(failures: number): number {
  if (failures <= 0) return POLL_MS
  return Math.min(POLL_MS * 1.5 ** failures, POLL_BACKOFF_CAP_MS)
}

/** Whether a request file's modification time (ISO 8601) is old enough to say
 *  the updater is not picking requests up. An unparseable time is "not stale":
 *  there is nothing to measure. */
export function isStaleTrigger(requestedAt: string | null, now: number): boolean {
  if (!requestedAt) return false
  const at = Date.parse(requestedAt)
  return Number.isFinite(at) && now - at > STALE_TRIGGER_MS
}
