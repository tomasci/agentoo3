// System → Updates as a whole, against a scripted server: the Update now
// confirmation, an update followed from the click to the end (waiting for
// running turns, installing, the API going away for the restart and coming
// back), and the ways each of those goes sideways. The server's check (is a
// newer release out) is the other half of the page and is main's own
// tests/updates-page.test.tsx; here it is only the status that says whether
// Update now is offered, and the one the page re-reads when an update ends.
//
// The server is the generated clients (`getApiUpdates`, `postApiUpdatesCheck`,
// `getApiUpdatesRun`, `postApiUpdatesRun`, `getApiUpdatesRunLog`) replaced
// through tests/mock-module.ts. `state` below is the one body the fake
// `GET /updates/run` serves, which a test changes the way the updater changes
// status.json; `status` is the one the fake `GET /updates` serves. Failures are
// thrown shaped like the real client's: a `ResponseError` carrying `status` for
// an HTTP answer, a bare network error for no answer at all.
//
// Time is the virtual clock in tests/virtual-clock.ts, because the behaviour
// under test is *about* time — a 2 s poll, backoff, a five-minute restart
// window — and `Date.now()` moves with it, so the page's arithmetic and its
// timers agree.
//
// Rendered inside a private `I18nextProvider` with the real en.json, not the
// app's global singleton (a process-wide side effect whichever test file
// reaches it first initialises for every file after it).

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import i18next from 'i18next'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import type { UpdateStatus } from '../src/shared/api/generated/types/UpdateStatus'
import { mockModule } from './mock-module'
import {
  iso,
  makeRun,
  makeState,
  makeStatus,
  networkError,
  RUN_ID,
  responseError,
  SHA_LATEST,
} from './update-state-fixtures'
import { createVirtualClock } from './virtual-clock'

type State = ReturnType<typeof makeState>

// --- the server ------------------------------------------------------------------

/** What the fake `GET /updates/run` serves, and what the fake POST changes. */
let state: State
/** What the fake `GET /updates` serves: the server's last check. */
let status: UpdateStatus
/** When set, the next run-state reads fail with whatever it returns, until it returns null. */
let getFailure: (() => unknown) | null
/** The same for `GET /updates`. */
let statusFailure: (() => unknown) | null
/** When set, the next reads of the run state / the status wait for it before answering. */
let getHold: Promise<void> | null
let statusHold: Promise<void> | null
/** When each run-state read was made. */
let getTimes: number[]
let statusReads: number
let runPosts: number
let runPostArgs: unknown[]
/** What `POST /updates/run` does: returns the state it answers with, or throws. */
let postRun: () => State
let logLines: string[]

await mockModule('@/shared/api/generated/clients/getApiUpdates', () => ({
  getApiUpdates: async () => {
    statusReads += 1
    await statusHold
    const failure = statusFailure?.()
    if (failure) throw failure
    return { data: structuredClone(status) }
  },
}))
await mockModule('@/shared/api/generated/clients/postApiUpdatesCheck', () => ({
  postApiUpdatesCheck: async () => ({ data: structuredClone(status) }),
}))
await mockModule('@/shared/api/generated/clients/getApiUpdatesRun', () => ({
  getApiUpdatesRun: async () => {
    getTimes.push(Date.now())
    await getHold
    const failure = getFailure?.()
    if (failure) throw failure
    return { data: structuredClone(state) }
  },
}))
await mockModule('@/shared/api/generated/clients/postApiUpdatesRun', () => ({
  postApiUpdatesRun: async (...args: unknown[]) => {
    runPosts += 1
    runPostArgs = args
    return { data: structuredClone(postRun()) }
  },
}))
await mockModule('@/shared/api/generated/clients/getApiUpdatesRunLog', () => ({
  getApiUpdatesRunLog: async () => ({
    data: { runId: RUN_ID, lines: logLines, truncated: false },
  }),
}))

const { UpdatesPage } = await import('../src/features/updates')
const { pollDelayMs } = await import('../src/features/updates/lib/timing')
const { getApiUpdatesQueryKey } = await import('../src/shared/api/generated/hooks/useGetApiUpdates')
const { getApiNotificationsQueryKey } = await import(
  '../src/shared/api/generated/hooks/useGetApiNotifications'
)
const en = (await import('../src/shared/i18n/locales/en.json')).default

const testI18n = i18next.createInstance()
await testI18n.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
})

const clock = createVirtualClock()
let container: HTMLDivElement
let root: Root | null = null
let client: QueryClient

const DRAIN = { active: false, owner: null, reason: null, startedAt: null, waiting: 0 }
const NOTIFICATIONS_KEY = getApiNotificationsQueryKey()

beforeEach(() => {
  clock.install()
  // 1.5.190 is out and 1.5.187 is what runs: the state in which Update now is offered.
  status = makeStatus()
  state = makeState({ drain: { ...DRAIN, running: 0 } })
  getFailure = null
  statusFailure = null
  getHold = null
  statusHold = null
  getTimes = []
  statusReads = 0
  runPosts = 0
  runPostArgs = []
  logLines = ['updater: starting']
  // A real request leaves a request file behind until the updater starts.
  postRun = () => {
    state = { ...state, runRequested: true, runRequestedAt: iso() }
    return state
  }
})

afterEach(async () => {
  if (root) {
    const r = root
    root = null
    await act(async () => {
      r.unmount()
    })
  }
  container?.remove()
  // Before the clock goes: TanStack's garbage-collection timers were set on the
  // virtual one and have to be cleared through it.
  client?.clear()
  clock.uninstall()
  document.body.innerHTML = ''
})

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
      <I18nextProvider i18n={testI18n}>
        <QueryClientProvider client={client}>
          <UpdatesPage />
        </QueryClientProvider>
      </I18nextProvider>,
    )
  })
  await act(async () => {
    await clock.flush()
  })
}

async function advance(ms: number) {
  await act(async () => {
    await clock.advance(ms)
  })
}

const text = () => container.textContent ?? ''
/** The live region the page announces progress in. */
const progress = () => container.querySelector('[aria-live="polite"]')?.textContent ?? ''
const alerts = () =>
  [...container.querySelectorAll('[role="alert"]')].map((a) => a.textContent ?? '')
const dialog = () => document.body.querySelector('[role="alertdialog"]')
const dialogText = () => dialog()?.textContent ?? ''
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
const dialogButton = (label: string) =>
  [...(dialog()?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === label)
async function click(el: Element | undefined) {
  if (!el) throw new Error('no such button')
  await act(async () => {
    ;(el as HTMLElement).click()
    await clock.flush()
  })
}
const commands = () => [...container.querySelectorAll('code')].map((c) => c.textContent)
/** Each `dt`'s text → its `dd`'s text: the page's version summary. */
function summary() {
  const map: Record<string, string> = {}
  for (const dt of container.querySelectorAll('dt')) {
    map[dt.textContent ?? ''] = dt.nextElementSibling?.textContent ?? ''
  }
  return map
}

const running = (phase: string, overrides: Parameters<typeof makeRun>[0] = {}, rest: Partial<State> = {}) =>
  makeState({
    drain: { ...DRAIN, running: 0 },
    run: makeRun({ state: 'running', phase, ...overrides }),
    ...rest,
  })

/** What the two endpoints say once an update to 1.5.190 has gone through. */
const afterSuccess = () => {
  status = makeStatus({
    currentVersion: '1.5.190',
    latestVersion: '1.5.190',
    updateAvailable: false,
    lastCheckedAt: iso(),
  })
  return makeState({
    current: { version: '1.5.190', sha: SHA_LATEST },
    run: makeRun({ state: 'succeeded', phase: 'done', finishedAt: iso() }),
  })
}

/** Both reads, as they are while the server is down. */
const serverGone = () => {
  getFailure = () => networkError()
  statusFailure = () => networkError()
}

// --- when Update now is offered ----------------------------------------------------

test('a newer release and an install that can update itself: Update now, beside Check now and How to update', async () => {
  await mount()
  expect(button('Update now')).toBeDefined()
  expect(button('Check now')).toBeDefined()
  expect(button('How to update')).toBeDefined()
  expect(alerts()).toEqual([])
})

test('up to date: no Update now', async () => {
  status = makeStatus({ currentVersion: '1.5.190', latestVersion: '1.5.190', updateAvailable: false })
  await mount()
  expect(summary()['Status']).toBe('Up to date')
  expect(button('Update now')).toBeUndefined()
  expect(button('Check now')).toBeDefined()
})

test('no release ever read: no Update now', async () => {
  status = makeStatus({ latestVersion: null, updateAvailable: false, lastCheckedAt: null, lastCheckOk: null })
  await mount()
  expect(button('Update now')).toBeUndefined()
})

test('an install that cannot update itself: the reason and the terminal fallback in place of the button', async () => {
  state = makeState({
    supported: false,
    unsupportedReason: 'Updates are turned off here (UPDATE_ENABLE=0).',
  })
  await mount()
  expect(button('Update now')).toBeUndefined()
  expect(text()).toContain("Updating from here isn't available")
  expect(text()).toContain('Updates are turned off here (UPDATE_ENABLE=0).')
  expect(commands()).toContain('sudo /opt/agentoo/install.sh')
  // The way to do it by hand is still one click away, and is the main one now.
  expect(button('How to update')).toBeDefined()
})

test('while the run state has not arrived Update now is not offered, and the rest of the page is', async () => {
  let release: () => void = () => {}
  getHold = new Promise<void>((resolve) => {
    release = resolve
  })
  await mount()
  expect(summary()['Latest release']).toBe('1.5.190')
  expect(button('Update now')).toBeUndefined()
  expect(button('Check now')).toBeDefined()

  release()
  await act(async () => {
    await clock.flush()
  })
  expect(button('Update now')).toBeDefined()
})

test('a run state that cannot be loaded shows why, retries by itself, and Update now appears when the server answers', async () => {
  getFailure = () => responseError(500, { error: 'The update state could not be read' })
  await mount()
  expect(alerts().join(' ')).toContain('The update state could not be read')
  expect(button('Update now')).toBeUndefined()
  // The check half of the page does not depend on it.
  expect(summary()['Latest release']).toBe('1.5.190')

  getFailure = null
  await advance(10_000)
  expect(alerts()).toEqual([])
  expect(button('Update now')).toBeDefined()
})

test('a stale run (the updater died) says so, and Update now can be used again', async () => {
  state = makeState({
    run: makeRun({ state: 'running', stale: true, heartbeatAt: iso(-10 * 60_000) }),
  })
  await mount()
  expect(text()).toContain('The updater stopped reporting progress')
  expect(button('Update now')).toBeDefined()
})

// --- the confirmation ------------------------------------------------------------

test('Update now asks first: the versions, the running-turn count, the 30 minutes, and the restart', async () => {
  state = makeState({ drain: { ...DRAIN, running: 3 } })
  await mount()
  await click(button('Update now'))

  expect(dialog()).not.toBeNull()
  expect(dialogText()).toContain('Update agentoo?')
  expect(dialogText()).toContain('agentoo will update from v1.5.187 to v1.5.190.')
  expect(dialogText()).toContain(
    '3 agent turns are running right now. They finish first, for up to 30 minutes; new messages wait and run after the update.',
  )
  expect(dialogText()).toContain('agentoo restarts during the update')
  // Nothing was asked of the server yet.
  expect(runPosts).toBe(0)
})

test('one running turn is singular', async () => {
  state = makeState({ drain: { ...DRAIN, running: 1 } })
  await mount()
  await click(button('Update now'))
  expect(dialogText()).toContain(
    '1 agent turn is running right now. It finishes first, for up to 30 minutes;',
  )
})

test('no running turns says so rather than "0 agent turns"', async () => {
  await mount()
  await click(button('Update now'))
  expect(dialogText()).toContain('No agent turns are running right now.')
  expect(dialogText()).not.toContain('0 agent turns')
})

test('the count is re-read as the dialog opens, not the one from when the page loaded', async () => {
  state = makeState({ drain: { ...DRAIN, running: 1 } })
  await mount()
  // A turn started while the page sat there.
  state = makeState({ drain: { ...DRAIN, running: 4 } })
  await click(button('Update now'))
  await act(async () => {
    await clock.flush()
  })
  expect(dialogText()).toContain('4 agent turns are running right now.')
})

test('Cancel closes the dialog and asks the server for nothing', async () => {
  await mount()
  await click(button('Update now'))
  await click(dialogButton('Cancel'))
  expect(dialog()).toBeNull()
  expect(runPosts).toBe(0)
})

// --- an update, start to finish --------------------------------------------------

test('confirming asks for the update with no body, then follows it through the phases', async () => {
  state = makeState({ drain: { ...DRAIN, running: 2 } })
  await mount()
  await click(button('Update now'))
  await click(dialogButton('Update now'))

  expect(runPosts).toBe(1)
  // POST /run takes no body: whatever the client was handed carries none.
  expect(JSON.stringify(runPostArgs)).not.toContain('body')
  expect(dialog()).toBeNull()
  expect(text()).toContain('Update requested. Waiting for the updater to start…')
  expect(button('Update now')).toBeUndefined()
  // Checking for a release is not part of the update: it stays available.
  expect(button('Check now')).toBeDefined()

  state = running('starting', { drain: null })
  await advance(2_000)
  expect(progress()).toContain('Checking')
  expect(text()).toContain('From v1.5.187 to v1.5.190')

  const deadline = iso(25 * 60_000)
  state = running('waiting_for_turns', { drain: { running: 2, waiting: 1, deadline } })
  await advance(2_000)
  expect(progress()).toContain('Waiting for 2 running turns')
  expect(text()).toContain('The updater stops waiting at')

  state = running('waiting_for_turns', { drain: { running: 1, waiting: 1, deadline } })
  await advance(2_000)
  expect(progress()).toContain('Waiting for 1 running turn')

  state = running('installing', { step: 'backend', drain: null })
  await advance(2_000)
  expect(progress()).toContain('Updating')
  expect(text()).toContain('Step: backend')

  state = running('migrating', { drain: null })
  await advance(2_000)
  expect(progress()).toContain('Updating the database')

  state = running('restarting', { pastMigration: true })
  await advance(2_000)
  expect(progress()).toContain('Restarting…')
  expect(alerts()).toEqual([])
})

test('the API going away for the restart reads as "Restarting…", with backoff, and then the result', async () => {
  state = running('restarting', { pastMigration: true })
  await mount()
  expect(progress()).toContain('Restarting…')

  // First the proxy answers 502, then nothing answers at all, then 503 and 504
  // while the API comes up — every one of them part of a restart.
  const failures = [
    () => responseError(502, { error: 'Bad gateway' }),
    () => networkError(),
    () => networkError(),
    () => responseError(503, { error: 'Service unavailable' }),
    () => responseError(504),
    () => networkError(),
  ]
  let i = 0
  getFailure = () => failures[Math.min(i++, failures.length - 1)]?.() ?? null
  getTimes = []

  await advance(60_000)
  expect(progress()).toContain('Restarting…')
  expect(text()).toContain('agentoo is restarting')
  // Not an error: no alert, and the last known state is still on screen.
  expect(alerts()).toEqual([])
  expect(text()).not.toContain("Can't reach agentoo")
  expect(text()).not.toContain('longer than expected')

  // Backing off: each wait is longer than the last, up to a ceiling — not a
  // request every two seconds at a server that is down.
  const gaps = getTimes.slice(1).map((t, n) => t - (getTimes[n] ?? 0))
  expect(gaps.slice(0, 5)).toEqual([1, 2, 3, 4, 5].map(pollDelayMs))
  expect(Math.max(...gaps)).toBeLessThanOrEqual(15_000)
  expect(getTimes.length).toBeLessThan(15)
})

test('the API coming back as succeeded: "Updated vX → vY", a Reload button, the status re-read, and the polling stops', async () => {
  state = running('restarting', { pastMigration: true })
  await mount()
  serverGone()
  await advance(20_000)
  expect(progress()).toContain('Restarting…')
  // Not an error, and not the status read failing either: the page keeps what it knew.
  expect(alerts()).toEqual([])
  expect(summary()['Latest release']).toBe('1.5.190')

  getFailure = null
  statusFailure = null
  state = afterSuccess()
  const reads = statusReads
  await advance(15_000)

  expect(text()).toContain('Updated v1.5.187 → v1.5.190')
  expect(button('Reload')).toBeDefined()
  expect(alerts()).toEqual([])
  // GET /updates was asked again, so the page already knows the new version is
  // running: nothing left to update to, and no button offering it.
  expect(statusReads).toBeGreaterThan(reads)
  expect(summary()['Running version']).toBe('1.5.190')
  expect(summary().Status).toBe('Up to date')
  expect(button('Update now')).toBeUndefined()
  // The bell's update item goes with it, so its feed is marked for a re-read.
  expect(client.getQueryState(NOTIFICATIONS_KEY)?.isInvalidated).toBe(true)

  // Done: nothing keeps asking.
  const settled = getTimes.length
  await advance(30_000)
  expect(getTimes.length).toBe(settled)
})

test('a run that ends without installing anything still re-reads the status, once', async () => {
  await mount()
  await click(button('Update now'))
  await click(dialogButton('Update now'))
  const reads = statusReads

  state = makeState({
    run: makeRun({ state: 'up_to_date', phase: 'done', finishedAt: iso() }),
  })
  await advance(2_000)
  expect(text()).toContain('Already up to date')
  expect(statusReads).toBe(reads + 1)
  await advance(30_000)
  expect(statusReads).toBe(reads + 1)
})

test('a restart that outlasts five minutes says so and names the log, but keeps trying', async () => {
  state = running('restarting', { pastMigration: true })
  await mount()
  getFailure = () => networkError()

  await advance(4 * 60_000 + 30_000)
  expect(text()).not.toContain('longer than expected')
  expect(progress()).toContain('Restarting…')

  await advance(60_000)
  expect(text()).toContain('The restart is taking longer than expected.')
  expect(commands()).toContain(`/var/log/agentoo/update/${RUN_ID}.log`)
  expect(alerts()).toEqual([])

  // Still polling, at the slow end of the backoff — so the page recovers by
  // itself if the server does come back.
  const before = getTimes.length
  await advance(60_000)
  expect(getTimes.length).toBeGreaterThan(before)
  expect(getTimes.length - before).toBeLessThan(8)

  getFailure = null
  state = makeState({
    run: makeRun({
      state: 'failed',
      phase: 'verifying',
      pastMigration: true,
      finishedAt: iso(),
      error: { code: 'verify_failed', message: 'The new version did not come up' },
    }),
  })
  await advance(30_000)
  expect(text()).toContain('The update failed')
  expect(text()).toContain('The new version did not come up')
  expect(text()).not.toContain('longer than expected')
  expect(commands()).toContain('sudo /opt/agentoo/install.sh')
})

test('a server error that is not the restart (a 500) is shown as one, even after restarting began', async () => {
  state = running('restarting', { pastMigration: true })
  await mount()
  getFailure = () => responseError(500, { error: 'boom' })
  await advance(10_000)
  expect(alerts().join(' ')).toContain("Can't reach agentoo")
  expect(text()).not.toContain('agentoo is restarting')
})

// --- the API going away before the restart --------------------------------------
//
// The installer takes parts of agentoo away well before the `restarting` phase:
// Redis restarts during `installing` (and `GET /api/updates/run` answers 503
// "Could not read the node drain state" meanwhile), nginx reloads there too,
// and the API itself is restarted about a second after `restarting` is written,
// which a 2 s poll often never sees. Whatever phase was last seen, an
// unreachable API while an update is in flight is the update, not a fault.

/** Step in poll-sized slices, failing the moment the page says something is wrong. */
async function advanceWithoutAlarm(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
    await advance(1_000)
    expect(alerts()).toEqual([])
    expect(text()).not.toContain("Can't reach agentoo")
  }
}

test('losing the API during installing (Redis, nginx) is "Reconnecting…", never an error, and clears when it is back', async () => {
  state = running('installing', { step: 'backend' })
  await mount()
  const failures = [
    () => responseError(503, { error: 'Could not read the node drain state' }),
    () => responseError(502),
    () => networkError(),
  ]
  let i = 0
  getFailure = () => failures[i++ % failures.length]?.() ?? null
  await advanceWithoutAlarm(20_000)

  expect(progress()).toContain('Reconnecting…')
  expect(text()).toContain('agentoo restarts parts of itself during an update')
  expect(text()).not.toContain('agentoo is restarting')
  expect(text()).not.toContain('longer than expected')
  // Still the update it was following, with its versions.
  expect(text()).toContain('From v1.5.187 to v1.5.190')

  getFailure = null
  await advanceWithoutAlarm(20_000)
  expect(progress()).toContain('Updating')
  expect(progress()).not.toContain('Reconnecting')
  expect(text()).toContain('Step: backend')
  expect(text()).not.toContain('agentoo restarts parts of itself')
})

test('an outage before the restart that outlasts five minutes says so and names the log, but is still no error and keeps trying', async () => {
  state = running('installing', { step: 'backend' })
  await mount()
  getFailure = () => networkError()

  await advance(4 * 60_000 + 30_000)
  expect(progress()).toContain('Reconnecting…')
  expect(text()).not.toContain('longer than expected')

  await advance(60_000)
  expect(text()).toContain('taking longer than expected')
  expect(commands()).toContain(`/var/log/agentoo/update/${RUN_ID}.log`)
  expect(alerts()).toEqual([])
  expect(text()).not.toContain("Can't reach agentoo")

  const before = getTimes.length
  await advance(60_000)
  expect(getTimes.length).toBeGreaterThan(before)
  expect(getTimes.length - before).toBeLessThan(8)

  getFailure = null
  state = afterSuccess()
  await advance(30_000)
  expect(text()).toContain('Updated v1.5.187 → v1.5.190')
  expect(text()).not.toContain('longer than expected')
})

test('past the migration the last phase seen does not matter: the outage reads "Restarting…"', async () => {
  // The backend step writes `restarting` a second before it restarts the API,
  // so the last thing the page read is `migrating`.
  state = running('migrating', { step: 'backend', pastMigration: true })
  await mount()
  getFailure = () => networkError()
  await advanceWithoutAlarm(10_000)
  expect(progress()).toContain('Restarting…')
  expect(text()).toContain('agentoo is restarting')
  expect(text()).not.toContain('agentoo restarts parts of itself')
})

test('an outage right after Update now, before any run shows, is "Reconnecting…" too', async () => {
  await mount()
  await click(button('Update now'))
  await click(dialogButton('Update now'))
  expect(text()).toContain('Update requested.')

  getFailure = () => networkError()
  await advanceWithoutAlarm(10_000)
  expect(text()).toContain('Reconnecting…')
  expect(text()).toContain('agentoo restarts parts of itself during an update')

  getFailure = null
  state = running('starting')
  await advanceWithoutAlarm(20_000)
  expect(progress()).toContain('Checking')
  expect(text()).not.toContain('Reconnecting')
})

test('an outage with no update in flight is an error, and clears when the API is back', async () => {
  await mount()
  // Opening the dialog re-reads the state, which is what finds the outage.
  getFailure = () => networkError()
  await click(button('Update now'))
  await advance(10_000)

  expect(alerts().join(' ')).toContain("Can't reach agentoo")
  expect(text()).not.toContain('Reconnecting')
  expect(text()).not.toContain('agentoo is restarting')

  getFailure = null
  await advance(30_000)
  expect(alerts()).toEqual([])
})

test('with the whole server down and no update in flight there is one alarm, not two', async () => {
  await mount()
  serverGone()
  // The status page's own poll is a minute apart; the run state's is faster.
  await click(button('Update now'))
  await advance(70_000)
  const loud = alerts()
  expect(loud).toHaveLength(1)
  expect(loud[0]).toContain('Could not load update status')
  expect(text()).not.toContain("Can't reach agentoo")
  // Check now stays, for a retry.
  expect(button('Check now')).toBeDefined()

  getFailure = null
  statusFailure = null
  await advance(70_000)
  expect(alerts()).toEqual([])
  expect(summary()['Latest release']).toBe('1.5.190')
})

test('while an update is in flight the status read failing is the same outage, not an alarm', async () => {
  state = running('installing', { step: 'backend' })
  await mount()
  serverGone()
  // Past the status poll's minute, so it really does fail meanwhile.
  await advanceWithoutAlarm(70_000)
  expect(progress()).toContain('Reconnecting…')
  // What the page knew about the release stays on screen.
  expect(summary()['Latest release']).toBe('1.5.190')

  getFailure = null
  statusFailure = null
  await advanceWithoutAlarm(20_000)
  expect(progress()).toContain('Updating')
})

test('a status read that fails for a reason the update does not explain is still an alarm mid-update', async () => {
  state = running('installing', { step: 'backend' })
  await mount()
  statusFailure = () => responseError(500, { error: 'status exploded' })
  await advance(70_000)
  expect(alerts().join(' ')).toContain('status exploded')
  expect(progress()).toContain('Updating')
})

// The status poll fails while the API is away, and nothing re-reads it until
// the run ends and invalidates it — so the query is still in its error state
// when the run reports success, until that re-read answers.

/** An update in flight whose minute status poll failed during the outage, then
 *  back online: the run is about to report. The re-read of the status is held. */
async function outageThenBack() {
  state = running('restarting', { pastMigration: true })
  await mount()
  serverGone()
  await advanceWithoutAlarm(70_000)
  getFailure = null
  statusFailure = null
}

test('the status failure left over from the outage is not a fault beside "Updated", while the status is re-read', async () => {
  await outageThenBack()
  let release: () => void = () => {}
  statusHold = new Promise<void>((resolve) => {
    release = resolve
  })
  const reads = statusReads
  state = afterSuccess()
  await advance(4_000)

  // The run is over and its result is up; the re-read has been asked for and
  // has not answered.
  expect(text()).toContain('Updated v1.5.187 → v1.5.190')
  expect(statusReads).toBeGreaterThan(reads)
  expect(alerts()).toEqual([])
  expect(text()).not.toContain('Could not load update status')

  release()
  await act(async () => {
    await clock.flush()
  })
  expect(alerts()).toEqual([])
  expect(summary()['Running version']).toBe('1.5.190')
  expect(summary().Status).toBe('Up to date')
})

test('the leftover is not shown for the render in which the run ends either', async () => {
  await outageThenBack()
  statusHold = new Promise<void>(() => {})
  state = afterSuccess()
  // Every render from the one that first shows the result: a status failure
  // must not be on screen in any of them.
  const seen: string[] = []
  const observer = new MutationObserver(() => {
    if (text().includes('Updated v1.5.187')) seen.push(...alerts())
  })
  observer.observe(container, { childList: true, subtree: true, characterData: true })
  await advance(4_000)
  observer.disconnect()
  expect(text()).toContain('Updated v1.5.187 → v1.5.190')
  expect(seen).toEqual([])
})

test('if the re-read after the update fails too, that is a fresh failure and is shown', async () => {
  await outageThenBack()
  let release: () => void = () => {}
  statusHold = new Promise<void>((resolve) => {
    release = resolve
  })
  state = afterSuccess()
  await advance(4_000)
  expect(alerts()).toEqual([])

  // The API is not as back as the run state made it look.
  statusFailure = () => networkError()
  release()
  await act(async () => {
    await clock.flush()
  })
  expect(alerts().join(' ')).toContain('Could not load update status')
  expect(text()).toContain('Updated v1.5.187 → v1.5.190')
})

test('a leftover status failure that is the server answering, not the outage, is shown even after the update', async () => {
  state = running('installing', { step: 'backend' })
  await mount()
  statusFailure = () => responseError(500, { error: 'status exploded' })
  await advance(70_000)
  statusHold = new Promise<void>(() => {})
  state = afterSuccess()
  await advance(4_000)
  expect(alerts().join(' ')).toContain('status exploded')
})

test('a status failure with no update involved is shown, even when an old run finished long ago', async () => {
  state = makeState({
    run: makeRun({ state: 'succeeded', phase: 'done', finishedAt: iso(-86_400_000) }),
  })
  statusFailure = () => networkError()
  await mount()
  expect(alerts().join(' ')).toContain('Could not load update status')
  // …and it keeps being shown: nothing about an update explains it.
  await advance(70_000)
  expect(alerts().join(' ')).toContain('Could not load update status')
})

test('a 500 during installing is the server answering, so it is an error even mid-update', async () => {
  state = running('installing', { step: 'backend' })
  await mount()
  getFailure = () => responseError(500, { error: 'boom' })
  await advance(10_000)
  expect(alerts().join(' ')).toContain("Can't reach agentoo")
  expect(text()).not.toContain('Reconnecting')
  // The last thing known is still shown beside it.
  expect(progress()).toContain('Updating')
})

// --- the install lock --------------------------------------------------------------

test('waiting_for_lock reads "Waiting for another install or update to finish", then the refusal when the wait runs out', async () => {
  state = running('waiting_for_lock')
  await mount()
  expect(progress()).toContain('Waiting for another install or update to finish')
  expect(alerts()).toEqual([])

  // The other install can take the API away while the updater waits.
  getFailure = () => networkError()
  await advanceWithoutAlarm(10_000)
  expect(progress()).toContain('Reconnecting…')
  getFailure = null

  state = makeState({
    run: makeRun({
      state: 'refused',
      phase: 'waiting_for_lock',
      finishedAt: iso(),
      error: { code: 'locked', message: 'Another install held the lock for 10 minutes' },
    }),
  })
  await advance(30_000)
  expect(text()).toContain('The update did not start')
  expect(text()).toContain('Another install held the lock for 10 minutes')
  expect(text()).toContain('Another install or update may be running')
  expect(text()).toContain('Try again once it finishes.')
  expect(progress()).not.toContain('Waiting for another install')
})

test('opening the page while an update is already running follows it', async () => {
  state = running('installing', { step: 'frontend' })
  await mount()
  expect(progress()).toContain('Updating')
  expect(text()).toContain('Step: frontend')
  expect(button('Update now')).toBeUndefined()

  const before = getTimes.length
  state = running('migrating')
  await advance(2_000)
  expect(getTimes.length).toBe(before + 1)
  expect(progress()).toContain('Updating the database')
})

test('opening the page with nothing going on asks for the run state once and then leaves it alone', async () => {
  await mount()
  expect(getTimes).toHaveLength(1)
  await advance(30_000)
  expect(getTimes).toHaveLength(1)
})

// --- the gap between "asked" and "started" -----------------------------------------

test('between the updater taking the request and writing its first status the page does not show the old run', async () => {
  const previous = makeRun({
    runId: '20261201T080000Z-aaaaaa',
    state: 'failed',
    finishedAt: iso(-86_400_000),
    error: { code: 'install_failed', message: 'last week\'s failure' },
  })
  state = makeState({ run: previous })
  await mount()
  await click(button('Update now'))
  await click(dialogButton('Update now'))
  expect(text()).toContain('Update requested.')

  // The request file is gone and no new status exists yet.
  state = makeState({ run: previous, runRequested: false })
  await advance(2_000)
  await advance(2_000)
  expect(text()).toContain('Update requested.')
  expect(text()).not.toContain("last week's failure")

  state = running('starting', { runId: '20261207T101500Z-bbbbbb' })
  await advance(2_000)
  expect(progress()).toContain('Checking')
  expect(text()).not.toContain("last week's failure")
})

test('if no run ever appears, the page stops waiting after two minutes instead of spinning for ever', async () => {
  const previous = makeRun({
    runId: '20261201T080000Z-aaaaaa',
    state: 'failed',
    finishedAt: iso(-86_400_000),
    error: { code: 'install_failed', message: 'last week\'s failure' },
  })
  state = makeState({ run: previous })
  await mount()
  await click(button('Update now'))
  await click(dialogButton('Update now'))
  state = makeState({ run: previous, runRequested: false })

  await advance(60_000)
  expect(text()).toContain('Update requested.')
  await advance(70_000)
  // It gives up, and shows what the server says — which is last week's failure.
  expect(text()).not.toContain('Update requested.')
  expect(text()).toContain("last week's failure")
  const settled = getTimes.length
  await advance(60_000)
  expect(getTimes.length).toBe(settled)
})

test('an update request nothing picks up shows the updater hint, and keeps waiting', async () => {
  await mount()
  await click(button('Update now'))
  await click(dialogButton('Update now'))
  expect(text()).not.toContain("isn't picking requests up")

  await advance(70_000)
  expect(text()).toContain('Update requested.')
  expect(text()).toContain("The updater isn't picking requests up — is agentoo-update.path enabled?")
  expect(commands()).toContain('systemctl status agentoo-update.path')
})

// --- 409, 503 and other failures of the request itself -----------------------------

test('a 409 closes the dialog and shows the update already in progress, not an error', async () => {
  await mount()
  await click(button('Update now'))
  // Someone else's click got there first.
  state = running('installing', { step: 'backend' })
  postRun = () => {
    throw responseError(409, { error: 'An update is already running', code: 'update_running' })
  }
  await click(dialogButton('Update now'))
  await act(async () => {
    await clock.flush()
  })

  expect(runPosts).toBe(1)
  expect(dialog()).toBeNull()
  expect(progress()).toContain('Updating')
  expect(text()).toContain('Step: backend')
  expect(alerts()).toEqual([])
  expect(text()).not.toContain('already running')
})

test('a 409 for a request still waiting shows it as waiting', async () => {
  await mount()
  await click(button('Update now'))
  state = makeState({ runRequested: true, runRequestedAt: iso(-1_000) })
  postRun = () => {
    throw responseError(409, { error: 'An update has already been requested', code: 'update_running' })
  }
  await click(dialogButton('Update now'))
  await act(async () => {
    await clock.flush()
  })
  expect(dialog()).toBeNull()
  expect(text()).toContain('Update requested.')
  expect(alerts()).toEqual([])
})

test('a 503 update_unsupported closes the dialog and the page switches to saying updates are unavailable', async () => {
  await mount()
  await click(button('Update now'))
  state = makeState({
    supported: false,
    unsupportedReason: 'The trigger directory is gone.',
  })
  postRun = () => {
    throw responseError(503, { error: 'Not supported', code: 'update_unsupported' })
  }
  await click(dialogButton('Update now'))
  await act(async () => {
    await clock.flush()
  })
  expect(dialog()).toBeNull()
  expect(text()).toContain('The trigger directory is gone.')
  expect(commands()).toContain('sudo /opt/agentoo/install.sh')
  expect(button('Update now')).toBeUndefined()
})

test('any other failure keeps the dialog open with the reason, and the button works again', async () => {
  await mount()
  await click(button('Update now'))
  postRun = () => {
    throw responseError(500, { error: 'Could not write the trigger file' })
  }
  await click(dialogButton('Update now'))
  await act(async () => {
    await clock.flush()
  })

  expect(dialog()).not.toBeNull()
  expect(dialogText()).toContain('Could not write the trigger file')
  expect((dialogButton('Update now') as HTMLButtonElement).disabled).toBe(false)

  // Trying again works, and the old failure is not still showing.
  postRun = () => {
    state = { ...state, runRequested: true, runRequestedAt: iso() }
    return state
  }
  await click(dialogButton('Update now'))
  await act(async () => {
    await clock.flush()
  })
  expect(runPosts).toBe(2)
  expect(dialog()).toBeNull()
  expect(text()).toContain('Update requested.')
})

test('reopening the dialog after a failure does not show that failure again', async () => {
  await mount()
  await click(button('Update now'))
  postRun = () => {
    throw responseError(500, { error: 'Could not write the trigger file' })
  }
  await click(dialogButton('Update now'))
  await act(async () => {
    await clock.flush()
  })
  expect(dialogText()).toContain('Could not write the trigger file')
  await click(dialogButton('Cancel'))
  await click(button('Update now'))
  expect(dialogText()).not.toContain('Could not write the trigger file')
})

// --- a run that ended badly, seen cold -----------------------------------------------

test('opening the page after a failed update shows it, with the log, and does not poll', async () => {
  state = makeState({
    run: makeRun({
      state: 'failed',
      phase: 'restarting',
      pastMigration: true,
      finishedAt: iso(-3_600_000),
      error: { code: 'install_failed', message: 'The worker did not start' },
    }),
  })
  logLines = ['migrated', 'worker: exit 1']
  await mount()
  expect(text()).toContain('The update failed')
  expect(text()).toContain('The worker did not start')
  expect(text()).toContain('worker: exit 1')
  expect(commands()).toContain('sudo /opt/agentoo/install.sh')
  // …and the release is still out, so the update can be tried again.
  expect(button('Update now')).toBeDefined()

  const settled = getTimes.length
  const reads = statusReads
  await advance(30_000)
  expect(getTimes.length).toBe(settled)
  // A run this page did not watch end changes nothing it already read.
  expect(statusReads).toBe(reads)
})
