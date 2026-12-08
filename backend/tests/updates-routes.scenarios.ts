// GET /system/update, POST /system/update/check, POST /system/update/run and
// GET /system/update/log, through the real updatesRouter mounted the way app.ts
// mounts it (same validation hook), against real files in a scratch directory
// laid out the way the installer lays out a real one.
//
// The one thing faked is the node drain's own state, because reading it means
// Redis and Postgres, and those have their own tests (node-drain-*.test.ts).
// Everything else — the trigger files, O_EXCL, the tail read, redaction — is
// the real code on a real file system.
//
// What the API must never do is checked as a fact in its own right: after a
// whole sequence of calls, nothing outside <state>/trigger/ has changed.

import { mkdir, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import {
  TEST_UPDATE_CONF_FILE,
  TEST_UPDATE_LOG_DIR,
  TEST_UPDATE_ROOT,
  TEST_UPDATE_STATE_DIR,
} from './setup-env'
import {
  checkJson,
  installedJson,
  isoAgo,
  type Layout,
  OTHER_RUN_ID,
  RUN_ID,
  SHA_A,
  statusJson,
  supportedInstall,
  writeState,
} from './updates-api-fixtures'

const B = new URL('../src', import.meta.url).pathname

// --- the node drain, faked ------------------------------------------------------

type DrainStatus = {
  record: { owner: string; reason: string; startedAt: string } | null
  running: number
  waiting: number
  busy: Record<string, number>
  ready: boolean
}
const QUIET: DrainStatus = { record: null, running: 0, waiting: 0, busy: {}, ready: true }
let drain: DrainStatus = QUIET
let drainFails = false
mock.module(`${B}/queue/drain.ts`, () => ({
  nodeDrainStatus: async () => {
    if (drainFails) throw new Error('Connection is closed.')
    return drain
  },
}))

const { OpenAPIHono } = await import('@hono/zod-openapi')
const { openApiValidationHook } = await import(`${B}/lib/openapi-hook.ts`)
const { updatesRouter } = await import(`${B}/features/updates/routes.ts`)
const { VERSION } = await import(`${B}/lib/version.ts`)

const app = new OpenAPIHono({ defaultHook: openApiValidationHook })
app.route('/api', updatesRouter)

const L: Layout = {
  stateDir: TEST_UPDATE_STATE_DIR,
  logDir: TEST_UPDATE_LOG_DIR,
  confFile: TEST_UPDATE_CONF_FILE,
}

const get = (path: string) => app.request(`/api/system/update${path}`)
const post = (path: string, init: RequestInit = {}) =>
  app.request(`/api/system/update${path}`, { method: 'POST', ...init })

const trigger = (name: 'update' | 'check') => join(L.stateDir, 'trigger', name)
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

beforeEach(async () => {
  await rm(TEST_UPDATE_ROOT, { recursive: true, force: true })
  await supportedInstall(L)
  drain = QUIET
  drainFails = false
})

afterAll(() => rm(TEST_UPDATE_ROOT, { recursive: true, force: true }))

// --- GET /system/update -----------------------------------------------------------

describe('GET /system/update', () => {
  test('a fresh supported install: supported, source without credentials, nothing run yet', async () => {
    const res = await get('')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({
      supported: true,
      unsupportedReason: null,
      source: { repo: 'https://github.com/tomasci/agentoo3.git', branch: 'main' },
      current: { version: VERSION, sha: null },
      check: null,
      checkRequested: false,
      checkRequestedAt: null,
      run: null,
      runRequested: false,
      runRequestedAt: null,
      drain: { active: false, owner: null, reason: null, startedAt: null, running: 0, waiting: 0 },
    })
    // The conf has `deploy:s3cret@` in its URL; none of it may leave this API.
    expect(JSON.stringify(body)).not.toContain('s3cret')
    expect(JSON.stringify(body)).not.toContain('deploy')
  })

  test('current.sha comes from installed.json', async () => {
    await writeState(L, 'installed.json', installedJson())
    expect((await (await get('')).json()).current).toEqual({ version: VERSION, sha: SHA_A })
  })

  test('reports the check and the run exactly as written, plus stale', async () => {
    await writeState(L, 'check.json', checkJson())
    await writeState(L, 'status.json', statusJson())
    const body = await (await get('')).json()
    expect(body.check.state).toBe('available')
    expect(body.check.behindBy).toBe(3)
    expect(body.run.runId).toBe(RUN_ID)
    expect(body.run.state).toBe('running')
    expect(body.run.stale).toBe(false)
  })

  test('a running status whose heartbeat is over five minutes old is stale: true', async () => {
    await writeState(L, 'status.json', statusJson({ heartbeatAt: isoAgo(5 * 60_000 + 5_000) }))
    expect((await (await get('')).json()).run).toMatchObject({ state: 'running', stale: true })
  })

  test('just under five minutes is not stale, and a finished run is never stale', async () => {
    await writeState(L, 'status.json', statusJson({ heartbeatAt: isoAgo(4 * 60_000) }))
    expect((await (await get('')).json()).run.stale).toBe(false)
    await writeState(
      L,
      'status.json',
      statusJson({ state: 'succeeded', heartbeatAt: isoAgo(86_400_000) }),
    )
    expect((await (await get('')).json()).run).toMatchObject({ state: 'succeeded', stale: false })
  })

  test('unknown phase and error code strings pass through', async () => {
    await writeState(
      L,
      'status.json',
      statusJson({
        state: 'failed',
        phase: 'phase_from_the_future',
        error: { code: 'code_from_the_future', message: 'boom' },
      }),
    )
    expect((await (await get('')).json()).run).toMatchObject({
      phase: 'phase_from_the_future',
      error: { code: 'code_from_the_future' },
    })
  })

  test('malformed, truncated and wrong-shaped state files are null with a 200, never a 500', async () => {
    for (const body of ['{oops', '{"schema":1,"runId":"2026', '', '[]', '{"schema":2}']) {
      await writeState(L, 'status.json', body)
      await writeState(L, 'check.json', body)
      await writeState(L, 'installed.json', body)
      const res = await get('')
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({
        run: null,
        check: null,
        current: { sha: null },
        supported: true,
      })
    }
  })

  test('an unreadable status file (a directory in its place) is null with a 200', async () => {
    await mkdir(join(L.stateDir, 'status.json'))
    const res = await get('')
    expect(res.status).toBe(200)
    expect((await res.json()).run).toBeNull()
  })

  test('credentials and tokens in what root wrote are masked before they are shown', async () => {
    await writeState(
      L,
      'status.json',
      statusJson({
        state: 'failed',
        source: { repo: 'https://ghp_AAAAAAAAAAAAAAAAAAAAAAAA@github.com/o/r.git', branch: 'main' },
        step: 'fetch https://u:topsecret@github.com/o/r.git',
        detail: 'Authorization: Bearer abcdef',
        error: { code: 'fetch_failed', message: 'fatal: could not read from ghp_BBBBBBBBBBBBBBBBBBBB' },
      }),
    )
    await writeState(
      L,
      'check.json',
      checkJson({
        state: 'error',
        source: { repo: 'https://u:p4ss@github.com/o/r.git', branch: 'main' },
        error: { code: 'fetch_failed', message: 'sk-ant-api03-LEAKYLEAKYLEAKY' },
      }),
    )
    const text = await (await get('')).text()
    for (const secret of ['AAAAAAAA', 'topsecret', 'abcdef', 'BBBBBBBB', 'p4ss', 'LEAKYLEAKY']) {
      expect(text).not.toContain(secret)
    }
    const body = JSON.parse(text)
    expect(body.run.source.repo).toBe('https://github.com/o/r.git')
    expect(body.check.source.repo).toBe('https://github.com/o/r.git')
  })

  test('the request flags show a trigger that has not been picked up yet', async () => {
    await writeFile(trigger('check'), '')
    expect(await (await get('')).json()).toMatchObject({ checkRequested: true, runRequested: false })
    await writeFile(trigger('update'), '')
    expect(await (await get('')).json()).toMatchObject({ checkRequested: true, runRequested: true })
  })

  test('*RequestedAt is null without a trigger, and the trigger file\'s mtime with one', async () => {
    const none = await (await get('')).json()
    expect([none.checkRequestedAt, none.runRequestedAt]).toEqual([null, null])

    // Whole seconds: utimes takes seconds as a float, and a millisecond part
    // would not survive that round trip on every file system.
    const runAt = new Date(Math.floor((Date.now() - 90_000) / 1000) * 1000)
    await writeFile(trigger('update'), '')
    await utimes(trigger('update'), runAt, runAt)
    const withRun = await (await get('')).json()
    expect(withRun.runRequestedAt).toBe(runAt.toISOString())
    // The other trigger is its own file, and the boolean still agrees.
    expect(withRun.checkRequestedAt).toBeNull()
    expect(withRun.runRequested).toBe(true)

    const checkAt = new Date(runAt.getTime() - 3_600_000)
    await writeFile(trigger('check'), '')
    await utimes(trigger('check'), checkAt, checkAt)
    expect(await (await get('')).json()).toMatchObject({
      checkRequested: true,
      checkRequestedAt: checkAt.toISOString(),
      runRequested: true,
      runRequestedAt: runAt.toISOString(),
    })

    // The updater deleting the file is what clears it.
    await rm(trigger('update'))
    expect(await (await get('')).json()).toMatchObject({
      runRequested: false,
      runRequestedAt: null,
      checkRequestedAt: checkAt.toISOString(),
    })
  })

  test('the drain block reports the node drain', async () => {
    drain = {
      record: { owner: `update-${RUN_ID}`, reason: 'update', startedAt: isoAgo(30_000) },
      running: 2,
      waiting: 3,
      busy: { 'session-run': 2 },
      ready: false,
    }
    expect((await (await get('')).json()).drain).toEqual({
      active: true,
      owner: `update-${RUN_ID}`,
      reason: 'update',
      startedAt: drain.record?.startedAt,
      running: 2,
      waiting: 3,
    })
  })

  test('when the drain cannot be read the GET says so (503) rather than reporting "not draining"', async () => {
    drainFails = true
    const res = await get('')
    expect(res.status).toBe(503)
    expect((await res.json()).error).toContain('drain')
  })

  describe('unsupported installs still answer 200, with the reason', () => {
    test('no update.conf', async () => {
      await rm(L.confFile)
      const body = await (await get('')).json()
      expect(body.supported).toBe(false)
      expect(body.unsupportedReason).toContain('update.conf')
      expect(body.source).toBeNull()
      expect(body.current.version).toBe(VERSION)
    })

    test('update.conf is a directory (unreadable)', async () => {
      await rm(L.confFile)
      await mkdir(L.confFile)
      const body = await (await get('')).json()
      expect(body.supported).toBe(false)
      expect(body.unsupportedReason).toContain('cannot be read')
    })

    test('no trigger directory', async () => {
      await rm(join(L.stateDir, 'trigger'), { recursive: true })
      const body = await (await get('')).json()
      expect(body.supported).toBe(false)
      expect(body.unsupportedReason).toContain('trigger directory')
      // Off by the operator's choice and never installed look alike from here,
      // so the reason says both and names the one command that fixes either.
      expect(body.unsupportedReason).toContain('turned off')
      expect(body.unsupportedReason).toContain('not installed')
      expect(body.unsupportedReason).toContain('UPDATE_ENABLE=1')
      expect(body.unsupportedReason).toContain(join(L.stateDir, 'trigger'))
      // The conf was fine, so where updates come from is still shown.
      expect(body.source).toEqual({
        repo: 'https://github.com/tomasci/agentoo3.git',
        branch: 'main',
      })
    })

    test('the trigger "directory" is a file', async () => {
      await rm(join(L.stateDir, 'trigger'), { recursive: true })
      await writeFile(join(L.stateDir, 'trigger'), '')
      expect((await (await get('')).json()).supported).toBe(false)
    })

    test('a conf with no REPO_URL is supported but has no source to show', async () => {
      await writeFile(L.confFile, 'BRANCH=main\n')
      const body = await (await get('')).json()
      expect(body.supported).toBe(true)
      expect(body.source).toBeNull()
    })
  })
})

// --- POST /system/update/run -------------------------------------------------------

describe('POST /system/update/run', () => {
  test('creates trigger/update, empty, and answers 202 with the state', async () => {
    const res = await post('/run')
    expect(res.status).toBe(202)
    expect(await res.json()).toMatchObject({ supported: true, runRequested: true })
    expect((await stat(trigger('update'))).size).toBe(0)
    expect(await readdir(join(L.stateDir, 'trigger'))).toEqual(['update'])
  })

  test('the 202 already carries when the trigger was made: its mtime', async () => {
    const body = await (await post('/run')).json()
    expect(body.runRequestedAt).toBe((await stat(trigger('update'))).mtime.toISOString())
    expect(body.checkRequestedAt).toBeNull()
  })

  test('a second request while the first is pending is a 409 update_running and creates nothing', async () => {
    expect((await post('/run')).status).toBe(202)
    const before = await stat(trigger('update'))

    const res = await post('/run')
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({
      error: 'An update has already been requested',
      code: 'update_running',
    })
    const after = await stat(trigger('update'))
    expect(after.ino).toBe(before.ino)
    expect(after.size).toBe(0)
  })

  test('twenty at once: exactly one 202, nineteen 409, one file', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => post('/run')))
    const statuses = results.map((r) => r.status).sort()
    expect(statuses.filter((s) => s === 202)).toHaveLength(1)
    expect(statuses.filter((s) => s === 409)).toHaveLength(19)
    expect(await readdir(join(L.stateDir, 'trigger'))).toEqual(['update'])
    for (const r of results.filter((r) => r.status === 409)) {
      expect((await r.json()).code).toBe('update_running')
    }
  })

  test('409 while status.json says running with a live heartbeat, and no trigger is created', async () => {
    await writeState(L, 'status.json', statusJson())
    const res = await post('/run')
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'An update is already running', code: 'update_running' })
    expect(await exists(trigger('update'))).toBe(false)
  })

  test('a run that says running but went silent is stale and does not block a new one', async () => {
    await writeState(L, 'status.json', statusJson({ heartbeatAt: isoAgo(6 * 60_000) }))
    const res = await post('/run')
    expect(res.status).toBe(202)
    expect(await exists(trigger('update'))).toBe(true)
  })

  test('finished runs of every kind do not block', async () => {
    for (const state of [
      'succeeded',
      'failed',
      'rolled_back',
      'up_to_date',
      'refused',
      'interrupted',
    ]) {
      await rm(trigger('update'), { force: true })
      await writeState(L, 'status.json', statusJson({ state, runId: OTHER_RUN_ID }))
      expect((await post('/run')).status).toBe(202)
    }
  })

  test('a pending check does not block an update request', async () => {
    await writeFile(trigger('check'), '')
    expect((await post('/run')).status).toBe(202)
    expect(await exists(trigger('update'))).toBe(true)
  })

  test('a planted symlink at trigger/update is a 409 and is not written through', async () => {
    const victim = join(TEST_UPDATE_ROOT, 'victim')
    await symlink(victim, trigger('update'))
    expect((await post('/run')).status).toBe(409)
    expect(await exists(victim)).toBe(false)
  })

  describe('503 update_unsupported, and nothing is created', () => {
    const unsupported = async () => {
      const res = await post('/run')
      expect(res.status).toBe(503)
      const body = await res.json()
      expect(body.code).toBe('update_unsupported')
      expect(typeof body.error).toBe('string')
      expect(Object.keys(body).sort()).toEqual(['code', 'error'])
    }

    test('no update.conf', async () => {
      await rm(L.confFile)
      await unsupported()
      expect(await readdir(join(L.stateDir, 'trigger'))).toEqual([])
    })

    test('no trigger directory', async () => {
      await rm(join(L.stateDir, 'trigger'), { recursive: true })
      await unsupported()
      expect(await exists(trigger('update'))).toBe(false)
    })

    test('no state directory at all', async () => {
      await rm(L.stateDir, { recursive: true })
      await unsupported()
    })
  })

  describe('the request body is ignored', () => {
    for (const [label, init] of [
      ['a JSON object', { body: '{"force":true}', headers: { 'content-type': 'application/json' } }],
      ['malformed JSON', { body: '{nope', headers: { 'content-type': 'application/json' } }],
      ['plain text', { body: 'hello', headers: { 'content-type': 'text/plain' } }],
      ['a large body', { body: 'x'.repeat(2_000_000), headers: { 'content-type': 'text/plain' } }],
    ] as const) {
      test(label, async () => {
        const res = await post('/run', init)
        expect(res.status).toBe(202)
        // Whatever was sent, the trigger is still just an empty file.
        expect((await stat(trigger('update'))).size).toBe(0)
      })
    }
  })
})

// --- POST /system/update/check -----------------------------------------------------

describe('POST /system/update/check', () => {
  test('creates trigger/check and answers 202', async () => {
    const res = await post('/check')
    expect(res.status).toBe(202)
    expect(await res.json()).toMatchObject({ checkRequested: true, runRequested: false })
    expect((await stat(trigger('check'))).size).toBe(0)
  })

  test('an existing trigger is not an error: 202 with checkRequested, file untouched', async () => {
    expect((await post('/check')).status).toBe(202)
    const before = await stat(trigger('check'))
    const res = await post('/check')
    expect(res.status).toBe(202)
    expect((await res.json()).checkRequested).toBe(true)
    expect((await stat(trigger('check'))).ino).toBe(before.ino)
  })

  test('twenty at once: all 202, one file', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => post('/check')))
    expect(results.map((r) => r.status)).toEqual(Array(20).fill(202))
    expect(await readdir(join(L.stateDir, 'trigger'))).toEqual(['check'])
  })

  describe('debounce', () => {
    test('a check from 5 seconds ago answers 202 without creating a trigger', async () => {
      await writeState(L, 'check.json', checkJson({ checkedAt: isoAgo(5_000) }))
      const res = await post('/check')
      expect(res.status).toBe(202)
      const body = await res.json()
      expect(body.checkRequested).toBe(false)
      expect(body.check.state).toBe('available')
      expect(await exists(trigger('check'))).toBe(false)
    })

    test('a check from 31 seconds ago is old enough to ask again', async () => {
      await writeState(L, 'check.json', checkJson({ checkedAt: isoAgo(31_000) }))
      expect((await post('/check')).status).toBe(202)
      expect(await exists(trigger('check'))).toBe(true)
    })

    test('a recent check that is still in progress does not debounce', async () => {
      await writeState(L, 'check.json', checkJson({ checkedAt: isoAgo(2_000), inProgress: true }))
      expect((await post('/check')).status).toBe(202)
      expect(await exists(trigger('check'))).toBe(true)
    })

    test('a check dated in the future (the clock stepped back) does not block checks', async () => {
      await writeState(L, 'check.json', checkJson({ checkedAt: isoAgo(-3_600_000) }))
      expect((await post('/check')).status).toBe(202)
      expect(await exists(trigger('check'))).toBe(true)
    })

    test('no check.json, or an unreadable one, means ask', async () => {
      expect((await post('/check')).status).toBe(202)
      expect(await exists(trigger('check'))).toBe(true)
      await rm(trigger('check'))
      await writeState(L, 'check.json', '{broken')
      expect((await post('/check')).status).toBe(202)
      expect(await exists(trigger('check'))).toBe(true)
    })
  })

  test('503 update_unsupported when this install cannot update, and nothing is created', async () => {
    await rm(L.confFile)
    const res = await post('/check')
    expect(res.status).toBe(503)
    expect((await res.json()).code).toBe('update_unsupported')
    expect(await readdir(join(L.stateDir, 'trigger'))).toEqual([])
  })

  test('a body is ignored here too', async () => {
    const res = await post('/check', { body: '{nope', headers: { 'content-type': 'application/json' } })
    expect(res.status).toBe(202)
  })
})

// --- the POST responses do not depend on Redis --------------------------------------

describe('a drain that cannot be read does not undo an accepted request', () => {
  test('/run still answers 202 and the trigger exists', async () => {
    drainFails = true
    const res = await post('/run')
    expect(res.status).toBe(202)
    expect((await res.json()).runRequested).toBe(true)
    expect(await exists(trigger('update'))).toBe(true)
  })

  test('/check likewise', async () => {
    drainFails = true
    expect((await post('/check')).status).toBe(202)
    expect(await exists(trigger('check'))).toBe(true)
  })
})

// --- GET /system/update/log ---------------------------------------------------------

describe('GET /system/update/log', () => {
  const logFile = (id = RUN_ID) => join(L.logDir, `${id}.log`)
  const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`)

  test('defaults to the latest run, and returns its lines', async () => {
    await writeState(L, 'status.json', statusJson())
    await writeFile(logFile(), `${numbered(5).join('\n')}\n`)
    const res = await get('/log')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ runId: RUN_ID, lines: numbered(5), truncated: false })
  })

  test('an explicit runId reads that run, not the latest', async () => {
    await writeState(L, 'status.json', statusJson())
    await writeFile(logFile(OTHER_RUN_ID), 'older run\n')
    const res = await get(`/log?runId=${OTHER_RUN_ID}`)
    expect(await res.json()).toEqual({ runId: OTHER_RUN_ID, lines: ['older run'], truncated: false })
  })

  test('lines defaults to 200 and says there is more', async () => {
    await writeFile(logFile(), `${numbered(500).join('\n')}\n`)
    const body = await (await get(`/log?runId=${RUN_ID}`)).json()
    expect(body.lines).toHaveLength(200)
    expect(body.lines[0]).toBe('line 301')
    expect(body.lines.at(-1)).toBe('line 500')
    expect(body.truncated).toBe(true)
  })

  test('lines is honoured, and capped at 1000', async () => {
    await writeFile(logFile(), `${numbered(3000).join('\n')}\n`)
    const few = await (await get(`/log?runId=${RUN_ID}&lines=7`)).json()
    expect(few.lines).toEqual(numbered(3000).slice(-7))
    const capped = await (await get(`/log?runId=${RUN_ID}&lines=5000`)).json()
    expect(capped.lines).toHaveLength(1000)
    expect(capped.lines.at(-1)).toBe('line 3000')
    expect(capped.truncated).toBe(true)
  })

  test('lines=0, negative, fractional and non-numeric are 400', async () => {
    await writeFile(logFile(), 'x\n')
    for (const lines of ['0', '-5', '1.5', 'abc']) {
      const res = await get(`/log?runId=${RUN_ID}&lines=${lines}`)
      expect(res.status).toBe(400)
    }
  })

  test('a runId that is not a run id is a 400, whatever it tries to reach', async () => {
    // A log outside the log dir that a traversal would reach if it worked.
    await writeFile(join(TEST_UPDATE_ROOT, 'secret.log'), 'do not serve this\n')
    for (const bad of [
      '../secret',
      '..%2Fsecret',
      '%2e%2e%2fsecret',
      `${RUN_ID}/../../secret`,
      '../../../../etc/passwd',
      `${RUN_ID}.log`,
      'latest',
      '',
      RUN_ID.toUpperCase(),
      `${RUN_ID}%0A`,
    ]) {
      const res = await get(`/log?runId=${bad}`)
      expect([bad, res.status]).toEqual([bad, 400])
      expect(await res.text()).not.toContain('do not serve')
    }
  })

  test('404 when the run has no log, when nothing has run, and when the path is a directory', async () => {
    expect((await get(`/log?runId=${RUN_ID}`)).status).toBe(404)
    expect((await get('/log')).status).toBe(404)
    await writeState(L, 'status.json', statusJson())
    expect((await get('/log')).status).toBe(404)
    await mkdir(logFile())
    expect((await get('/log')).status).toBe(404)
  })

  test('the 404 is the shared error envelope', async () => {
    const res = await get(`/log?runId=${RUN_ID}`)
    expect(await res.json()).toEqual({ error: 'Update log not found' })
  })

  test('credentials are redacted before the lines are returned', async () => {
    await writeFile(
      logFile(),
      [
        'cloning https://deploy:hunter2@github.com/o/r.git',
        'token is ghp_0123456789abcdefABCDEF0123456789abcd',
        'also github_pat_11ABCDEFG0abcdefghij_KLMNOPQRSTuvwxyz0123456789',
        'ANTHROPIC key sk-ant-api03-AbCdEf_0123456789-xyz',
        'Authorization: Basic eC1hY2Nlc3MtdG9rZW46Z2hw',
        'a perfectly ordinary line',
        '',
      ].join('\n'),
    )
    const text = await (await get(`/log?runId=${RUN_ID}`)).text()
    for (const secret of [
      'hunter2',
      '0123456789abcdefABCDEF',
      'KLMNOPQRST',
      'AbCdEf_0123456789',
      'eC1hY2Nlc3Mt',
    ]) {
      expect(text).not.toContain(secret)
    }
    expect(JSON.parse(text).lines).toContain('a perfectly ordinary line')
  })

  test('a very large log is tailed, not loaded', async () => {
    // ~40 MB; the correct answer is just its last lines, quickly.
    const chunk = `${Array.from({ length: 1_000_000 }, (_, i) => `row ${i}`).join('\n')}\n`
    const writer = Bun.file(logFile()).writer()
    for (let i = 0; i < 4; i++) writer.write(chunk)
    writer.write('the end\n')
    await writer.end()
    const started = performance.now()
    const body = await (await get(`/log?runId=${RUN_ID}&lines=3`)).json()
    expect(performance.now() - started).toBeLessThan(1_500)
    expect(body.lines).toEqual(['row 999998', 'row 999999', 'the end'])
    expect(body.truncated).toBe(true)
  })
})

// --- what the API writes ------------------------------------------------------------

test('across every call above, nothing outside trigger/ is written, and nothing is spawned', async () => {
  // Finished, so /run below really does create its trigger.
  await writeState(L, 'status.json', statusJson({ state: 'succeeded' }))
  await writeState(L, 'check.json', checkJson({ checkedAt: isoAgo(60_000) }))
  await writeState(L, 'installed.json', installedJson())
  await writeFile(join(L.logDir, `${RUN_ID}.log`), 'a line\n')

  const snapshot = async () => {
    const out: Record<string, string> = {}
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (path === join(L.stateDir, 'trigger')) continue
        if (entry.isDirectory()) await walk(path)
        else {
          const info = await stat(path)
          out[path] = `${info.ino}:${info.size}:${info.mtimeMs}`
        }
      }
    }
    await walk(TEST_UPDATE_ROOT)
    return out
  }
  const before = await snapshot()

  const spawned: unknown[] = []
  const realSpawn = Bun.spawn
  const realSpawnSync = Bun.spawnSync
  // @ts-expect-error — a tripwire, not an implementation
  Bun.spawn = (...args: unknown[]) => {
    spawned.push(args)
    throw new Error('the update API must not spawn a process')
  }
  // @ts-expect-error — a tripwire, not an implementation
  Bun.spawnSync = (...args: unknown[]) => {
    spawned.push(args)
    throw new Error('the update API must not spawn a process')
  }
  try {
    await get('')
    await post('/check')
    await post('/check')
    await post('/run')
    await post('/run')
    await get(`/log?runId=${RUN_ID}`)
    await get('/log?runId=nope')
  } finally {
    Bun.spawn = realSpawn
    Bun.spawnSync = realSpawnSync
  }

  expect(spawned).toEqual([])
  expect(await snapshot()).toEqual(before)
  expect((await readdir(join(L.stateDir, 'trigger'))).sort()).toEqual(['check', 'update'])
})
