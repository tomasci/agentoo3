// Independent verification of the combined System → Updates page after main's
// update check and this branch's update run were merged: main's check
// (GET /api/updates) decides whether there is anything to install, the run state
// (GET /api/updates/run) decides whether this install can install it and whether
// a run is in flight. Update now must exist only where all three agree.
//
// Also: what the page shows the moment a watched update ends, and which caches
// that ending invalidates.
//
// Harness as tests/update-run-flow.test.tsx: generated clients replaced through
// tests/mock-module.ts, the virtual clock, a private i18n instance.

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
  responseError,
  SHA_LATEST,
} from './update-state-fixtures'
import { createVirtualClock } from './virtual-clock'

type State = ReturnType<typeof makeState>

let state: State
let status: UpdateStatus
let runFailure: (() => unknown) | null
let statusFailure: (() => unknown) | null
/** When set, GET /updates waits on it before answering. */
let statusHold: Promise<void> | null
let statusReads: number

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
    const failure = runFailure?.()
    if (failure) throw failure
    return { data: structuredClone(state) }
  },
}))
await mockModule('@/shared/api/generated/clients/postApiUpdatesRun', () => ({
  postApiUpdatesRun: async () => {
    state = { ...state, runRequested: true, runRequestedAt: iso() }
    return { data: structuredClone(state) }
  },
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
const NOTIFICATIONS_KEY = getApiNotificationsQueryKey()

beforeEach(() => {
  clock.install()
  status = makeStatus()
  state = makeState()
  runFailure = null
  statusFailure = null
  statusHold = null
  statusReads = 0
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
  await flush()
}
async function flush() {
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
const destructiveAlerts = () =>
  [...document.body.querySelectorAll('[role="alert"]')]
    .filter((a) => (a.getAttribute('class') ?? '').includes('text-destructive'))
    .map((a) => a.textContent ?? '')
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
const commands = () => [...container.querySelectorAll('code')].map((c) => c.textContent)

const fresh = () => makeRun({ state: 'running', phase: 'installing' })
const stale = () => makeRun({ state: 'running', stale: true, heartbeatAt: iso(-10 * 60_000) })
const failed = () =>
  makeRun({
    state: 'failed',
    phase: 'done',
    finishedAt: iso(-60_000),
    error: { code: 'fetch_failed', message: 'could not fetch' },
  })
const oldSuccess = () =>
  makeRun({ state: 'succeeded', phase: 'done', finishedAt: iso(-86_400_000) })

// ============================================== when Update now is offered ====

describe('Update now: only when a release is out, this install can update itself, and no run is in flight', () => {
  const runs: [label: string, run: () => Partial<State>, inFlight: boolean][] = [
    ['no run yet', () => ({}), false],
    ['a request waiting for the updater', () => ({ runRequested: true, runRequestedAt: iso() }), true],
    ['a run in progress', () => ({ run: fresh() }), true],
    ['a stale run (the updater died)', () => ({ run: stale() }), false],
    ['a failed earlier run', () => ({ run: failed() }), false],
    ['an earlier successful run', () => ({ run: oldSuccess() }), false],
  ]
  const cases: [string, boolean, boolean, () => Partial<State>, boolean][] = []
  for (const available of [true, false]) {
    for (const supported of [true, false]) {
      for (const [label, run, inFlight] of runs) {
        cases.push([label, available, supported, run, available && supported && !inFlight])
      }
    }
  }

  test.each(cases)(
    '%s, updateAvailable=%p, supported=%p',
    async (_label, available, supported, run, offered) => {
      status = available
        ? makeStatus()
        : makeStatus({ currentVersion: '1.5.190', latestVersion: '1.5.190', updateAvailable: false })
      state = makeState({
        supported,
        unsupportedReason: supported ? null : 'The update trigger directory does not exist.',
        ...run(),
      })
      await mount()
      expect(button('Update now') !== undefined).toBe(offered)
      // The check half of the page is there whatever the run says.
      expect(button('Check now') !== undefined).toBe(true)
    },
  )

  test('a status that cannot be loaded (500) offers no Update now, whatever the run state says', async () => {
    statusFailure = () => responseError(500, { error: 'status exploded' })
    await mount()
    expect(button('Update now')).toBeUndefined()
    expect(destructiveAlerts().join(' ')).toContain('status exploded')
  })

  test('a run state that cannot be loaded offers no Update now, whatever the status says', async () => {
    runFailure = () => responseError(500, { error: 'run state exploded' })
    await mount()
    expect(button('Update now')).toBeUndefined()
    expect(destructiveAlerts().join(' ')).toContain('run state exploded')
  })
})

// ======================================================= unsupported ====

describe('an install that cannot update itself', () => {
  test('shows the reason and the terminal fallback, and no button, even with a release out', async () => {
    state = makeState({
      supported: false,
      unsupportedReason:
        'In-app updates are turned off on this install, or the updater is not installed.',
    })
    await mount()
    expect(button('Update now')).toBeUndefined()
    expect(text()).toContain(en.updates.unsupported.title)
    expect(text()).toContain('In-app updates are turned off on this install')
    expect(text()).toContain(en.updates.unsupported.terminal)
    expect(commands()).toContain('sudo /opt/agentoo/install.sh')
    // The unsupported note is information, not an error.
    expect(destructiveAlerts()).toEqual([])
    // How to update becomes the primary action.
    expect(button('How to update')).toBeDefined()
  })

  test('a null reason still shows the fallback, with no empty line or "null"', async () => {
    state = makeState({ supported: false, unsupportedReason: null })
    await mount()
    expect(text()).toContain(en.updates.unsupported.terminal)
    expect(text()).not.toContain('null')
    expect(commands()).toContain('sudo /opt/agentoo/install.sh')
  })

  test('up to date and unsupported: still says why it could not update, and offers no button', async () => {
    status = makeStatus({ currentVersion: '1.5.190', latestVersion: '1.5.190', updateAvailable: false })
    state = makeState({ supported: false, unsupportedReason: 'no trigger directory' })
    await mount()
    expect(button('Update now')).toBeUndefined()
    expect(text()).toContain('no trigger directory')
  })
})

// ============================================ the alarm detector itself ====

test('positive control: with no update in flight, the server going away IS a destructive alert', async () => {
  await mount()
  expect(destructiveAlerts()).toEqual([])
  runFailure = () => networkError()
  statusFailure = () => networkError()
  await advance(70_000)
  expect(destructiveAlerts().length).toBeGreaterThan(0)
})

// ======================================= the moment a watched update ends ====

describe('the moment a watched update ends', () => {
  /** An update in progress whose minute status poll failed during the outage. */
  async function updateThroughOutage() {
    state = makeState({ run: makeRun({ state: 'running', phase: 'installing', step: 'backend' }) })
    await mount()
    runFailure = () => networkError()
    statusFailure = () => networkError()
    await advance(70_000)
    expect(destructiveAlerts()).toEqual([])
    runFailure = null
    statusFailure = null
  }
  const success = () => {
    status = makeStatus({ currentVersion: '1.5.190', latestVersion: '1.5.190', updateAvailable: false })
    return makeState({
      current: { version: '1.5.190', sha: SHA_LATEST },
      run: makeRun({ state: 'succeeded', phase: 'done', finishedAt: iso() }),
    })
  }

  test('the status and the bell feed are invalidated: the status is re-read and the feed is marked', async () => {
    await updateThroughOutage()
    const before = statusReads
    state = success()
    await advance(4_000)
    expect(text()).toContain('Updated v1.5.187 → v1.5.190')
    expect(statusReads).toBeGreaterThan(before)
    expect(client.getQueryState(NOTIFICATIONS_KEY)?.isInvalidated).toBe(true)
    expect(button('Update now')).toBeUndefined()
    expect(destructiveAlerts()).toEqual([])
  })

  test('a run that was already over when the page opened invalidates nothing', async () => {
    state = makeState({ run: oldSuccess() })
    await mount()
    const reads = statusReads
    await advance(10_000)
    expect(statusReads).toBe(reads)
    expect(client.getQueryState(NOTIFICATIONS_KEY)?.isInvalidated).toBe(false)
  })

  test('while the re-read of the status is still in flight, the success is not shown beside a "could not load" alarm', async () => {
    // The status poll failed during the restart, so the status query is in
    // error when the run comes back as succeeded. The run's end invalidates it,
    // and until that re-read answers the query is still in error. The page
    // must not, for that moment, put a destructive alert next to "Updated".
    await updateThroughOutage()
    let release: () => void = () => {}
    statusHold = new Promise<void>((resolve) => {
      release = resolve
    })
    state = success()
    await advance(4_000)
    expect(text()).toContain('Updated v1.5.187 → v1.5.190')
    const during = destructiveAlerts()
    release()
    await flush()
    expect(destructiveAlerts()).toEqual([])
    expect(during).toEqual([])
  })
})
