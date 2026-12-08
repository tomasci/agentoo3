// The node drain watch (node/drain-watch.ts) against a real redis-server and a
// real Postgres. See node-drain-watch-child.ts for the scenarios; the child
// gathers facts and every assertion lives here.
//
// Skipped, loudly, when either server binary is missing from the box.

import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { canRun, factOf, runDrainChild, skipNote } from './node-drain-harness'

const h = await runDrainChild('node-drain-watch-child.ts', { timeoutMs: 120_000 })
afterAll(() => h.stop())

const realTest = canRun ? test : test.skip
const fact = <T = Record<string, unknown>>(key: string) => factOf<T>(h, key)

type Flags = Record<string, boolean>
const all = (f: Flags) => Object.values(f).every(Boolean)
const none = (f: Flags) => Object.values(f).every((p) => !p)

test('the scenarios ran at all', () => {
  if (!canRun) {
    console.warn(skipNote('Node drain watch scenarios'))
    return
  }
  expect(h.setupError).toBe('')
  expect(h.childStderr).not.toContain('Unhandled')
})

// --- the pause follows the record ---------------------------------------------------------

realTest('after a Redis flush the pause is applied again, and the record is untouched', () => {
  const f = fact<{
    flagsBefore: Flags
    flagsAfterFlush: Flags
    recordAfterFlush: { owner: string } | null
    flagsAfterReconcile: Flags
    recordUnchanged: boolean
    flagsAfterSecond: Flags
    flagsAfterOneResumed: Flags
  }>('repause')
  expect(all(f.flagsBefore)).toBe(true)
  // The flush really did lose it: the test would prove nothing otherwise.
  expect(none(f.flagsAfterFlush)).toBe(true)
  // The record lives in Postgres, not Redis, so the flush did not touch it.
  expect(f.recordAfterFlush?.owner).toBe('manual-watch')
  expect(all(f.flagsAfterReconcile)).toBe(true)
  expect(f.recordUnchanged).toBe(true)
  expect(all(f.flagsAfterSecond)).toBe(true)
  // One queue lost its flag on its own: just that one is repaired.
  expect(all(f.flagsAfterOneResumed)).toBe(true)
})

realTest('queues paused with no record are resumed', () => {
  const f = fact<{ pausedBefore: Flags; flagsAfter: Flags; flagsAfterQuiet: Flags }>('noRecord')
  expect(f.pausedBefore).toEqual({ 'session-run': true, 'idea-prompt': false, 'project-setup': true })
  expect(none(f.flagsAfter)).toBe(true)
  expect(none(f.flagsAfterQuiet)).toBe(true)
})

realTest('a record this build cannot read is not "no record": nothing is paused or resumed on its account', () => {
  const f = fact<{
    pausedWithUnreadable: Flags
    resumedStaysResumedWithUnreadable: Flags
    unreadableRowStillThere: number
  }>('noRecord')
  expect(f.pausedWithUnreadable['session-run']).toBe(true)
  expect(none(f.resumedStaysResumedWithUnreadable)).toBe(true)
  expect(f.unreadableRowStillThere).toBe(1)
})

// --- an update- owner whose run has gone -----------------------------------------------------

type Judged = { pausedBefore: boolean; ended: boolean; flagsAfter: Flags }

const ended = (j: Judged | undefined) => {
  expect(j?.pausedBefore).toBe(true)
  expect(j?.ended).toBe(true)
  // Ending resumes the queues.
  expect(none(j?.flagsAfter ?? {})).toBe(true)
}
const kept = (j: Judged | undefined) => {
  expect(j?.pausedBefore).toBe(true)
  expect(j?.ended).toBe(false)
  expect(all(j?.flagsAfter ?? {})).toBe(true)
}

for (const state of ['succeeded', 'failed', 'rolled_back', 'up_to_date', 'refused', 'interrupted']) {
  realTest(`update- drain is ended when status.json says the run is ${state}`, () => {
    ended(fact<Record<string, Judged>>('updateOwned')[`state:${state}`])
  })
}

realTest('update- drain is ended when status.json is now a different run', () => {
  ended(fact<Record<string, Judged>>('updateOwned').otherRun)
})

realTest('update- drain is ended when the run has not reported in for over five minutes', () => {
  ended(fact<Record<string, Judged>>('updateOwned').staleHeartbeat)
})

realTest('update- drain is ended when status.json is gone', () => {
  ended(fact<Record<string, Judged>>('updateOwned').missing)
})

realTest('update- drain is kept while its run is running with a recent heartbeat', () => {
  const f = fact<Record<string, Judged>>('updateOwned')
  kept(f.live)
  kept(f.recentHeartbeat)
})

realTest('update- drain is kept when status.json cannot be read or understood: that proves nothing', () => {
  const f = fact<Record<string, Judged>>('updateOwned')
  kept(f.malformed)
  kept(f.partial)
  kept(f.unreadable)
  kept(f.emptyFile)
})

realTest('an update- drain naming a run that is not the current one is ended', () => {
  ended(fact<Record<string, Judged>>('updateOwned').ownerNamesAnotherRun)
})

// --- an install- owner whose process has gone ---------------------------------------------------

realTest('install-<pid> is ended when no process has that pid', () => {
  const f = fact<{ deadPid: Judged & { pid: number } }>('installOwned')
  expect(f.deadPid.pid).toBeGreaterThan(1)
  ended(f.deadPid)
})

realTest('install-<pid> is kept while that process exists', () => {
  kept(fact<Record<string, Judged>>('installOwned').livePid)
})

realTest('EPERM means the process is alive (it is root\'s, not ours to signal); ESRCH means gone', () => {
  const f = fact<Record<string, Judged>>('installOwned')
  kept(f.eperm)
  ended(f.esrch)
})

realTest('any other error from the probe proves nothing, so the drain is kept', () => {
  kept(fact<Record<string, Judged>>('installOwned').otherError)
})

realTest('an owner that is not install-<digits> is never read as a pid', () => {
  const f = fact<Record<string, Judged>>('installOwned')
  kept(f.pidZero)
  kept(f.notANumber)
  kept(f.trailingJunk)
})

realTest('owners the watch has no opinion about (manual, unknown) are never ended', () => {
  const f = fact<Record<string, Judged>>('installOwned')
  kept(f.manual)
  kept(f.stranger)
})

// --- the timer --------------------------------------------------------------------------------

realTest('the timer re-applies a lost pause on its own, and stops when asked', () => {
  const f = fact<{ repairedAfterMs: number | null; stoppedStaysStopped: boolean }>('timer')
  expect(f.repairedAfterMs).not.toBeNull()
  expect(f.repairedAfterMs as number).toBeLessThan(4_000)
  expect(f.stoppedStaysStopped).toBe(true)
})

realTest('a failing tick never throws out of the timer, and the next one still runs', () => {
  const f = fact<{ failingTicks: number; unhandled: string[] }>('timer')
  expect(f.failingTicks).toBeGreaterThan(3)
  expect(f.unhandled).toEqual([])
})

realTest('a tick that hangs is not joined by another every interval', () => {
  expect(fact<{ hangingCalls: number }>('timer').hangingCalls).toBe(1)
})
