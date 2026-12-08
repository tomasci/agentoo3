import { logger } from '@/shared/lib/logger'
import type { UpdateState } from '../model/types'
import { effectiveCheck } from './check'
import { readNotifiedSha, writeNotifiedSha } from './notified-sha'
import { shortSha } from './revision'

// Not on the very first frame: the app is busy loading its own data then, and
// a reader who opens a tab for a second does not need a request about updates.
export const INITIAL_CHECK_DELAY_MS = 5_000
export const CHECK_INTERVAL_MS = 60 * 60 * 1000

/** What the toast says: the commit that identifies the release, and the two
 *  versions to show the reader. */
export interface AvailableUpdate {
  sha: string
  version: string
  current: string
}

/**
 * The newer release the server says is out, or `null` when there is nothing
 * to tell the reader.
 *
 * The server does the comparing — it knows the repository and branch this
 * install follows, which a browser never could — so this only reads its
 * verdict: `check.state === 'available'`. Anything else (up to date, a
 * diverged checkout, an error, no check yet) is not news.
 *
 * While an update is already running or requested there is nothing to
 * announce either: check.json is not refreshed until the run ends, so it
 * would still call the release being installed "available".
 */
export function availableUpdate(state: UpdateState): AvailableUpdate | null {
  const check = effectiveCheck(state)
  if (check?.state !== 'available' || !check.latest) return null
  if (state.runRequested || (state.run?.state === 'running' && !state.run.stale)) return null
  const { sha, version } = check.latest
  return { sha, version: version ?? shortSha(sha) ?? sha, current: state.current.version }
}

/** Whether to tell the reader about this release: not if they were already
 *  told about this exact commit — not on the next hourly check, not after a
 *  reload — while a later one still notifies. */
export function shouldNotify(
  update: AvailableUpdate,
  lastNotifiedSha: string | undefined,
): boolean {
  return update.sha !== lastNotifiedSha
}

/**
 * One check: ask the server, decide, and — only if there is something new —
 * remember it and call `notify`. The sha is written *before* `notify` runs, so
 * a second tab whose own check lands in between sees it and stays quiet, and a
 * `notify` that throws cannot cause the same notice to be retried every hour.
 * Never throws: this runs unattended on a timer, so a failure is a line in the
 * log and another try in an hour, not an unhandled rejection.
 */
export async function runUpdateCheck(deps: {
  fetchState: (signal?: AbortSignal) => Promise<UpdateState>
  signal?: AbortSignal
  notify: (update: AvailableUpdate) => void
}): Promise<void> {
  const { fetchState, signal, notify } = deps
  try {
    const state = await fetchState(signal)
    // Unmounted while the request was in flight: nothing is left to show a
    // toast's action to, so neither notify nor spend the once-per-release.
    if (signal?.aborted) return
    const update = availableUpdate(state)
    if (!update || !shouldNotify(update, readNotifiedSha())) return
    writeNotifiedSha(update.sha)
    notify(update)
  } catch (error) {
    // An abort is the component unmounting — expected, not worth a log line.
    if (signal?.aborted) return
    logger.warn('Update check failed', error)
  }
}
