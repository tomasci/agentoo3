// Is a newer release out? The worker fetches the project's published
// version.json hourly (queue/update-check.worker.ts), compares it with the
// running VERSION, and records the outcome in one system_settings row. Both the
// bell (features/notifications/service.ts → readPendingUpdateNotice) and the
// /updates routes read that row back; see backend/README.md's "Updates" section.
//
// Dependency direction: notifications → updates, never the other way.
import { eq, sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { systemSettings } from '@/db/schema'
import { env } from '@/env'
import { logger } from '@/lib/logger'
import { isNewerVersion, parseVersion, VERSION } from '@/lib/version'
import {
  remoteVersionSchema,
  type StoredUpdateCheck,
  storedUpdateCheckSchema,
  UPDATE_CHECK_KEY,
  UPDATE_ERROR_MAX_LENGTH,
  type UpdateStatusDto,
} from './schema'

/**
 * Serialises every write to the stored check state — two checks (the worker's
 * hourly one, an operator's manual one from the API process) can finish at the
 * same moment, and a read-then-compute-then-upsert needs one so neither
 * overwrites the other's `notifiedVersion`. A transaction-scoped
 * `pg_advisory_xact_lock`, deliberately not db/client.ts's `withAdvisoryLock`:
 * that holds one pool connection for the lock and needs a second from the same
 * pool for the work it guards, which a burst of POST /updates/check could
 * exhaust (the 10-connection pool, 11 callers). This lock lives on the one
 * connection the transaction already holds — see notifications/service.ts's
 * READ_THROUGH_LOCK_KEY for the same reasoning at length.
 *
 * The network fetch happens before the transaction, never inside it: a slow
 * GitHub must not hold a pooled connection (or the lock) for up to the timeout.
 */
const UPDATE_CHECK_LOCK_KEY = 'updates:check-state'

/** 'scheduled' is the hourly tick, 'boot' the worker's start-up check, 'manual'
 * the operator's POST /updates/check. */
export type UpdateCheckReason = 'scheduled' | 'boot' | 'manual'

export const UPDATE_CHECK_TIMEOUT_MS = 10_000

/**
 * A run skips itself, without fetching, when the last *successful* check is
 * younger than this. A failed last check never causes a skip: the point of the
 * window is not to repeat work that already worked.
 *
 * - boot: 5 minutes. A first-time BullMQ `every` scheduler fires at once, and
 *   one that was down past its slot fires at once on return; the boot job is
 *   enqueued with a delay too, so without this the two would fetch back to back.
 * - scheduled / manual: never; the schedule is the cadence, and a manual check
 *   is somebody asking for a fresh answer.
 */
export const SKIP_IF_CHECKED_WITHIN_MS: Record<UpdateCheckReason, number> = {
  scheduled: 0,
  boot: 5 * 60_000,
  manual: 0,
}

/**
 * What this module needs of `fetch`. Narrower than `typeof fetch`, which under
 * Bun also carries `preconnect`, so a test's fake needs no cast.
 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type FetchOutcome = { ok: true; version: string } | { ok: false; error: string }

/**
 * A URL safe to log: no credentials, no query string. A private raw.github URL
 * carries its access token in the query, and an operator-supplied one may carry
 * userinfo; neither belongs in a log line.
 */
function loggableUrl(url: string): string {
  try {
    const { origin, pathname } = new URL(url)
    return `${origin}${pathname}`
  } catch {
    return '(unparseable URL)'
  }
}

/**
 * Fetches and parses the published version. Never throws: every failure is a
 * short, fixed-vocabulary `error` that is safe to store and return from the API
 * — no URL, no response body, nothing the remote end controls. The full detail
 * goes to the log instead.
 */
export async function fetchLatestVersion(
  opts: { url?: string; fetch?: FetchLike; timeoutMs?: number } = {},
): Promise<FetchOutcome> {
  const url = opts.url ?? env.UPDATE_CHECK_URL
  const timeoutMs = opts.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS
  // Resolved at call time, not import time, so a test that replaces
  // globalThis.fetch afterwards is honoured (telegram/client.ts does the same).
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const safeUrl = loggableUrl(url)

  const fail = (error: string, detail?: string): FetchOutcome => {
    logger.warn(`Update check failed (${safeUrl}): ${detail ?? error}`)
    return { ok: false, error }
  }

  const signal = AbortSignal.timeout(timeoutMs)
  // Raced against the signal rather than trusting `fetch` to honour it: the
  // real one does, a substitute handed in through opts.fetch may not, and a
  // check that cannot time out would hang whoever awaits it — the operator's
  // POST /updates/check included.
  const timedOut = new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })

  let body: string
  try {
    // One try for the request and its body: a connection that drops mid-body is
    // the same failure as one that never connected.
    const response = await Promise.race([
      doFetch(url, { signal, headers: { accept: 'application/json' } }),
      timedOut,
    ])
    if (!response.ok) {
      // Release the socket without reading whatever the server sent.
      void response.body?.cancel().catch(() => undefined)
      return fail(`HTTP ${response.status}`)
    }
    body = await Promise.race([response.text(), timedOut])
  } catch (error) {
    if (signal.aborted) return fail(`Timed out after ${timeoutMs / 1000}s`)
    // The error text may quote the URL; keep the log line to the loggable form.
    const message = error instanceof Error ? error.message : String(error)
    return fail('Network error', url ? message.replaceAll(url, safeUrl) : message)
  }

  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    return fail('Response is not JSON')
  }
  const parsed = remoteVersionSchema.safeParse(json)
  if (!parsed.success) return fail('Response is not a {major, minor, build} version')
  const { major, minor, build } = parsed.data
  return { ok: true, version: `${major}.${minor}.${build}` }
}

/**
 * The state after one check. Pure — `now` and `current` are arguments — so the
 * rules are testable without a clock, a database or a network.
 *
 * - A failed fetch changes only the bookkeeping (`lastCheckedAt`, `lastCheckOk`,
 *   `lastError`); the last good `latestVersion` and what was already announced
 *   survive it, so an outage neither hides a known update nor re-announces one.
 * - A successful fetch records `latestVersion`, and announces it (sets
 *   `notifiedVersion`/`notifiedAt`) only when it is newer than what is running
 *   AND newer than anything announced before. "Newer than what was announced",
 *   not "different from": if the file ever steps back (a revert) and then
 *   forward to the already-announced version, that must not notify twice.
 */
export function nextUpdateCheckState(
  prev: StoredUpdateCheck | undefined,
  outcome: FetchOutcome,
  current: string,
  now: Date,
): StoredUpdateCheck {
  const lastCheckedAt = now.toISOString()
  const latestVersion = prev?.latestVersion ?? null
  let notifiedVersion = prev?.notifiedVersion ?? null
  let notifiedAt = prev?.notifiedAt ?? null

  if (!outcome.ok) {
    return {
      lastCheckedAt,
      lastCheckOk: false,
      lastError: outcome.error.slice(0, UPDATE_ERROR_MAX_LENGTH),
      latestVersion,
      notifiedVersion,
      notifiedAt,
    }
  }

  const newerThanAnnounced =
    notifiedVersion === null ||
    parseVersion(notifiedVersion) === undefined ||
    isNewerVersion(outcome.version, notifiedVersion)
  if (isNewerVersion(outcome.version, current) && newerThanAnnounced) {
    notifiedVersion = outcome.version
    notifiedAt = lastCheckedAt
  }
  return {
    lastCheckedAt,
    lastCheckOk: true,
    lastError: null,
    latestVersion: outcome.version,
    notifiedVersion,
    notifiedAt,
  }
}

/**
 * Reads the one system_settings row this feature owns, treating both "no row"
 * and "a row that fails to validate" as absent — mirrors notifications/
 * service.ts's readStoredReadThrough, so a hand-edited or stale value degrades
 * the feature (the next check rewrites it) instead of 500ing the request.
 *
 * Takes its executor so runUpdateCheck can read from inside the transaction that
 * holds UPDATE_CHECK_LOCK_KEY, on that transaction's own connection.
 */
export async function readUpdateCheckState(
  executor: Pick<typeof db, 'select'> = db,
): Promise<StoredUpdateCheck | undefined> {
  const [row] = await executor
    .select({ value: systemSettings.value })
    .from(systemSettings)
    .where(eq(systemSettings.key, UPDATE_CHECK_KEY))
    .limit(1)
  if (!row) return undefined

  const parsed = storedUpdateCheckSchema.safeParse(row.value)
  if (!parsed.success) {
    logger.warn(
      `Stored ${UPDATE_CHECK_KEY} does not match the expected shape — treating it as unset`,
    )
    return undefined
  }
  return parsed.data
}

/**
 * The version the bell should be announcing, if any. Present only while the
 * announced version is still newer than what is running, which is what makes the
 * notification disappear on its own once the install is upgraded — nothing has
 * to clear it.
 */
export async function readPendingUpdateNotice(
  current: string = VERSION,
): Promise<{ version: string; notifiedAt: string } | undefined> {
  const state = await readUpdateCheckState()
  if (!state?.notifiedVersion || !state.notifiedAt) return undefined
  if (!isNewerVersion(state.notifiedVersion, current)) return undefined
  return { version: state.notifiedVersion, notifiedAt: state.notifiedAt }
}

function toStatus(state: StoredUpdateCheck | undefined, current: string): UpdateStatusDto {
  return {
    currentVersion: current,
    latestVersion: state?.latestVersion ?? null,
    // Computed here on every read, never stored: the running version changes
    // under a stored answer when the install is upgraded.
    updateAvailable: isNewerVersion(state?.latestVersion, current),
    lastCheckedAt: state ? new Date(state.lastCheckedAt).toISOString() : null,
    lastCheckOk: state?.lastCheckOk ?? null,
    lastError: state && !state.lastCheckOk ? state.lastError : null,
  }
}

export async function getUpdateStatus(): Promise<UpdateStatusDto> {
  return toStatus(await readUpdateCheckState(), VERSION)
}

/**
 * Runs one check and returns the resulting status. A failed fetch is a normal
 * result here (`lastCheckOk: false`), not a throw; only a database failure
 * throws. Safe to run twice at once or to repeat: the write is one upsert under
 * UPDATE_CHECK_LOCK_KEY, and the notify-once rule in nextUpdateCheckState is
 * evaluated against the row as it is at that moment.
 */
export async function runUpdateCheck(opts: {
  reason: UpdateCheckReason
  fetch?: FetchLike
  url?: string
  now?: () => Date
}): Promise<UpdateStatusDto> {
  const now = opts.now ?? (() => new Date())

  const skipWindowMs = SKIP_IF_CHECKED_WITHIN_MS[opts.reason]
  if (skipWindowMs > 0) {
    const last = await readUpdateCheckState()
    if (last?.lastCheckOk) {
      const ageMs = now().getTime() - new Date(last.lastCheckedAt).getTime()
      // ageMs >= 0: a stamp in the future (the clock was stepped back) must not
      // count as "recent", or every boot check would skip until it caught up.
      if (ageMs >= 0 && ageMs < skipWindowMs) {
        logger.info(
          `Update check (${opts.reason}) skipped: the last successful check was ${Math.round(ageMs / 1000)}s ago`,
        )
        return toStatus(last, VERSION)
      }
    }
  }

  // Outside any lock or transaction — see UPDATE_CHECK_LOCK_KEY.
  const outcome = await fetchLatestVersion({ url: opts.url, fetch: opts.fetch })
  const checkedAt = now()

  const { state, announced } = await db.transaction(async (tx) => {
    // Held by the transaction, released at commit or rollback, on the
    // connection the read and upsert below already use.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${UPDATE_CHECK_LOCK_KEY}, 0))`,
    )
    const prev = await readUpdateCheckState(tx)
    const next = nextUpdateCheckState(prev, outcome, VERSION, checkedAt)
    await tx
      .insert(systemSettings)
      .values({ key: UPDATE_CHECK_KEY, value: next, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: { value: next, updatedAt: new Date() },
      })
    return { state: next, announced: next.notifiedVersion !== (prev?.notifiedVersion ?? null) }
  })

  if (announced) {
    logger.info(`Update available: ${state.notifiedVersion} (running ${VERSION})`)
  }
  return toStatus(state, VERSION)
}
