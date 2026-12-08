// The node drain gate (node/drain-gate.ts): which requests a draining node
// turns away, which it must keep accepting, and that the gate itself is
// cheap and fails safe. The scenarios run in node-drain-gate-child.ts against a
// real Postgres and a real redis-server; every assertion lives here.
//
// Skipped, loudly, when either server binary is missing from the box.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { canRun, factOf, runDrainChild, skipNote } from './node-drain-harness'

const SRC = new URL('../src', import.meta.url).pathname

const h = await runDrainChild('node-drain-gate-child.ts', { timeoutMs: 120_000 })
afterAll(() => h.stop())

const realTest = canRun ? test : test.skip
const fact = <T = Record<string, unknown>>(key: string) => factOf<T>(h, key)

type Outcome = { threw: boolean; name?: string; status?: number; code?: string; message?: string }

test('the scenarios ran at all', () => {
  if (!canRun) {
    console.warn(skipNote('Node drain gate scenarios'))
    return
  }
  expect(h.setupError).toBe('')
  expect(h.childStderr).not.toContain('Unhandled')
})

realTest('not draining: the gate lets everything through', () => {
  expect(fact<{ gate: Outcome }>('before').gate.threw).toBe(false)
})

realTest('draining: assertNotDraining throws an AppError, 503, code node_draining', () => {
  const gate = fact<Outcome>('gate')
  expect(gate).toMatchObject({ threw: true, name: 'AppError', status: 503, code: 'node_draining' })
  expect(gate.message).toContain('update')
})

// --- refused ------------------------------------------------------------------------------

realTest('compaction: 503 node_draining before anything is written or queued', () => {
  const f = fact<{ result: Outcome; rows: number; jobs: number; unknownSession: Outcome }>(
    'compaction',
  )
  expect(f.result).toMatchObject({ threw: true, status: 503, code: 'node_draining' })
  // The row is not inserted, and nothing reached the queue.
  expect(f.rows).toBe(0)
  expect(f.jobs).toBe(0)
  // The gate comes before even the session lookup.
  expect(f.unknownSession).toMatchObject({ status: 503, code: 'node_draining' })
})

realTest('docker up, stop, restart and down: 503 node_draining, nothing run, nothing queued', () => {
  const f = fact<Record<string, Outcome> & { dockerCalls: number; jobs: number }>('docker')
  for (const kind of ['up', 'stop', 'restart', 'down'] as const) {
    expect([kind, f[kind]?.status, f[kind]?.code]).toEqual([kind, 503, 'node_draining'])
  }
  expect(f.dockerCalls).toBe(0)
  expect(f.jobs).toBe(0)
})

realTest('editor start: 503 node_draining, nothing run, nothing queued; stop is not gated', () => {
  const f = fact<{ start: Outcome; dockerCalls: number; jobs: number; stop: Outcome }>('editor')
  expect(f.start).toMatchObject({ threw: true, status: 503, code: 'node_draining' })
  expect(f.dockerCalls).toBe(0)
  expect(f.jobs).toBe(0)
  expect(f.stop.code).not.toBe('node_draining')
})

realTest('over HTTP the body is the shared envelope with a code: { error, code }', () => {
  const f = fact<Record<string, { status: number; body: Record<string, unknown> }>>('http')
  for (const [name, res] of Object.entries(f)) {
    expect([name, res.status]).toEqual([name, 503])
    expect(res.body.code).toBe('node_draining')
    expect(typeof res.body.error).toBe('string')
    expect(Object.keys(res.body).sort()).toEqual(['code', 'error'])
  }
})

// --- accepted ------------------------------------------------------------------------------

realTest('sending a message is accepted during a drain, and the session waits in the queue', () => {
  const f = fact<{
    countsBefore: { active: number; waiting: number }
    sent: { threw: boolean }
    sessionStatus: string
    http: { status: number; sessionStatus: string }
    countsAfter: { active: number; waiting: number }
    drain: { running: number; waiting: number; ready: boolean }
  }>('message')
  expect(f.sent.threw).toBe(false)
  expect(f.sessionStatus).toBe('queued')
  expect(f.http).toEqual({ status: 201, sessionStatus: 'queued' })
  // Two turns queued, none started: both are waiting behind the pause.
  expect(f.countsBefore).toEqual({ active: 0, waiting: 0 })
  expect(f.countsAfter).toEqual({ active: 0, waiting: 2 })
  expect(f.drain).toEqual({ running: 0, waiting: 2, ready: true })
})

test('session creation, messages, automations, idea handoff and Telegram do not call the gate', async () => {
  // Refusing there would turn "your message is queued" into an error for
  // something that was going to work a few minutes later.
  const mustNotGate = [
    'features/sessions/service.ts',
    'features/sessions/routes.ts',
    'features/automations',
    'features/ideas',
    'features/telegram',
    'queue/session-run.worker.ts',
  ]
  const files: string[] = []
  for (const entry of mustNotGate) {
    const path = join(SRC, entry)
    if (entry.endsWith('.ts')) files.push(path)
    else {
      for await (const f of new Bun.Glob('**/*.ts').scan({ cwd: path })) files.push(join(path, f))
    }
  }
  expect(files.length).toBeGreaterThan(10)
  for (const file of files) {
    expect([file, (await readFile(file, 'utf8')).includes('drain-gate')]).toEqual([file, false])
  }
})

test('the three gated entry points do call it', async () => {
  for (const [file, fn] of [
    ['features/sessions/compaction.ts', 'createSessionCompaction'],
    ['features/docker/service.ts', 'requestOperation'],
    ['features/editor/service.ts', 'requestEditorStart'],
  ] as const) {
    const source = await readFile(join(SRC, file), 'utf8')
    const body = source.slice(source.indexOf(`function ${fn}`))
    expect([file, body.includes('await assertNotDraining()')]).toEqual([file, true])
  }
})

// --- ending it ------------------------------------------------------------------------------

realTest('after the drain ends the same calls proceed past the gate', () => {
  const f = fact<{
    ended: string
    gate: Outcome
    compaction: { threw: boolean; status?: string; rows?: number; jobs?: number }
    docker: Outcome
    editor: Outcome
  }>('after')
  expect(f.ended).toBe('ended')
  expect(f.gate.threw).toBe(false)
  // The compaction really starts: a row, and a job on the queue.
  expect(f.compaction).toEqual({ threw: false, status: 'pending', rows: 1, jobs: 1 })
  // Docker and the editor get as far as their own checks, which these fixtures
  // fail for their own reasons — not as 503 node_draining.
  expect(f.docker.code).toBeUndefined()
  expect(f.docker.status).not.toBe(503)
  expect(f.editor.code).toBeUndefined()
  expect(f.editor.status).not.toBe(503)
})

// --- the cache ------------------------------------------------------------------------------

realTest('the record is read at most every two seconds; a change made elsewhere shows after that', () => {
  const f = fact<Record<string, unknown>>('cache')
  expect(f.freshBefore).toBe(false)
  // Written behind its back: not seen yet...
  expect(f.rightAfterInsert).toBe(false)
  // ...and seen once the TTL has passed.
  expect(f.afterTtl).toBe(true)
  // Likewise for removal.
  expect(f.rightAfterDelete).toBe(true)
  expect(f.afterDeleteTtl).toBe(false)
  // Invalidating makes it immediate.
  expect(f.afterInvalidate).toBe(true)
})

realTest('a record this build cannot read is not treated as a drain by the gate', () => {
  const f = fact<Record<string, unknown>>('cache')
  expect(f.unreadableRecordThrows).toBe(false)
  expect(f.unreadableRecordReadsAs).toBeNull()
})

// --- failing safe ------------------------------------------------------------------------------

test('with the database unreachable the gate lets requests through, quickly', async () => {
  // The shared test process has DATABASE_URL pointing at a port nothing listens
  // on (setup-env.ts), which is exactly an unreachable database.
  const { assertNotDraining, invalidateNodeDrainGate } = await import('../src/node/drain-gate')
  invalidateNodeDrainGate()
  const started = performance.now()
  await expect(assertNotDraining()).resolves.toBeUndefined()
  expect(performance.now() - started).toBeLessThan(3_000)
  // And the outcome is cached: the next call does not try again.
  const second = performance.now()
  await assertNotDraining()
  expect(performance.now() - second).toBeLessThan(50)
  invalidateNodeDrainGate()
})
