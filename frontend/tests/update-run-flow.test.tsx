// System → Updates as a whole, against a scripted server: the confirmation
// dialog, an update followed from the click to the end (waiting for running
// turns, installing, the API going away for the restart and coming back), a
// check that has to end in an answer, and the ways each of those goes sideways.
//
// The server is the four generated clients (`getApiSystemUpdate`,
// `postApiSystemUpdateCheck`, `postApiSystemUpdateRun`, `getApiSystemUpdateLog`)
// replaced through tests/mock-module.ts; `state` below is the one body the fake
// `GET` serves, which a test changes the way the updater changes status.json.
// Failures are thrown shaped like the real client's: a `ResponseError` carrying
// `status` for an HTTP answer, a bare network error for no answer at all.
//
// Time is the virtual clock in tests/virtual-clock.ts, because the behaviour
// under test is *about* time — a 2 s poll, backoff, a 120 s check window, a
// five-minute restart window — and `Date.now()` moves with it, so the page's
// arithmetic and its timers agree.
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
import { mockModule } from './mock-module'
import {
  availableCheck,
  iso,
  makeCheck,
  makeRun,
  makeState,
  networkError,
  RUN_ID,
  responseError,
  SHA_LATEST,
} from './update-state-fixtures'
import { createVirtualClock } from './virtual-clock'

type State = ReturnType<typeof makeState>

// --- the server ------------------------------------------------------------------

/** What the fake `GET` serves, and what the fake POSTs change. */
let state: State
/** When set, the next reads fail with whatever it returns, until it returns null. */
let getFailure: (() => unknown) | null
/** When set, the next reads wait for it before answering. */
let getHold: Promise<void> | null
let getTimes: number[]
let checkPosts: number
let runPosts: number
let runPostArgs: unknown[]
/** What `POST …/check` does: returns the state it answers with, or throws. */
let postCheck: () => State
/** What `POST …/run` does: returns the state it answers with, or throws. */
let postRun: () => State
let logLines: string[]

await mockModule('@/shared/api/generated/clients/getApiSystemUpdate', () => ({
  getApiSystemUpdate: async () => {
    getTimes.push(Date.now())
    await getHold
    const failure = getFailure?.()
    if (failure) throw failure
    return { data: structuredClone(state) }
  },
}))
await mockModule('@/shared/api/generated/clients/postApiSystemUpdateCheck', () => ({
  postApiSystemUpdateCheck: async () => {
    checkPosts += 1
    return { data: structuredClone(postCheck()) }
  },
}))
await mockModule('@/shared/api/generated/clients/postApiSystemUpdateRun', () => ({
  postApiSystemUpdateRun: async (...args: unknown[]) => {
    runPosts += 1
    runPostArgs = args
    return { data: structuredClone(postRun()) }
  },
}))
await mockModule('@/shared/api/generated/clients/getApiSystemUpdateLog', () => ({
  getApiSystemUpdateLog: async () => ({
    data: { runId: RUN_ID, lines: logLines, truncated: false },
  }),
}))

const { UpdatesPage } = await import('../src/features/updates')
const { pollDelayMs } = await import('../src/features/updates/lib/timing')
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

beforeEach(() => {
  clock.install()
  state = makeState({ check: availableCheck(), drain: { ...DRAIN, running: 0 } })
  getFailure = null
  getHold = null
  getTimes = []
  checkPosts = 0
  runPosts = 0
  runPostArgs = []
  logLines = ['updater: starting']
  postCheck = () => state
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
const status = () => container.querySelector('[aria-live="polite"]')?.textContent ?? ''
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

const running = (phase: string, overrides: Parameters<typeof makeRun>[0] = {}, rest: Partial<State> = {}) =>
  makeState({
    check: availableCheck(),
    drain: { ...DRAIN, running: 0 },
    run: makeRun({ state: 'running', phase, ...overrides }),
    ...rest,
  })

/** What the server says once an update to 1.5.190 has gone through. */
const afterSuccess = () =>
  makeState({
    current: { version: '1.5.190', sha: SHA_LATEST },
    check: makeCheck({
      state: 'up_to_date',
      checkedAt: iso(),
      current: { sha: SHA_LATEST, version: '1.5.190', branch: 'main' },
    }),
    run: makeRun({ state: 'succeeded', phase: 'done', finishedAt: iso() }),
  })

// --- the confirmation ------------------------------------------------------------

test('Update now asks first: the versions, the running-turn count, the 30 minutes, and the restart', async () => {
  state = makeState({ check: availableCheck(), drain: { ...DRAIN, running: 3 } })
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
  state = makeState({ check: availableCheck(), drain: { ...DRAIN, running: 1 } })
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
  state = makeState({ check: availableCheck(), drain: { ...DRAIN, running: 1 } })
  await mount()
  // A turn started while the page sat there.
  state = makeState({ check: availableCheck(), drain: { ...DRAIN, running: 4 } })
  await click(button('Update now'))
  await act(async () => {
    await clock.flush()
  })
  expect(dialogText()).toContain('4 agent turns are running right now.')
})

test('for an install that did not finish, the dialog says the installer runs again', async () => {
  state = makeState({ check: makeCheck({ state: 'install_incomplete' }) })
  await mount()
  await click(button('Update now'))
  expect(dialogText()).toContain('agentoo will run its installer again for v1.5.187.')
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
  state = makeState({ check: availableCheck(), drain: { ...DRAIN, running: 2 } })
  await mount()
  await click(button('Update now'))
  await click(dialogButton('Update now'))

  expect(runPosts).toBe(1)
  // POST /run takes no body: whatever the client was handed carries none.
  expect(JSON.stringify(runPostArgs)).not.toContain('body')
  expect(dialog()).toBeNull()
  expect(text()).toContain('Update requested. Waiting for the updater to start…')
  expect(button('Check for updates')).toBeUndefined()
  expect(button('Update now')).toBeUndefined()

  state = running('starting', { drain: null })
  await advance(2_000)
  expect(status()).toContain('Checking')
  expect(text()).toContain('From v1.5.187 to v1.5.190')

  const deadline = iso(25 * 60_000)
  state = running('waiting_for_turns', { drain: { running: 2, waiting: 1, deadline } })
  await advance(2_000)
  expect(status()).toContain('Waiting for 2 running turns')
  expect(text()).toContain('The updater stops waiting at')

  state = running('waiting_for_turns', { drain: { running: 1, waiting: 1, deadline } })
  await advance(2_000)
  expect(status()).toContain('Waiting for 1 running turn')

  state = running('installing', { step: 'backend', drain: null })
  await advance(2_000)
  expect(status()).toContain('Updating')
  expect(text()).toContain('Step: backend')

  state = running('migrating', { drain: null })
  await advance(2_000)
  expect(status()).toContain('Updating the database')

  state = running('restarting', { pastMigration: true })
  await advance(2_000)
  expect(status()).toContain('Restarting…')
  expect(alerts()).toEqual([])
})

test('the API going away for the restart reads as "Restarting…", with backoff, and then the result', async () => {
  state = running('restarting', { pastMigration: true })
  await mount()
  expect(status()).toContain('Restarting…')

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
  expect(status()).toContain('Restarting…')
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

test('the API coming back as succeeded: "Updated vX → vY", a Reload button, and the polling stops', async () => {
  state = running('restarting', { pastMigration: true })
  await mount()
  getFailure = () => networkError()
  await advance(20_000)
  expect(status()).toContain('Restarting…')

  getFailure = null
  state = afterSuccess()
  await advance(15_000)

  expect(text()).toContain('Updated v1.5.187 → v1.5.190')
  expect(button('Reload')).toBeDefined()
  expect(alerts()).toEqual([])
  // The check card is back, and already knows the new version is running.
  expect(text()).toContain("You're up to date (v1.5.190)")
  expect(button('Check for updates')).toBeDefined()

  // Done: nothing keeps asking.
  const settled = getTimes.length
  await advance(60_000)
  expect(getTimes.length).toBe(settled)
})

test('a restart that outlasts five minutes says so and names the log, but keeps trying', async () => {
  state = running('restarting', { pastMigration: true })
  await mount()
  getFailure = () => networkError()

  await advance(4 * 60_000 + 30_000)
  expect(text()).not.toContain('longer than expected')
  expect(status()).toContain('Restarting…')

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
// Redis restarts during `installing` (and `GET /api/system/update` answers 503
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

  expect(status()).toContain('Reconnecting…')
  expect(text()).toContain('agentoo restarts parts of itself during an update')
  expect(text()).not.toContain('agentoo is restarting')
  expect(text()).not.toContain('longer than expected')
  // Still the update it was following, with its versions.
  expect(text()).toContain('From v1.5.187 to v1.5.190')

  getFailure = null
  await advanceWithoutAlarm(20_000)
  expect(status()).toContain('Updating')
  expect(status()).not.toContain('Reconnecting')
  expect(text()).toContain('Step: backend')
  expect(text()).not.toContain('agentoo restarts parts of itself')
})

test('an outage before the restart that outlasts five minutes says so and names the log, but is still no error and keeps trying', async () => {
  state = running('installing', { step: 'backend' })
  await mount()
  getFailure = () => networkError()

  await advance(4 * 60_000 + 30_000)
  expect(status()).toContain('Reconnecting…')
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
  expect(status()).toContain('Restarting…')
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
  expect(status()).toContain('Checking')
  expect(text()).not.toContain('Reconnecting')
})

test('an outage with no update in flight is an error, and clears when the API is back', async () => {
  state = makeState({
    check: makeCheck({ state: 'up_to_date', checkedAt: iso(-10 * 60_000) }),
    run: makeRun({ state: 'succeeded', phase: 'done', finishedAt: iso(-3_600_000) }),
  })
  await mount()
  // A check is the reader's reason to be polling at all, with nothing else going on.
  postCheck = () => {
    state = requested({ run: state.run })
    return state
  }
  await click(button('Check for updates'))
  getFailure = () => networkError()
  await advance(10_000)

  expect(alerts().join(' ')).toContain("Can't reach agentoo")
  expect(text()).not.toContain('Reconnecting')
  expect(text()).not.toContain('agentoo is restarting')

  getFailure = null
  state = makeState({ check: availableCheck({ checkedAt: iso() }) })
  await advance(30_000)
  expect(alerts()).toEqual([])
  expect(text()).toContain('v1.5.190 is available')
})

test('a 500 during installing is the server answering, so it is an error even mid-update', async () => {
  state = running('installing', { step: 'backend' })
  await mount()
  getFailure = () => responseError(500, { error: 'boom' })
  await advance(10_000)
  expect(alerts().join(' ')).toContain("Can't reach agentoo")
  expect(text()).not.toContain('Reconnecting')
  // The last thing known is still shown beside it.
  expect(status()).toContain('Updating')
})

// --- the install lock --------------------------------------------------------------

test('waiting_for_lock reads "Waiting for another install or update to finish", then the refusal when the wait runs out', async () => {
  state = running('waiting_for_lock')
  await mount()
  expect(status()).toContain('Waiting for another install or update to finish')
  expect(alerts()).toEqual([])

  // The other install can take the API away while the updater waits.
  getFailure = () => networkError()
  await advanceWithoutAlarm(10_000)
  expect(status()).toContain('Reconnecting…')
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
  expect(status()).not.toContain('Waiting for another install')
})

test('opening the page while an update is already running follows it', async () => {
  state = running('installing', { step: 'frontend' })
  await mount()
  expect(status()).toContain('Updating')
  expect(text()).toContain('Step: frontend')
  expect(button('Update now')).toBeUndefined()

  const before = getTimes.length
  state = running('migrating')
  await advance(2_000)
  expect(getTimes.length).toBe(before + 1)
  expect(status()).toContain('Updating the database')
})

test('opening the page with nothing going on asks once and then leaves the server alone', async () => {
  state = makeState({ check: makeCheck({ state: 'up_to_date' }) })
  await mount()
  expect(getTimes).toHaveLength(1)
  await advance(60_000)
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
  state = makeState({ check: availableCheck(), run: previous })
  await mount()
  await click(button('Update now'))
  await click(dialogButton('Update now'))
  expect(text()).toContain('Update requested.')

  // The request file is gone and no new status exists yet.
  state = makeState({ check: availableCheck(), run: previous, runRequested: false })
  await advance(2_000)
  await advance(2_000)
  expect(text()).toContain('Update requested.')
  expect(text()).not.toContain("last week's failure")

  state = running('starting', { runId: '20261207T101500Z-bbbbbb' })
  await advance(2_000)
  expect(status()).toContain('Checking')
  expect(text()).not.toContain("last week's failure")
})

test('if no run ever appears, the page stops waiting after two minutes instead of spinning for ever', async () => {
  const previous = makeRun({
    runId: '20261201T080000Z-aaaaaa',
    state: 'failed',
    finishedAt: iso(-86_400_000),
    error: { code: 'install_failed', message: 'last week\'s failure' },
  })
  state = makeState({ check: availableCheck(), run: previous })
  await mount()
  await click(button('Update now'))
  await click(dialogButton('Update now'))
  state = makeState({ check: availableCheck(), run: previous, runRequested: false })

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
  expect(status()).toContain('Updating')
  expect(text()).toContain('Step: backend')
  expect(alerts()).toEqual([])
  expect(text()).not.toContain('already running')
})

test('a 409 for a request still waiting shows it as waiting', async () => {
  await mount()
  await click(button('Update now'))
  state = makeState({ check: availableCheck(), runRequested: true, runRequestedAt: iso(-1_000) })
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
    check: availableCheck(),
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
  expect(button('Update now')).toBeUndefined()
  expect(button('Check for updates')).toBeUndefined()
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

// --- a check that has to end in an answer ------------------------------------------

const requested = (overrides: Partial<State> = {}): State =>
  makeState({
    check: makeCheck({ state: 'up_to_date', checkedAt: iso(-10 * 60_000) }),
    checkRequested: true,
    checkRequestedAt: iso(),
    ...overrides,
  })

test('Check for updates asks, shows "Checking…", polls every two seconds, and ends on the answer', async () => {
  state = makeState({ check: makeCheck({ state: 'up_to_date', checkedAt: iso(-10 * 60_000) }) })
  await mount()
  expect(text()).toContain("You're up to date (v1.5.187)")

  postCheck = () => {
    state = requested()
    return state
  }
  await click(button('Check for updates'))
  expect(checkPosts).toBe(1)
  expect(text()).toContain('Checking for updates…')
  expect(text()).not.toContain("You're up to date")

  // The updater has picked it up and is working.
  state = makeState({
    check: makeCheck({ state: 'up_to_date', checkedAt: iso(-10 * 60_000), inProgress: true }),
  })
  const before = getTimes.length
  await advance(2_000)
  expect(getTimes.length).toBe(before + 1)
  expect(text()).toContain('Checking for updates…')

  // And it finished: a newer result than the click.
  state = makeState({ check: availableCheck({ checkedAt: iso() }) })
  await advance(2_000)
  expect(text()).toContain('v1.5.190 is available — 3 commits behind')
  expect(text()).not.toContain('Checking for updates…')
  expect(button('Update now')).toBeDefined()

  const settled = getTimes.length
  await advance(30_000)
  expect(getTimes.length).toBe(settled)
})

test('a result under 30 seconds old is reused: answered at once, with nothing to wait for', async () => {
  state = makeState({ check: makeCheck({ state: 'up_to_date', checkedAt: iso(-10_000) }) })
  await mount()
  // The server recorded nothing: no request file, not in progress.
  await click(button('Check for updates'))
  expect(checkPosts).toBe(1)
  expect(text()).toContain("You're up to date")
  expect(text()).not.toContain('Checking for updates…')

  const settled = getTimes.length
  await advance(30_000)
  expect(getTimes.length).toBe(settled)
})

test('a poll that lands between the updater taking the request and marking the check in progress is not an answer', async () => {
  state = makeState({ check: makeCheck({ state: 'up_to_date', checkedAt: iso(-10 * 60_000) }) })
  await mount()
  postCheck = () => {
    state = requested()
    return state
  }
  await click(button('Check for updates'))

  // The request file is gone; the check is not marked yet. Same old result.
  state = makeState({ check: makeCheck({ state: 'up_to_date', checkedAt: iso(-10 * 60_000) }) })
  await advance(2_000)
  expect(text()).toContain('Checking for updates…')

  state = makeState({ check: availableCheck({ checkedAt: iso() }) })
  await advance(2_000)
  expect(text()).toContain('v1.5.190 is available')
})

test('with the clocks skewed so no result ever looks newer, a quiet server still ends the wait', async () => {
  // The server's `checkedAt` is a day behind this browser's clock, so "newer
  // than the click" can never come true: the other way out has to work.
  const skewed = (inProgress = false) =>
    makeState({ check: availableCheck({ checkedAt: iso(-86_400_000), inProgress }) })
  state = skewed()
  await mount()
  postCheck = () => {
    state = { ...skewed(), checkRequested: true, checkRequestedAt: iso() }
    return state
  }
  await click(button('Check for updates'))
  expect(text()).toContain('Checking for updates…')

  state = skewed(true)
  await advance(2_000)
  expect(text()).toContain('Checking for updates…')

  state = skewed(false)
  await advance(2_000)
  await advance(2_000)
  expect(text()).not.toContain('Checking for updates…')
  expect(text()).toContain('v1.5.190 is available')
})

test('after two minutes without an answer it says "Check did not finish", and the button works again', async () => {
  state = makeState({ check: makeCheck({ state: 'up_to_date', checkedAt: iso(-10 * 60_000) }) })
  await mount()
  postCheck = () => {
    state = requested()
    return state
  }
  await click(button('Check for updates'))

  await advance(110_000)
  expect(text()).toContain('Checking for updates…')
  expect(text()).not.toContain('Check did not finish')

  await advance(15_000)
  expect(text()).toContain('Check did not finish')
  expect(text()).not.toContain('Checking for updates…')
  // The request has been sitting there for two minutes: the updater is not reading it.
  expect(text()).toContain("The updater isn't picking requests up")
  expect((button('Check for updates') as HTMLButtonElement).disabled).toBe(false)

  // Asking again starts over.
  const posts = checkPosts
  await click(button('Check for updates'))
  expect(checkPosts).toBe(posts + 1)
  expect(text()).not.toContain('Check did not finish')
})

test('a check that fails on the server is shown with the updater\'s message', async () => {
  await mount()
  postCheck = () => {
    state = makeState({
      check: makeCheck({
        state: 'error',
        checkedAt: iso(1_000),
        error: { code: 'fetch_failed', message: 'Could not reach github.com' },
      }),
    })
    return state
  }
  await click(button('Check for updates'))
  expect(text()).toContain('Could not reach github.com')
  expect(text()).not.toContain('Checking for updates…')
})

test('a rejected request for a check shows why, and re-reads the state', async () => {
  await mount()
  const before = getTimes.length
  postCheck = () => {
    state = makeState({
      supported: false,
      unsupportedReason: 'Updates are turned off here.',
      check: null,
    })
    throw responseError(503, { error: 'Updates are not available', code: 'update_unsupported' })
  }
  await click(button('Check for updates'))
  await act(async () => {
    await clock.flush()
  })
  expect(getTimes.length).toBeGreaterThan(before)
  expect(text()).toContain('Updates are turned off here.')
  expect(button('Check for updates')).toBeUndefined()
})

test('a check someone else started (the updater\'s hourly one) is followed too', async () => {
  state = makeState({
    check: makeCheck({ state: 'up_to_date', checkedAt: iso(-3_600_000), inProgress: true }),
  })
  await mount()
  expect(text()).toContain('Checking for updates…')

  state = makeState({ check: availableCheck({ checkedAt: iso() }) })
  await advance(2_000)
  expect(text()).toContain('v1.5.190 is available')
})

// --- loading ---------------------------------------------------------------------

test('a state that cannot be loaded shows why, retries by itself, and fills in when the server answers', async () => {
  getFailure = () => responseError(500, { error: 'The update state could not be read' })
  await mount()
  expect(alerts().join(' ')).toContain('The update state could not be read')
  expect(button('Check for updates')).toBeUndefined()

  getFailure = null
  await advance(10_000)
  expect(alerts()).toEqual([])
  expect(text()).toContain('v1.5.190 is available')
})

test('while the first read is in flight there is a loading state, not a blank page', async () => {
  let release: () => void = () => {}
  getHold = new Promise<void>((resolve) => {
    release = resolve
  })
  await mount()
  expect(container.querySelector('[role="status"]')?.textContent).toContain('Loading')
  expect(button('Check for updates')).toBeUndefined()

  release()
  await act(async () => {
    await clock.flush()
  })
  expect(text()).toContain('v1.5.190 is available')
})

// --- the README ------------------------------------------------------------------

test('"Open the instructions" opens the README in a drawer, and it closes again', async () => {
  await mount()
  expect(document.querySelector('[data-slot="drawer-popup"]')).toBeNull()
  await click(button('Open the instructions'))
  await act(async () => {
    await clock.flush()
  })
  const drawer = document.querySelector('[data-slot="drawer-popup"]')
  expect(drawer).not.toBeNull()
  expect(drawer?.textContent).toContain('Updating agentoo')
  expect([...(drawer?.querySelectorAll('h1, h2, h3') ?? [])].map((h) => h.textContent?.trim())).toContain('Install')
})

// --- a run that ended badly, seen cold -----------------------------------------------

test('opening the page after a failed update shows it, with the log, and does not poll', async () => {
  state = makeState({
    check: makeCheck({ state: 'install_incomplete' }),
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
  // …and the check card beside it offers to run the installer again.
  expect(text()).toContain('The last update did not finish installing')
  expect(button('Update now')).toBeDefined()

  const settled = getTimes.length
  await advance(60_000)
  expect(getTimes.length).toBe(settled)
})
