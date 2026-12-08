// Fixtures for the Updates feature's tests: a whole `GET /api/system/update`
// body, built from plain defaults and overridden field by field. Typed against
// the generated client (`UpdateState`), so a field the backend adds is a type
// error here rather than a test that quietly fixtures a shape that no longer
// exists. Times are relative to `Date.now()` — which tests/virtual-clock.ts
// moves — so "a minute ago" means the same thing under either clock.

import type { UpdateState } from '../src/shared/api/generated/types/UpdateState'

export type Check = NonNullable<UpdateState['check']>
export type Run = NonNullable<UpdateState['run']>

export const SHA_CURRENT = 'c'.repeat(40)
export const SHA_LATEST = 'd'.repeat(40)
export const SHA_NEWER = 'e'.repeat(40)
export const ZEROS = '0'.repeat(40)
export const RUN_ID = '20261207T101500Z-a1b2c3'
export const REPO = 'https://github.com/tomasci/agentoo3.git'

export const iso = (msFromNow = 0) => new Date(Date.now() + msFromNow).toISOString()

export function makeCheck(overrides: Partial<Check> = {}): Check {
  return {
    schema: 1,
    checkedAt: iso(-5 * 60_000),
    inProgress: false,
    state: 'up_to_date',
    source: { repo: REPO, branch: 'main' },
    current: { sha: SHA_CURRENT, version: '1.5.187', branch: 'main' },
    latest: null,
    behindBy: null,
    error: null,
    ...overrides,
  }
}

/** An `available` check: 1.5.190 is out and three commits ahead. */
export function availableCheck(overrides: Partial<Check> = {}): Check {
  return makeCheck({
    state: 'available',
    latest: {
      sha: SHA_LATEST,
      version: '1.5.190',
      committedAt: '2026-12-07T12:00:00.000Z',
      subject: 'feat(updates): one-click updates',
    },
    behindBy: 3,
    ...overrides,
  })
}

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

export function makeState(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    supported: true,
    unsupportedReason: null,
    source: { repo: REPO, branch: 'main' },
    current: { version: '1.5.187', sha: SHA_CURRENT },
    check: makeCheck(),
    checkRequested: false,
    checkRequestedAt: null,
    run: null,
    runRequested: false,
    runRequestedAt: null,
    drain: { active: false, owner: null, reason: null, startedAt: null, running: 0, waiting: 0 },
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
