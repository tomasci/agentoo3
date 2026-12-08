// The API side of "Update now".
//
// An update is not something this process does. A root systemd oneshot does it
// — fast-forwards the checkout and runs the installer — and it is started by a
// `.path` unit when this API creates an empty file in `<state>/trigger/`. The
// API cannot call sudo (its unit runs with NoNewPrivileges=true), so a file in
// a directory the app user owns is the whole of the interface in that
// direction; in the other, root writes status.json, check.json and
// installed.json and this reads them.
//
// So this module never spawns a process and never writes anywhere but
// `trigger/`. What it adds on top of the files is judgement: whether updates are
// possible here at all, whether a request would collide with one already in
// flight, and which of root's numbers to distrust (a run whose heartbeat
// stopped is not running, whatever its state says).
//
// Anything root wrote is shown to a browser, and it is text from git and the
// installer, so what could carry a credential is passed through redactSecrets
// first.

import { AppError, notFound } from '@/lib/errors'
import { logger } from '@/lib/logger'
import { VERSION } from '@/lib/version'
import { withTimeout } from '@/lib/with-timeout'
import { nodeDrainStatus } from '@/queue/drain'
import {
  checkTriggerDir,
  createTrigger,
  isRunStale,
  logPath,
  readCheck,
  readInstalled,
  readStatus,
  readUpdateConf,
  redactSecrets,
  stripCredentials,
  tailLog,
  triggerDir,
  triggerExists,
  triggerRequestedAt,
  type UpdatePaths,
  updatePaths,
} from './files'
import {
  MAX_LOG_LINES,
  type UpdateCheck,
  type UpdateLogDto,
  type UpdateStateDto,
  type UpdateStatus,
} from './schema'

/** A check younger than this answers a "check now" without asking the updater
 * again; the button is easy to hammer and a check is a network round trip to
 * the remote. */
const CHECK_DEBOUNCE_MS = 30_000

/** Reading the drain state touches Redis, whose connection retries forever
 * rather than failing (see lib/with-timeout.ts); a status request must not
 * inherit that. */
const DRAIN_READ_TIMEOUT_MS = 5_000

const unsupported = (reason: string) => new AppError(reason, 503, { code: 'update_unsupported' })

const alreadyRunning = (message: string) => new AppError(message, 409, { code: 'update_running' })

interface Support {
  /** Null when supported. */
  reason: string | null
  source: UpdateStateDto['source']
}

/**
 * Whether this install can be updated from the UI, and from where.
 *
 * Both halves of the answer are about the *API process*, not about the box: a
 * conf the updater could read but this user cannot, or a trigger directory
 * root can write but this user cannot, is unsupported here, because a button
 * that cannot do anything is worse than no button.
 */
async function readSupport(paths: UpdatePaths): Promise<Support> {
  const conf = await readUpdateConf(paths)
  if (conf.kind === 'missing') {
    return {
      reason: `In-app updates are not set up on this install (${paths.confFile} does not exist).`,
      source: null,
    }
  }
  if (conf.kind === 'unreadable') {
    return {
      reason: `The update configuration ${paths.confFile} cannot be read by the API (${conf.reason}).`,
      source: null,
    }
  }

  const { repoUrl, branch } = conf.conf
  const source =
    repoUrl && branch ? { repo: redactSecrets(stripCredentials(repoUrl)), branch } : null

  const dir = await checkTriggerDir(paths)
  const dirReason = {
    ok: null,
    // Two causes look the same from here: the operator turned one-click updates
    // off (the installer removes the directory), or the updater was never
    // installed. The message names both and the one command that fixes either.
    missing:
      'In-app updates are turned off on this install, or the updater is not installed ' +
      `(the update trigger directory ${triggerDir(paths)} does not exist). ` +
      'Turn them on with: UPDATE_ENABLE=1 sudo /opt/agentoo/install.sh --only update',
    not_a_directory: `${triggerDir(paths)} is not a directory.`,
    not_writable: `The API cannot write to the update trigger directory ${triggerDir(paths)}.`,
  }[dir]
  return { reason: dirReason, source }
}

// --- what root wrote, made safe to show -----------------------------------------

const clean = (text: string | null): string | null => (text === null ? null : redactSecrets(text))

function sanitizeSource<T extends { repo: string }>(source: T): T {
  return { ...source, repo: redactSecrets(stripCredentials(source.repo)) }
}

function sanitizeStatus(status: UpdateStatus): UpdateStatus {
  return {
    ...status,
    step: clean(status.step),
    detail: clean(status.detail),
    source: sanitizeSource(status.source),
    error: status.error && { ...status.error, message: redactSecrets(status.error.message) },
  }
}

function sanitizeCheck(check: UpdateCheck): UpdateCheck {
  return {
    ...check,
    source: sanitizeSource(check.source),
    error: check.error && { ...check.error, message: redactSecrets(check.error.message) },
  }
}

/** What a POST's response carries when the drain cannot be read: the request
 * it is acknowledging has already taken effect, and a 503 would say it had not. */
const UNKNOWN_DRAIN: UpdateStateDto['drain'] = {
  active: false,
  owner: null,
  reason: null,
  startedAt: null,
  running: 0,
  waiting: 0,
}

async function readDrain(onFailure: 'throw' | 'unknown'): Promise<UpdateStateDto['drain']> {
  let status: Awaited<ReturnType<typeof nodeDrainStatus>>
  try {
    status = await withTimeout(nodeDrainStatus(), DRAIN_READ_TIMEOUT_MS, 'Reading the node drain')
  } catch (error) {
    logger.warn(`Could not read the node drain state: ${error}`)
    // A GET is not papered over with "not draining": the page would then tell
    // an operator the node is serving normally at the very moment it cannot tell.
    if (onFailure === 'unknown') return UNKNOWN_DRAIN
    throw new AppError('Could not read the node drain state; is Redis reachable?', 503)
  }
  return {
    active: status.record !== null,
    owner: status.record?.owner ?? null,
    reason: status.record?.reason ?? null,
    startedAt: status.record?.startedAt ?? null,
    running: status.running,
    waiting: status.waiting,
  }
}

// --- GET /system/update ---------------------------------------------------------

export async function getUpdateState(
  now: number = Date.now(),
  onDrainFailure: 'throw' | 'unknown' = 'throw',
): Promise<UpdateStateDto> {
  const paths = updatePaths()
  const [
    support,
    installed,
    check,
    status,
    checkRequested,
    checkRequestedAt,
    runRequested,
    runRequestedAt,
    drain,
  ] = await Promise.all([
    readSupport(paths),
    readInstalled(paths),
    readCheck(paths),
    readStatus(paths),
    triggerExists(paths, 'check'),
    triggerRequestedAt(paths, 'check'),
    triggerExists(paths, 'update'),
    triggerRequestedAt(paths, 'update'),
    readDrain(onDrainFailure),
  ])

  return {
    supported: support.reason === null,
    unsupportedReason: support.reason,
    source: support.source,
    current: { version: VERSION, sha: installed?.sha ?? null },
    check: check && sanitizeCheck(check),
    checkRequested,
    checkRequestedAt,
    run: status && { ...sanitizeStatus(status), stale: isRunStale(status, now) },
    runRequested,
    runRequestedAt,
    drain,
  }
}

// --- POST /system/update/check --------------------------------------------------

/**
 * Asks for a check, unless one just finished.
 *
 * A trigger that already exists is not an error — somebody already asked and
 * the updater has not picked it up yet — and a fresh result is returned as it
 * is rather than refreshed. Both answer 202 with the current state; the
 * caller sees `checkRequested` and `check` and needs no other signal.
 */
export async function requestCheck(now: number = Date.now()): Promise<UpdateStateDto> {
  const paths = updatePaths()
  const support = await readSupport(paths)
  if (support.reason !== null) throw unsupported(support.reason)

  const check = await readCheck(paths)
  const age = check ? now - Date.parse(check.checkedAt) : Number.NaN
  // A result dated in the future (a clock that stepped back) is not "recent":
  // it would otherwise block every check until the clock caught up.
  const fresh = check !== null && !check.inProgress && age >= 0 && age < CHECK_DEBOUNCE_MS
  if (!fresh) await createTriggerOrUnsupported(paths, 'check')

  return getUpdateState(now, 'unknown')
}

// --- POST /system/update/run ----------------------------------------------------

/**
 * Asks for an update.
 *
 * Refused (409 `update_running`) while a run is live — its status says
 * `running` and its heartbeat is recent — or while an earlier request is still
 * waiting to be picked up. A run that says `running` but has gone silent is
 * stale, and does not block: the updater died, and nothing else will ever clear
 * it. The create is O_EXCL, so two requests arriving together cannot both
 * succeed; the loser gets the same 409 as one that arrived a second later.
 */
export async function requestRun(now: number = Date.now()): Promise<UpdateStateDto> {
  const paths = updatePaths()
  const support = await readSupport(paths)
  if (support.reason !== null) throw unsupported(support.reason)

  const status = await readStatus(paths)
  if (status && status.state === 'running' && !isRunStale(status, now)) {
    throw alreadyRunning('An update is already running')
  }

  if ((await createTriggerOrUnsupported(paths, 'update')) === 'exists') {
    throw alreadyRunning('An update has already been requested')
  }
  return getUpdateState(now, 'unknown')
}

async function createTriggerOrUnsupported(paths: UpdatePaths, name: 'update' | 'check') {
  try {
    return await createTrigger(paths, name)
  } catch (error) {
    // The directory was fine a moment ago (readSupport checked), so this is it
    // going away or becoming read-only underneath us. Said as what it is.
    const code = (error as { code?: string } | undefined)?.code
    if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      logger.warn(`Could not create the ${name} trigger: ${code}`)
      throw unsupported(`The API could not create the update trigger (${code}).`)
    }
    throw error
  }
}

// --- GET /system/update/log -----------------------------------------------------

export async function getUpdateLog(
  runId: string | undefined,
  lines: number,
): Promise<UpdateLogDto> {
  const paths = updatePaths()

  let id = runId
  if (id === undefined) {
    const status = await readStatus(paths)
    if (!status) throw notFound('Update run')
    id = status.runId
  }

  const tail = await tailLog(logPath(paths, id), Math.min(lines, MAX_LOG_LINES))
  if (!tail) throw notFound('Update log')
  return { runId: id, lines: tail.lines.map(redactSecrets), truncated: tail.truncated }
}
