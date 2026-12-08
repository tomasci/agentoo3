// features/updates/lib: the pure half of the "update available" notice —
// reading the server's verdict, deciding whether to notify, and the
// once-per-commit memory in localStorage['agentoo:update-notified-sha'].
//
// There is no network here at all: `runUpdateCheck` takes the function that
// fetches the state, and every test hands it a fake. `logger.warn` is spied
// (and silenced) because the spec says every failure is a warn line rather
// than a throw — the spy is how that is asserted. localStorage is cleared
// around every test.
//
// The storage-throws cases swap the `localStorage` global itself for a stub
// rather than spying on `Storage.prototype`: happy-dom binds Storage methods
// onto the instance at first access (ClassMethodBinder), so a prototype spy
// either never intercepts or — if it is installed before the first access —
// stays cached on the instance after `mockRestore` and silently breaks
// `setItem` for every later test. Verified both ways with a probe.

import { afterEach, beforeEach, expect, type Mock, spyOn, test } from 'bun:test'
import {
  readNotifiedSha,
  writeNotifiedSha,
} from '../src/features/updates/lib/notified-sha'
import {
  availableUpdate,
  CHECK_INTERVAL_MS,
  INITIAL_CHECK_DELAY_MS,
  runUpdateCheck,
  shouldNotify,
} from '../src/features/updates/lib/update-check'
import type { UpdateState } from '../src/features/updates/model/types'
import { logger } from '../src/shared/lib/logger'
import {
  availableCheck,
  makeCheck,
  makeRun,
  makeState,
  responseError,
  SHA_CURRENT,
  SHA_LATEST,
  SHA_NEWER,
} from './update-state-fixtures'

const STORAGE_KEY = 'agentoo:update-notified-sha'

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

const available = (sha = SHA_LATEST, version: string | null = '1.5.190') =>
  makeState({
    check: availableCheck({
      latest: { sha, version, committedAt: '2026-12-07T12:00:00.000Z', subject: 'a change' },
    }),
  })

// --- constants -------------------------------------------------------------------

test('the delay and interval are the ones the spec names', () => {
  expect(INITIAL_CHECK_DELAY_MS).toBe(5_000)
  expect(CHECK_INTERVAL_MS).toBe(3_600_000)
})

// --- nothing in the source may ask GitHub ------------------------------------------

test('no file under src mentions raw.githubusercontent.com or VERSION_URL', async () => {
  const root = new URL('../src/', import.meta.url).pathname
  const hits: string[] = []
  for await (const rel of new Bun.Glob('**/*.{ts,tsx}').scan({ cwd: root })) {
    if (rel.startsWith('shared/api/generated/')) continue
    const text = await Bun.file(`${root}${rel}`).text()
    if (/raw\.githubusercontent|VERSION_URL/.test(text)) hits.push(rel)
  }
  expect(hits).toEqual([])
})

// --- availableUpdate ---------------------------------------------------------------

test('an available check yields the commit, the version to show and the running version', () => {
  expect(availableUpdate(available())).toEqual({
    sha: SHA_LATEST,
    version: '1.5.190',
    current: '1.5.187',
  })
})

test('a latest commit with no version falls back to the short sha', () => {
  expect(availableUpdate(available(SHA_LATEST, null))?.version).toBe(SHA_LATEST.slice(0, 7))
})

const notNews: [string, UpdateState][] = [
  ['no check yet', makeState({ check: null })],
  ['up to date', makeState({ check: makeCheck({ state: 'up_to_date' }) })],
  ['install incomplete', makeState({ check: makeCheck({ state: 'install_incomplete' }) })],
  ['diverged', makeState({ check: makeCheck({ state: 'diverged' }) })],
  ['dirty', makeState({ check: makeCheck({ state: 'dirty' }) })],
  ['wrong branch', makeState({ check: makeCheck({ state: 'wrong_branch' }) })],
  [
    'error',
    makeState({
      check: makeCheck({ state: 'error', error: { code: 'fetch_failed', message: 'no route' } }),
    }),
  ],
  ['the first-check placeholder', makeState({
    check: makeCheck({
      state: 'error',
      inProgress: true,
      error: { code: 'no_previous_check', message: 'No check has completed yet.' },
    }),
  })],
  ['available but with no latest commit', makeState({ check: availableCheck({ latest: null }) })],
  [
    'available, but the commit is the one already installed',
    makeState({
      current: { version: '1.5.190', sha: SHA_LATEST },
      check: availableCheck(),
    }),
  ],
  [
    'available while an update is running',
    makeState({ check: availableCheck(), run: makeRun({ state: 'running' }) }),
  ],
  [
    'available while an update is waiting to be picked up',
    makeState({ check: availableCheck(), runRequested: true, runRequestedAt: new Date().toISOString() }),
  ],
]
for (const [name, state] of notNews) {
  test(`no notice for: ${name}`, () => {
    expect(availableUpdate(state)).toBeNull()
  })
}

test('a stale run (the updater died) does not hold the notice back', () => {
  const state = makeState({ check: availableCheck(), run: makeRun({ state: 'running', stale: true }) })
  expect(availableUpdate(state)).not.toBeNull()
})

test('a finished earlier run does not hold the notice back', () => {
  const state = makeState({
    check: availableCheck(),
    run: makeRun({ state: 'failed', finishedAt: new Date().toISOString() }),
  })
  expect(availableUpdate(state)).not.toBeNull()
})

// --- shouldNotify ------------------------------------------------------------------

const update = { sha: SHA_LATEST, version: '1.5.190', current: '1.5.187' }

test('shouldNotify: never notified, a different commit, the same commit', () => {
  expect(shouldNotify(update, undefined)).toBe(true)
  expect(shouldNotify(update, SHA_CURRENT)).toBe(true)
  expect(shouldNotify(update, SHA_LATEST)).toBe(false)
})

// --- notified-sha storage ----------------------------------------------------------

test('writeNotifiedSha persists under the sha key, readNotifiedSha reads it back', () => {
  expect(readNotifiedSha()).toBeUndefined()
  writeNotifiedSha(SHA_LATEST)
  expect(localStorage.getItem(STORAGE_KEY)).toBe(SHA_LATEST)
  expect(readNotifiedSha()).toBe(SHA_LATEST)
})

test('the old version-keyed memory is neither read nor written', () => {
  localStorage.setItem('agentoo:update-notified-version', '1.5.190')
  expect(readNotifiedSha()).toBeUndefined()
  writeNotifiedSha(SHA_LATEST)
  expect(localStorage.getItem('agentoo:update-notified-version')).toBe('1.5.190')
})

for (const garbage of ['not-a-sha', '1.5.190', 'D'.repeat(40), 'd'.repeat(39), '']) {
  test(`a stored value that is not a commit sha reads as never notified: "${garbage}"`, () => {
    localStorage.setItem(STORAGE_KEY, garbage)
    expect(readNotifiedSha()).toBeUndefined()
  })
}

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
    expect(() => readNotifiedSha()).not.toThrow()
    expect(readNotifiedSha()).toBeUndefined()
    expect(() => writeNotifiedSha(SHA_LATEST)).not.toThrow()
  })
  expect(warn).toHaveBeenCalledTimes(1)
})

// --- runUpdateCheck: notify once per commit ----------------------------------------

function notifier() {
  const updates: { sha: string; version: string; current: string }[] = []
  return { updates, notify: (u: (typeof updates)[number]) => void updates.push(u) }
}

const serving = (state: UpdateState) => async () => state

test('a first available commit notifies once and persists; the same one again is silent; a later one notifies', async () => {
  const n = notifier()

  await runUpdateCheck({ fetchState: serving(available()), notify: n.notify })
  expect(n.updates.map((u) => u.sha)).toEqual([SHA_LATEST])
  expect(localStorage.getItem(STORAGE_KEY)).toBe(SHA_LATEST)

  // The next hourly check — or a reload, which is the same thing to this code
  // since it reads storage fresh each time — with the server unchanged.
  await runUpdateCheck({ fetchState: serving(available()), notify: n.notify })
  expect(n.updates).toHaveLength(1)

  await runUpdateCheck({ fetchState: serving(available(SHA_NEWER, '1.5.191')), notify: n.notify })
  expect(n.updates.map((u) => u.version)).toEqual(['1.5.190', '1.5.191'])
  expect(localStorage.getItem(STORAGE_KEY)).toBe(SHA_NEWER)
})

test('a commit notified before the reload (already in storage) does not notify again', async () => {
  localStorage.setItem(STORAGE_KEY, SHA_LATEST)
  const n = notifier()
  await runUpdateCheck({ fetchState: serving(available()), notify: n.notify })
  expect(n.updates).toEqual([])
})

for (const [name, state] of notNews) {
  test(`a state that is not news (${name}) never notifies and writes nothing`, async () => {
    const n = notifier()
    await runUpdateCheck({ fetchState: serving(state), notify: n.notify })
    expect(n.updates).toEqual([])
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  })
}

test('a running update does not spend the once-per-commit notice', async () => {
  const n = notifier()
  const running = makeState({ check: availableCheck(), run: makeRun({ state: 'running' }) })
  await runUpdateCheck({ fetchState: serving(running), notify: n.notify })
  expect(localStorage.getItem(STORAGE_KEY)).toBeNull()

  // …so once it is over and the check still says available, the notice is there.
  await runUpdateCheck({ fetchState: serving(available()), notify: n.notify })
  expect(n.updates).toHaveLength(1)
})

for (const [name, fail] of [
  ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['a 503', () => Promise.reject(responseError(503, { error: 'redis is down' }))],
  ['a 500', () => Promise.reject(responseError(500))],
] as const) {
  test(`a failed read (${name}) resolves quietly: no notify, no write, one warn`, async () => {
    const n = notifier()
    await expect(runUpdateCheck({ fetchState: fail, notify: n.notify })).resolves.toBeUndefined()
    expect(n.updates).toEqual([])
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
  })
}

/** A read whose answer is held until the test releases it. */
function heldRead() {
  let release: (s: UpdateState) => void = () => {}
  const pending = new Promise<UpdateState>((resolve) => {
    release = resolve
  })
  const signals: (AbortSignal | undefined)[] = []
  return {
    fetchState: (signal?: AbortSignal) => {
      signals.push(signal)
      return pending
    },
    release: (s: UpdateState) => release(s),
    signals,
  }
}

test('the abort signal is handed to the read, so an unmount can cancel the request', async () => {
  const held = heldRead()
  const controller = new AbortController()
  const run = runUpdateCheck({
    fetchState: held.fetchState,
    signal: controller.signal,
    notify: () => {},
  })
  expect(held.signals[0]).toBe(controller.signal)
  held.release(makeState())
  await run
})

test('aborted while in flight, the read still resolving afterwards: no notify, no write', async () => {
  // The worst case: a read that ignores the signal and answers anyway with a
  // newer release. The check must still drop it.
  const held = heldRead()
  const controller = new AbortController()
  const n = notifier()
  const run = runUpdateCheck({
    fetchState: held.fetchState,
    signal: controller.signal,
    notify: n.notify,
  })
  controller.abort()
  held.release(available())
  await run
  expect(n.updates).toEqual([])
  expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
})

test('aborted while in flight, the read rejecting with AbortError: no notify, no write, no warn', async () => {
  const controller = new AbortController()
  const fetchState = (signal?: AbortSignal) =>
    new Promise<UpdateState>((_resolve, reject) => {
      signal?.addEventListener('abort', () =>
        reject(new DOMException('The operation was aborted.', 'AbortError')),
      )
    })
  const n = notifier()
  const run = runUpdateCheck({ fetchState, signal: controller.signal, notify: n.notify })
  controller.abort()
  await expect(run).resolves.toBeUndefined()
  expect(n.updates).toEqual([])
  expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  // An abort is the component unmounting — expected, not a failure to log.
  expect(warn).not.toHaveBeenCalled()
})

test('two checks in flight at once for the same commit notify only once', async () => {
  // The second call arriving before the first finished: both see the release,
  // but only one may spend the notice.
  const a = heldRead()
  const b = heldRead()
  const n = notifier()
  const runA = runUpdateCheck({ fetchState: a.fetchState, notify: n.notify })
  const runB = runUpdateCheck({ fetchState: b.fetchState, notify: n.notify })
  a.release(available())
  b.release(available())
  await Promise.all([runA, runB])
  expect(n.updates).toHaveLength(1)
})

test('a notify that throws does not make the check throw, and the commit is still spent', async () => {
  const run = runUpdateCheck({
    fetchState: serving(available()),
    notify: () => {
      throw new Error('toast manager exploded')
    },
  })
  await expect(run).resolves.toBeUndefined()
  expect(localStorage.getItem(STORAGE_KEY)).toBe(SHA_LATEST)
  expect(warn).toHaveBeenCalled()
})

test('blocked storage: an available commit still notifies, and nothing throws', async () => {
  const n = notifier()
  await withBlockedStorage(() =>
    runUpdateCheck({ fetchState: serving(available()), notify: n.notify }),
  )
  expect(n.updates).toHaveLength(1)
})
