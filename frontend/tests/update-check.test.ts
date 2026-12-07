// features/updates/lib: the pure half of the "update available" notice —
// fetching version.json from GitHub, deciding whether to notify, and the
// once-per-version memory in localStorage['agentoo:update-notified-version'].
//
// Every fetch here is an injected fake built on the global `Response`, so
// nothing touches the network. `logger.warn` is spied (and silenced) because
// the spec says every failure is a warn line rather than a throw — the spy is
// how that is asserted. localStorage is cleared around every test.
//
// The storage-throws cases swap the `localStorage` global itself for a stub
// rather than spying on `Storage.prototype`: happy-dom binds Storage methods
// onto the instance at first access (ClassMethodBinder), so a prototype spy
// either never intercepts or — if it is installed before the first access —
// stays cached on the instance after `mockRestore` and silently breaks
// `setItem` for every later test. Verified both ways with a probe.

import { afterEach, beforeEach, expect, type Mock, spyOn, test } from 'bun:test'
import {
  readNotifiedVersion,
  writeNotifiedVersion,
} from '../src/features/updates/lib/notified-version'
import {
  CHECK_INTERVAL_MS,
  fetchLatestVersion,
  INITIAL_CHECK_DELAY_MS,
  runUpdateCheck,
  shouldNotify,
  VERSION_URL,
} from '../src/features/updates/lib/update-check'
import { logger } from '../src/shared/lib/logger'

const STORAGE_KEY = 'agentoo:update-notified-version'

let warn: Mock<typeof logger.warn>
/** consola's LogFn also carries `.raw`; a bare `() => {}` does not type as one. */
const silent = Object.assign(() => {}, { raw: () => {} }) as typeof logger.warn

beforeEach(() => {
  localStorage.clear()
  warn = spyOn(logger, 'warn').mockImplementation(silent)
})

afterEach(() => {
  warn.mockRestore()
  localStorage.clear()
})

type Call = { url: string; init: RequestInit | undefined }

/** A fake `fetch` that answers every request with `respond()` and records
 *  what it was asked for. */
function fakeFetch(respond: () => Response | Promise<Response>) {
  const calls: Call[] = []
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return respond()
  }) as typeof fetch
  return { fn, calls }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const remote = (major: number, minor: number, build: number) =>
  fakeFetch(() => json({ major, minor, build }))

// --- constants -------------------------------------------------------------------

test('the URL, delay and interval are the ones the spec names', () => {
  expect(VERSION_URL).toBe(
    'https://raw.githubusercontent.com/tomasci/agentoo3/refs/heads/main/version.json',
  )
  expect(INITIAL_CHECK_DELAY_MS).toBe(5_000)
  expect(CHECK_INTERVAL_MS).toBe(3_600_000)
})

// --- shouldNotify ----------------------------------------------------------------

const truthTable: [string, string, string | undefined, string | undefined, boolean][] = [
  ['remote newer, never notified', '1.5.186', '1.5.187', undefined, true],
  ['remote newer by minor', '1.5.186', '1.6.0', undefined, true],
  ['remote newer by major', '1.5.186', '2.0.0', undefined, true],
  ['remote numerically newer (9 → 10)', '1.5.9', '1.5.10', undefined, true],
  ['remote equal to current', '1.5.186', '1.5.186', undefined, false],
  ['remote older than current', '1.5.186', '1.5.185', undefined, false],
  ['remote lexically larger but numerically older', '1.5.10', '1.5.9', undefined, false],
  ['current unparseable (dev)', 'dev', '1.5.187', undefined, false],
  ['current empty', '', '1.5.187', undefined, false],
  ['latest undefined (fetch failed)', '1.5.186', undefined, undefined, false],
  ['latest unparseable', '1.5.186', 'v1.5.187', undefined, false],
  ['already notified about this exact version', '1.5.186', '1.5.187', '1.5.187', false],
  ['notified about an older release, this one is newer', '1.5.186', '1.5.188', '1.5.187', true],
  [
    'notified about a NEWER release than remote (e.g. remote rolled back)',
    '1.5.186',
    '1.5.187',
    '1.5.190',
    false,
  ],
  ['lastNotified older than current', '1.5.186', '1.5.187', '1.5.100', true],
  ['lastNotified garbage reads as never notified', '1.5.186', '1.5.187', 'garbage', true],
  ['lastNotified empty reads as never notified', '1.5.186', '1.5.187', '', true],
]
for (const [name, current, latest, lastNotified, expected] of truthTable) {
  test(`shouldNotify: ${name} → ${expected}`, () => {
    expect(shouldNotify(current, latest, lastNotified)).toBe(expected)
  })
}

// --- fetchLatestVersion ----------------------------------------------------------

test('an ok version.json body comes back as "major.minor.build"', async () => {
  const { fn, calls } = remote(1, 5, 190)
  expect(await fetchLatestVersion(fn)).toBe('1.5.190')
  expect(calls).toHaveLength(1)
  expect(calls[0]?.url).toBe(VERSION_URL)
  expect(warn).not.toHaveBeenCalled()
})

test('the abort signal is handed to fetch, so an unmount can cancel the request', async () => {
  const { fn, calls } = remote(1, 5, 190)
  const controller = new AbortController()
  await fetchLatestVersion(fn, controller.signal)
  expect(calls[0]?.init?.signal).toBe(controller.signal)
})

for (const status of [404, 500, 503]) {
  test(`HTTP ${status} → undefined and a warn, not a throw`, async () => {
    // A body that *would* parse, so only the status can be what rejects it.
    const { fn } = fakeFetch(() => json({ major: 9, minor: 9, build: 9 }, status))
    expect(await fetchLatestVersion(fn)).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
  })
}

test('fetch rejecting (offline) → undefined and a warn, not a throw', async () => {
  const { fn } = fakeFetch(() => Promise.reject(new TypeError('Failed to fetch')))
  expect(await fetchLatestVersion(fn)).toBeUndefined()
  expect(warn).toHaveBeenCalledTimes(1)
})

test('malformed JSON (response.json() rejects) → undefined and a warn', async () => {
  const { fn } = fakeFetch(() => new Response('{"major": 1, "minor":', { status: 200 }))
  expect(await fetchLatestVersion(fn)).toBeUndefined()
  expect(warn).toHaveBeenCalledTimes(1)
})

const wrongShapes: [string, unknown][] = [
  ['string fields', { major: '1', minor: '5', build: '190' }],
  ['missing build', { major: 1, minor: 5 }],
  ['negative number', { major: 1, minor: -5, build: 190 }],
  ['float', { major: 1, minor: 5, build: 190.5 }],
  ['null build', { major: 1, minor: 5, build: null }],
  ['NaN-ish string', { major: 1, minor: 5, build: 'NaN' }],
  ['a version string instead of an object', '1.5.190'],
  ['an array', [1, 5, 190]],
  ['null', null],
  ['empty object', {}],
]
for (const [name, body] of wrongShapes) {
  test(`wrong shape (${name}) → undefined and a warn`, async () => {
    const { fn } = fakeFetch(() => json(body))
    expect(await fetchLatestVersion(fn)).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
  })
}

// --- notified-version storage ----------------------------------------------------

test('writeNotifiedVersion persists under the spec key, readNotifiedVersion reads it back', () => {
  expect(readNotifiedVersion()).toBeUndefined()
  writeNotifiedVersion('1.5.190')
  expect(localStorage.getItem(STORAGE_KEY)).toBe('1.5.190')
  expect(readNotifiedVersion()).toBe('1.5.190')
})

test('a stored value that is not major.minor.build reads as never notified', () => {
  localStorage.setItem(STORAGE_KEY, 'not-a-version')
  expect(readNotifiedVersion()).toBeUndefined()
})

/** Make every access to `localStorage` throw, the way a browser with storage
 *  blocked does, for the duration of `body`. */
async function withBlockedStorage(body: () => unknown) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  if (!original) throw new Error('no localStorage descriptor to restore')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      throw new DOMException('The operation is insecure.', 'SecurityError')
    },
  })
  try {
    await body()
  } finally {
    Object.defineProperty(globalThis, 'localStorage', original)
  }
}

test('blocked storage: read is "never notified", write is a warn, neither throws', async () => {
  await withBlockedStorage(() => {
    expect(() => readNotifiedVersion()).not.toThrow()
    expect(readNotifiedVersion()).toBeUndefined()
    expect(() => writeNotifiedVersion('1.5.190')).not.toThrow()
  })
  expect(warn).toHaveBeenCalledTimes(1)
})

// --- runUpdateCheck: notify once per version -------------------------------------

function notifier() {
  const versions: string[] = []
  return { versions, notify: (v: string) => void versions.push(v) }
}

test('first newer remote notifies once and persists; same remote again is silent; a later one notifies', async () => {
  const n = notifier()

  await runUpdateCheck({ current: '1.5.186', fetchFn: remote(1, 5, 187).fn, notify: n.notify })
  expect(n.versions).toEqual(['1.5.187'])
  expect(localStorage.getItem(STORAGE_KEY)).toBe('1.5.187')

  // The next hourly check — or a reload, which is the same thing to this code
  // since it reads storage fresh each time — with GitHub unchanged.
  await runUpdateCheck({ current: '1.5.186', fetchFn: remote(1, 5, 187).fn, notify: n.notify })
  expect(n.versions).toEqual(['1.5.187'])

  await runUpdateCheck({ current: '1.5.186', fetchFn: remote(1, 5, 188).fn, notify: n.notify })
  expect(n.versions).toEqual(['1.5.187', '1.5.188'])
  expect(localStorage.getItem(STORAGE_KEY)).toBe('1.5.188')
})

test('a version notified before the reload (already in storage) does not notify again', async () => {
  localStorage.setItem(STORAGE_KEY, '1.5.187')
  const n = notifier()
  await runUpdateCheck({ current: '1.5.186', fetchFn: remote(1, 5, 187).fn, notify: n.notify })
  expect(n.versions).toEqual([])
  expect(localStorage.getItem(STORAGE_KEY)).toBe('1.5.187')
})

for (const [name, r] of [
  ['equal', [1, 5, 186]],
  ['older', [1, 5, 185]],
  ['older by major', [0, 99, 999]],
] as const) {
  test(`an ${name} remote never notifies and writes nothing`, async () => {
    const n = notifier()
    await runUpdateCheck({
      current: '1.5.186',
      fetchFn: remote(r[0], r[1], r[2]).fn,
      notify: n.notify,
    })
    await runUpdateCheck({
      current: '1.5.186',
      fetchFn: remote(r[0], r[1], r[2]).fn,
      notify: n.notify,
    })
    expect(n.versions).toEqual([])
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  })
}

test('a dev build (current "dev") never notifies, even for a real release', async () => {
  const n = notifier()
  await runUpdateCheck({ current: 'dev', fetchFn: remote(9, 0, 0).fn, notify: n.notify })
  expect(n.versions).toEqual([])
  expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
})

for (const [name, respond] of [
  ['network error', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['500', () => json({ major: 9, minor: 9, build: 9 }, 500)],
  ['malformed JSON', () => new Response('<html>rate limited</html>', { status: 200 })],
  ['wrong shape', () => json({ major: '9', minor: 9, build: 9 })],
] as const) {
  test(`a failed fetch (${name}) resolves quietly: no notify, no write, one warn`, async () => {
    const n = notifier()
    await expect(
      runUpdateCheck({ current: '1.5.186', fetchFn: fakeFetch(respond).fn, notify: n.notify }),
    ).resolves.toBeUndefined()
    expect(n.versions).toEqual([])
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
  })
}

/** A fetch whose answer is held until the test releases it. */
function heldFetch() {
  let release: (r: Response) => void = () => {}
  const pending = new Promise<Response>((resolve) => {
    release = resolve
  })
  const fake = fakeFetch(() => pending)
  return { ...fake, release: (r: Response) => release(r) }
}

test('aborted while in flight, fetch still resolving afterwards: no notify, no write', async () => {
  // The worst case: a fetch that ignores the signal and answers anyway with a
  // newer release. The check must still drop it.
  const held = heldFetch()
  const controller = new AbortController()
  const n = notifier()
  const run = runUpdateCheck({
    current: '1.5.186',
    fetchFn: held.fn,
    signal: controller.signal,
    notify: n.notify,
  })
  expect(held.calls).toHaveLength(1)
  controller.abort()
  held.release(json({ major: 1, minor: 5, build: 190 }))
  await run
  expect(n.versions).toEqual([])
  expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
})

test('aborted while in flight, fetch rejecting with AbortError (real fetch): no notify, no write, no warn', async () => {
  const controller = new AbortController()
  const fn = ((_: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () =>
        reject(new DOMException('The operation was aborted.', 'AbortError')),
      )
    })) as typeof fetch
  const n = notifier()
  const run = runUpdateCheck({
    current: '1.5.186',
    fetchFn: fn,
    signal: controller.signal,
    notify: n.notify,
  })
  controller.abort()
  await expect(run).resolves.toBeUndefined()
  expect(n.versions).toEqual([])
  expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  // An abort is the component unmounting — expected, not a failure to log.
  expect(warn).not.toHaveBeenCalled()
})

test('two checks in flight at once for the same release notify only once', async () => {
  // The second call arriving before the first one finished: both see the
  // release, but only one may spend the notice.
  const a = heldFetch()
  const b = heldFetch()
  const n = notifier()
  const runA = runUpdateCheck({ current: '1.5.186', fetchFn: a.fn, notify: n.notify })
  const runB = runUpdateCheck({ current: '1.5.186', fetchFn: b.fn, notify: n.notify })
  a.release(json({ major: 1, minor: 5, build: 187 }))
  b.release(json({ major: 1, minor: 5, build: 187 }))
  await Promise.all([runA, runB])
  expect(n.versions).toEqual(['1.5.187'])
})

test('a notify that throws does not make the check throw, and the version is still spent', async () => {
  const run = runUpdateCheck({
    current: '1.5.186',
    fetchFn: remote(1, 5, 187).fn,
    notify: () => {
      throw new Error('toast manager exploded')
    },
  })
  await expect(run).resolves.toBeUndefined()
  expect(localStorage.getItem(STORAGE_KEY)).toBe('1.5.187')
  expect(warn).toHaveBeenCalled()
})

test('blocked storage: a newer release still notifies (once per check), and nothing throws', async () => {
  const n = notifier()
  await withBlockedStorage(() =>
    runUpdateCheck({ current: '1.5.186', fetchFn: remote(1, 5, 187).fn, notify: n.notify }),
  )
  expect(n.versions).toEqual(['1.5.187'])
})
