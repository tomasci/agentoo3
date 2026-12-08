// One node drain, end to end, the way an update lives it, against a REAL
// redis-server and a REAL Postgres (started by phase-u-verify-drain.test.ts):
//
//   a turn is running -> the updater's CLI begins `update-<runId>` -> a new turn
//   is queued and waits, a compaction is refused, a message is accepted -> the
//   running turn finishes -> `wait` says ready -> the updater dies (its real
//   status.json stays `running`) -> while the heartbeat is fresh the watch keeps
//   the drain -> once it is stale the watch ends the drain -> the queued turn
//   and the message run.
//
// The status.json is one the real scripts/update/agentoo-update wrote before it
// was SIGKILLed (the parent produced it); only its heartbeatAt is moved here,
// to stand for time passing. Prints facts; the parent asserts.

import { mock } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertDisposableTestDb } from './disposable-db-guard'
import { assertDisposableTestRedis } from './disposable-redis-guard'

await assertDisposableTestDb()
await assertDisposableTestRedis()

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: () => (async function* () {})(),
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY: '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__',
}))

const { Worker } = await import('bullmq')
const { closeDb, db } = await import('@/db/client')
const { projects, sessions } = await import('@/db/schema')
const queueIndex = await import('@/queue')
const drain = await import('@/queue/drain')
const { reconcileNodeDrain } = await import('@/node/drain-watch')
const { assertNotDraining, invalidateNodeDrainGate } = await import('@/node/drain-gate')
const { createSessionCompaction } = await import('@/features/sessions/compaction')
const { sendMessage } = await import('@/features/sessions/service')

const BACKEND = new URL('..', import.meta.url).pathname
const deadStatus = process.env.PHASEU_DEAD_STATUS as string
const stateDir = process.env.UPDATE_STATE_DIR as string
const facts: Record<string, unknown> = {}

async function until(predicate: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const start = Date.now()
  while (!(await predicate())) {
    if (Date.now() - start > ms) return false
    await Bun.sleep(25)
  }
  return true
}

async function outcome(run: () => Promise<unknown>) {
  try {
    await run()
    return { threw: false }
  } catch (error) {
    const e = error as { status?: number; code?: string; message?: string }
    return { threw: true, status: e.status, code: e.code }
  }
}

async function cli(...args: string[]) {
  const p = Bun.spawn(['bun', 'src/cli/node-drain.ts', ...args], {
    cwd: BACKEND,
    env: process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ])
  return { code, stdout: stdout.trim(), stderr: stderr.trim().slice(-500) }
}

async function setHeartbeat(isoAt: string) {
  const s = JSON.parse(await readFile(join(stateDir, 'status.json'), 'utf8'))
  s.heartbeatAt = isoAt
  await writeFile(join(stateDir, 'status.json'), JSON.stringify(s))
}

async function main() {
  await mkdir(stateDir, { recursive: true })
  await copyFile(deadStatus, join(stateDir, 'status.json'))
  const real = JSON.parse(await readFile(deadStatus, 'utf8'))
  const owner = `update-${real.runId}`
  facts.realStatus = { state: real.state, phase: real.phase, runId: real.runId }

  // --- a turn already running when the update starts -----------------------------
  const started: string[] = []
  const gates = new Map<string, () => void>()
  const worker = new Worker(
    'session-run',
    async (job) => {
      const n = (job.data as { n?: string }).n ?? `job-${job.name}`
      started.push(n)
      if ((job.data as { hold?: boolean }).hold) await new Promise<void>((r) => gates.set(n, r))
      return 'ok'
    },
    { connection: queueIndex.redisConnection(), concurrency: 4 },
  )
  worker.on('error', () => {})
  await queueIndex.sessionRunQueue.add('turn', { n: 'a', hold: true })
  facts.activeBeforeBegin = await until(() => started.includes('a'), 10_000)

  // --- the updater begins the drain with the CLI ------------------------------------
  const begin = await cli('begin', '--owner', owner, '--reason', 'update')
  invalidateNodeDrainGate()
  facts.begin = { code: begin.code, record: begin.stdout ? JSON.parse(begin.stdout) : null }

  // the run is alive: a fresh heartbeat keeps the drain through a watch pass
  await setHeartbeat(new Date().toISOString())
  await reconcileNodeDrain()
  facts.keptWhileAlive = (await drain.nodeDrainStatus()).record?.owner ?? null

  // --- while draining ------------------------------------------------------------------
  await queueIndex.sessionRunQueue.add('turn', { n: 'b' })
  const [project] = await db
    .insert(projects)
    .values({ name: 'e2e', slug: `e2e-${randomUUID().slice(0, 8)}`, source: 'empty', status: 'ready' })
    .returning()
  const [s1] = await db.insert(sessions).values({ projectId: project!.id, orchestrator: 'orchestrator', status: 'idle' }).returning()
  const [s2] = await db.insert(sessions).values({ projectId: project!.id, orchestrator: 'orchestrator', status: 'idle' }).returning()
  facts.compaction = await outcome(() => createSessionCompaction(s1!.id))
  facts.message = await outcome(() => sendMessage(s2!.id, 'sent during the update'))
  await Bun.sleep(1500)
  facts.startedWhileDraining = [...started]
  const mid = await drain.nodeDrainStatus()
  facts.statusWhileDraining = { running: mid.running, waiting: mid.waiting, ready: mid.ready }
  const waitBusy = await cli('wait', '--timeout', '0', '--json')
  facts.waitWhileBusy = { code: waitBusy.code, last: waitBusy.stdout.split('\n').at(-1) }

  // --- the running turn finishes --------------------------------------------------------
  gates.get('a')?.()
  await until(async () => (await drain.nodeDrainStatus()).running === 0, 10_000)
  const waitReady = await cli('wait', '--timeout', '5', '--json')
  facts.waitWhenIdle = { code: waitReady.code, last: waitReady.stdout.split('\n').at(-1) }
  facts.startedAfterActiveFinished = [...started]

  // --- the updater is dead: heartbeat over five minutes old -----------------------------
  await setHeartbeat(new Date(Date.now() - 6 * 60_000).toISOString())
  await reconcileNodeDrain()
  invalidateNodeDrainGate()
  const after = await drain.nodeDrainStatus()
  facts.afterStale = {
    record: after.record,
    paused: await drain.pausedNodeDrainQueues(),
    gate: await outcome(() => assertNotDraining()),
  }
  facts.bRan = await until(() => started.includes('b'), 10_000)
  facts.messageJobRan = await until(() => started.length >= 3, 10_000)
  facts.startedAtEnd = [...started]

  await worker.close()
  console.log(`__FACTS__${JSON.stringify(facts)}`)
}

main()
  .then(async () => {
    await closeDb()
    process.exit(0)
  })
  .catch(async (error) => {
    console.log(`__ERROR__${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    await closeDb().catch(() => {})
    process.exit(1)
  })
