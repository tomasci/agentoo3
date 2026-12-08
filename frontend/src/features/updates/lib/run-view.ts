import type { UpdateRun, UpdateRunState } from '../model/types'

/** What the page has to say about the update, from the state alone. */
export type RunView =
  /** No run has ever happened. */
  | { kind: 'none' }
  /** An update was asked for and no run has started yet. */
  | { kind: 'requested' }
  /** A run is going, and its heartbeat is recent. */
  | { kind: 'running'; run: UpdateRun }
  /** A run says it is going but has stopped reporting: the updater died. */
  | { kind: 'stale'; run: UpdateRun }
  /** The latest run is over; `run.state` says how it ended. */
  | { kind: 'finished'; run: UpdateRun }

/**
 * `awaitingRun` is the page's own knowledge that the reader just asked for an
 * update. It covers the gap between the updater deleting the request (so
 * `runRequested` is false) and it writing the first status, during which the
 * state still shows the *previous* run — a finished one, or none — and
 * showing that as the outcome would be telling the reader about the wrong
 * update.
 */
export function runView(state: UpdateRunState, awaitingRun: boolean): RunView {
  const run = state.run
  if (run?.state === 'running' && !run.stale) return { kind: 'running', run }
  if (state.runRequested || awaitingRun) return { kind: 'requested' }
  if (!run) return { kind: 'none' }
  if (run.state === 'running') return { kind: 'stale', run }
  return { kind: 'finished', run }
}

/** Whether an update is in flight, which is when Update now is off and the API
 *  being unreachable is expected rather than a fault. */
export function isUpdating(view: RunView): boolean {
  return view.kind === 'running' || view.kind === 'requested'
}

/**
 * Whether the page should keep asking the server for the run state: while an
 * update is requested or going, while the reader has just asked for one, and
 * after a failed read (so a page that could not load recovers on its own).
 * Nothing else changes this state, so nothing else is worth polling for.
 */
export function shouldPoll(
  state: UpdateRunState | undefined,
  context: { failed: boolean; awaitingRun: boolean },
): boolean {
  if (context.failed || context.awaitingRun) return true
  if (!state) return false
  if (state.runRequested) return true
  return state.run?.state === 'running' && !state.run.stale
}
