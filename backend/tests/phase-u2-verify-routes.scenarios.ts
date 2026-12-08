// The update run's routes as the whole app serves them after the merge: through
// createApp(), with main's update check (GET /api/updates, POST
// /api/updates/check) mounted beside them, app.ts's own onError and every other
// router in front. update-run-routes.scenarios.ts covers the router on its own;
// what only the assembled app can show is that the two update features share a
// URL prefix without one shadowing the other, that the old /api/system/update*
// routes are really gone, and that 409, 503, redaction and runId validation come
// out of the app the same as out of the router.
//
// Faked: bullmq and ioredis (createApp wires up every router, several of which
// import the queues), and the node drain's state. Real: the update-run files,
// on a scratch directory laid out like an install. No request reaches Postgres
// or Redis; main's GET /api/updates is not called, because it reads Postgres.
//
// Run in its own process (phase-u2-verify-routes.test.ts) because the module
// mocks are process-wide.

import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { TEST_UPDATE_CONF_FILE, TEST_UPDATE_LOG_DIR, TEST_UPDATE_ROOT, TEST_UPDATE_STATE_DIR } from './setup-env'
import { type Layout, RUN_ID, statusJson, supportedInstall, writeState } from './update-run-api-fixtures'

const B = new URL('../src', import.meta.url).pathname

mock.module('bullmq', () => ({
  Queue: class {
    async add() {
      return { id: 'job' }
    }
    async upsertJobScheduler() {}
    async setGlobalConcurrency() {}
    async close() {}
  },
  Worker: class {
    on() {
      return this
    }
    async close() {}
  },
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
let drainFails = false
mock.module(`${B}/queue/drain.ts`, () => ({
  nodeDrainStatus: async () => {
    if (drainFails) throw new Error('Connection is closed.')
    return { record: null, running: 0, waiting: 0, busy: {}, ready: true }
  },
}))

const { createApp } = await import(`${B}/app.ts`)
const app = createApp()

const L: Layout = { stateDir: TEST_UPDATE_STATE_DIR, logDir: TEST_UPDATE_LOG_DIR, confFile: TEST_UPDATE_CONF_FILE }
const triggerDir = join(L.stateDir, 'trigger')

beforeEach(async () => {
  drainFails = false
  await rm(TEST_UPDATE_ROOT, { recursive: true, force: true })
  await supportedInstall(L)
})
afterAll(async () => {
  await rm(TEST_UPDATE_ROOT, { recursive: true, force: true })
})

type Json = Record<string, any>
async function call(method: string, path: string) {
  const res = await app.request(path, { method })
  const text = await res.text()
  let body: Json | string = text
  try {
    body = JSON.parse(text)
  } catch {}
  return { status: res.status, body: body as Json }
}

// ================================================== who answers what ====

describe('two update features under one prefix', () => {
  test('GET /api/updates/run is the run state: the run\'s keys, none of the check\'s', async () => {
    const r = await call('GET', '/api/updates/run')
    expect(r.status).toBe(200)
    expect(Object.keys(r.body).sort()).toEqual(
      ['current', 'drain', 'run', 'runRequested', 'runRequestedAt', 'source', 'supported', 'unsupportedReason'].sort(),
    )
    for (const k of ['check', 'checkRequested', 'latestVersion', 'updateAvailable', 'lastCheckedAt']) {
      expect(r.body).not.toHaveProperty(k)
    }
  })

  test.each([
    ['GET', '/api/system/update'],
    ['POST', '/api/system/update/check'],
    ['POST', '/api/system/update/run'],
    ['GET', '/api/system/update/log'],
    ['GET', '/api/updates/check'],
    ['POST', '/api/updates'],
    ['DELETE', '/api/updates/run'],
    ['POST', '/api/updates/run/log'],
  ])('%s %s is not a route', async (method, path) => {
    const r = await call(method, path)
    expect(r.status).toBe(404)
    // and asking did not create a trigger
    expect(await readdir(triggerDir)).toEqual([])
  })
})

// ================================================================ 202 / 409 ====

describe('POST /api/updates/run through the app', () => {
  test('202, then 409 update_running in the shared envelope, and one trigger', async () => {
    const first = await call('POST', '/api/updates/run')
    expect(first.status).toBe(202)
    expect(first.body.runRequested).toBe(true)
    const second = await call('POST', '/api/updates/run')
    expect(second.status).toBe(409)
    expect(second.body).toEqual({ error: 'An update has already been requested', code: 'update_running' })
    expect(await readdir(triggerDir)).toEqual(['update'])
  })

  test('ten at once through the whole app: exactly one 202', async () => {
    const all = await Promise.all(Array.from({ length: 10 }, () => call('POST', '/api/updates/run')))
    expect(all.map((r) => r.status).sort()).toEqual([202, ...Array(9).fill(409)])
    expect(await readdir(triggerDir)).toEqual(['update'])
  })

  test('409 while a run is live, from status.json alone', async () => {
    await writeState(L, 'status.json', statusJson())
    const r = await call('POST', '/api/updates/run')
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('update_running')
    expect(await readdir(triggerDir)).toEqual([])
  })

  test('503 update_unsupported without a trigger directory, in the shared envelope', async () => {
    await rm(triggerDir, { recursive: true })
    const r = await call('POST', '/api/updates/run')
    expect(r.status).toBe(503)
    expect(r.body.code).toBe('update_unsupported')
    expect(typeof r.body.error).toBe('string')
    expect(Object.keys(r.body).sort()).toEqual(['code', 'error'])
  })

  test('503 update_unsupported without update.conf', async () => {
    await rm(L.confFile)
    const r = await call('POST', '/api/updates/run')
    expect(r.status).toBe(503)
    expect(r.body.code).toBe('update_unsupported')
    expect(await readdir(triggerDir)).toEqual([])
  })

  test('GET answers 503 when the drain cannot be read; POST still answers 202', async () => {
    drainFails = true
    expect((await call('GET', '/api/updates/run')).status).toBe(503)
    expect((await call('POST', '/api/updates/run')).status).toBe(202)
  })
})

// ======================================================= log: runId, redaction ====

describe('GET /api/updates/run/log through the app', () => {
  beforeEach(async () => {
    await writeState(L, 'status.json', statusJson({ state: 'failed', phase: 'done', finishedAt: new Date().toISOString() }))
  })

  test.each([
    ['a traversal', '../../../../etc/passwd'],
    ['an encoded traversal', '%2e%2e%2f%2e%2e%2fetc%2fpasswd'],
    ['a run id with a path in front', `x/${RUN_ID}`],
    ['a run id with .log', `${RUN_ID}.log`],
    ['a run id with a trailing newline', `${RUN_ID}%0A`],
    ['a run id with a NUL', `${RUN_ID}%00`],
    ['upper-case hex', '20261207T101500Z-A1B2C3'],
    ['non-ASCII digits', '٢٠٢٦١٢٠٧T101500Z-a1b2c3'],
    ['empty', ''],
  ])('runId: %s is a 400 in the shared envelope', async (_label, id) => {
    await mkdir(L.logDir, { recursive: true })
    await writeFile(join(L.logDir, `${RUN_ID}.log`), 'line\n')
    const r = await call('GET', `/api/updates/run/log?runId=${id}`)
    expect(r.status).toBe(400)
    expect(typeof r.body.error).toBe('string')
  })

  test('a well-formed runId with no log is a 404, not a read of anything else', async () => {
    const r = await call('GET', '/api/updates/run/log?runId=20261207T101500Z-ffffff')
    expect(r.status).toBe(404)
  })

  test.each([
    ['lines=0', '0'],
    ['lines=-5', '-5'],
    ['lines=1.5', '1.5'],
    ['lines=abc', 'abc'],
    ['lines=Infinity', 'Infinity'],
  ])('%s is a 400', async (_label, n) => {
    await mkdir(L.logDir, { recursive: true })
    await writeFile(join(L.logDir, `${RUN_ID}.log`), 'line\n')
    expect((await call('GET', `/api/updates/run/log?lines=${n}`)).status).toBe(400)
  })

  test('every credential shape the redaction knows is masked on the way out of the app, and the line count is kept', async () => {
    const secrets = [
      'https://deploy:hunter2SECRET@github.com/o/r.git',
      'https://x-access-token:ghs_AAAAsecretBBBB@github.com/o/r.git',
      'token ghp_0123456789abcdefSECRET',
      'github_pat_11AAAAsecretTAIL',
      'ANTHROPIC_API_KEY=sk-ant-api03-SECRETxyz',
      'CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-SECRETabc',
      'Authorization: Bearer SECRETbearer',
      'authorization: basic SECRETbasic==',
      'REDIS_PASSWORD="SECRET quoted"',
      'postgres://app:SECRETpg@127.0.0.1:5432/app',
      'tskey-auth-SECRETts',
    ]
    await mkdir(L.logDir, { recursive: true })
    await writeFile(join(L.logDir, `${RUN_ID}.log`), `${secrets.join('\n')}\n`)
    const r = await call('GET', '/api/updates/run/log')
    expect(r.status).toBe(200)
    expect(r.body.runId).toBe(RUN_ID)
    expect(r.body.lines).toHaveLength(secrets.length)
    const leaked = (r.body.lines as string[]).filter((l) => /SECRET|hunter2/.test(l))
    expect(leaked).toEqual([])
  })

  test('what root wrote into status.json is masked the same way in the run state', async () => {
    await writeState(
      L,
      'status.json',
      statusJson({
        state: 'failed',
        phase: 'done',
        finishedAt: new Date().toISOString(),
        step: 'fetch https://u:SECRETstep@github.com/o/r',
        detail: 'GITHUB_TOKEN=ghp_SECRETdetail',
        source: { repo: 'https://deploy:SECRETsource@github.com/o/r.git', branch: 'main' },
        error: { code: 'auth_failed', message: "fatal: Authentication failed for 'https://x:SECRETmsg@github.com/o/r.git/'" },
      }),
    )
    const r = await call('GET', '/api/updates/run')
    expect(r.status).toBe(200)
    expect(JSON.stringify(r.body)).not.toContain('SECRET')
    expect(r.body.run.source.repo).toBe('https://github.com/o/r.git')
  })
})
