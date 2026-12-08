// features/updates/service.ts's two pure pieces, without a database:
//
// - fetchLatestVersion, with a stub fetch handed in: every way the published
//   version.json can fail to be a version (network error, timeout, non-2xx,
//   non-JSON, wrong shape) becomes { ok: false } with a short error that
//   quotes neither the URL nor the response body, and never a throw.
// - nextUpdateCheckState: the notify-once rules, and that a failed check
//   keeps what the last good one learned.
//
// Test versions are built from the running VERSION, never hard-coded: it is
// bumped on every commit, so a literal would go stale (and flip from newer to
// older) within a day.
//
// service.ts imports @/env, @/db/client and the logger, but neither function
// here queries (db/client.ts builds its pool on first query), so this runs in
// the shared process. setup-env first, for the reason its header gives.

import { describe, expect, test } from 'bun:test'
import './setup-env'
import {
  remoteVersionSchema,
  type StoredUpdateCheck,
  storedUpdateCheckSchema,
  UPDATE_CHECK_KEY,
  UPDATE_ERROR_MAX_LENGTH,
} from '../src/features/updates/schema'
import {
  type FetchLike,
  type FetchOutcome,
  fetchLatestVersion,
  nextUpdateCheckState,
  SKIP_IF_CHECKED_WITHIN_MS,
  UPDATE_CHECK_TIMEOUT_MS,
} from '../src/features/updates/service'
import { parseVersion, VERSION } from '../src/lib/version'

const BACKEND_DIR = new URL('..', import.meta.url).pathname

// --- versions relative to the running one ------------------------------------

const parsedCurrent = parseVersion(VERSION)
if (!parsedCurrent) throw new Error(`the running VERSION ${VERSION} does not parse`)
const [MAJOR, MINOR, BUILD] = parsedCurrent
/** VERSION with its build moved by `delta`. */
const build = (delta: number) => `${MAJOR}.${MINOR}.${BUILD + delta}`
const NEWER = build(1)
const NEWER_2 = build(2)
const NEWER_MINOR = `${MAJOR}.${MINOR + 1}.0`
const OLDER = BUILD > 0 ? build(-1) : MINOR > 0 ? `${MAJOR}.${MINOR - 1}.999` : '0.0.0'

const asBody = (v: string) => {
  const [major, minor, b] = v.split('.').map(Number)
  return JSON.stringify({ major, minor, build: b })
}

// --- fetchLatestVersion ------------------------------------------------------

// A URL carrying things that must never reach an error string: a host, a
// userinfo credential and a query-string token, as a private raw URL would.
const URL_SECRET = 'url-token-s3cr3t'
const CHECK_URL = `https://user:pw@versions.example.test/agentoo/version.json?token=${URL_SECRET}`
const BODY_SECRET = 'body-s3cr3t-marker'

/** A stub fetch that records what it was called with. */
function stub(respond: (input: string, init?: RequestInit) => Promise<Response>) {
  const calls: { input: string; init?: RequestInit }[] = []
  const fetch: FetchLike = (input, init) => {
    calls.push({ input, init })
    return respond(input, init)
  }
  return { fetch, calls }
}

const respondWith = (
  body: ConstructorParameters<typeof Response>[0],
  init: ResponseInit = { status: 200 },
) => stub(async () => new Response(body, init))

/** The leak check every failure must pass. */
function expectSafeError(outcome: FetchOutcome) {
  if (outcome.ok) throw new Error(`expected a failure, got ${JSON.stringify(outcome)}`)
  expect(outcome.error.length).toBeGreaterThan(0)
  expect(outcome.error.length).toBeLessThanOrEqual(UPDATE_ERROR_MAX_LENGTH)
  for (const leak of [CHECK_URL, URL_SECRET, 'versions.example.test', 'user:pw', BODY_SECRET]) {
    expect(outcome.error).not.toContain(leak)
  }
  return outcome.error
}

describe('fetchLatestVersion', () => {
  test('the default timeout is 10 seconds', () => {
    expect(UPDATE_CHECK_TIMEOUT_MS).toBe(10_000)
  })

  test('a {major, minor, build} body is ok, joined as major.minor.build', async () => {
    const { fetch, calls } = respondWith('{"major":1,"minor":5,"build":187}')
    expect(await fetchLatestVersion({ url: CHECK_URL, fetch })).toEqual({
      ok: true,
      version: '1.5.187',
    })
    // The URL is fetched as given, once, with a signal so the real fetch can abort.
    expect(calls).toHaveLength(1)
    expect(calls[0]?.input).toBe(CHECK_URL)
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal)
  })

  test('extra fields alongside the three are ignored', async () => {
    const { fetch } = respondWith(JSON.stringify({ major: 2, minor: 0, build: 0, note: 'x' }))
    expect(await fetchLatestVersion({ url: CHECK_URL, fetch })).toEqual({
      ok: true,
      version: '2.0.0',
    })
  })

  test('zeros are a valid version', async () => {
    const { fetch } = respondWith('{"major":0,"minor":0,"build":0}')
    expect(await fetchLatestVersion({ url: CHECK_URL, fetch })).toEqual({
      ok: true,
      version: '0.0.0',
    })
  })

  test('a network error is a failure naming neither the URL nor the cause text', async () => {
    const { fetch } = stub(async (input) => {
      throw new TypeError(`fetch failed: connect ECONNREFUSED ${input} ${BODY_SECRET}`)
    })
    const outcome = await fetchLatestVersion({ url: CHECK_URL, fetch })
    expect(outcome.ok).toBe(false)
    expect(expectSafeError(outcome)).toBe('Network error')
  })

  test('a non-Error rejection is still a failure, not a throw', async () => {
    const { fetch } = stub(() => Promise.reject(`${CHECK_URL} ${BODY_SECRET}`))
    expectSafeError(await fetchLatestVersion({ url: CHECK_URL, fetch }))
  })

  test('a fetch that never settles times out (the race does not trust fetch to honour the signal)', async () => {
    const { fetch } = stub(() => new Promise<Response>(() => {}))
    const started = performance.now()
    const outcome = await fetchLatestVersion({ url: CHECK_URL, fetch, timeoutMs: 50 })
    const elapsed = performance.now() - started
    expect(expectSafeError(outcome)).toMatch(/^Timed out/)
    // Bounded by the timeout, not by the stub (which never returns).
    expect(elapsed).toBeLessThan(5_000)
  })

  test('a fetch that does honour the signal (rejects with an AbortError) is a timeout too', async () => {
    const { fetch } = stub(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        }),
    )
    const outcome = await fetchLatestVersion({ url: CHECK_URL, fetch, timeoutMs: 30 })
    expect(expectSafeError(outcome)).toMatch(/^Timed out/)
  })

  test('headers that arrive but a body that never finishes also time out', async () => {
    const { fetch } = stub(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"major":'))
              // never closed
            },
          }),
          { status: 200 },
        ),
    )
    const outcome = await fetchLatestVersion({ url: CHECK_URL, fetch, timeoutMs: 50 })
    expect(expectSafeError(outcome)).toMatch(/^Timed out/)
  })

  test('a body that errors mid-stream is a failure, not a throw', async () => {
    const { fetch } = stub(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"major":'))
              controller.error(new Error(`socket closed ${CHECK_URL} ${BODY_SECRET}`))
            },
          }),
          { status: 200 },
        ),
    )
    const outcome = await fetchLatestVersion({ url: CHECK_URL, fetch, timeoutMs: 2_000 })
    expect(expectSafeError(outcome)).toBe('Network error')
  })

  // A valid version in the body must not rescue a non-2xx response.
  test.each([500, 502, 404, 403, 301])(
    'HTTP %p is a failure naming only the status',
    async (status) => {
      const { fetch } = respondWith(`{"major":99,"minor":0,"build":0} ${BODY_SECRET}`, { status })
      const outcome = await fetchLatestVersion({ url: CHECK_URL, fetch })
      expect(expectSafeError(outcome)).toBe(`HTTP ${status}`)
    },
  )

  test('a 2xx with no body (204) is a failure, not a version', async () => {
    const { fetch } = respondWith(null, { status: 204 })
    expect(expectSafeError(await fetchLatestVersion({ url: CHECK_URL, fetch }))).toBe(
      'Response is not JSON',
    )
  })

  test.each([
    ['html', `<html><body>${BODY_SECRET}</body></html>`],
    ['empty', ''],
    ['truncated JSON', '{"major":1,"minor":'],
    ['a long garbage body', `${BODY_SECRET} `.repeat(500)],
  ])('a non-JSON body (%s) is a failure that quotes none of it', async (_name, body) => {
    const { fetch } = respondWith(body)
    const outcome = await fetchLatestVersion({ url: CHECK_URL, fetch })
    expect(expectSafeError(outcome)).toBe('Response is not JSON')
  })

  test.each([
    ['string parts', { major: '1', minor: '2', build: '3' }],
    ['a negative part', { major: 1, minor: 2, build: -3 }],
    ['a float part', { major: 1, minor: 2.5, build: 3 }],
    ['a missing build', { major: 1, minor: 2 }],
    ['a null part', { major: 1, minor: null, build: 3 }],
    ['a boolean part', { major: true, minor: 2, build: 3 }],
    ['an integer past 2^53', { major: 2 ** 53, minor: 0, build: 0 }],
    ['an empty object', {}],
    ['null', null],
    ['an array', [1, 2, 3]],
    ['a version string', '1.2.3'],
    ['a number', 123],
    ['the secret, as a string', BODY_SECRET],
    ['a nested shape', { version: { major: 1, minor: 2, build: 3 } }],
  ])(
    'a JSON body that is not a version (%s) is a failure that quotes none of it',
    async (_name, value) => {
      const { fetch } = respondWith(JSON.stringify(value))
      const outcome = await fetchLatestVersion({ url: CHECK_URL, fetch })
      expect(expectSafeError(outcome)).toBe('Response is not a {major, minor, build} version')
    },
  )

  test('the stub never sees anything but a GET of the given URL', async () => {
    const { fetch, calls } = respondWith(asBody(NEWER))
    await fetchLatestVersion({ url: CHECK_URL, fetch })
    const method = calls[0]?.init?.method
    expect(method === undefined || method.toUpperCase() === 'GET').toBe(true)
    expect(calls[0]?.init?.body ?? null).toBeNull()
  })
})

// --- nextUpdateCheckState ----------------------------------------------------

const T0 = new Date('2026-12-01T10:00:00.000Z')
const T1 = new Date('2026-12-01T11:00:00.000Z')
const T2 = new Date('2026-12-01T12:00:00.000Z')
const ok = (version: string): FetchOutcome => ({ ok: true, version })
const fail = (error = 'HTTP 500'): FetchOutcome => ({ ok: false, error })

describe('nextUpdateCheckState', () => {
  test('first ever check, failed: only bookkeeping, nothing announced', () => {
    expect(nextUpdateCheckState(undefined, fail('Network error'), VERSION, T0)).toEqual({
      lastCheckedAt: T0.toISOString(),
      lastCheckOk: false,
      lastError: 'Network error',
      latestVersion: null,
      notifiedVersion: null,
      notifiedAt: null,
    })
  })

  test('first ever check, a newer release: recorded and announced at `now`', () => {
    expect(nextUpdateCheckState(undefined, ok(NEWER), VERSION, T0)).toEqual({
      lastCheckedAt: T0.toISOString(),
      lastCheckOk: true,
      lastError: null,
      latestVersion: NEWER,
      notifiedVersion: NEWER,
      notifiedAt: T0.toISOString(),
    })
  })

  test.each([
    ['the running version', VERSION],
    ['an older version', OLDER],
  ])('a latest equal to %s is recorded but never announced', (_name, latest) => {
    expect(nextUpdateCheckState(undefined, ok(latest), VERSION, T0)).toEqual({
      lastCheckedAt: T0.toISOString(),
      lastCheckOk: true,
      lastError: null,
      latestVersion: latest,
      notifiedVersion: null,
      notifiedAt: null,
    })
  })

  test('the same newer version seen again never moves notifiedAt', () => {
    const first = nextUpdateCheckState(undefined, ok(NEWER), VERSION, T0)
    const second = nextUpdateCheckState(first, ok(NEWER), VERSION, T1)
    const third = nextUpdateCheckState(second, ok(NEWER), VERSION, T2)
    expect(third.notifiedVersion).toBe(NEWER)
    expect(third.notifiedAt).toBe(T0.toISOString())
    expect(third.lastCheckedAt).toBe(T2.toISOString())
  })

  test('a release newer than the one announced is announced again, at the new `now`', () => {
    const first = nextUpdateCheckState(undefined, ok(NEWER), VERSION, T0)
    const second = nextUpdateCheckState(first, ok(NEWER_2), VERSION, T1)
    expect(second.notifiedVersion).toBe(NEWER_2)
    expect(second.notifiedAt).toBe(T1.toISOString())
    expect(second.latestVersion).toBe(NEWER_2)

    const minor = nextUpdateCheckState(second, ok(NEWER_MINOR), VERSION, T2)
    expect(minor.notifiedVersion).toBe(NEWER_MINOR)
    expect(minor.notifiedAt).toBe(T2.toISOString())
  })

  test('a step back (revert) and forward again to the announced version does not re-announce', () => {
    const announced = nextUpdateCheckState(undefined, ok(NEWER_2), VERSION, T0)
    const reverted = nextUpdateCheckState(announced, ok(NEWER), VERSION, T1)
    // latestVersion follows the file; the announcement does not move backwards.
    expect(reverted.latestVersion).toBe(NEWER)
    expect(reverted.notifiedVersion).toBe(NEWER_2)
    expect(reverted.notifiedAt).toBe(T0.toISOString())
    const forward = nextUpdateCheckState(reverted, ok(NEWER_2), VERSION, T2)
    expect(forward.notifiedVersion).toBe(NEWER_2)
    expect(forward.notifiedAt).toBe(T0.toISOString())
  })

  test('a failure keeps latestVersion and the announcement, and records the error', () => {
    const good = nextUpdateCheckState(undefined, ok(NEWER), VERSION, T0)
    const failed = nextUpdateCheckState(good, fail('Timed out after 10s'), VERSION, T1)
    expect(failed).toEqual({
      lastCheckedAt: T1.toISOString(),
      lastCheckOk: false,
      lastError: 'Timed out after 10s',
      latestVersion: NEWER,
      notifiedVersion: NEWER,
      notifiedAt: T0.toISOString(),
    })
  })

  test('a success after a failure clears lastError', () => {
    const failed = nextUpdateCheckState(undefined, fail(), VERSION, T0)
    const good = nextUpdateCheckState(failed, ok(VERSION), VERSION, T1)
    expect(good.lastCheckOk).toBe(true)
    expect(good.lastError).toBeNull()
  })

  test(`an error longer than ${UPDATE_ERROR_MAX_LENGTH} chars is cut to fit`, () => {
    const state = nextUpdateCheckState(undefined, fail('x'.repeat(1_000)), VERSION, T0)
    expect(state.lastError).toHaveLength(UPDATE_ERROR_MAX_LENGTH)
    // ...so what it produces always satisfies its own storage schema.
    expect(storedUpdateCheckSchema.safeParse(state).success).toBe(true)
  })

  test('an unparseable stored notifiedVersion does not block announcing a newer release', () => {
    const prev: StoredUpdateCheck = {
      lastCheckedAt: T0.toISOString(),
      lastCheckOk: true,
      lastError: null,
      latestVersion: 'garbage',
      notifiedVersion: 'garbage',
      notifiedAt: T0.toISOString(),
    }
    const next = nextUpdateCheckState(prev, ok(NEWER), VERSION, T1)
    expect(next.notifiedVersion).toBe(NEWER)
    expect(next.notifiedAt).toBe(T1.toISOString())
  })

  test('an upgraded install (announced version <= running) announces only a release newer than running', () => {
    // notifiedVersion is the version this install has since upgraded to.
    const prev: StoredUpdateCheck = {
      lastCheckedAt: T0.toISOString(),
      lastCheckOk: true,
      lastError: null,
      latestVersion: VERSION,
      notifiedVersion: VERSION,
      notifiedAt: T0.toISOString(),
    }
    const same = nextUpdateCheckState(prev, ok(VERSION), VERSION, T1)
    expect(same.notifiedVersion).toBe(VERSION)
    expect(same.notifiedAt).toBe(T0.toISOString())

    const newer = nextUpdateCheckState(prev, ok(NEWER), VERSION, T1)
    expect(newer.notifiedVersion).toBe(NEWER)
    expect(newer.notifiedAt).toBe(T1.toISOString())
  })

  test('an unparseable running version never announces anything', () => {
    const next = nextUpdateCheckState(undefined, ok('999.0.0'), 'dev', T0)
    expect(next.latestVersion).toBe('999.0.0')
    expect(next.notifiedVersion).toBeNull()
    expect(next.notifiedAt).toBeNull()
  })

  test('pure: the previous state object is not mutated', () => {
    const prev = Object.freeze(nextUpdateCheckState(undefined, ok(NEWER), VERSION, T0))
    const snapshot = { ...prev }
    nextUpdateCheckState(prev, ok(NEWER_2), VERSION, T1)
    nextUpdateCheckState(prev, fail(), VERSION, T1)
    expect(prev).toEqual(snapshot)
  })

  test('every state it produces satisfies storedUpdateCheckSchema', () => {
    let state: StoredUpdateCheck | undefined
    for (const [outcome, at] of [
      [fail(), T0],
      [ok(NEWER), T1],
      [fail('Network error'), T2],
      [ok(OLDER), T2],
    ] as const) {
      state = nextUpdateCheckState(state, outcome, VERSION, at)
      expect(storedUpdateCheckSchema.safeParse(state).success).toBe(true)
    }
  })
})

// --- constants and schemas ---------------------------------------------------

describe('skip windows and schemas', () => {
  test('only boot skips, within 5 minutes; scheduled and manual never do', () => {
    expect(SKIP_IF_CHECKED_WITHIN_MS).toEqual({ scheduled: 0, boot: 300_000, manual: 0 })
  })

  test('the row key is update_check', () => {
    expect(UPDATE_CHECK_KEY).toBe('update_check')
  })

  test('remoteVersionSchema accepts exactly non-negative integers', () => {
    expect(remoteVersionSchema.safeParse({ major: 1, minor: 2, build: 3 }).success).toBe(true)
    expect(remoteVersionSchema.safeParse({ major: 1, minor: 2, build: -1 }).success).toBe(false)
    expect(remoteVersionSchema.safeParse({ major: 1.1, minor: 2, build: 3 }).success).toBe(false)
    expect(remoteVersionSchema.safeParse({ major: '1', minor: 2, build: 3 }).success).toBe(false)
  })

  test('storedUpdateCheckSchema refuses notifiedVersion without notifiedAt (and vice versa)', () => {
    const base = {
      lastCheckedAt: T0.toISOString(),
      lastCheckOk: true,
      lastError: null,
      latestVersion: NEWER,
    }
    expect(
      storedUpdateCheckSchema.safeParse({ ...base, notifiedVersion: NEWER, notifiedAt: null })
        .success,
    ).toBe(false)
    expect(
      storedUpdateCheckSchema.safeParse({
        ...base,
        notifiedVersion: null,
        notifiedAt: T0.toISOString(),
      }).success,
    ).toBe(false)
    expect(
      storedUpdateCheckSchema.safeParse({ ...base, notifiedVersion: null, notifiedAt: null })
        .success,
    ).toBe(true)
  })
})

// --- UPDATE_CHECK_URL parsing (its own process: @/env parses once) -----------

async function envUrl(value: string | undefined) {
  const env: Record<string, string | undefined> = { ...process.env }
  if (value === undefined) delete env.UPDATE_CHECK_URL
  else env.UPDATE_CHECK_URL = value
  const proc = Bun.spawn(
    [
      'bun',
      '-e',
      "const { env } = await import('./src/env.ts'); console.log('URL=' + env.UPDATE_CHECK_URL)",
    ],
    { cwd: BACKEND_DIR, env, stdout: 'pipe', stderr: 'pipe' },
  )
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return { code, url: /URL=(.*)/.exec(stdout)?.[1] }
}

describe('UPDATE_CHECK_URL', () => {
  const DEFAULT = 'https://raw.githubusercontent.com/tomasci/agentoo3/refs/heads/main/version.json'

  test('unset or blank means the project’s own version.json on GitHub', async () => {
    expect(await envUrl(undefined)).toEqual({ code: 0, url: DEFAULT })
    expect(await envUrl('')).toEqual({ code: 0, url: DEFAULT })
  })

  test('an http(s) CHECK_URL is used as given', async () => {
    expect(await envUrl('http://127.0.0.1:9/v.json')).toEqual({
      code: 0,
      url: 'http://127.0.0.1:9/v.json',
    })
  })

  test('anything else stops the process at startup', async () => {
    const { code } = await envUrl('ftp://example.test/version.json')
    expect(code).not.toBe(0)
  })

  test('this test run itself points it somewhere unroutable, never at GitHub', () => {
    expect(process.env.UPDATE_CHECK_URL).toBeTruthy()
    expect(process.env.UPDATE_CHECK_URL).not.toContain('github')
  })
})
