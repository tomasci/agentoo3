// Fixtures for the Updates feature's tests: a whole `GET /api/updates/run` body
// (the update run), and a whole `GET /api/updates` body (the server's check),
// each built from plain defaults and overridden field by field. Typed against
// the generated client (`UpdateRunState`, `UpdateStatus`), so a field the
// backend adds is a type error here rather than a test that quietly fixtures a
// shape that no longer exists. Times are relative to `Date.now()` — which
// tests/virtual-clock.ts moves — so "a minute ago" means the same thing under
// either clock.

import type { UpdateRunState } from '../src/shared/api/generated/types/UpdateRunState'
import type { UpdateStatus } from '../src/shared/api/generated/types/UpdateStatus'

export type Run = NonNullable<UpdateRunState['run']>

export const SHA_CURRENT = 'c'.repeat(40)
export const SHA_LATEST = 'd'.repeat(40)
export const ZEROS = '0'.repeat(40)
export const RUN_ID = '20261207T101500Z-a1b2c3'
export const REPO = 'https://github.com/tomasci/agentoo3.git'

export const iso = (msFromNow = 0) => new Date(Date.now() + msFromNow).toISOString()

export function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    schema: 1,
    runId: RUN_ID,
    state: 'running',
    phase: 'installing',
    step: null,
    detail: null,
    drain: null,
    pastMigration: false,
    from: { sha: SHA_CURRENT, version: '1.5.187' },
    to: { sha: SHA_LATEST, version: '1.5.190' },
    source: { repo: REPO, branch: 'main' },
    startedAt: iso(-60_000),
    heartbeatAt: iso(-5_000),
    finishedAt: null,
    error: null,
    rollback: null,
    logFile: `${RUN_ID}.log`,
    stale: false,
    ...overrides,
  }
}

export function makeState(overrides: Partial<UpdateRunState> = {}): UpdateRunState {
  return {
    supported: true,
    unsupportedReason: null,
    source: { repo: REPO, branch: 'main' },
    current: { version: '1.5.187', sha: SHA_CURRENT },
    run: null,
    runRequested: false,
    runRequestedAt: null,
    drain: { active: false, owner: null, reason: null, startedAt: null, running: 0, waiting: 0 },
    ...overrides,
  }
}

/** `GET /api/updates`: a release newer than the running one is out. */
export function makeStatus(overrides: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    currentVersion: '1.5.187',
    latestVersion: '1.5.190',
    updateAvailable: true,
    lastCheckedAt: iso(-5 * 60_000),
    lastCheckOk: true,
    lastError: null,
    ...overrides,
  }
}

/** What the updater writes when it could not read its config: forty zeros,
 *  version 0.0.0, and empty strings where a repository and branch go. */
export const PLACEHOLDER_RUN_FIELDS = {
  from: { sha: ZEROS, version: '0.0.0' },
  to: null,
  source: { repo: '', branch: '' },
} satisfies Partial<Run>

/** A thrown API failure, shaped like the generated client's `ResponseError`. */
export function responseError(status: number, data: unknown = {}) {
  return Object.assign(new Error(`Request failed with status ${status}`), {
    name: 'ResponseError',
    status,
    data,
    response: { status, data },
  })
}

/** What axios rejects with when no response came back at all. */
export function networkError() {
  return Object.assign(new Error('Network Error'), { name: 'AxiosError', code: 'ERR_NETWORK' })
}
