// The update notice as the shell mounts it: `UpdateCheck` (features/updates)
// rendered next to the real `Toaster` inside a small router, the way
// app/root-layout.tsx puts it in the Shell — the half the pure lib tests in
// tests/update-check.test.ts cannot reach: the 5 s / hourly timers, the toast,
// its action navigating to `/updates`, and unmount.
//
// The server is the generated `getApiSystemUpdate` client, replaced through
// tests/mock-module.ts (so the fake does not leak into later files) with one
// the test steers. The global `fetch` is replaced by a recorder as well, only
// to prove the other half of the contract: nothing in this feature asks
// raw.githubusercontent.com any more, whatever it does.
//
// Time is the virtual clock in tests/virtual-clock.ts: only timers of a second
// or more (this hook's 5 s and 1 h) are taken over, so "no request before 5 s"
// is still a real 4 999 ms-versus-5 000 ms observation.
//
// `toast.add` is spied (passing through) because the hook gives its toast a
// fixed id: a second notify for the same release would *replace* the first
// toast in place, so counting rendered toasts alone could not tell "no second
// notify" apart from "notified again".

import { afterEach, beforeAll, beforeEach, expect, type Mock, spyOn, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import i18next from 'i18next'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { mockModule } from './mock-module'
import {
  availableCheck,
  makeCheck,
  makeRun,
  makeState,
  responseError,
  SHA_LATEST,
  SHA_NEWER,
} from './update-state-fixtures'
import { createVirtualClock } from './virtual-clock'

type UpdateState = ReturnType<typeof makeState>
type ClientOptions = { signal?: AbortSignal } | undefined

// --- the server ------------------------------------------------------------------

let calls: ClientOptions[] = []
/** What the next read answers; a function so a test can hold it open or fail it. */
let answer: () => Promise<UpdateState> = async () => makeState()
/** Set to make the next read hang until released (the in-flight case). */
let hold: { release: (s: UpdateState) => void } | null = null

await mockModule('@/shared/api/generated/clients/getApiSystemUpdate', () => ({
  getApiSystemUpdate: async (options: ClientOptions) => {
    calls.push(options)
    return { data: await answer() }
  },
}))

const { UpdateCheck } = await import('../src/features/updates')
const { Toaster, toast } = await import('../src/shared/ui/toast')
const { logger } = await import('../src/shared/lib/logger')
const en = (await import('../src/shared/i18n/locales/en.json')).default

const STORAGE_KEY = 'agentoo:update-notified-sha'
const HOUR = 3_600_000

// A private i18next instance with the real English strings, handed to the
// tree through `I18nextProvider`: the app's own singleton is process-wide
// state that whichever test file reaches it first initialises for everyone.
const testI18n = i18next.createInstance()
await testI18n.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
})

const clock = createVirtualClock()
const realFetch = globalThis.fetch
let fetched: string[] = []

let toastAdd: Mock<typeof toast.add>
let toastClose: Mock<typeof toast.close>
let warn: Mock<typeof logger.warn>
/** consola's LogFn also carries `.raw`; a bare `() => {}` does not type as one. */
const silent = Object.assign(() => {}, { raw: () => {} }) as typeof logger.warn

let container: HTMLDivElement
let root: Root | null = null
let client: QueryClient
let router: ReturnType<typeof makeRouter>

function makeRouter() {
  const rootRoute = createRootRoute({
    component: () => (
      <>
        <UpdateCheck />
        <Toaster />
        <Outlet />
      </>
    ),
  })
  const home = createRoute({ getParentRoute: () => rootRoute, path: '/', component: () => 'home' })
  const updates = createRoute({
    getParentRoute: () => rootRoute,
    path: '/updates',
    component: () => 'the updates page',
  })
  return createRouter({
    routeTree: rootRoute.addChildren([home, updates]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
}

beforeAll(async () => {
  await testI18n.changeLanguage('en')
})

beforeEach(() => {
  localStorage.clear()
  calls = []
  fetched = []
  hold = null
  answer = async () => makeState()
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetched.push(String(input))
    throw new Error('this test must not reach the network')
  }) as typeof fetch
  toastAdd = spyOn(toast, 'add')
  toastClose = spyOn(toast, 'close')
  warn = spyOn(logger, 'warn').mockImplementation(silent)
  clock.install()
})

afterEach(async () => {
  await unmount()
  // Before the clock goes: TanStack's garbage-collection timers were set on
  // the virtual one and have to be cleared through it.
  client.clear()
  clock.uninstall()
  globalThis.fetch = realFetch
  toastAdd.mockRestore()
  toastClose.mockRestore()
  warn.mockRestore()
  localStorage.clear()
  document.body.innerHTML = ''
})

async function advance(ms: number) {
  await act(async () => {
    await clock.advance(ms)
  })
}

async function mount() {
  container = document.createElement('div')
  document.body.append(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  router = makeRouter()
  await router.load()
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={testI18n}>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </I18nextProvider>,
    )
  })
  await act(async () => {
    await clock.flush()
  })
}

async function unmount() {
  if (!root) return
  const r = root
  root = null
  await act(async () => {
    r.unmount()
  })
  container.remove()
}

const toasts = () => [...document.querySelectorAll('[data-slot="toast"]')]
const viewUpdate = () =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'View update')
const availableAt = (sha: string, version: string): UpdateState =>
  makeState({
    check: availableCheck({
      latest: { sha, version, committedAt: '2026-12-07T12:00:00.000Z', subject: 'a change' },
    }),
  })

// --- timing ----------------------------------------------------------------------

test('no read before 5 s, one at 5 s, one more per hour after', async () => {
  await mount()
  await advance(4_999)
  expect(calls).toHaveLength(0)

  await advance(1)
  expect(calls).toHaveLength(1)

  await advance(HOUR)
  expect(calls).toHaveLength(2)
  await advance(HOUR)
  expect(calls).toHaveLength(3)
})

test('the check only reads: it never asks the updater to run one', async () => {
  // The generated client has a separate `postApiSystemUpdateCheck`; nothing in
  // this test mocks it, so a call to it would reach the real axios and show up
  // as an attempted request.
  answer = async () => availableAt(SHA_LATEST, '1.5.190')
  await mount()
  await advance(5_000)
  await advance(HOUR)
  expect(calls).toHaveLength(2)
  expect(fetched).toEqual([])
})

// --- the toast -------------------------------------------------------------------

test('an available commit shows exactly one "Update available" toast with a "View update" button', async () => {
  answer = async () => availableAt(SHA_LATEST, '1.5.190')
  await mount()
  await advance(5_000)

  expect(toastAdd).toHaveBeenCalledTimes(1)
  expect(toasts()).toHaveLength(1)
  const text = toasts()[0]?.textContent ?? ''
  expect(text).toContain('Update available')
  // The description names both versions — real translations, not keys. The
  // running one is the server's own, not the bundle's.
  expect(text).toContain('1.5.190')
  expect(text).toContain('1.5.187')
  expect(text).not.toContain('updates.')
  expect(viewUpdate()).toBeDefined()
  expect(localStorage.getItem(STORAGE_KEY)).toBe(SHA_LATEST)
})

test('the toast is never auto-dismissed', async () => {
  answer = async () => availableAt(SHA_LATEST, '1.5.190')
  await mount()
  await advance(5_000)
  expect(toastAdd.mock.calls[0]?.[0]).toMatchObject({ timeout: 0 })
})

test('"View update" goes to /updates and closes the notice', async () => {
  answer = async () => availableAt(SHA_LATEST, '1.5.190')
  await mount()
  await advance(5_000)
  expect(router.state.location.pathname).toBe('/')

  await act(async () => {
    viewUpdate()?.click()
    await clock.flush()
  })

  expect(router.state.location.pathname).toBe('/updates')
  expect(container.textContent).toContain('the updates page')
  expect(toastClose).toHaveBeenCalledWith('update-available')
})

for (const [name, state] of [
  ['no check yet', makeState({ check: null })],
  ['up to date', makeState({ check: makeCheck({ state: 'up_to_date' }) })],
  ['install incomplete', makeState({ check: makeCheck({ state: 'install_incomplete' }) })],
  ['diverged', makeState({ check: makeCheck({ state: 'diverged' }) })],
  ['dirty', makeState({ check: makeCheck({ state: 'dirty' }) })],
  ['wrong branch', makeState({ check: makeCheck({ state: 'wrong_branch' }) })],
  [
    'an error',
    makeState({ check: makeCheck({ state: 'error', error: { code: 'x', message: 'nope' } }) }),
  ],
  ['updates unsupported here', makeState({ supported: false, unsupportedReason: 'off', check: null })],
] as const) {
  test(`${name} shows no toast, at 5 s or on the hourly check`, async () => {
    answer = async () => state
    await mount()
    await advance(5_000)
    await advance(HOUR)
    expect(calls).toHaveLength(2)
    expect(toastAdd).not.toHaveBeenCalled()
    expect(toasts()).toHaveLength(0)
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  })
}

test('an available commit while an update is running shows no toast and spends nothing', async () => {
  answer = async () => ({
    ...availableAt(SHA_LATEST, '1.5.190'),
    run: makeRun({ state: 'running' }),
  })
  await mount()
  await advance(5_000)
  expect(toastAdd).not.toHaveBeenCalled()
  expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
})

test('the hourly check finding the same commit adds no second toast', async () => {
  answer = async () => availableAt(SHA_LATEST, '1.5.190')
  await mount()
  await advance(5_000)
  await advance(HOUR)
  await advance(HOUR)
  expect(calls).toHaveLength(3)
  expect(toastAdd).toHaveBeenCalledTimes(1)
  expect(toasts()).toHaveLength(1)
})

test('a later commit on the hourly check does notify again', async () => {
  answer = async () => availableAt(SHA_LATEST, '1.5.190')
  await mount()
  await advance(5_000)
  answer = async () => availableAt(SHA_NEWER, '1.5.191')
  await advance(HOUR)
  expect(toastAdd).toHaveBeenCalledTimes(2)
  expect(
    toasts()
      .map((t) => t.textContent)
      .join(),
  ).toContain('1.5.191')
  expect(localStorage.getItem(STORAGE_KEY)).toBe(SHA_NEWER)
})

test('two releases sharing one version number are still told apart by commit', async () => {
  // The version is a label in a file; the commit is what was released.
  answer = async () => availableAt(SHA_LATEST, '1.5.190')
  await mount()
  await advance(5_000)
  answer = async () => availableAt(SHA_NEWER, '1.5.190')
  await advance(HOUR)
  expect(toastAdd).toHaveBeenCalledTimes(2)
})

test('after a reload (unmount + mount) the same commit does not notify again', async () => {
  answer = async () => availableAt(SHA_LATEST, '1.5.190')
  await mount()
  await advance(5_000)
  expect(toastAdd).toHaveBeenCalledTimes(1)
  await unmount()
  client.clear()

  await mount()
  await advance(5_000)
  expect(calls).toHaveLength(2)
  expect(toastAdd).toHaveBeenCalledTimes(1)
})

for (const [name, respond] of [
  ['a network error', async () => Promise.reject(new TypeError('Failed to fetch'))],
  ['a 503', async () => Promise.reject(responseError(503, { error: 'redis is down' }))],
  ['a 500', async () => Promise.reject(responseError(500))],
] as const) {
  test(`${name} shows no toast, throws nothing, and logs a warn`, async () => {
    answer = respond
    await mount()
    await advance(5_000)
    expect(calls).toHaveLength(1)
    expect(toastAdd).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalled()
  })
}

// --- GitHub ----------------------------------------------------------------------

test('nothing is ever fetched from raw.githubusercontent.com', async () => {
  answer = async () => availableAt(SHA_LATEST, '1.5.190')
  await mount()
  await advance(5_000)
  await advance(HOUR)
  expect(toastAdd).toHaveBeenCalledTimes(1)
  expect(fetched.filter((url) => url.includes('raw.githubusercontent'))).toEqual([])
  expect(fetched).toEqual([])
})

// --- unmount ---------------------------------------------------------------------

test('unmount before 5 s clears both timers: no read, ever', async () => {
  answer = async () => availableAt(SHA_LATEST, '1.5.190')
  await mount()
  await advance(4_000)
  await unmount()
  await advance(3 * HOUR)
  expect(calls).toHaveLength(0)
  // Both the 5 s timeout and the hourly interval are gone, not just idle.
  expect(clock.pending()).toBe(0)
})

test('unmount after the first check stops the hourly one', async () => {
  await mount()
  await advance(5_000)
  expect(calls).toHaveLength(1)
  await unmount()
  await advance(3 * HOUR)
  expect(calls).toHaveLength(1)
})

test('a read in flight at unmount is aborted, and its late answer neither toasts nor writes storage', async () => {
  answer = () =>
    new Promise<UpdateState>((resolve) => {
      hold = { release: resolve }
    })
  await mount()
  await advance(5_000)
  expect(calls).toHaveLength(1)
  expect(calls[0]?.signal?.aborted).toBe(false)

  await unmount()
  expect(calls[0]?.signal?.aborted).toBe(true)

  // This stub ignores the signal and answers anyway: the worst case.
  await act(async () => {
    hold?.release(availableAt(SHA_LATEST, '1.5.190'))
    await clock.flush()
  })
  expect(toastAdd).not.toHaveBeenCalled()
  expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
})
