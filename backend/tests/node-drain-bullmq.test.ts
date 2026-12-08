// The node drain, against a real redis-server and a real Postgres: pausing has
// to do what queue/drain.ts says it does, in BullMQ 6.3.4, or a drain is a
// comment instead of a mechanism. See node-drain-bullmq-child.ts for the
// scenarios; the child gathers facts and every assertion lives here.
//
// Skipped, loudly, when either server binary is missing from the box.

import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { canRun, factOf, runDrainChild, skipNote } from './node-drain-harness'

const h = await runDrainChild('node-drain-bullmq-child.ts', { timeoutMs: 180_000 })
afterAll(() => h.stop())

const realTest = canRun ? test : test.skip
const fact = <T = Record<string, unknown>>(key: string) => factOf<T>(h, key)

test('the scenarios ran at all', () => {
  if (!canRun) {
    console.warn(skipNote('Real-BullMQ node drain scenarios'))
    return
  }
  expect(h.setupError).toBe('')
  expect(h.childStderr).not.toContain('Unhandled')
})

realTest('the queues a drain pauses and the ones it refuses are the ones the contract names', () => {
  expect(fact<{ paused: string[] }>('registry').paused).toEqual([
    'session-run',
    'idea-prompt',
    'project-setup',
  ])
  expect(fact<{ refused: string[] }>('registry').refused).toEqual([
    'session-compaction',
    'docker-op',
    'editor-op',
  ])
})

// --- the properties the drain stands on ---------------------------------------------

type Pause = {
  activeBeforeDrain: boolean
  record: { owner: string; reason: string; startedAt: string }
  pausedFlags: Record<string, boolean>
  startedWhilePaused: string[]
  countsWhilePaused: Record<string, number>
  statusWhilePaused: {
    record: unknown
    running: number
    waiting: number
    busy: Record<string, number>
    ready: boolean
  }
  aFinished: boolean
  startedAfterActiveFinished: string[]
  statusAfterActiveFinished: { running: number; waiting: number; busy: object; ready: boolean }
  startedByFreshWorker: string[]
  waitingAfterFreshWorker: number
  pausedAfterRawGlobalConcurrency: boolean
  appliedLimit: number
  pausedAfterSync: boolean
  startedAfterSync: string[]
  waitingAfterSync: number
  endResult: string
  pausedFlagsAfterEnd: Record<string, boolean>
  recordAfterEnd: unknown
  bRanAfterEnd: boolean
  failed: string[]
}

realTest('begin: records the owner, and pauses exactly the three paused-kind queues', () => {
  const f = fact<Pause>('pause')
  expect(f.activeBeforeDrain).toBe(true)
  expect(f.record).toMatchObject({ owner: 'update-test', reason: 'update' })
  expect(Number.isNaN(Date.parse(f.record.startedAt))).toBe(false)
  expect(f.pausedFlags).toEqual({
    'session-run': true,
    'idea-prompt': true,
    'project-setup': true,
    'session-compaction': false,
    'docker-op': false,
    'editor-op': false,
  })
})

realTest('pause holds a newly added job: it waits, and no worker takes it', () => {
  const f = fact<Pause>('pause')
  // Worker concurrency is 2, so a free slot existed: only the pause held it back.
  expect(f.startedWhilePaused).toEqual(['a'])
  expect(f.countsWhilePaused).toMatchObject({ active: 1, waiting: 1 })
})

realTest('while paused, status counts the running turn and the one waiting behind it', () => {
  const s = fact<Pause>('pause').statusWhilePaused
  expect(s.running).toBe(1)
  expect(s.waiting).toBe(1)
  expect(s.busy).toEqual({ 'session-run': 1 })
  expect(s.ready).toBe(false)
  expect(s.record).toMatchObject({ owner: 'update-test' })
})

realTest('an already-active job runs to completion under the pause, and nothing replaces it', () => {
  const f = fact<Pause>('pause')
  expect(f.aFinished).toBe(true)
  expect(f.startedAfterActiveFinished).toEqual(['a'])
  // Now nothing is active: the node is ready to restart, with a turn still queued.
  expect(f.statusAfterActiveFinished).toMatchObject({ running: 0, waiting: 1, busy: {}, ready: true })
})

realTest('a fresh Worker does not pick up the waiting job: the pause outlives a worker restart', () => {
  const f = fact<Pause>('pause')
  expect(f.startedByFreshWorker).toEqual([])
  expect(f.waitingAfterFreshWorker).toBe(1)
})

realTest('setGlobalConcurrency, raw and through the real 5 s poll, does not unpause', () => {
  const f = fact<Pause>('pause')
  expect(f.pausedAfterRawGlobalConcurrency).toBe(true)
  expect(f.appliedLimit).toBe(2)
  expect(f.pausedAfterSync).toBe(true)
  expect(f.startedAfterSync).toEqual(['a'])
  expect(f.waitingAfterSync).toBe(1)
})

realTest('endNodeDrain resumes: the record is gone, the queues run, and the waiting job runs', () => {
  const f = fact<Pause>('pause')
  expect(f.endResult).toBe('ended')
  expect(Object.values(f.pausedFlagsAfterEnd).every((paused) => !paused)).toBe(true)
  expect(f.recordAfterEnd).toBeNull()
  expect(f.bRanAfterEnd).toBe(true)
  expect(f.failed).toEqual([])
})

// --- ownership ------------------------------------------------------------------------

type Ownership = {
  sameOwnerTwice: {
    first: { owner: string; startedAt: string }
    second: { owner: string; startedAt: string }
  }
  differentOwnerBegin: { owner: string; reason: string }
  recordAfterSteal: { owner: string; reason: string }
  pausedAfterSteal: Record<string, boolean>
  endWrongOwner: string
  recordAfterWrongEnd: { owner: string }
  pausedAfterWrongEnd: Record<string, boolean>
  endForced: string
  recordAfterForce: unknown
  pausedAfterForce: Record<string, boolean>
  endWhenNone: string
  endWhenNoneForced: string
  raceOwners: string[]
  raceStored: string
  racePaused: Record<string, boolean>
  noneHealed: string
  pausedAfterNoneHealed: boolean
}

realTest('begin is idempotent for the same owner: same record, same start time', () => {
  const { first, second } = fact<Ownership>('ownership').sameOwnerTwice
  expect(second).toEqual(first)
})

realTest('begin by a different owner returns the existing record and takes nothing over', () => {
  const f = fact<Ownership>('ownership')
  expect(f.differentOwnerBegin).toMatchObject({ owner: 'owner-a', reason: 'manual' })
  expect(f.recordAfterSteal).toMatchObject({ owner: 'owner-a', reason: 'manual' })
  expect(f.pausedAfterSteal['session-run']).toBe(true)
})

realTest('ending with another owner is refused, and neither record nor pause changes', () => {
  const f = fact<Ownership>('ownership')
  expect(f.endWrongOwner).toBe('not_owner')
  expect(f.recordAfterWrongEnd).toMatchObject({ owner: 'owner-a' })
  expect(f.pausedAfterWrongEnd['session-run']).toBe(true)
  expect(f.pausedAfterWrongEnd['idea-prompt']).toBe(true)
  expect(f.pausedAfterWrongEnd['project-setup']).toBe(true)
})

realTest('force ends somebody else\'s drain; ending when there is none says so', () => {
  const f = fact<Ownership>('ownership')
  expect(f.endForced).toBe('ended')
  expect(f.recordAfterForce).toBeNull()
  expect(Object.values(f.pausedAfterForce).every((paused) => !paused)).toBe(true)
  expect(f.endWhenNone).toBe('none')
  expect(f.endWhenNoneForced).toBe('none')
})

realTest('ten owners beginning at once: exactly one holds it, and every caller is told who', () => {
  const f = fact<Ownership>('ownership')
  expect(f.raceOwners).toHaveLength(1)
  expect(f.raceStored).toBe(f.raceOwners[0])
  expect(f.racePaused['session-run']).toBe(true)
})

realTest('ending a drain nobody began still resumes a queue left paused behind it', () => {
  const f = fact<Ownership>('ownership')
  expect(f.noneHealed).toBe('none')
  expect(f.pausedAfterNoneHealed).toBe(false)
})

// --- record first, resume second --------------------------------------------------------

realTest('begin writes the record before it pauses anything', () => {
  const f = fact<Record<string, unknown>>('ordering')
  expect(f.beginThrew).toBe(true)
  expect(f.recordSurvivesFailedPause).toBe('order-test')
})

realTest('end deletes the record before it resumes anything', () => {
  const f = fact<Record<string, unknown>>('ordering')
  expect(f.pausedBeforeEnd).toBe(true)
  expect(f.endThrew).toBe(true)
  expect(f.recordGoneAfterFailedResume).toBe(true)
  // The state the watch exists to repair: paused, with no record.
  expect(f.stillPausedAfterFailedResume).toBe(true)
})

// --- which queues, and what counts as busy ---------------------------------------------

type Kinds = {
  pausedFlags: Record<string, boolean>
  refused: Record<
    string,
    {
      ranWhileDraining: boolean
      busyDuring: Record<string, number>
      readyDuring: boolean
      finished: boolean
      readyAfter: boolean
    }
  >
  paused: Record<string, { heldWhilePaused: string[]; waiting: number }>
  resumedRan: Record<string, boolean>
}

for (const name of ['session-compaction', 'docker-op', 'editor-op']) {
  realTest(`${name} is refused, not paused: its work runs, and while it is active the node is not ready`, () => {
    const f = fact<Kinds>('kinds')
    expect(f.pausedFlags[name]).toBe(false)
    const q = f.refused[name]
    expect(q?.ranWhileDraining).toBe(true)
    expect(q?.busyDuring).toEqual({ [name]: 1 })
    expect(q?.readyDuring).toBe(false)
    expect(q?.finished).toBe(true)
    expect(q?.readyAfter).toBe(true)
  })
}

for (const name of ['idea-prompt', 'project-setup']) {
  realTest(`${name} is paused: a job added during a drain waits, then runs once it ends`, () => {
    const f = fact<Kinds>('kinds')
    expect(f.pausedFlags[name]).toBe(true)
    expect(f.paused[name]).toEqual({ heldWhilePaused: [], waiting: 1 })
    expect(f.resumedRan[name]).toBe(true)
  })
}
