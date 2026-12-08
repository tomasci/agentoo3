// A drain's whole life, across the updater and the API, against throwaway
// Postgres and Redis: see phase-u-verify-drain-child.ts. The parent's own job is
// to produce a genuinely dead run: the real updater, SIGKILLed with its whole
// process group (installer and heartbeat included) mid-install, so nothing ever
// writes a final state into its status.json.

import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'
import './setup-env'
import { join } from 'node:path'
import { canRun, factOf, runDrainChild, skipNote } from './node-drain-harness'
import { cleanupBoxes, readOr, readyBox, release, setHealth, setMode, UPDATER, updaterEnv } from './update-fixtures'

setDefaultTimeout(240_000)

const SETSID = Bun.which('setsid')

async function deadRunStatus(): Promise<string> {
  const box = await readyBox()
  await release(box, 2)
  await setHealth(box, '1.0.2')
  await setMode(box, 'heartbeat') // the fake installer sleeps 3 s at step backend
  const statusPath = join(box.state, 'status.json')
  const proc = Bun.spawn(
    [SETSID as string, 'bash', '-c', 'exec "$@"', 'updater', UPDATER, 'run'],
    { env: updaterEnv(box), stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
  )
  for (let i = 0; i < 200; i++) {
    await Bun.sleep(25)
    const s = JSON.parse((await readOr(statusPath)) || '{}')
    if (s.state === 'running' && s.phase === 'installing' && s.step === 'backend') break
  }
  process.kill(-proc.pid, 'SIGKILL')
  await proc.exited
  await Bun.sleep(500)
  return statusPath
}

const deadStatus = canRun && SETSID ? await deadRunStatus() : ''
const h = await runDrainChild('phase-u-verify-drain-child.ts', {
  timeoutMs: 180_000,
  env: { PHASEU_DEAD_STATUS: deadStatus },
})
afterAll(async () => {
  await h.stop()
  await cleanupBoxes()
})

const realTest = canRun && SETSID ? test : test.skip
const f = <T = Record<string, any>>(k: string) => factOf<T>(h, k)

test('the scenario ran', () => {
  if (!canRun) return console.warn(skipNote('Phase U drain end-to-end'))
  expect(h.setupError).toBe('')
})

realTest('the status.json is a real dead run: the updater left it running, mid-install', () => {
  expect(f('realStatus')).toMatchObject({ state: 'running', phase: 'installing' })
})

realTest('begin by the CLI: exit 0, the update owner, reason update', () => {
  const runId = f('realStatus').runId
  expect(f('begin')).toMatchObject({ code: 0, record: { owner: `update-${runId}`, reason: 'update' } })
})

realTest('a watch pass while the run heartbeats keeps the drain', () => {
  expect(h.facts.keptWhileAlive).toBe(`update-${f('realStatus').runId}`)
})

realTest('while drained: a new turn waits, a compaction is refused 503 node_draining, a message is accepted', () => {
  expect(h.facts.startedWhileDraining).toEqual(['a'])
  expect(f('compaction')).toEqual({ threw: true, status: 503, code: 'node_draining' })
  expect(f('message')).toEqual({ threw: false })
  // the waiting turn and the message's turn are both queued behind the pause
  expect(f('statusWhileDraining')).toEqual({ running: 1, waiting: 2, ready: false })
  expect(f('waitWhileBusy').code).toBe(3)
})

realTest('the running turn finishes under the drain, and wait then reports ready', () => {
  expect(h.facts.startedAfterActiveFinished).toEqual(['a'])
  expect(f('waitWhenIdle').code).toBe(0)
  expect(JSON.parse(f('waitWhenIdle').last)).toMatchObject({ running: 0, ready: true })
})

realTest('once the heartbeat is stale the watch ends the drain; the queue resumes and the waiting turns run', () => {
  expect(f('afterStale')).toEqual({ record: null, paused: [], gate: { threw: false } })
  expect(h.facts.bRan).toBe(true)
  expect(h.facts.messageJobRan).toBe(true)
})
