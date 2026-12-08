// System → Updates (features/updates' UpdatesPage): what the server's last
// update check found, and a Check now button that runs one early.
//
// Harness from tests/storage-page.test.tsx: the real page, real hooks and a
// real QueryClient, with the two generated clients (`getApiUpdates`,
// `postApiUpdatesCheck`) replaced per-file through ./mock-module. Rendered
// under a private English i18next instance rather than `cimode`, because the
// failed-check line interpolates `{{error}}` and `cimode` would drop it; the
// expected strings are read from en.json, not retyped. The README drawer
// (features/updates' UpdateReadmeDrawer) is mounted alongside under one jotai
// Provider, the way the app's Shell mounts it.
//
// Time is never faked: the page's 60s poll never comes due in a test this
// short, and a GET "in flight" is a held promise, not a timer.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import i18next from 'i18next'
import { Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import type { UpdateStatus } from '../src/shared/api/generated/types/UpdateStatus'
import en from '../src/shared/i18n/locales/en.json'
import { mockModule } from './mock-module'
import { makeState } from './update-state-fixtures'

const P = en.updates.page

// ── fixtures ────────────────────────────────────────────────────────────────

const CHECKED_AT = '2026-12-08T12:00:00.000Z'

const AVAILABLE: UpdateStatus = {
  currentVersion: '1.5.188',
  latestVersion: '1.5.190',
  updateAvailable: true,
  lastCheckedAt: CHECKED_AT,
  lastCheckOk: true,
  lastError: null,
}
const UP_TO_DATE: UpdateStatus = { ...AVAILABLE, latestVersion: '1.5.188', updateAvailable: false }
const NEVER_CHECKED: UpdateStatus = {
  currentVersion: '1.5.188',
  latestVersion: null,
  updateAvailable: false,
  lastCheckedAt: null,
  lastCheckOk: null,
  lastError: null,
}
/** The last check failed, after an earlier one had read a release. */
const FAILED_AFTER_SUCCESS: UpdateStatus = {
  ...UP_TO_DATE,
  lastCheckOk: false,
  lastError: 'timed out after 10s',
}
/** No check has ever succeeded, and the one that ran failed. */
const FAILED_NEVER_READ: UpdateStatus = {
  ...NEVER_CHECKED,
  lastCheckedAt: CHECKED_AT,
  lastCheckOk: false,
  lastError: 'host unreachable',
}
/** What a Check now answers in the happy path: a newer release than the GET knew. */
const CHECK_ANSWER: UpdateStatus = {
  currentVersion: '1.5.188',
  latestVersion: '1.5.191',
  updateAvailable: true,
  lastCheckedAt: '2026-12-08T13:15:00.000Z',
  lastCheckOk: true,
  lastError: null,
}

// ── mocked clients ──────────────────────────────────────────────────────────

let status: UpdateStatus = AVAILABLE
let getCalls = 0
let getGate: Promise<void> | null = null
let getFailure: unknown = null

let postCalls = 0
let postGate: Promise<void> | null = null
let postFailure: unknown = null
let postAnswer: UpdateStatus = CHECK_ANSWER

await mockModule('@/shared/api/generated/clients/getApiUpdates', () => ({
  getApiUpdates: async () => {
    getCalls++
    // Snapshotted at call time, the way a real response reflects the server
    // when the request was made rather than when it lands.
    const snapshot = status
    const failure = getFailure
    if (getGate) await getGate
    if (failure) throw failure
    return { data: snapshot }
  },
}))
await mockModule('@/shared/api/generated/clients/postApiUpdatesCheck', () => ({
  postApiUpdatesCheck: async () => {
    postCalls++
    const answer = postAnswer
    const failure = postFailure
    if (postGate) await postGate
    if (failure) throw failure
    return { data: answer }
  },
}))

// The page also reads the update run (GET /updates/run) for its Update now
// button; an install that can update itself, with no run yet. Without this the
// page would ask the real API, which a test must never do. That endpoint's own
// behaviour is tests/update-run-flow.test.tsx's.
await mockModule('@/shared/api/generated/clients/getApiUpdatesRun', () => ({
  getApiUpdatesRun: async () => ({ data: makeState() }),
}))

const { UpdatesPage, UpdateReadmeDrawer } = await import('../src/features/updates')
const { getApiUpdatesQueryKey } = await import('../src/shared/api/generated/hooks/useGetApiUpdates')
const { getApiNotificationsQueryKey } = await import(
  '../src/shared/api/generated/hooks/useGetApiNotifications'
)
const { formatDateTime } = await import('../src/shared/lib/date')

const UPDATES_KEY = getApiUpdatesQueryKey()
const NOTIFICATIONS_KEY = getApiNotificationsQueryKey()

// Never `.use(initReactI18next)` — see tests/storage-page.test.tsx.
const english = i18next.createInstance()
await english.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
})

// ── harness ─────────────────────────────────────────────────────────────────

let client: QueryClient
let container: HTMLDivElement
let root: Root | undefined

const gate = () => {
  let open: () => void = () => {}
  const promise = new Promise<void>((r) => {
    open = r
  })
  return { promise, open }
}

async function settle(ticks = 8) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5))
    })
  }
}

async function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  // The bell's feed, as the shell would have it cached: no observer here, so
  // an invalidation marks it rather than refetching it — which is what lets a
  // test read the mark.
  client.setQueryData(NOTIFICATIONS_KEY, { items: [], hasUnread: false, truncated: false })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={english}>
        <JotaiProvider>
          <QueryClientProvider client={client}>
            <UpdatesPage />
            <UpdateReadmeDrawer />
          </QueryClientProvider>
        </JotaiProvider>
      </I18nextProvider>,
    )
  })
  await settle()
}

beforeEach(() => {
  status = AVAILABLE
  getCalls = 0
  getGate = null
  getFailure = null
  postCalls = 0
  postGate = null
  postFailure = null
  postAnswer = CHECK_ANSWER
  document.body.replaceChildren()
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = undefined
  container?.remove()
  client?.clear()
  document.body.replaceChildren()
})

/** Each `dt`'s text → its `dd`'s text. */
function definitions() {
  const map: Record<string, string> = {}
  for (const dt of container.querySelectorAll('dt')) {
    map[dt.textContent ?? ''] = dt.nextElementSibling?.textContent ?? ''
  }
  return map
}
const buttons = () => [...container.querySelectorAll('button')]
const checkButton = () =>
  buttons().find((b) => [P.checkNow, P.checking].includes(b.textContent?.trim() ?? ''))
const howToButton = () => buttons().find((b) => b.textContent?.trim() === en.updates.open)
const alertTitles = () =>
  [...container.querySelectorAll('[role="alert"] [data-slot="alert-title"]')].map(
    (el) => el.textContent ?? '',
  )
const alertDescriptions = () =>
  [...container.querySelectorAll('[role="alert"] [data-slot="alert-description"]')].map(
    (el) => el.textContent ?? '',
  )
const drawer = () => document.querySelector('[data-slot="drawer-popup"]')
const click = async (el: Element | null | undefined) => {
  if (!el) throw new Error('nothing to click')
  await act(async () => {
    ;(el as HTMLElement).click()
  })
}
const formatted = (iso: string) => formatDateTime(iso, 'en')

// ── the definitions, per state ──────────────────────────────────────────────

test('positive control: the formatter gives a real date, not an empty string or the ISO', () => {
  expect(formatted(CHECKED_AT)).toMatch(/^Dec \d{1,2}, 2026, \d\d:\d\d$/)
})

test('an available update: both versions, Update available, the check time and Succeeded', async () => {
  status = AVAILABLE
  await mount()
  expect(container.querySelector('h1, h2, h3')?.textContent).toBe(P.heading)
  expect(container.textContent).toContain(P.summaryHeading)
  expect(definitions()).toEqual({
    [P.current]: '1.5.188',
    [P.latest]: '1.5.190',
    [P.status]: P.available,
    [P.lastChecked]: formatted(CHECKED_AT),
    [P.lastResult]: P.resultOk,
  })
  expect(alertTitles()).toEqual([])
})

test('up to date: the same version twice, and Up to date', async () => {
  status = UP_TO_DATE
  await mount()
  expect(definitions()).toEqual({
    [P.current]: '1.5.188',
    [P.latest]: '1.5.188',
    [P.status]: P.upToDate,
    [P.lastChecked]: formatted(CHECKED_AT),
    [P.lastResult]: P.resultOk,
  })
})

test('never checked: latest Not known yet, status Unknown, last checked and last result Never', async () => {
  status = NEVER_CHECKED
  await mount()
  expect(definitions()).toEqual({
    [P.current]: '1.5.188',
    [P.latest]: P.latestUnknown,
    [P.status]: P.unknown,
    [P.lastChecked]: P.never,
    [P.lastResult]: P.never,
  })
})

test('a failed check after an earlier success: the release it knew, and Failed: <lastError>', async () => {
  status = FAILED_AFTER_SUCCESS
  await mount()
  expect(definitions()).toEqual({
    [P.current]: '1.5.188',
    [P.latest]: '1.5.188',
    [P.status]: P.upToDate,
    [P.lastChecked]: formatted(CHECKED_AT),
    [P.lastResult]: 'Failed: timed out after 10s',
  })
  // A failed *check* is data, not a request failure: no alert.
  expect(alertTitles()).toEqual([])
})

test('a failed check that never read a release: Unknown, and Failed: <lastError>', async () => {
  status = FAILED_NEVER_READ
  await mount()
  expect(definitions()).toEqual({
    [P.current]: '1.5.188',
    [P.latest]: P.latestUnknown,
    [P.status]: P.unknown,
    [P.lastChecked]: formatted(CHECKED_AT),
    [P.lastResult]: 'Failed: host unreachable',
  })
})

// ── Check now ───────────────────────────────────────────────────────────────

test('while the POST is pending the button is disabled, with a spinner and Checking…', async () => {
  const held = gate()
  postGate = held.promise
  await mount()
  const idle = checkButton()
  expect(idle?.textContent?.trim()).toBe(P.checkNow)
  expect(idle?.disabled).toBe(false)
  expect(idle?.querySelector('[data-slot="spinner"]') == null).toBe(true)

  await click(idle)
  await settle(2)
  expect(postCalls).toBe(1)
  const busy = checkButton()
  expect(busy?.textContent?.trim()).toBe(P.checking)
  expect(busy?.disabled).toBe(true)
  expect(busy?.querySelector('[data-slot="spinner"]') != null).toBe(true)

  // A second click while disabled sends nothing.
  await click(busy)
  await settle(2)
  expect(postCalls).toBe(1)

  await act(async () => {
    held.open()
  })
  await settle()
  expect(checkButton()?.textContent?.trim()).toBe(P.checkNow)
  expect(checkButton()?.disabled).toBe(false)
  expect(checkButton()?.querySelector('[data-slot="spinner"]') == null).toBe(true)
})

test("after the POST resolves the page shows the POST's status, with no extra GET", async () => {
  status = AVAILABLE
  await mount()
  expect(getCalls).toBe(1)
  expect(definitions()[P.latest]).toBe('1.5.190')

  // The server would now answer differently to a GET — if the page showed
  // this, it refetched rather than using the POST's answer.
  status = { ...NEVER_CHECKED, currentVersion: 'refetched-not-written' }
  await click(checkButton())
  await settle()

  expect(postCalls).toBe(1)
  expect(getCalls).toBe(1)
  expect(client.getQueryData<UpdateStatus>(UPDATES_KEY)).toEqual(CHECK_ANSWER)
  expect(definitions()).toEqual({
    [P.current]: '1.5.188',
    [P.latest]: '1.5.191',
    [P.status]: P.available,
    [P.lastChecked]: formatted(CHECK_ANSWER.lastCheckedAt as string),
    [P.lastResult]: P.resultOk,
  })
})

test('a successful check invalidates the notifications feed', async () => {
  await mount()
  expect(client.getQueryState(NOTIFICATIONS_KEY)?.isInvalidated).toBe(false)
  await click(checkButton())
  await settle()
  expect(postCalls).toBe(1)
  expect(client.getQueryState(NOTIFICATIONS_KEY)?.isInvalidated).toBe(true)
})

test('a check that answers 200 with lastCheckOk: false shows Failed: <lastError>, and no alert', async () => {
  status = UP_TO_DATE
  postAnswer = { ...UP_TO_DATE, lastCheckOk: false, lastError: 'not a version' }
  await mount()
  await click(checkButton())
  await settle()
  expect(definitions()[P.lastResult]).toBe('Failed: not a version')
  expect(alertTitles()).toEqual([])
})

test('a GET landing after the POST, with a snapshot from before the check, does not overwrite it', async () => {
  status = AVAILABLE
  await mount()
  expect(getCalls).toBe(1)

  // A poll is dispatched and held; its snapshot predates the check.
  const staleGet = gate()
  getGate = staleGet.promise
  await act(async () => {
    void client.refetchQueries({ queryKey: UPDATES_KEY })
  })
  await settle(2)
  expect(getCalls).toBe(2)

  getGate = null
  await click(checkButton())
  await settle()
  expect(definitions()[P.latest]).toBe('1.5.191')

  await act(async () => {
    staleGet.open()
  })
  await settle()
  expect(definitions()[P.latest]).toBe('1.5.191')
  expect(client.getQueryData<UpdateStatus>(UPDATES_KEY)).toEqual(CHECK_ANSWER)
})

test('an HTTP failure of the POST shows the "Could not run the check" alert with the server message', async () => {
  postFailure = Object.assign(new Error('Request failed with status code 500'), {
    response: { status: 500, data: { error: 'database unavailable' } },
  })
  await mount()
  await click(checkButton())
  await settle()
  expect(postCalls).toBe(1)
  expect(alertTitles()).toEqual([P.checkFailed])
  expect(alertDescriptions()).toEqual(['database unavailable'])
  // The button is usable again for a retry, and the status is still shown.
  expect(checkButton()?.disabled).toBe(false)
  expect(checkButton()?.textContent?.trim()).toBe(P.checkNow)
  expect(definitions()[P.current]).toBe('1.5.188')
})

// ── the GET failing ─────────────────────────────────────────────────────────

test('a failed GET shows the loadFailed alert and no definitions, and Check now is still offered', async () => {
  getFailure = Object.assign(new Error('Request failed with status code 500'), {
    response: { status: 500, data: { error: 'boom' } },
  })
  await mount()
  expect(alertTitles()).toEqual([P.loadFailed])
  expect(alertDescriptions()).toEqual(['boom'])
  expect(container.querySelectorAll('dt').length).toBe(0)
  expect(checkButton()?.disabled).toBe(false)
})

// ── How to update ───────────────────────────────────────────────────────────

test('"How to update" opens the README drawer', async () => {
  await mount()
  expect(drawer() == null).toBe(true)
  await click(howToButton())
  await settle()
  const dialog = drawer()
  expect(dialog != null).toBe(true)
  expect(dialog?.textContent).toContain(en.updates.drawerTitle)
  const h1 = [...(dialog?.querySelectorAll('h1') ?? [])].map((h) => h.textContent?.trim())
  expect(h1).toContain('agentoo')
  const headings = [...(dialog?.querySelectorAll('h1, h2, h3') ?? [])].map((h) =>
    h.textContent?.trim(),
  )
  expect(headings).toContain('Install')
})
