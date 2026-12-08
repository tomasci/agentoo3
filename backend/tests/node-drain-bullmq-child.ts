// Runs the node drain's BullMQ scenarios against a REAL redis-server and a REAL
// Postgres, with real BullMQ Queues and Workers, and prints what happened as
// JSON. The parent (node-drain-bullmq.test.ts) starts both servers and asserts;
// this file only gathers facts.
//
// Nothing is mocked, because the question is what Redis and BullMQ do:
// Queue.pause() has to hold a new job, let a running one finish, survive a
// brand new Worker, and not be undone by setGlobalConcurrency (which
// queue/session-concurrency.ts re-applies every five seconds). The queues are
// the app's own (queue/index.ts), under their real names, because those are the
// ones beginNodeDrain pauses; the Workers are this file's, with processors that
// block on gates it controls.
//
// A child because `@/env` is parsed once per process and the shared test
// process has bullmq and ioredis mocked by other files.

import { assertDisposableTestDb } from './disposable-db-guard'
import { assertDisposableTestRedis } from './disposable-redis-guard'

// Before anything below can reach DATABASE_URL or REDIS_URL: refuse to run
// unless both are the throwaway servers the parent test started.
await assertDisposableTestDb()
await assertDisposableTestRedis()

const { Worker } = await import('bullmq')
const { closeDb } = await import('@/db/client')
const queueIndex = await import('@/queue')
const drain = await import('@/queue/drain')
const { syncSessionConcurrency } = await import('@/queue/session-concurrency')
const { readNodeDrainRecord } = await import('@/node/drain-record')

const facts: Record<string, unknown> = {}
const connections: { disconnect: () => void }[] = []
const workers: InstanceType<typeof Worker>[] = []

const connection = () => {
  const c = queueIndex.redisConnection()
  connections.push(c)
  return c
}

async function until(predicate: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const start = Date.now()
  while (!(await predicate())) {
    if (Date.now() - start > ms) return false
    await Bun.sleep(20)
  }
  return true
}

type Queue = (typeof queueIndex)['sessionRunQueue']
const allQueues: Record<string, Queue> = {
  'session-run': queueIndex.sessionRunQueue,
  'idea-prompt': queueIndex.ideaPromptQueue as unknown as Queue,
  'project-setup': queueIndex.projectSetupQueue as unknown as Queue,
  'session-compaction': queueIndex.sessionCompactionQueue as unknown as Queue,
  'docker-op': queueIndex.dockerOpQueue as unknown as Queue,
  'editor-op': queueIndex.editorOpQueue as unknown as Queue,
}

const pausedFlags = async () =>
  Object.fromEntries(
    await Promise.all(Object.entries(allQueues).map(async ([name, q]) => [name, await q.isPaused()])),
  ) as Record<string, boolean>

/** A real Worker on `queueName` whose jobs run instantly unless `hold: true`,
 * in which case they sit inside the processor until released. */
function harness(queueName: string, opts: { concurrency?: number } = {}) {
  const started: string[] = []
  const finished: string[] = []
  const gates = new Map<string, () => void>()
  const failed: string[] = []

  const makeWorker = () => {
    const worker = new Worker(
      queueName,
      async (job) => {
        const { n, hold } = job.data as { n: string; hold?: boolean }
        started.push(n)
        if (hold) await new Promise<void>((resolve) => gates.set(n, resolve))
        finished.push(n)
        return `done-${n}`
      },
      { connection: connection(), concurrency: opts.concurrency ?? 2 },
    )
    worker.on('failed', (job, error) => failed.push(`${job?.id}: ${error.message}`))
    worker.on('error', () => {})
    workers.push(worker)
    return worker
  }

  return {
    started,
    finished,
    failed,
    makeWorker,
    async release(n: string) {
      await until(() => gates.has(n), 10_000)
      gates.get(n)?.()
      gates.delete(n)
    },
    releaseAll() {
      for (const resolve of gates.values()) resolve()
      gates.clear()
    },
  }
}

const counts = (q: Queue) => q.getJobCounts('active', 'waiting', 'paused', 'prioritized', 'delayed')

// --- the registry ---------------------------------------------------------------

async function registry() {
  facts.registry = {
    paused: [...drain.NODE_DRAIN_PAUSED_QUEUES],
    refused: [...drain.NODE_DRAIN_REFUSED_QUEUES],
  }
}

// --- the six properties the drain stands on --------------------------------------

async function pauseProperties() {
  const q = queueIndex.sessionRunQueue
  const h = harness('session-run')
  const first = h.makeWorker()
  const out: Record<string, unknown> = {}

  // An already-running job, in flight before the drain begins.
  await q.add('turn', { n: 'a', hold: true })
  out.activeBeforeDrain = await until(() => h.started.includes('a'), 10_000)

  const record = await drain.beginNodeDrain({ owner: 'update-test', reason: 'update' })
  out.record = record
  out.pausedFlags = await pausedFlags()

  // 1. pause holds a newly added job.
  await q.add('turn', { n: 'b' })
  await Bun.sleep(1500)
  out.startedWhilePaused = [...h.started]
  out.countsWhilePaused = await counts(q)
  out.statusWhilePaused = await drain.nodeDrainStatus()

  // 2. the already-active job finishes, and nothing replaces it.
  await h.release('a')
  out.aFinished = await until(() => h.finished.includes('a'), 10_000)
  await Bun.sleep(1500)
  out.startedAfterActiveFinished = [...h.started]
  out.statusAfterActiveFinished = await drain.nodeDrainStatus()

  // 3. a fresh Worker (a worker restart) does not pick up the waiting job.
  const second = harness('session-run')
  second.makeWorker()
  await Bun.sleep(1500)
  out.startedByFreshWorker = [...second.started]
  out.waitingAfterFreshWorker = (await counts(q)).waiting

  // 4. setGlobalConcurrency — the real 5 s poll's own call — does not unpause.
  await q.setGlobalConcurrency(3)
  out.pausedAfterRawGlobalConcurrency = await q.isPaused()
  out.appliedLimit = await syncSessionConcurrency({ concurrency: 1 }, q)
  out.pausedAfterSync = await q.isPaused()
  await Bun.sleep(1500)
  out.startedAfterSync = [...h.started, ...second.started]
  out.waitingAfterSync = (await counts(q)).waiting

  // 5. endNodeDrain resumes, and the waiting job now runs.
  out.endResult = await drain.endNodeDrain('update-test')
  out.pausedFlagsAfterEnd = await pausedFlags()
  out.recordAfterEnd = await readNodeDrainRecord()
  out.bRanAfterEnd = await until(
    () => [...h.finished, ...second.finished].includes('b'),
    15_000,
  )
  out.failed = [...h.failed, ...second.failed]

  await first.close()
  facts.pause = out
}

// --- ownership ---------------------------------------------------------------------

async function ownership() {
  const out: Record<string, unknown> = {}

  const a1 = await drain.beginNodeDrain({ owner: 'owner-a', reason: 'manual' })
  await Bun.sleep(25)
  const a2 = await drain.beginNodeDrain({ owner: 'owner-a', reason: 'manual' })
  out.sameOwnerTwice = { first: a1, second: a2 }

  const b = await drain.beginNodeDrain({ owner: 'owner-b', reason: 'install' })
  out.differentOwnerBegin = b
  out.recordAfterSteal = await readNodeDrainRecord()
  out.pausedAfterSteal = await pausedFlags()

  // 6. ending with another owner is refused, and changes nothing.
  out.endWrongOwner = await drain.endNodeDrain('owner-b')
  out.recordAfterWrongEnd = await readNodeDrainRecord()
  out.pausedAfterWrongEnd = await pausedFlags()

  out.endForced = await drain.endNodeDrain('owner-b', { force: true })
  out.recordAfterForce = await readNodeDrainRecord()
  out.pausedAfterForce = await pausedFlags()

  out.endWhenNone = await drain.endNodeDrain('owner-a')
  out.endWhenNoneForced = await drain.endNodeDrain('owner-a', { force: true })

  // Ten owners racing to begin: one wins and every caller is told who.
  const raced = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      drain.beginNodeDrain({ owner: `racer-${i}`, reason: 'manual' }),
    ),
  )
  out.raceOwners = [...new Set(raced.map((r) => r.owner))]
  out.raceStored = (await readNodeDrainRecord())?.owner
  out.racePaused = await pausedFlags()
  await drain.endNodeDrain('x', { force: true })

  // Ending a drain nobody began still repairs a queue left paused behind it.
  await queueIndex.sessionRunQueue.pause()
  out.noneHealed = await drain.endNodeDrain('nobody')
  out.pausedAfterNoneHealed = await queueIndex.sessionRunQueue.isPaused()
  facts.ownership = out
}

// --- record first, resume second ----------------------------------------------------

async function ordering() {
  const out: Record<string, unknown> = {}
  const q = queueIndex.sessionRunQueue as unknown as { pause: () => Promise<void>; resume: () => Promise<void> }
  const realPause = q.pause
  const realResume = q.resume

  // begin: the record is written before the first pause is attempted.
  q.pause = async () => {
    throw new Error('pause boom')
  }
  try {
    await drain.beginNodeDrain({ owner: 'order-test', reason: 'manual' })
    out.beginThrew = false
  } catch (error) {
    out.beginThrew = String(error).includes('pause boom')
  } finally {
    q.pause = realPause
  }
  out.recordSurvivesFailedPause = (await readNodeDrainRecord())?.owner

  // end: the record is deleted before the first resume is attempted.
  await drain.beginNodeDrain({ owner: 'order-test', reason: 'manual' })
  out.pausedBeforeEnd = await queueIndex.sessionRunQueue.isPaused()
  q.resume = async () => {
    throw new Error('resume boom')
  }
  try {
    await drain.endNodeDrain('order-test')
    out.endThrew = false
  } catch (error) {
    out.endThrew = String(error).includes('resume boom')
  } finally {
    q.resume = realResume
  }
  out.recordGoneAfterFailedResume = (await readNodeDrainRecord()) === null
  out.stillPausedAfterFailedResume = await queueIndex.sessionRunQueue.isPaused()
  await drain.releaseNodeDrainPause()
  facts.ordering = out
}

// --- what counts as busy, and which queues pause -------------------------------------

async function kinds() {
  const out: Record<string, unknown> = {}
  await drain.beginNodeDrain({ owner: 'kinds-test', reason: 'manual' })
  out.pausedFlags = await pausedFlags()

  // Refused-kind queues are not paused, so work on them still runs — and while
  // it is active the node is not ready.
  const refused: Record<string, unknown> = {}
  for (const name of drain.NODE_DRAIN_REFUSED_QUEUES) {
    const q = allQueues[name] as Queue
    const h = harness(name)
    h.makeWorker()
    await q.add('op', { n: 'hold', hold: true })
    const active = await until(() => h.started.includes('hold'), 10_000)
    const during = await drain.nodeDrainStatus()
    await h.release('hold')
    const done = await until(() => h.finished.includes('hold'), 10_000)
    // The worker's own completion and the queue's bookkeeping are two steps.
    await until(async () => (await drain.nodeDrainStatus()).ready, 10_000)
    const after = await drain.nodeDrainStatus()
    refused[name] = {
      ranWhileDraining: active,
      busyDuring: during.busy,
      readyDuring: during.ready,
      finished: done,
      readyAfter: after.ready,
    }
  }
  out.refused = refused

  // Paused-kind queues other than session-run hold work too.
  const paused: Record<string, unknown> = {}
  for (const name of ['idea-prompt', 'project-setup']) {
    const q = allQueues[name] as Queue
    const h = harness(name)
    h.makeWorker()
    await q.add('job', { n: 'x' })
    await Bun.sleep(1000)
    const heldWhilePaused = [...h.started]
    paused[name] = { heldWhilePaused, waiting: (await counts(q)).waiting }
  }
  out.paused = paused

  await drain.endNodeDrain('kinds-test')
  out.resumedRan = {}
  for (const name of ['idea-prompt', 'project-setup']) {
    // A harness per queue was created above; the jobs are still waiting, and
    // their workers are still running, so they should now go through.
    const q = allQueues[name] as Queue
    out.resumedRan = {
      ...(out.resumedRan as object),
      [name]: await until(async () => (await counts(q)).waiting === 0, 15_000),
    }
  }
  facts.kinds = out
}

async function main() {
  await registry()
  await pauseProperties()
  await ownership()
  await ordering()
  await kinds()
  console.log(`__FACTS__${JSON.stringify(facts)}`)
}

async function cleanup() {
  await Promise.all(workers.map((w) => w.close(true).catch(() => {})))
  await closeDb().catch(() => {})
  for (const c of connections) c.disconnect()
}

main()
  .then(async () => {
    await cleanup()
    process.exit(0)
  })
  .catch(async (error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    console.log(`__ERROR__${detail}`)
    await cleanup()
    process.exit(1)
  })
