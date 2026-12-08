// The node drain watch (node/drain-watch.ts), against a REAL redis-server and a
// REAL Postgres: that it puts a pause back after Redis loses it, resumes queues
// nobody asked to keep paused, and ends a drain whose owner has gone — and only
// then. Prints what happened as JSON; the parent (node-drain-watch.test.ts)
// asserts.
//
// `reconcileNodeDrain` is driven directly, one pass at a time, so each scenario
// is deterministic; the timer around it gets its own scenarios at the end. The
// updater's status.json is written for real into the scratch UPDATE_STATE_DIR
// the parent passed in.
//
// A child because `@/env` is parsed once per process and the shared test
// process has bullmq and ioredis mocked by other files.

import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertDisposableTestDb } from './disposable-db-guard'
import { assertDisposableTestRedis } from './disposable-redis-guard'
import { isoAgo, OTHER_RUN_ID, RUN_ID, statusJson } from './update-run-api-fixtures'

await assertDisposableTestDb()
await assertDisposableTestRedis()

const { closeDb, db } = await import('@/db/client')
const { systemSettings } = await import('@/db/schema')
const { eq } = await import('drizzle-orm')
const queueIndex = await import('@/queue')
const drain = await import('@/queue/drain')
const { NODE_DRAIN_KEY, readNodeDrainRecord } = await import('@/node/drain-record')
const { reconcileNodeDrain, startNodeDrainWatch } = await import('@/node/drain-watch')

const STATE_DIR = process.env.UPDATE_STATE_DIR as string
const STATUS = join(STATE_DIR, 'status.json')

const facts: Record<string, unknown> = {}
const connections: { disconnect: () => void }[] = []
const redis = (() => {
  const c = queueIndex.redisConnection()
  connections.push(c)
  return c
})()

const queues = {
  'session-run': queueIndex.sessionRunQueue,
  'idea-prompt': queueIndex.ideaPromptQueue,
  'project-setup': queueIndex.projectSetupQueue,
}
const flags = async () =>
  Object.fromEntries(
    await Promise.all(Object.entries(queues).map(async ([n, q]) => [n, await q.isPaused()])),
  ) as Record<string, boolean>
const allPaused = (f: Record<string, boolean>) => Object.values(f).every(Boolean)
const nonePaused = (f: Record<string, boolean>) => Object.values(f).every((p) => !p)

async function until(predicate: () => boolean | Promise<boolean>, ms: number): Promise<number | undefined> {
  const start = Date.now()
  while (!(await predicate())) {
    if (Date.now() - start > ms) return undefined
    await Bun.sleep(15)
  }
  return Date.now() - start
}

async function clean() {
  await drain.endNodeDrain('cleanup', { force: true })
  await drain.releaseNodeDrainPause()
  await rm(STATUS, { recursive: true, force: true })
  await db.delete(systemSettings).where(eq(systemSettings.key, NODE_DRAIN_KEY))
}

const writeStatus = (overrides: Record<string, unknown>) =>
  writeFile(STATUS, JSON.stringify(statusJson(overrides)))

// --- the pause follows the record --------------------------------------------------

async function repause() {
  const out: Record<string, unknown> = {}
  await clean()
  const record = await drain.beginNodeDrain({ owner: 'manual-watch', reason: 'manual' })
  out.flagsBefore = await flags()

  // Redis loses everything: a flush, or a restart without persistence.
  await redis.flushall()
  out.flagsAfterFlush = await flags()
  out.recordAfterFlush = await readNodeDrainRecord()

  await reconcileNodeDrain()
  out.flagsAfterReconcile = await flags()
  out.recordAfterReconcile = await readNodeDrainRecord()
  out.recordUnchanged = JSON.stringify(record) === JSON.stringify(out.recordAfterReconcile)

  // A second pass finds nothing to do.
  await reconcileNodeDrain()
  out.flagsAfterSecond = await flags()

  // One queue lost its flag (somebody resumed it by hand).
  await queues['idea-prompt'].resume()
  await reconcileNodeDrain()
  out.flagsAfterOneResumed = await flags()
  await clean()
  facts.repause = out
}

async function noRecord() {
  const out: Record<string, unknown> = {}
  await clean()

  // Paused, with no record to say why: resumed.
  await queues['session-run'].pause()
  await queues['project-setup'].pause()
  out.pausedBefore = await flags()
  await reconcileNodeDrain()
  out.flagsAfter = await flags()

  // Nothing paused, no record: nothing happens, and nothing throws.
  await reconcileNodeDrain()
  out.flagsAfterQuiet = await flags()

  // A record this build cannot read (what a newer version might write) is not
  // "no record": the queues are left exactly as they are, either way.
  await db.insert(systemSettings).values({
    key: NODE_DRAIN_KEY,
    value: { owner: 'future-owner', reason: 'from-the-future', startedAt: isoAgo(1000) },
  })
  await queues['session-run'].pause()
  await reconcileNodeDrain()
  out.pausedWithUnreadable = await flags()
  await queues['session-run'].resume()
  await reconcileNodeDrain()
  out.resumedStaysResumedWithUnreadable = await flags()
  out.unreadableRowStillThere = (
    await db.select().from(systemSettings).where(eq(systemSettings.key, NODE_DRAIN_KEY))
  ).length
  await clean()
  facts.noRecord = out
}

// --- an owner that has gone ----------------------------------------------------------

type Setup = () => Promise<void>

async function judged(owner: string, setup: Setup, deps: Parameters<typeof reconcileNodeDrain>[0] = {}) {
  await clean()
  await setup()
  await drain.beginNodeDrain({ owner, reason: owner.startsWith('install-') ? 'install' : 'update' })
  const before = await flags()
  await reconcileNodeDrain(deps)
  const record = await readNodeDrainRecord()
  return {
    pausedBefore: allPaused(before),
    ended: record === null,
    flagsAfter: await flags(),
  }
}

async function updateOwned() {
  const owner = `update-${RUN_ID}`
  const out: Record<string, unknown> = {}
  const none: Setup = async () => {}

  for (const state of ['succeeded', 'failed', 'rolled_back', 'up_to_date', 'refused', 'interrupted']) {
    out[`state:${state}`] = await judged(owner, () => writeStatus({ state }))
  }
  out.otherRun = await judged(owner, () => writeStatus({ runId: OTHER_RUN_ID }))
  out.staleHeartbeat = await judged(owner, () => writeStatus({ heartbeatAt: isoAgo(6 * 60_000) }))
  out.missing = await judged(owner, none)

  // Still alive: nothing is ended.
  out.live = await judged(owner, () => writeStatus({}))
  out.recentHeartbeat = await judged(owner, () => writeStatus({ heartbeatAt: isoAgo(4 * 60_000) }))

  // A status nobody can read proves nothing about the run: the drain stays.
  out.malformed = await judged(owner, () => writeFile(STATUS, '{this is not json'))
  out.partial = await judged(owner, () => writeFile(STATUS, '{"schema":1,"runId":"2026'))
  out.unreadable = await judged(owner, () => mkdir(STATUS, { recursive: true }).then(() => {}))
  out.emptyFile = await judged(owner, () => writeFile(STATUS, ''))

  // The record's owner names a run that is not the one in status.json.
  out.ownerNamesAnotherRun = await judged(`update-${OTHER_RUN_ID}`, () => writeStatus({}))
  await clean()
  facts.updateOwned = out
}

async function installOwned() {
  const out: Record<string, unknown> = {}
  const none: Setup = async () => {}

  const gone = Bun.spawn(['true'])
  await gone.exited
  out.deadPid = { pid: gone.pid, ...(await judged(`install-${gone.pid}`, none)) }
  out.livePid = await judged(`install-${process.pid}`, none)

  // The installer runs as root; this process does not, so a real one answers EPERM.
  const fake = (code: string) => ({
    kill: () => {
      throw Object.assign(new Error(code), { code })
    },
  })
  out.eperm = await judged(`install-${process.pid}`, none, fake('EPERM'))
  out.esrch = await judged(`install-${process.pid}`, none, fake('ESRCH'))
  out.otherError = await judged(`install-${process.pid}`, none, fake('EINVAL'))

  // Not pids at all.
  out.pidZero = await judged('install-0', none)
  out.notANumber = await judged('install-abc', none)
  out.trailingJunk = await judged(`install-${gone.pid}x`, none)

  // Owners the watch has no opinion about are never ended.
  out.manual = await judged('manual-1', none)
  out.stranger = await judged('some-future-owner', none)
  await clean()
  facts.installOwned = out
}

// --- the timer ---------------------------------------------------------------------------

async function timer() {
  const out: Record<string, unknown> = {}
  await clean()
  await drain.beginNodeDrain({ owner: 'manual-timer', reason: 'manual' })

  const stop = startNodeDrainWatch({ intervalMs: 40 })
  await redis.flushall()
  out.repairedAfterMs = (await until(async () => allPaused(await flags()), 5_000)) ?? null

  stop()
  await Bun.sleep(150)
  await redis.flushall()
  await Bun.sleep(400)
  out.stoppedStaysStopped = nonePaused(await flags())
  await clean()

  // The tick never throws out of the timer, and keeps going after a failure.
  const unhandled: string[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(String(reason))
  process.on('unhandledRejection', onUnhandled)
  const q = queueIndex.sessionRunQueue as unknown as { isPaused: () => Promise<boolean> }
  const realIsPaused = q.isPaused.bind(queueIndex.sessionRunQueue)

  let calls = 0
  q.isPaused = async () => {
    calls++
    throw new Error('redis is down')
  }
  const stopFailing = startNodeDrainWatch({ intervalMs: 25 })
  await Bun.sleep(400)
  stopFailing()
  out.failingTicks = calls
  await Bun.sleep(50)
  out.unhandled = [...unhandled]

  // A tick that hangs (Redis unreachable stalls, it does not reject) is not
  // joined by a new one every interval.
  let hung = 0
  q.isPaused = () => {
    hung++
    return new Promise<boolean>(() => {})
  }
  const stopHanging = startNodeDrainWatch({ intervalMs: 20 })
  await Bun.sleep(400)
  stopHanging()
  out.hangingCalls = hung

  q.isPaused = realIsPaused
  process.off('unhandledRejection', onUnhandled)
  facts.timer = out
}

async function main() {
  await mkdir(STATE_DIR, { recursive: true })
  await repause()
  await noRecord()
  await updateOwned()
  await installOwned()
  await timer()
  console.log(`__FACTS__${JSON.stringify(facts)}`)
}

main()
  .then(async () => {
    await closeDb()
    for (const c of connections) c.disconnect()
    process.exit(0)
  })
  .catch(async (error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    console.log(`__ERROR__${detail}`)
    await closeDb().catch(() => {})
    for (const c of connections) c.disconnect()
    process.exit(1)
  })
