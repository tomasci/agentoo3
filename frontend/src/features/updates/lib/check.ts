import type { UpdateCheckResult, UpdateState } from '../model/types'

/**
 * The last check result as the page should show it, or `null` for "no check
 * has really run yet".
 *
 * Two corrections to what the server reports, both of which would otherwise
 * show something that is not true:
 * - The very first check is preceded by a placeholder (`state: "error"`,
 *   `code: "no_previous_check"`) so the file always has the right shape. It is
 *   not a failure, it is the absence of an answer.
 * - Right after an update succeeds, check.json still says "available" for a
 *   moment — the updater refreshes it after writing the final status. If the
 *   commit it calls available is the one now installed, it is up to date.
 */
export function effectiveCheck(state: UpdateState): UpdateCheckResult | null {
  const check = state.check
  if (!check) return null
  if (check.state === 'error' && check.error?.code === 'no_previous_check') return null
  if (check.state === 'available' && check.latest && isInstalled(state, check.latest)) {
    return { ...check, state: 'up_to_date', behindBy: 0 }
  }
  return check
}

function isInstalled(
  state: UpdateState,
  latest: NonNullable<UpdateCheckResult['latest']>,
): boolean {
  if (state.current.sha) return state.current.sha === latest.sha
  return latest.version !== null && latest.version === state.current.version
}

/** What the page has seen of one check it is waiting on. */
export interface CheckProgress {
  /** A request, or a check in progress, has been observed since the ask. */
  sawPending: boolean
  /** Polls in a row that showed nothing pending and nothing new. */
  quietPolls: number
}

export const NEW_CHECK_PROGRESS: CheckProgress = { sawPending: false, quietPolls: 0 }

/**
 * Looks at one state read and says whether the check the reader asked for
 * (at `askedAt`, a `Date.now()` value) has an answer.
 *
 * It does, when the result is newer than the ask — and finished: the file
 * keeps the *previous* result's fields while a check runs, and the very first
 * check's placeholder is stamped "now", so `inProgress` has to be false too.
 * It also does when nothing is pending: either the server reused a result
 * under 30 seconds old and never queued anything (nothing was ever pending),
 * or the request was picked up and the check finished. For that second case
 * one extra quiet read is required, because the updater deletes the request
 * *before* it marks the check in progress, and a read that lands in that gap
 * looks exactly like "finished" while still showing the old result.
 *
 * `checkedAt` is the server's clock and `askedAt` the browser's; with the
 * two skewed, "newer than the ask" may never come true, which is why the
 * "nothing pending" way out exists at all.
 */
export function advanceCheckWatch(
  progress: CheckProgress,
  state: UpdateState,
  askedAt: number,
): { progress: CheckProgress; done: boolean } {
  const check = state.check
  const pending = state.checkRequested || check?.inProgress === true
  if (check && !check.inProgress && Date.parse(check.checkedAt) > askedAt) {
    return { progress, done: true }
  }
  if (pending) return { progress: { sawPending: true, quietPolls: 0 }, done: false }
  if (!progress.sawPending) return { progress, done: true }
  if (progress.quietPolls >= 1) return { progress, done: true }
  return { progress: { ...progress, quietPolls: progress.quietPolls + 1 }, done: false }
}
