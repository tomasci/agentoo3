// Independent verification that System → Updates survives the restart an update
// causes, followed the way a person sees it: one page, mounted once, from the
// click to the result, with the server scripted the way the updater and the
// installer really move status.json (scripts/68-setup-backend.sh writes
// `migrating`, then `restarting`, then restarts the API one daemon-reload and
// three `enable --now` later).
//
// The page reads two endpoints of the same server: GET /api/updates (the
// backend's own release check, polled once a minute) and GET /api/updates/run
// (the run, polled every two seconds while one is in flight). A restart takes
// both away at once, so the outage is scripted on both, and on each alone.
//
// Same harness as update-run-flow.test.tsx: the generated clients replaced
// through mock-module.ts, the virtual clock, a private i18n instance.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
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
  PLACEHOLDER_RUN_FIELDS,
  responseError,
  SHA_LATEST,
} from './update-state-fixtures'
import { createVirtualClock } from './virtual-clock'

type State = ReturnType<typeof makeState>

let state: State
let status: UpdateStatus
let runFailure: (() => unknown) | null
let statusFailure: (() => unknown) | null
let runTimes: number[]
let statusReads: number
let postRun: () => State

await mockModule('@/shared/api/generated/clients/getApiUpdates', () => ({
  getApiUpdates: async () => {
    statusReads += 1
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
    runTimes.push(Date.now())
    const failure = runFailure?.()
    if (failure) throw failure
    return { data: structuredClone(state) }
  },
}))
await mockModule('@/shared/api/generated/clients/postApiUpdatesRun', () => ({
  postApiUpdatesRun: async () => ({ data: structuredClone(postRun()) }),
}))
await mockModule('@/shared/api/generated/clients/getApiUpdatesRunLog', () => ({
  getApiUpdatesRunLog: async () => ({ data: { runId: 'x', lines: [], truncated: false } }),
}))

const { UpdatesPage } = await import('../src/features/updates')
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
const DRAIN = { active: false, owner: null, reason: null, startedAt: null, waiting: 0, running: 0 }
const NOTIFICATIONS_KEY = getApiNotificationsQueryKey()

beforeEach(() => {
  clock.install()
  status = makeStatus()
  state = makeState({ drain: DRAIN })
  runFailure = null
  statusFailure = null
  runTimes = []
  statusReads = 0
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
  client?.clear()
  clock.uninstall()
  document.body.innerHTML = ''
})

async function mount() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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

const text = () => container.textContent ?? ''
const progress = () => container.querySelector('[aria-live="polite"]')?.textContent ?? ''
/** Alerts drawn in the destructive variant: the page saying something went wrong. */
const destructiveAlerts = () =>
  [...document.body.querySelectorAll('[role="alert"]')]
    .filter((a) => (a.getAttribute('class') ?? '').includes('text-destructive'))
    .map((a) => a.textContent ?? '')
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
const dialogButton = (label: string) =>
  [...(document.body.querySelector('[role="alertdialog"]')?.querySelectorAll('button') ?? [])].find(
    (b) => b.textContent?.trim() === label,
  )
async function click(el: Element | undefined) {
  if (!el) throw new Error('no such button')
  await act(async () => {
    ;(el as HTMLElement).click()
    await clock.flush()
  })
}

/** Error-looking things that must never be on screen while an update is going well. */
function expectNoErrorState(where: string) {
  const shown = text()
  const problems = [
    ...destructiveAlerts().map((a) => `alert: ${a}`),
    ...[
      "Can't reach agentoo",
      en.updates.page.loadFailed,
      en.updates.connectionLost,
      'The update failed',
      'did not',
      'stopped reporting',
    ]
      .filter((s) => shown.includes(s))
      .map((s) => `text: ${s}`),
  ]
  if (problems.length) throw new Error(`${where}: ${problems.join(' | ')}`)
}

/** Advance in poll-sized slices, checking the page at every step. */
async function advanceChecking(ms: number, where: string) {
  for (let t = 0; t < ms; t += 1_000) {
    await act(async () => {
      await clock.advance(1_000)
    })
    expectNoErrorState(`${where} +${t + 1_000}ms`)
  }
}

const running = (phase: string, o: Parameters<typeof makeRun>[0] = {}) =>
  makeState({ drain: DRAIN, run: makeRun({ state: 'running', phase, ...o }) })

const afterSuccess = () => {
  status = makeStatus({
    currentVersion: '1.5.190',
    latestVersion: '1.5.190',
    updateAvailable: false,
    lastCheckedAt: iso(),
  })
  return makeState({
    current: { version: '1.5.190', sha: SHA_LATEST },
    run: makeRun({ state: 'succeeded', phase: 'done', pastMigration: true, finishedAt: iso() }),
  })
}

/** The restart outage, as a proxy in front of a restarting API presents it. */
function outage() {
  const seq = [
    () => responseError(502, { error: 'Bad gateway' }),
    () => networkError(),
    () => networkError(),
    () => responseError(503, { error: 'Service unavailable' }),
    () => responseError(504),
    () => networkError(),
    () => responseError(502),
  ]
  let i = 0
  return () => seq[i++ % seq.length]?.()
}

type Down = 'both' | 'run only' | 'status only'
function takeDown(which: Down) {
  if (which !== 'status only') runFailure = outage()
  if (which !== 'run only') statusFailure = outage()
}
function bringBack() {
  runFailure = null
  statusFailure = null
}

describe.each(['both', 'run only', 'status only'] as Down[])('outage on %s', (which) => {
  test('one page, one update: requested → draining → restarting → 90 s of 502s and no answer → succeeded, never an error, Reload offered', async () => {
    await mount()
    await click(button('Update now'))
    await click(dialogButton('Update now'))
    expect(text()).toContain('Update requested.')

    state = running('starting', { drain: null })
    await advanceChecking(2_000, 'starting')
    const deadline = iso(25 * 60_000)
    state = running('draining', { drain: null })
    await advanceChecking(2_000, 'draining')
    state = running('waiting_for_turns', { drain: { running: 1, waiting: 2, deadline } })
    await advanceChecking(4_000, 'waiting_for_turns')
    expect(progress()).toContain('Waiting for 1 running turn')
    state = running('installing', { step: 'backend', drain: null })
    await advanceChecking(2_000, 'installing')
    state = running('migrating', { step: 'backend', pastMigration: true })
    await advanceChecking(2_000, 'migrating')
    state = running('restarting', { step: 'backend', pastMigration: true })
    await advanceChecking(2_000, 'restarting')
    expect(progress()).toContain('Restarting…')

    // 90 s covers at least one of the status read's minute polls.
    const statusBefore = statusReads
    takeDown(which)
    await advanceChecking(90_000, 'outage')
    expect(statusReads).toBeGreaterThan(statusBefore)
    if (which !== 'status only') expect(progress()).toContain('Restarting…')

    bringBack()
    state = running('verifying', { pastMigration: true })
    await advanceChecking(16_000, 'verifying')
    state = running('resuming', { pastMigration: true })
    await advanceChecking(4_000, 'resuming')
    state = afterSuccess()
    await advanceChecking(4_000, 'succeeded')

    expect(text()).toContain('Updated v1.5.187 → v1.5.190')
    expect(button('Reload')).toBeDefined()
    expect(button('Update now')).toBeUndefined()
    const settled = runTimes.length
    await act(async () => {
      await clock.advance(60_000)
    })
    expect(runTimes.length).toBe(settled)
  })

  test('the API is restarted between two polls: the last phase the page saw is migrating, and the outage is still not an error', async () => {
    // 68-setup-backend.sh writes `restarting` and restarts the API about a second
    // later; with a 2 s poll the page often never sees `restarting`. Past the
    // migration, an unreachable API is the restart, not a fault.
    state = running('migrating', { step: 'backend', pastMigration: true })
    await mount()
    expect(progress()).toContain('Updating the database')

    takeDown(which)
    await advanceChecking(70_000, 'outage after migrating')

    bringBack()
    state = afterSuccess()
    await advanceChecking(16_000, 'back')
    expect(text()).toContain('Updated v1.5.187 → v1.5.190')
    expect(button('Reload')).toBeDefined()
  })

  test('during installing (Redis restarted, nginx reloaded) the outage is no error either', async () => {
    state = running('installing', { step: 'backend' })
    await mount()
    takeDown(which)
    await advanceChecking(70_000, 'outage during installing')
    bringBack()
    await advanceChecking(4_000, 'back during installing')
    expect(progress()).toContain('Updating')
  })
})

test('a run with placeholder revisions (no readable config) never shows 0.0.0 or forty zeros at any point of its life', async () => {
  state = makeState({ drain: DRAIN, runRequested: true, runRequestedAt: iso() })
  await mount()
  const seen: string[] = []
  for (const phase of ['starting', 'fetching']) {
    state = makeState({ drain: DRAIN, run: makeRun({ state: 'running', phase, ...PLACEHOLDER_RUN_FIELDS }) })
    await act(async () => {
      await clock.advance(2_000)
    })
    seen.push(text())
  }
  state = makeState({
    drain: DRAIN,
    run: makeRun({
      state: 'refused',
      phase: 'done',
      finishedAt: iso(),
      ...PLACEHOLDER_RUN_FIELDS,
      error: { code: 'untrusted_config', message: '/etc/agentoo/update.conf is not owned by uid 0' },
    }),
  })
  await act(async () => {
    await clock.advance(2_000)
  })
  seen.push(text())
  for (const t of seen) {
    expect(t).not.toContain('0.0.0')
    expect(t).not.toContain('0000000')
  }
  expect(text()).toContain('/etc/agentoo/update.conf is not owned by uid 0')
})

test('a 409 on Update now shows the run already going (waiting for turns), with no error, and keeps following it', async () => {
  await mount()
  await click(button('Update now'))
  state = running('waiting_for_turns', { drain: { running: 2, waiting: 0, deadline: iso(60_000) } })
  postRun = () => {
    throw responseError(409, { error: 'An update is already running', code: 'update_running' })
  }
  await click(dialogButton('Update now'))
  await act(async () => {
    await clock.flush()
  })
  expectNoErrorState('after 409')
  expect(progress()).toContain('Waiting for 2 running turns')
  state = running('restarting', { pastMigration: true })
  await advanceChecking(4_000, 'after 409, restarting')
  expect(progress()).toContain('Restarting…')
})

test('a stale trigger shows the "isn\'t picking requests up" hint, and a fresh one does not', async () => {
  state = makeState({ drain: DRAIN, runRequested: true, runRequestedAt: iso(-30_000) })
  await mount()
  expect(text()).not.toContain("isn't picking requests up")
  state = makeState({ drain: DRAIN, runRequested: true, runRequestedAt: iso(-90_000) })
  await act(async () => {
    await clock.advance(2_000)
  })
  expect(text()).toContain("The updater isn't picking requests up")
})
