import { z } from 'zod'
import { logger } from '@/shared/lib/logger'
import { compareVersions, parseVersion } from '@/shared/lib/version'
import { readNotifiedVersion, writeNotifiedVersion } from './notified-version'

// The repo's own version.json on its default branch — what the next
// installation of agentoo would be running. raw.githubusercontent.com answers
// with `access-control-allow-origin: *`, so a plain browser fetch reads it.
export const VERSION_URL =
  'https://raw.githubusercontent.com/tomasci/agentoo3/refs/heads/main/version.json'

// Not on the very first frame: the app is busy loading its own data then, and
// a reader who opens a tab for a second does not need a request to GitHub.
export const INITIAL_CHECK_DELAY_MS = 5_000
export const CHECK_INTERVAL_MS = 60 * 60 * 1000

// The shape of version.json (vite.config.ts reads the same file), parsed
// rather than cast: it is a file on someone else's server, and a change in
// its shape should fail here as "no answer", not as `NaN.undefined.undefined`
// in a toast.
const remoteVersionSchema = z.object({
  major: z.number().int().nonnegative(),
  minor: z.number().int().nonnegative(),
  build: z.number().int().nonnegative(),
})

/**
 * The newest released version as `"major.minor.build"`, or `undefined` when
 * it cannot be had — offline, GitHub down or rate-limiting, a body that is
 * not the version.json shape. Never throws: this runs unattended on a timer,
 * so a failure is a line in the log and a try again in an hour, not an
 * unhandled rejection.
 *
 * `cache: 'no-store'` because the whole point is to see a release the moment
 * it lands; a browser-cached copy would hold the answer back for however long
 * GitHub's own `max-age` says. An abort (the component unmounting) is
 * expected, not a failure, so it returns quietly.
 */
export async function fetchLatestVersion(
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const response = await fetchFn(VERSION_URL, { cache: 'no-store', signal })
    if (!response.ok) {
      logger.warn(`Update check: ${VERSION_URL} answered ${response.status}`)
      return undefined
    }
    const parsed = remoteVersionSchema.safeParse(await response.json())
    if (!parsed.success) {
      logger.warn('Update check: version.json is not in the expected shape', parsed.error)
      return undefined
    }
    const { major, minor, build } = parsed.data
    return `${major}.${minor}.${build}`
  } catch (error) {
    if (signal?.aborted) return undefined
    logger.warn('Update check: could not fetch the latest version', error)
    return undefined
  }
}

/**
 * Whether to tell the reader about `latest`: only when it is newer than what
 * is running *and* newer than the last version they were already told about —
 * so the same release never notifies twice (not on the next hourly check, not
 * after a reload), while a later one still does.
 *
 * Anything that does not parse as `major.minor.build` — `current` is `'dev'`
 * under `bun test`, `latest` is `undefined` when the fetch failed — reads as
 * "nothing to say"; an unparseable `lastNotified` reads as "never told".
 */
export function shouldNotify(
  current: string,
  latest: string | undefined,
  lastNotified: string | undefined,
): boolean {
  const currentVersion = parseVersion(current)
  const latestVersion = parseVersion(latest)
  if (!currentVersion || !latestVersion) return false
  if (compareVersions(latestVersion, currentVersion) <= 0) return false
  const notifiedVersion = parseVersion(lastNotified)
  return !notifiedVersion || compareVersions(latestVersion, notifiedVersion) > 0
}

/**
 * One check: fetch, decide, and — only if there is something new — remember
 * it and call `notify`. The version is written *before* `notify` runs, so a
 * second tab whose own check lands in between sees it and stays quiet, and a
 * `notify` that throws cannot cause the same notice to be retried every hour.
 * Never throws.
 */
export async function runUpdateCheck(deps: {
  current: string
  fetchFn?: typeof fetch
  signal?: AbortSignal
  notify: (version: string) => void
}): Promise<void> {
  const { current, fetchFn, signal, notify } = deps
  try {
    const latest = await fetchLatestVersion(fetchFn, signal)
    // Unmounted while the request was in flight: nothing is left to show a
    // toast's action to, so neither notify nor spend the once-per-version.
    if (signal?.aborted) return
    if (!latest || !shouldNotify(current, latest, readNotifiedVersion())) return
    writeNotifiedVersion(latest)
    notify(latest)
  } catch (error) {
    logger.warn('Update check failed', error)
  }
}
