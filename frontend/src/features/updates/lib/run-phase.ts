/** What a run's free-form `phase` string means to the reader. */
export type PhaseKind =
  | 'checking'
  | 'waiting'
  | 'lock'
  | 'updating'
  | 'migrating'
  | 'restarting'
  | 'verifying'
  | 'unknown'

// A Map rather than an object literal: `phase` is whatever the updater wrote,
// and a plain object would answer `'constructor'` with a function. A newer
// updater adds phases long before every UI in the field is rebuilt
// (backend/src/features/updates/schema.ts), so an unknown one is expected and
// reads as `unknown`, which the page shows as a plain "Updating".
const KIND = new Map<string, PhaseKind>([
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
])

export function phaseKind(phase: string): PhaseKind {
  return KIND.get(phase) ?? 'unknown'
}

// From `restarting` onward the API itself is being restarted, so being unable
// to reach it is part of the plan. `resuming` and `done` come after
// `verifying` in the updater's own order.
const FROM_RESTART = new Set(['restarting', 'verifying', 'resuming', 'done'])

export function reachedRestart(phase: string): boolean {
  return FROM_RESTART.has(phase)
}

/**
 * Whether the run is at, or about to be at, the restart of the API itself.
 * `pastMigration` counts as well as the phase: the backend step writes
 * `restarting` about a second before it restarts the API, and the page polls
 * every two seconds, so the last phase it saw is often still `migrating`.
 * Once the database is migrated, the only thing left that makes the API
 * unreachable is that restart.
 *
 * Before that the API can still go away — Redis restarts and the nginx reload
 * both happen while `installing` — but that is a different, shorter outage,
 * which the page words as "Reconnecting…" instead.
 */
export function restartUnderway(run: { phase: string; pastMigration: boolean }): boolean {
  return run.pastMigration || reachedRestart(run.phase)
}
