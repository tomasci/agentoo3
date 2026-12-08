// The update check's registration (queue/index.ts's ensureUpdateCheckSchedule
// and enqueueUpdateCheck) and its processor (queue/update-check.worker.ts),
// with bullmq and ioredis faked so the REAL queue/index.ts loads, and
// runUpdateCheck stubbed: what gets registered with BullMQ, and that a check
// that throws never fails the job. The check itself is updates-check.test.ts's
// and updates-db.test.ts's.
//
// Its own process (run-isolated.ts) because it replaces bullmq, ioredis and
// features/updates/service.ts wholesale, which the shared test process must
// never see — the same reason db-backup-schedule.scenarios.ts gives.

import { expect, mock, test } from 'bun:test'
import './setup-env'

const B = new URL('../src', import.meta.url).pathname

interface Call {
  queue: string
  method: string
  args: unknown[]
}
const calls: Call[] = []
const queueOptions: Record<string, { defaultJobOptions?: Record<string, unknown> }> = {}
const workers: {
  name: string
  processor: (job: { data: unknown }) => Promise<unknown>
  opts: Record<string, unknown>
}[] = []

mock.module('bullmq', () => ({
  Queue: class {
    name: string
    constructor(name: string, opts: { defaultJobOptions?: Record<string, unknown> }) {
      this.name = name
      queueOptions[name] = opts
    }
    async add(...args: unknown[]) {
      calls.push({ queue: this.name, method: 'add', args })
      return { id: 'job-x' }
    }
    async upsertJobScheduler(...args: unknown[]) {
      calls.push({ queue: this.name, method: 'upsertJobScheduler', args })
    }
    async removeJobScheduler(...args: unknown[]) {
      calls.push({ queue: this.name, method: 'removeJobScheduler', args })
    }
    async setGlobalConcurrency() {}
    async getJob() {
      return undefined
    }
    async close() {}
  },
  Worker: class {
    constructor(
      name: string,
      processor: (job: { data: unknown }) => Promise<unknown>,
      opts: Record<string, unknown>,
    ) {
      workers.push({ name, processor, opts })
    }
    on() {
      return this
    }
    async close() {}
  },
  UnrecoverableError: class extends Error {},
}))

mock.module('ioredis', () => {
  class FakeRedis {
    on() {
      return this
    }
    async quit() {}
    disconnect() {}
  }
  return { default: FakeRedis, Redis: FakeRedis }
})

type Mode = 'ok' | 'throw' | 'throw-non-error'
let mode: Mode = 'ok'
const runCalls: unknown[] = []
mock.module(`${B}/features/updates/service.ts`, () => ({
  runUpdateCheck: async (opts: unknown) => {
    runCalls.push(opts)
    if (mode === 'throw') throw new Error('connection to Postgres refused')
    if (mode === 'throw-non-error') throw 'a bare string'
    return {
      currentVersion: '1.0.0',
      latestVersion: null,
      updateAvailable: false,
      lastCheckedAt: new Date().toISOString(),
      lastCheckOk: false,
      lastError: 'Network error',
    }
  },
}))

const queue = await import(`${B}/queue/index.ts`)
const { processUpdateCheckJob, startUpdateCheckWorker } = await import(
  `${B}/queue/update-check.worker.ts`
)

const updateCalls = () => calls.filter((c) => c.queue === 'update-check')

test('the queue is named update-check', () => {
  expect(queue.QUEUE_UPDATE_CHECK).toBe('update-check')
})

test('one hourly job scheduler, by a fixed id, carrying reason "scheduled"', async () => {
  calls.length = 0
  await queue.ensureUpdateCheckSchedule()
  const registered = updateCalls()
  expect(registered).toHaveLength(1)
  const [call] = registered
  expect(call?.method).toBe('upsertJobScheduler')
  const [id, repeat, template] = (call?.args ?? []) as [
    string,
    Record<string, unknown>,
    { name?: unknown; data?: unknown },
  ]
  expect(id).toBe('update-check-hourly')
  expect(queue.UPDATE_CHECK_SCHEDULER_ID).toBe('update-check-hourly')
  expect(repeat).toEqual({ every: 3_600_000 })
  expect(typeof template.name).toBe('string')
  expect((template.name as string).length).toBeGreaterThan(0)
  expect(template.data).toEqual({ reason: 'scheduled' })
})

test('re-registering on every boot upserts the same id rather than adding a second', async () => {
  calls.length = 0
  await queue.ensureUpdateCheckSchedule()
  await queue.ensureUpdateCheckSchedule()
  expect(updateCalls().map((c) => [c.method, c.args[0]])).toEqual([
    ['upsertJobScheduler', 'update-check-hourly'],
    ['upsertJobScheduler', 'update-check-hourly'],
  ])
})

test('the boot check is delayed 30s and carries no fixed jobId', async () => {
  expect(queue.UPDATE_CHECK_BOOT_DELAY_MS).toBe(30_000)
  calls.length = 0
  await queue.enqueueUpdateCheck({ reason: 'boot' }, { delayMs: queue.UPDATE_CHECK_BOOT_DELAY_MS })
  const added = updateCalls()
  expect(added).toHaveLength(1)
  expect(added[0]?.method).toBe('add')
  const [, data, opts] = (added[0]?.args ?? []) as [
    string,
    unknown,
    Record<string, unknown> | undefined,
  ]
  expect(data).toEqual({ reason: 'boot' })
  expect(opts?.delay).toBe(30_000)
  expect(opts?.jobId).toBeUndefined()
})

test('two restarts enqueue two boot jobs (no shared jobId that BullMQ would dedupe)', async () => {
  calls.length = 0
  await queue.enqueueUpdateCheck({ reason: 'boot' }, { delayMs: 30_000 })
  await queue.enqueueUpdateCheck({ reason: 'boot' }, { delayMs: 30_000 })
  const added = updateCalls()
  expect(added).toHaveLength(2)
  for (const call of added) {
    expect((call.args[2] as Record<string, unknown> | undefined)?.jobId).toBeUndefined()
  }
})

test('without delayMs the job is added with no delay', async () => {
  calls.length = 0
  await queue.enqueueUpdateCheck({ reason: 'scheduled' })
  const [, data, opts] = (updateCalls()[0]?.args ?? []) as [
    string,
    unknown,
    Record<string, unknown> | undefined,
  ]
  expect(data).toEqual({ reason: 'scheduled' })
  expect(opts?.delay ?? 0).toBe(0)
  expect(opts?.jobId).toBeUndefined()
})

test('a failed job is not retried by BullMQ (attempts: 1; the next tick is the retry)', () => {
  expect(queueOptions['update-check']?.defaultJobOptions?.attempts).toBe(1)
})

test('the processor passes boot through as boot and anything else as scheduled', async () => {
  mode = 'ok'
  runCalls.length = 0
  await processUpdateCheckJob({ reason: 'boot' })
  await processUpdateCheckJob({ reason: 'scheduled' })
  // From Redis, possibly written by another build: never picks a skip window.
  await processUpdateCheckJob({ reason: 'manual' } as never)
  await processUpdateCheckJob({} as never)
  expect(runCalls).toEqual([
    { reason: 'boot' },
    { reason: 'scheduled' },
    { reason: 'scheduled' },
    { reason: 'scheduled' },
  ])
})

test('a check that throws (Postgres down) resolves the job instead of failing it', async () => {
  for (const m of ['throw', 'throw-non-error'] as const) {
    mode = m
    runCalls.length = 0
    await expect(processUpdateCheckJob({ reason: 'scheduled' })).resolves.toBeUndefined()
    await expect(processUpdateCheckJob({ reason: 'boot' })).resolves.toBeUndefined()
    expect(runCalls).toHaveLength(2)
  }
  mode = 'ok'
})

test('the worker consumes update-check one job at a time, and its processor never rejects', async () => {
  startUpdateCheckWorker()
  const worker = workers.find((w) => w.name === 'update-check')
  expect(worker).toBeDefined()
  expect(worker?.opts.concurrency).toBe(1)

  mode = 'ok'
  runCalls.length = 0
  await worker?.processor({ data: { reason: 'boot' } })
  expect(runCalls).toEqual([{ reason: 'boot' }])

  mode = 'throw'
  await expect(worker?.processor({ data: { reason: 'scheduled' } })).resolves.toBeUndefined()
  mode = 'ok'
})
