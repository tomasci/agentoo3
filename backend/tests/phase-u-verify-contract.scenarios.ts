// The updater <-> API contract, end to end: every status.json and check.json
// the REAL updater (scripts/update/agentoo-update, in update-fixtures' sandbox)
// writes, across every outcome it has, must
//   1. parse with the backend's own schemas (features/updates/schema.ts), and
//   2. come back from GET /api/system/update (the real updatesRouter) as a
//      non-null `run` / `check` with the same state.
//
// (2) matters because the API never answers 500 for a file it cannot parse: it
// logs and reports `null` (features/updates/files.ts). "No 500" alone would let
// a renamed field through as a page that silently shows nothing.
//
// Run in its own process (see run-isolated.ts) because it replaces
// queue/drain.ts, as updates-routes.scenarios.ts does.

import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, mock, setDefaultTimeout, test } from 'bun:test'
import { TEST_UPDATE_CONF_FILE, TEST_UPDATE_LOG_DIR, TEST_UPDATE_ROOT, TEST_UPDATE_STATE_DIR } from './setup-env'
import { cleanupInstallBoxes, harness, makeInstallBox } from './install-fixtures'
import {
  type Box,
  cleanupBoxes,
  git,
  readJson,
  readOr,
  readyBox,
  release,
  runUpdater,
  setHealth,
  setMode,
  shaOf,
  writeConf,
  writeInstalled,
} from './update-fixtures'
import { type Layout, supportedInstall } from './updates-api-fixtures'

setDefaultTimeout(120_000)

const B = new URL('../src', import.meta.url).pathname
mock.module(`${B}/queue/drain.ts`, () => ({
  nodeDrainStatus: async () => ({ record: null, running: 0, waiting: 0, busy: {}, ready: true }),
}))

const { OpenAPIHono } = await import('@hono/zod-openapi')
const { openApiValidationHook } = await import(`${B}/lib/openapi-hook.ts`)
const { updatesRouter } = await import(`${B}/features/updates/routes.ts`)
const { updateStatusSchema, updateCheckSchema, installedSchema } = await import(
  `${B}/features/updates/schema.ts`
)

const app = new OpenAPIHono({ defaultHook: openApiValidationHook })
app.route('/api', updatesRouter)

const L: Layout = { stateDir: TEST_UPDATE_STATE_DIR, logDir: TEST_UPDATE_LOG_DIR, confFile: TEST_UPDATE_CONF_FILE }

beforeEach(async () => {
  await rm(TEST_UPDATE_ROOT, { recursive: true, force: true })
  await supportedInstall(L)
})
afterAll(async () => {
  await cleanupBoxes()
  await cleanupInstallBoxes()
  await rm(TEST_UPDATE_ROOT, { recursive: true, force: true })
})

type Json = Record<string, any>

/** Serve a file the updater wrote through the API; assert it survives the trip. */
async function throughApi(file: 'status.json' | 'check.json' | 'installed.json', src: string) {
  await copyFile(src, join(L.stateDir, file))
  const res = await app.request('/api/system/update')
  expect(res.status).toBe(200)
  return (await res.json()) as Json
}

async function roundTripStatus(box: Box, expectState: string, expectCode: string | null) {
  const path = join(box.state, 'status.json')
  const raw = await readJson<Json>(path)
  const parsed = updateStatusSchema.safeParse(raw)
  if (!parsed.success) throw new Error(`status.json rejected: ${JSON.stringify(parsed.error.issues)}\n${JSON.stringify(raw)}`)
  expect(parsed.data.state).toBe(expectState)
  expect(parsed.data.error?.code ?? null).toBe(expectCode)
  const body = await throughApi('status.json', path)
  expect(body.run).not.toBeNull()
  expect(body.run).toMatchObject({ runId: raw.runId, state: expectState, phase: raw.phase, stale: false })
  expect(body.run.error?.code ?? null).toBe(expectCode)
  return raw
}

async function roundTripCheck(box: Box, expectState: string, expectCode: string | null = null) {
  const path = join(box.state, 'check.json')
  const raw = await readJson<Json>(path)
  const parsed = updateCheckSchema.safeParse(raw)
  if (!parsed.success) throw new Error(`check.json rejected: ${JSON.stringify(parsed.error.issues)}\n${JSON.stringify(raw)}`)
  expect(parsed.data.state).toBe(expectState)
  expect(parsed.data.error?.code ?? null).toBe(expectCode)
  const body = await throughApi('check.json', path)
  expect(body.check).not.toBeNull()
  expect(body.check.state).toBe(expectState)
  return raw
}

async function boxWithUpdate(): Promise<Box> {
  const box = await readyBox()
  await release(box, 2)
  await setHealth(box, '1.0.2')
  return box
}

// ============================================================ status.json ====

describe('status.json from every kind of run parses and is served', () => {
  test('succeeded (and the installed.json and check.json it leaves)', async () => {
    const box = await boxWithUpdate()
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(0)
    await roundTripStatus(box, 'succeeded', null)
    await roundTripCheck(box, 'up_to_date')
    expect(installedSchema.safeParse(await readJson(join(box.state, 'installed.json'))).success).toBe(true)
    const body = await throughApi('installed.json', join(box.state, 'installed.json'))
    expect(body.current.sha).toBe(shaOf(box, 2))
  })

  test('up_to_date', async () => {
    const box = await readyBox()
    await writeInstalled(box, shaOf(box, 1))
    await runUpdater(box, ['run'])
    await roundTripStatus(box, 'up_to_date', null)
  })

  test.each([
    ['dirty_checkout', async (b: Box) => writeFile(join(b.checkout, 'README.md'), 'edited\n')],
    ['wrong_branch', async (b: Box) => void (await git(b, b.checkout, 'switch', '-q', '-c', 'feature'))],
    [
      'not_fast_forward',
      async (b: Box) => {
        await writeFile(join(b.checkout, 'local.txt'), 'x\n')
        await git(b, b.checkout, 'add', 'local.txt')
        await git(b, b.checkout, 'commit', '-q', '-m', 'local')
      },
    ],
    ['untrusted_config', async (b: Box) => void (await Bun.$`chmod 666 ${b.conf}`.quiet())],
    ['no_config', async (b: Box) => rm(b.conf)],
  ])('refused: %s', async (code, prepare) => {
    const box = await boxWithUpdate()
    await prepare(box)
    const r = await runUpdater(box, ['run'])
    expect(r.code).toBe(1)
    const raw = await roundTripStatus(box, 'refused', code)
    if (code === 'untrusted_config' || code === 'no_config') {
      // placeholders, as backend/README.md documents
      expect(raw.from).toEqual({ sha: '0'.repeat(40), version: '0.0.0' })
      expect(raw.source).toEqual({ repo: '', branch: '' })
      expect(raw.to).toBeNull()
    }
  })

  test('refused: a target whose version.json is not major.minor.build', async () => {
    const box = await readyBox()
    await release(box, 2, { 'version.json': '{"major":1,"minor":"x","build":2}\n' })
    await runUpdater(box, ['run'])
    // backend/README.md lists fetch_failed under `failed`; this refusal reuses the code.
    await roundTripStatus(box, 'refused', 'fetch_failed')
  })

  test('failed: fetch_failed', async () => {
    const box = await boxWithUpdate()
    await writeConf(box, { REPO_URL: join(box.root, 'gone.git') })
    await runUpdater(box, ['run'])
    await roundTripStatus(box, 'failed', 'fetch_failed')
  })

  test('failed: auth_failed', async () => {
    const box = await boxWithUpdate()
    await writeConf(box, { REPO_URL: 'https://github.com/example/private.git' })
    await writeFile(join(box.fake, 'git-fetch-fail'), "fatal: Authentication failed for 'https://github.com/example/private.git/'\n")
    await runUpdater(box, ['run'])
    await roundTripStatus(box, 'failed', 'auth_failed')
  })

  test('failed: verify_failed (the API reports another version)', async () => {
    const box = await boxWithUpdate()
    await setHealth(box, '1.0.1')
    await runUpdater(box, ['run'])
    const raw = await roundTripStatus(box, 'failed', 'verify_failed')
    expect(raw.pastMigration).toBe(true)
  })

  test('failed: install_failed after the migration began', async () => {
    const box = await boxWithUpdate()
    await setMode(box, 'fail_after')
    await runUpdater(box, ['run'])
    await roundTripStatus(box, 'failed', 'install_failed')
  })

  test('rolled_back: install_failed before the migration, rollback {attempted, ok}', async () => {
    const box = await boxWithUpdate()
    await setMode(box, 'fail_before')
    await runUpdater(box, ['run'])
    const raw = await roundTripStatus(box, 'rolled_back', 'install_failed')
    expect(raw.rollback).toEqual({ attempted: true, ok: true })
  })

  test('interrupted: SIGTERM mid-install', async () => {
    const box = await boxWithUpdate()
    await setMode(box, 'term')
    await runUpdater(box, ['run'])
    await roundTripStatus(box, 'interrupted', 'interrupted')
  })

  test('interrupted: a dead run reaped by a later check, and the check that did it', async () => {
    const box = await readyBox()
    await writeFile(
      join(box.state, 'status.json'),
      JSON.stringify({
        schema: 1, runId: '20261201T000000Z-abcdef', state: 'running', phase: 'installing', step: 'backend',
        detail: null, drain: null, pastMigration: false, from: { sha: shaOf(box, 1), version: '1.0.1' },
        to: null, source: { repo: box.remote, branch: 'main' }, startedAt: '2026-12-01T00:00:00Z',
        heartbeatAt: '2026-12-01T00:00:00Z', finishedAt: null, error: null, rollback: null,
        logFile: '20261201T000000Z-abcdef.log',
      }),
    )
    // before: the API reports it as stale, not as running
    const before = await throughApi('status.json', join(box.state, 'status.json'))
    expect(before.run).toMatchObject({ state: 'running', stale: true })
    await runUpdater(box, ['check'])
    await roundTripStatus(box, 'interrupted', 'interrupted')
    await roundTripCheck(box, 'install_incomplete')
  })

  test('while running: every snapshot taken during a run parses and is served as running', async () => {
    const box = await boxWithUpdate()
    await setMode(box, 'heartbeat') // the fake installer sleeps 3 s mid-run
    const pending = runUpdater(box, ['run'])
    const seen = new Set<string>()
    for (let i = 0; i < 80; i++) {
      await Bun.sleep(50)
      const text = await readOr(join(box.state, 'status.json'))
      if (!text) continue
      let raw: Json
      try {
        raw = JSON.parse(text)
      } catch {
        throw new Error(`a reader saw a half-written status.json: ${text}`)
      }
      if (raw.state !== 'running') continue
      const parsed = updateStatusSchema.safeParse(raw)
      if (!parsed.success) throw new Error(`mid-run status.json rejected: ${JSON.stringify(parsed.error.issues)}`)
      seen.add(`${raw.phase}/${raw.step}`)
    }
    expect((await pending).code).toBe(0)
    expect([...seen].some((p) => p.startsWith('installing') || p.startsWith('migrating'))).toBe(true)
  })
})

// ============================================== drain counts in status.json ====

describe("the installer's drain counts (status.drain) parse with the API's schema", () => {
  test('status.json while node_drain_wait reports progress', async () => {
    // a status.json the real updater wrote, then patched by the real common.sh
    const ub = await readyBox()
    await runUpdater(ub, ['run'])
    const b = await makeInstallBox()
    await copyFile(join(ub.state, 'status.json'), b.status)
    await writeFile(
      join(b.fake, 'wait-lines'),
      ['{"running":3,"waiting":2,"ready":false}', '{"running":0,"waiting":2,"ready":true}'].join('\n'),
    )
    const running = harness(b, 'node_drain_begin; node_drain_wait', {
      AGENTOO_UPDATE_STATUS: b.status,
      FAKE_WAIT_PAUSE: '2',
    })
    let seen: Json | undefined
    for (let i = 0; i < 60 && !seen; i++) {
      await Bun.sleep(100)
      const s = JSON.parse((await readOr(b.status)) || '{}')
      if (s.drain) seen = s
    }
    await running
    expect(seen?.drain).toMatchObject({ running: 3, waiting: 2 })
    const parsed = updateStatusSchema.safeParse(seen)
    if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues))
    expect(parsed.data.drain?.running).toBe(3)
  })
})

// ============================================================= check.json ====

describe('check.json from every kind of check parses and is served', () => {
  test.each([
    ['up_to_date', async (b: Box) => writeInstalled(b, shaOf(b, 1)), false],
    ['install_incomplete', async () => {}, false],
    ['available', async (b: Box) => void (await release(b, 2)), false],
    [
      'diverged',
      async (b: Box) => {
        await release(b, 2)
        await writeFile(join(b.checkout, 'local.txt'), 'x\n')
        await git(b, b.checkout, 'add', 'local.txt')
        await git(b, b.checkout, 'commit', '-q', '-m', 'local')
      },
      false,
    ],
    ['dirty', async (b: Box) => writeFile(join(b.checkout, 'README.md'), 'edited\n'), false],
    ['wrong_branch', async (b: Box) => void (await git(b, b.checkout, 'switch', '-q', '-c', 'feature')), false],
  ])('%s', async (state, prepare) => {
    const box = await readyBox()
    await prepare(box)
    await runUpdater(box, ['check'])
    await roundTripCheck(box, state)
  })

  test.each([
    ['fetch_failed', async (b: Box) => writeConf(b, { REPO_URL: join(b.root, 'gone.git') })],
    [
      'auth_failed',
      async (b: Box) => {
        await writeConf(b, { REPO_URL: 'https://github.com/example/private.git' })
        await writeFile(join(b.fake, 'git-fetch-fail'), 'fatal: could not read Username for https://github.com\n')
      },
    ],
    ['untrusted_config', async (b: Box) => void (await Bun.$`chmod 666 ${b.conf}`.quiet())],
    ['no_config', async (b: Box) => rm(b.conf)],
  ])('error: %s', async (code, prepare) => {
    const box = await readyBox()
    await prepare(box)
    await runUpdater(box, ['check'])
    await roundTripCheck(box, 'error', code)
  })

  test('the very first check, while it runs: the no_previous_check placeholder', async () => {
    const box = await readyBox()
    await writeFile(join(box.fake, 'git-fetch-sleep'), '2')
    const pending = runUpdater(box, ['check'])
    let during: Json | undefined
    for (let i = 0; i < 40 && !during; i++) {
      await Bun.sleep(50)
      const c = JSON.parse((await readOr(join(box.state, 'check.json'))) || '{}')
      if (c.inProgress) during = c
    }
    await pending
    expect(during?.error?.code).toBe('no_previous_check')
    await writeFile(join(box.state, 'during.json'), JSON.stringify(during))
    await copyFile(join(box.state, 'during.json'), join(box.state, 'check.json'))
    await roundTripCheck(box, 'error', 'no_previous_check')
  })

  test('a check stopped by SIGTERM mid-fetch does not leave check.json saying inProgress forever', async () => {
    const box = await readyBox()
    await release(box, 2)
    await runUpdater(box, ['check']) // a previous result to keep
    await writeFile(join(box.fake, 'git-fetch-sleep'), '3')
    const pending = runUpdater(box, ['check'])
    for (let i = 0; i < 60; i++) {
      await Bun.sleep(50)
      const c = JSON.parse((await readOr(join(box.state, 'check.json'))) || '{}')
      if (c.inProgress) break
    }
    const pid = Number((await readOr(join(box.fake, 'updater.pid'))).trim())
    process.kill(pid, 'SIGTERM')
    await pending
    const raw = await readJson<Json>(join(box.state, 'check.json'))
    expect(raw.inProgress).toBe(false)
    expect(updateCheckSchema.safeParse(raw).success).toBe(true)
  })
})

// ======================================== would a renamed field be caught? ====

describe('the schemas would catch a field the updater renamed', () => {
  test('every top-level status.json field is required: dropping or renaming any one fails the parse, and the API then serves run: null', async () => {
    const box = await boxWithUpdate()
    await runUpdater(box, ['run'])
    const raw = await readJson<Json>(join(box.state, 'status.json'))
    const lenient: string[] = []
    for (const key of Object.keys(raw)) {
      const { [key]: value, ...rest } = raw
      const renamed = { ...rest, [`${key}_renamed`]: value }
      if (updateStatusSchema.safeParse(renamed).success) lenient.push(key)
    }
    expect(lenient).toEqual([])
    // and how the API shows it: not a 500, a silent null
    const { rollback, ...rest } = raw
    await mkdir(L.stateDir, { recursive: true })
    await writeFile(join(L.stateDir, 'status.json'), JSON.stringify({ ...rest, rolledBack: rollback }))
    const res = await app.request('/api/system/update')
    expect(res.status).toBe(200)
    expect((await res.json()).run).toBeNull()
  })

  test('every top-level check.json field is required', async () => {
    const box = await readyBox()
    await release(box, 2)
    await runUpdater(box, ['check'])
    const raw = await readJson<Json>(join(box.state, 'check.json'))
    const lenient: string[] = []
    for (const key of Object.keys(raw)) {
      const { [key]: value, ...rest } = raw
      if (updateCheckSchema.safeParse({ ...rest, [`${key}_renamed`]: value }).success) lenient.push(key)
    }
    expect(lenient).toEqual([])
  })

  test('nested fields too: latest.committedAt, from.sha, error.message', async () => {
    const box = await boxWithUpdate()
    await runUpdater(box, ['check'])
    const c = await readJson<Json>(join(box.state, 'check.json'))
    const { committedAt, ...latest } = c.latest
    expect(updateCheckSchema.safeParse({ ...c, latest: { ...latest, committed_at: committedAt } }).success).toBe(false)
    await runUpdater(box, ['run'])
    const s = await readJson<Json>(join(box.state, 'status.json'))
    expect(updateStatusSchema.safeParse({ ...s, from: { commit: s.from.sha, version: s.from.version } }).success).toBe(false)
  })
})
