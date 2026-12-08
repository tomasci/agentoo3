// features/updates/lib: the small pure rules the Updates page is built on —
// which phase a run is in, whether the API being unreachable is expected, when
// a check the reader asked for has an answer, what to show while an update is
// asked for but not started, the poll backoff, and the placeholders the updater
// writes when it could not read its config. Each is also exercised through the
// page in tests/update-panel.test.tsx and tests/update-run-flow.test.tsx; this
// file pins the rules themselves, edge by edge.

import { expect, test } from 'bun:test'
import {
  advanceCheckWatch,
  type CheckProgress,
  effectiveCheck,
  NEW_CHECK_PROGRESS,
} from '../src/features/updates/lib/check'
import {
  gitStatusCommand,
  gitSwitchCommand,
  logPath,
} from '../src/features/updates/lib/commands'
import {
  errorCode,
  errorMessage,
  httpStatus,
  isServerGone,
} from '../src/features/updates/lib/outage'
import { realSource, realVersion, shortSha } from '../src/features/updates/lib/revision'
import { phaseKind, reachedRestart, restartUnderway } from '../src/features/updates/lib/run-phase'
import { isUpdating, runView, shouldPoll } from '../src/features/updates/lib/run-view'
import {
  isStaleTrigger,
  POLL_BACKOFF_CAP_MS,
  POLL_MS,
  pollDelayMs,
  STALE_TRIGGER_MS,
} from '../src/features/updates/lib/timing'
import {
  availableCheck,
  iso,
  makeCheck,
  makeRun,
  makeState,
  networkError,
  responseError,
  RUN_ID,
  SHA_CURRENT,
  SHA_LATEST,
  ZEROS,
} from './update-state-fixtures'

// --- phases ----------------------------------------------------------------------

test('every phase the brief lists maps to its label', () => {
  const table: [string, ReturnType<typeof phaseKind>][] = [
    ['starting', 'checking'],
    ['fetching', 'checking'],
    ['draining', 'waiting'],
    ['waiting_for_turns', 'waiting'],
    ['waiting_for_lock', 'lock'],
    ['checkout', 'updating'],
    ['installing', 'updating'],
    ['migrating', 'migrating'],
    ['restarting', 'restarting'],
    ['verifying', 'verifying'],
  ]
  for (const [phase, kind] of table) expect(phaseKind(phase)).toBe(kind)
})

test('a phase this build does not know — or one named like an object property — is "unknown"', () => {
  for (const phase of ['resuming', 'done', 'a-newer-phase', '', 'constructor', '__proto__', 'toString']) {
    expect(phaseKind(phase)).toBe('unknown')
  }
})

test('the restart, and everything after it, is where the API is expected to be unreachable', () => {
  for (const phase of ['restarting', 'verifying', 'resuming', 'done']) {
    expect(reachedRestart(phase)).toBe(true)
  }
  for (const phase of ['starting', 'fetching', 'draining', 'waiting_for_turns', 'waiting_for_lock', 'checkout', 'installing', 'migrating', 'x']) {
    expect(reachedRestart(phase)).toBe(false)
  }
})

test('the API restart is underway from the restarting phase, or once the database is migrated, whichever phase was last seen', () => {
  for (const phase of ['restarting', 'verifying', 'resuming', 'done']) {
    expect(restartUnderway({ phase, pastMigration: false })).toBe(true)
  }
  // `restarting` is written about a second before the API is restarted, so a
  // poll often still sees `migrating`.
  for (const phase of ['migrating', 'installing', 'x']) {
    expect(restartUnderway({ phase, pastMigration: true })).toBe(true)
  }
  for (const phase of ['starting', 'draining', 'waiting_for_lock', 'checkout', 'installing', 'migrating']) {
    expect(restartUnderway({ phase, pastMigration: false })).toBe(false)
  }
})

// --- is the server gone ----------------------------------------------------------

test('no response at all, and 502, 503 and 504, are the server being gone', () => {
  expect(isServerGone(networkError())).toBe(true)
  expect(isServerGone(new TypeError('Failed to fetch'))).toBe(true)
  expect(isServerGone('not even an error')).toBe(true)
  for (const status of [502, 503, 504]) expect(isServerGone(responseError(status))).toBe(true)
})

test('any other HTTP answer is the server answering, not being gone', () => {
  for (const status of [400, 401, 404, 409, 500, 501]) {
    expect(isServerGone(responseError(status))).toBe(false)
  }
})

test('the status is read from the client\'s ResponseError or from a raw axios response', () => {
  expect(httpStatus(responseError(502))).toBe(502)
  expect(httpStatus({ response: { status: 504 } })).toBe(504)
  expect(httpStatus({ status: 'nope' })).toBeNull()
  expect(httpStatus(null)).toBeNull()
  expect(httpStatus(undefined)).toBeNull()
})

test('the code and message come out of the error body, wherever the client put it', () => {
  const body = { error: 'An update is already running', code: 'update_running' }
  expect(errorCode(responseError(409, body))).toBe('update_running')
  expect(errorCode({ response: { data: body } })).toBe('update_running')
  expect(errorCode(responseError(500, {}))).toBeNull()
  expect(errorCode(networkError())).toBeNull()
  expect(errorMessage(responseError(409, body), 'x')).toBe('An update is already running')
  expect(errorMessage(networkError(), 'x')).toBe('Network Error')
  expect(errorMessage({}, 'fallback')).toBe('fallback')
  expect(errorMessage(responseError(500, { error: '' }), 'fallback')).toBe(
    'Request failed with status 500',
  )
})

// --- backoff and stale requests ----------------------------------------------------

test('polling is every two seconds while it works, then backs off to a ceiling', () => {
  expect(POLL_MS).toBe(2_000)
  expect(pollDelayMs(0)).toBe(2_000)
  expect(pollDelayMs(-1)).toBe(2_000)
  const delays = [1, 2, 3, 4, 5, 6, 20].map(pollDelayMs)
  expect(delays[0]).toBeGreaterThan(POLL_MS)
  for (let i = 1; i < delays.length; i++) {
    expect(delays[i]).toBeGreaterThanOrEqual(delays[i - 1] ?? 0)
  }
  expect(Math.max(...delays)).toBe(POLL_BACKOFF_CAP_MS)
  expect(POLL_BACKOFF_CAP_MS).toBe(15_000)
})

test('a request file is stale from more than a minute old, and only then', () => {
  const now = Date.parse('2026-12-07T10:00:00.000Z')
  expect(STALE_TRIGGER_MS).toBe(60_000)
  expect(isStaleTrigger('2026-12-07T09:59:30.000Z', now)).toBe(false)
  expect(isStaleTrigger('2026-12-07T09:59:00.000Z', now)).toBe(false)
  expect(isStaleTrigger('2026-12-07T09:58:59.000Z', now)).toBe(true)
  expect(isStaleTrigger(null, now)).toBe(false)
  expect(isStaleTrigger('not a date', now)).toBe(false)
})

// --- placeholders ----------------------------------------------------------------

test('a run revision of forty zeros and 0.0.0 is a placeholder, not a version', () => {
  expect(realVersion({ sha: ZEROS, version: '0.0.0' })).toBeNull()
  expect(realVersion({ sha: ZEROS, version: '1.5.187' })).toBeNull()
  expect(realVersion({ sha: SHA_CURRENT, version: '0.0.0' })).toBeNull()
  expect(realVersion(null)).toBeNull()
  expect(realVersion({ sha: SHA_CURRENT, version: '1.5.187' })).toBe('1.5.187')
})

test('a source with an empty repository or branch is a placeholder, not a source', () => {
  expect(realSource({ repo: '', branch: '' })).toBeNull()
  expect(realSource({ repo: 'https://x/y.git', branch: '' })).toBeNull()
  expect(realSource({ repo: '', branch: 'main' })).toBeNull()
  expect(realSource({ repo: ' ', branch: 'main' })).toBeNull()
  expect(realSource(null)).toBeNull()
  expect(realSource({ repo: 'https://x/y.git', branch: 'main' })).toEqual({
    repo: 'https://x/y.git',
    branch: 'main',
  })
})

test('a short sha is seven characters, and none for a missing or placeholder one', () => {
  expect(shortSha(SHA_CURRENT)).toBe('ccccccc')
  expect(shortSha(null)).toBeNull()
  expect(shortSha(undefined)).toBeNull()
  expect(shortSha(ZEROS)).toBeNull()
})

// --- commands --------------------------------------------------------------------

test('commands the reader copies: the checkout, the branch (quoted when it needs it) and the log', () => {
  expect(gitStatusCommand()).toBe('git -C /opt/agentoo status')
  expect(gitSwitchCommand('main')).toBe('git -C /opt/agentoo switch main')
  expect(gitSwitchCommand('release/1.5')).toBe('git -C /opt/agentoo switch release/1.5')
  expect(gitSwitchCommand('a b')).toBe("git -C /opt/agentoo switch 'a b'")
  expect(gitSwitchCommand('x$(id)')).toBe("git -C /opt/agentoo switch 'x$(id)'")
  expect(gitSwitchCommand("it's")).toBe("git -C /opt/agentoo switch 'it'\\''s'")
  expect(logPath(RUN_ID)).toBe(`/var/log/agentoo/update/${RUN_ID}.log`)
})

// --- the check as shown ----------------------------------------------------------

test('effectiveCheck passes a real result through unchanged', () => {
  const state = makeState({ check: availableCheck() })
  expect(effectiveCheck(state)).toEqual(state.check)
})

test('effectiveCheck: no check, or the first-check placeholder, is "none yet"', () => {
  expect(effectiveCheck(makeState({ check: null }))).toBeNull()
  const placeholder = makeCheck({
    state: 'error',
    error: { code: 'no_previous_check', message: 'No check has completed yet.' },
  })
  expect(effectiveCheck(makeState({ check: placeholder }))).toBeNull()
  // A real error with another code is not hidden.
  const real = makeCheck({ state: 'error', error: { code: 'fetch_failed', message: 'x' } })
  expect(effectiveCheck(makeState({ check: real }))?.state).toBe('error')
})

test('effectiveCheck: "available" for the commit that is installed is up to date', () => {
  const bySha = makeState({ current: { version: '1.5.190', sha: SHA_LATEST }, check: availableCheck() })
  expect(effectiveCheck(bySha)?.state).toBe('up_to_date')
  expect(effectiveCheck(bySha)?.behindBy).toBe(0)

  // No installed sha recorded: the version is all there is to go on.
  const byVersion = makeState({ current: { version: '1.5.190', sha: null }, check: availableCheck() })
  expect(effectiveCheck(byVersion)?.state).toBe('up_to_date')

  // A different commit stays available, even under the same version number.
  const other = makeState({ current: { version: '1.5.190', sha: SHA_CURRENT }, check: availableCheck() })
  expect(effectiveCheck(other)?.state).toBe('available')
})

// --- when a check has an answer --------------------------------------------------

const ASKED = Date.parse('2026-12-07T10:00:00.000Z')
const at = (offsetMs: number) => new Date(ASKED + offsetMs).toISOString()
const step = (progress: CheckProgress, state: ReturnType<typeof makeState>) =>
  advanceCheckWatch(progress, state, ASKED)

test('a finished result newer than the click is the answer', () => {
  const state = makeState({ check: makeCheck({ checkedAt: at(5_000) }), checkRequested: true })
  expect(step(NEW_CHECK_PROGRESS, state).done).toBe(true)
})

test('a result newer than the click is not the answer while the check is still in progress', () => {
  // The first check ever is a placeholder stamped "now", marked in progress.
  const state = makeState({ check: makeCheck({ checkedAt: at(5_000), inProgress: true }) })
  expect(step(NEW_CHECK_PROGRESS, state).done).toBe(false)
})

test('a result older than the click, with a request waiting or a check running, is not the answer yet', () => {
  for (const state of [
    makeState({ check: makeCheck({ checkedAt: at(-60_000) }), checkRequested: true }),
    makeState({ check: makeCheck({ checkedAt: at(-60_000), inProgress: true }) }),
  ]) {
    const next = step(NEW_CHECK_PROGRESS, state)
    expect(next.done).toBe(false)
    expect(next.progress).toEqual({ sawPending: true, quietPolls: 0 })
  }
})

test('nothing pending and nothing ever pending is a reused result: the answer, at once', () => {
  const state = makeState({ check: makeCheck({ checkedAt: at(-10_000) }) })
  expect(step(NEW_CHECK_PROGRESS, state).done).toBe(true)
})

test('after something was pending, one quiet read is not enough but two are', () => {
  const quiet = makeState({ check: makeCheck({ checkedAt: at(-60_000) }) })
  const first = step({ sawPending: true, quietPolls: 0 }, quiet)
  expect(first.done).toBe(false)
  expect(first.progress).toEqual({ sawPending: true, quietPolls: 1 })
  expect(step(first.progress, quiet).done).toBe(true)
})

test('something pending again resets the quiet count', () => {
  const pending = makeState({ check: makeCheck({ checkedAt: at(-60_000), inProgress: true }) })
  expect(step({ sawPending: true, quietPolls: 1 }, pending).progress).toEqual({
    sawPending: true,
    quietPolls: 0,
  })
})

test('no check result at all, and nothing pending, ends the wait too', () => {
  expect(step({ sawPending: true, quietPolls: 1 }, makeState({ check: null })).done).toBe(true)
  expect(step(NEW_CHECK_PROGRESS, makeState({ check: null })).done).toBe(true)
})

// --- what the page shows about an update -----------------------------------------

test('runView: no run at all', () => {
  expect(runView(makeState(), false)).toEqual({ kind: 'none' })
})

test('runView: a fresh running run is in progress', () => {
  const run = makeRun({ state: 'running' })
  expect(runView(makeState({ run }), false)).toEqual({ kind: 'running', run })
})

test('runView: a running run that stopped reporting is stale, not in progress', () => {
  const run = makeRun({ state: 'running', stale: true })
  expect(runView(makeState({ run }), false)).toEqual({ kind: 'stale', run })
})

test('runView: every other state is a finished run', () => {
  for (const state of ['succeeded', 'failed', 'rolled_back', 'up_to_date', 'refused', 'interrupted'] as const) {
    const run = makeRun({ state, finishedAt: iso() })
    expect(runView(makeState({ run }), false)).toEqual({ kind: 'finished', run })
  }
})

test('runView: an update asked for hides the previous run, whether the request file is there or the page just asked', () => {
  const previous = makeRun({ state: 'failed', finishedAt: iso() })
  expect(runView(makeState({ run: previous, runRequested: true }), false).kind).toBe('requested')
  expect(runView(makeState({ run: previous }), true).kind).toBe('requested')
  expect(runView(makeState({ runRequested: true }), false).kind).toBe('requested')
})

test('runView: a run that is going on wins over a request for the next one', () => {
  const run = makeRun({ state: 'running' })
  expect(runView(makeState({ run, runRequested: true }), true).kind).toBe('running')
})

test('isUpdating is true for a run in progress or requested, and for nothing else', () => {
  const run = makeRun({ state: 'running' })
  expect(isUpdating({ kind: 'running', run })).toBe(true)
  expect(isUpdating({ kind: 'requested' })).toBe(true)
  expect(isUpdating({ kind: 'stale', run })).toBe(false)
  expect(isUpdating({ kind: 'finished', run })).toBe(false)
  expect(isUpdating({ kind: 'none' })).toBe(false)
})

// --- when to poll ----------------------------------------------------------------

const idle = { failed: false, watchingCheck: false, awaitingRun: false }

test('shouldPoll: not while nothing is happening', () => {
  expect(shouldPoll(undefined, idle)).toBe(false)
  expect(shouldPoll(makeState(), idle)).toBe(false)
  expect(shouldPoll(makeState({ run: makeRun({ state: 'succeeded', finishedAt: iso() }) }), idle)).toBe(false)
})

test('shouldPoll: while a read failed, a check is watched, or an update was just asked for', () => {
  expect(shouldPoll(undefined, { ...idle, failed: true })).toBe(true)
  expect(shouldPoll(makeState(), { ...idle, failed: true })).toBe(true)
  expect(shouldPoll(makeState(), { ...idle, watchingCheck: true })).toBe(true)
  expect(shouldPoll(makeState(), { ...idle, awaitingRun: true })).toBe(true)
})

test('shouldPoll: while the server says a request is waiting, a check is running, or a run is going', () => {
  expect(shouldPoll(makeState({ runRequested: true }), idle)).toBe(true)
  expect(shouldPoll(makeState({ checkRequested: true }), idle)).toBe(true)
  expect(shouldPoll(makeState({ check: makeCheck({ inProgress: true }) }), idle)).toBe(true)
  expect(shouldPoll(makeState({ run: makeRun({ state: 'running' }) }), idle)).toBe(true)
})

test('shouldPoll: not for a run that stopped reporting — nothing is going to change', () => {
  expect(shouldPoll(makeState({ run: makeRun({ state: 'running', stale: true }) }), idle)).toBe(false)
})
