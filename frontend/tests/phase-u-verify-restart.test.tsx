// Independent verification that System → Updates survives the restart an update
// causes, followed the way a person sees it: one page, mounted once, from the
// click to the result, with the server scripted the way the updater and the
// installer really move status.json (scripts/68-setup-backend.sh writes
// `migrating`, then `restarting`, then restarts the API one daemon-reload and
// three `enable --now` later).
//
// Same harness as update-run-flow.test.tsx: the generated clients replaced
// through mock-module.ts, the virtual clock, a private i18n instance.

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
  PLACEHOLDER_RUN_FIELDS,
  responseError,
  SHA_LATEST,
} from './update-state-fixtures'
import { createVirtualClock } from './virtual-clock'

type State = ReturnType<typeof makeState>

let state: State
let getFailure: (() => unknown) | null
let getTimes: number[]
let postRun: () => State

await mockModule('@/shared/api/generated/clients/getApiSystemUpdate', () => ({
  getApiSystemUpdate: async () => {
    getTimes.push(Date.now())
    const failure = getFailure?.()
    if (failure) throw failure
    return { data: structuredClone(state) }
  },
}))
await mockModule('@/shared/api/generated/clients/postApiSystemUpdateCheck', () => ({
  postApiSystemUpdateCheck: async () => ({ data: structuredClone(state) }),
}))
await mockModule('@/shared/api/generated/clients/postApiSystemUpdateRun', () => ({
  postApiSystemUpdateRun: async () => ({ data: structuredClone(postRun()) }),
}))
await mockModule('@/shared/api/generated/clients/getApiSystemUpdateLog', () => ({
  getApiSystemUpdateLog: async () => ({ data: { runId: 'x', lines: [], truncated: false } }),
}))

const { UpdatesPage } = await import('../src/features/updates')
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

beforeEach(() => {
  clock.install()
  state = makeState({ check: availableCheck(), drain: DRAIN })
  getFailure = null
  getTimes = []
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
const status = () => container.querySelector('[aria-live="polite"]')?.textContent ?? ''
/** Every alert on the page that reads as something having gone wrong. */
const errorAlerts = () =>
  [...container.querySelectorAll('[role="alert"], [data-variant="destructive"]')].map(
    (a) => a.textContent ?? '',
  )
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
    ...errorAlerts().map((a) => `alert: ${a}`),
    ...["Can't reach agentoo", 'The update failed', 'did not', 'stopped reporting']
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
  makeState({ check: availableCheck(), drain: DRAIN, run: makeRun({ state: 'running', phase, ...o }) })

const afterSuccess = () =>
  makeState({
    current: { version: '1.5.190', sha: SHA_LATEST },
    check: makeCheck({ state: 'up_to_date', checkedAt: iso(), current: { sha: SHA_LATEST, version: '1.5.190', branch: 'main' } }),
    run: makeRun({ state: 'succeeded', phase: 'done', pastMigration: true, finishedAt: iso() }),
  })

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

test('one page, one update: requested → draining → restarting → 502s and no answer for 90 s → succeeded, never an error, Reload offered', async () => {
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
  expect(status()).toContain('Waiting for 1 running turn')
  state = running('installing', { step: 'backend', drain: null })
  await advanceChecking(2_000, 'installing')
  state = running('migrating', { step: 'backend', pastMigration: true })
  await advanceChecking(2_000, 'migrating')
  state = running('restarting', { step: 'backend', pastMigration: true })
  await advanceChecking(2_000, 'restarting')
  expect(status()).toContain('Restarting…')

  getFailure = outage()
  await advanceChecking(90_000, 'outage')
  expect(status()).toContain('Restarting…')

  // the new API is up, the updater is still verifying, then resuming
  getFailure = null
  state = running('verifying', { pastMigration: true })
  await advanceChecking(16_000, 'verifying')
  state = running('resuming', { pastMigration: true })
  await advanceChecking(4_000, 'resuming')
  state = afterSuccess()
  await advanceChecking(4_000, 'succeeded')

  expect(text()).toContain('Updated v1.5.187 → v1.5.190')
  expect(button('Reload')).toBeDefined()
  const settled = getTimes.length
  await act(async () => {
    await clock.advance(60_000)
  })
  expect(getTimes.length).toBe(settled)
})

test('the API is restarted between two polls: the last phase the page saw is migrating, and the outage is still not an error', async () => {
  // 68-setup-backend.sh writes `restarting` and restarts the API about a second
  // later; with a 2 s poll the page often never sees `restarting`. Past the
  // migration, an unreachable API is the restart, not a fault.
  state = running('migrating', { step: 'backend', pastMigration: true })
  await mount()
  expect(status()).toContain('Updating the database')

  getFailure = outage()
  await advanceChecking(30_000, 'outage after migrating')

  getFailure = null
  state = afterSuccess()
  await advanceChecking(16_000, 'back')
  expect(text()).toContain('Updated v1.5.187 → v1.5.190')
  expect(button('Reload')).toBeDefined()
})

test('a run with placeholder revisions (no readable config) never shows 0.0.0 or forty zeros at any point of its life', async () => {
  state = makeState({ check: availableCheck(), drain: DRAIN, runRequested: true, runRequestedAt: iso() })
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
  expect(status()).toContain('Waiting for 2 running turns')
  state = running('restarting', { pastMigration: true })
  await advanceChecking(4_000, 'after 409, restarting')
  expect(status()).toContain('Restarting…')
})

test('a stale trigger shows the "isn\'t picking requests up" hint, and a fresh one does not', async () => {
  state = makeState({ check: availableCheck(), drain: DRAIN, runRequested: true, runRequestedAt: iso(-30_000) })
  await mount()
  expect(text()).not.toContain("isn't picking requests up")
  state = makeState({ check: availableCheck(), drain: DRAIN, runRequested: true, runRequestedAt: iso(-90_000) })
  await act(async () => {
    await clock.advance(2_000)
  })
  expect(text()).toContain("The updater isn't picking requests up")
  // a stale *check* request says the same
  state = makeState({ check: availableCheck(), drain: DRAIN, checkRequested: true, checkRequestedAt: iso(-90_000) })
  await act(async () => {
    await clock.advance(2_000)
  })
  expect(text()).toContain("The updater isn't picking requests up")
})
