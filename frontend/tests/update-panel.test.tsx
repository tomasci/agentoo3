// The Updates page's update run for one state, with no polling and no fetching
// of its own: `UpdatePanel` is the run state laid out, so every state the
// updater can report is rendered here from a plain object — a request nothing
// picked up, every way a run can end (including the failure past the database
// migration), every phase of one in flight, and the placeholders the updater
// writes when it could not read its config, which must never be printed. The
// button that starts an update and the notice that stands in for it on an
// install that cannot (components/update-now.tsx) are rendered here too.
//
// The only network is the log tail a finished-badly run shows, and that is the
// generated `getApiUpdatesRunLog` client replaced through tests/mock-module.ts.
//
// Rendered inside a private `I18nextProvider` with the real en.json (and
// ru.json for the Russian cases) rather than the app's global i18next
// singleton: that singleton is a process-wide side effect whichever test file
// reaches it first initialises for every file after it.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import i18next from 'i18next'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { mockModule } from './mock-module'
import {
  iso,
  makeRun,
  makeState,
  PLACEHOLDER_RUN_FIELDS,
  RUN_ID,
  ZEROS,
} from './update-state-fixtures'

// --- the log tail ----------------------------------------------------------------

let logCalls: { query?: { runId?: string; lines?: number } }[] = []
let logAnswer: () => Promise<{ runId: string; lines: string[]; truncated: boolean }> = async () => ({
  runId: RUN_ID,
  lines: [],
  truncated: false,
})

await mockModule('@/shared/api/generated/clients/getApiUpdatesRunLog', () => ({
  getApiUpdatesRunLog: async (options: { query?: { runId?: string; lines?: number } }) => {
    logCalls.push(options)
    return { data: await logAnswer() }
  },
}))

const { UpdatePanel } = await import('../src/features/updates/components/update-panel')
const { UpdateNowButton, UpdateUnsupported } = await import(
  '../src/features/updates/components/update-now'
)
const { runView } = await import('../src/features/updates/lib/run-view')
const en = (await import('../src/shared/i18n/locales/en.json')).default
const ru = (await import('../src/shared/i18n/locales/ru.json')).default

const enI18n = i18next.createInstance()
await enI18n.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
})
const ruI18n = i18next.createInstance()
await ruI18n.init({
  lng: 'ru',
  fallbackLng: 'en',
  resources: { ru: { translation: ru }, en: { translation: en } },
  interpolation: { escapeValue: false },
})

type State = ReturnType<typeof makeState>
type Props = Parameters<typeof UpdatePanel>[0]

let container: HTMLDivElement
let root: Root | null = null
let client: QueryClient
let calls: string[] = []

beforeEach(() => {
  logCalls = []
  calls = []
  logAnswer = async () => ({ runId: RUN_ID, lines: [], truncated: false })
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
  document.body.innerHTML = ''
})

async function render(
  state: State,
  extra: Partial<Props> = {},
  i18n: typeof enI18n = enI18n,
) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const props: Props = {
    state,
    view: runView(state, false),
    connection: { kind: 'online' },
    ...extra,
  }
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>
          <UpdatePanel {...props} />
        </QueryClientProvider>
      </I18nextProvider>,
    )
  })
  // The log tail is a query; a few real turns let it resolve and render.
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
  }
}

const text = () => container.textContent ?? ''
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
const click = async (el: Element | undefined) => {
  if (!el) throw new Error('no such button')
  await act(async () => {
    ;(el as HTMLElement).click()
  })
}
const commands = () => [...container.querySelectorAll('code')].map((c) => c.textContent)

// --- Update now, and what stands in for it --------------------------------------

async function renderNode(node: React.ReactNode, i18n: typeof enI18n = enI18n) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={client}>{node}</QueryClientProvider>
      </I18nextProvider>,
    )
  })
}

test('the Update now button asks for the update when clicked', async () => {
  await renderNode(<UpdateNowButton onClick={() => void calls.push('update')} />)
  await click(button('Update now'))
  expect(calls).toEqual(['update'])
})

test('unsupported: the reason and the terminal fallback', async () => {
  await renderNode(<UpdateUnsupported reason="Updates are turned off here (UPDATE_ENABLE=0)." />)
  expect(text()).toContain("Updating from here isn't available")
  expect(text()).toContain('Updates are turned off here (UPDATE_ENABLE=0).')
  expect(commands()).toContain('sudo /opt/agentoo/install.sh')
  expect(button('Update now')).toBeUndefined()
})

test('unsupported with no reason on record still names the terminal route', async () => {
  await renderNode(<UpdateUnsupported reason={null} />)
  expect(text()).toContain("Updating from here isn't available")
  expect(commands()).toEqual(['sudo /opt/agentoo/install.sh'])
})

test('ru: Update now and the unsupported notice are in Russian, with the same command', async () => {
  await renderNode(
    <>
      <UpdateNowButton onClick={() => {}} />
      <UpdateUnsupported reason="off" />
    </>,
    ruI18n,
  )
  expect(button('Обновить сейчас')).toBeDefined()
  expect(text()).toContain('Обновление отсюда недоступно')
  expect(commands()).toContain('sudo /opt/agentoo/install.sh')
})

// --- a request nothing is picking up -----------------------------------------------

const STALE = 'The updater isn\'t picking requests up — is agentoo-update.path enabled?'

test('an update request older than a minute says the updater is not picking requests up', async () => {
  await render(makeState({ runRequested: true, runRequestedAt: iso(-3 * 60_000) }))
  expect(text()).toContain(STALE)
  expect(commands()).toContain('systemctl status agentoo-update.path')
})

test('a request time that cannot be read says nothing', async () => {
  await render(makeState({ runRequested: true, runRequestedAt: 'not a date' }))
  expect(text()).not.toContain(STALE)
})

test('a request under a minute old is just waiting, and says nothing', async () => {
  await render(makeState({ runRequested: true, runRequestedAt: iso(-30_000) }))
  expect(text()).not.toContain(STALE)
})

test('no request at all says nothing', async () => {
  await render(makeState())
  expect(text()).not.toContain(STALE)
})

// --- finished runs ---------------------------------------------------------------

const finished = (overrides: Parameters<typeof makeRun>[0]) =>
  makeState({ run: makeRun({ finishedAt: iso(-60_000), ...overrides }) })

test('succeeded: "Updated vX → vY" and a Reload button that reloads', async () => {
  await render(finished({ state: 'succeeded', phase: 'done' }))
  expect(text()).toContain('Updated v1.5.187 → v1.5.190')
  expect(text()).toContain('Reload to load it in this tab')
  const reload = button('Reload')
  expect(reload).toBeDefined()

  let reloaded = 0
  const original = window.location.reload
  Object.defineProperty(window.location, 'reload', {
    configurable: true,
    value: () => {
      reloaded += 1
    },
  })
  try {
    await click(reload)
  } finally {
    Object.defineProperty(window.location, 'reload', { configurable: true, value: original })
  }
  expect(reloaded).toBe(1)
  // Nothing to explain, so no log is asked for.
  expect(logCalls).toEqual([])
})

test('up_to_date: an "already up to date" note, and no log', async () => {
  await render(finished({ state: 'up_to_date', phase: 'done', to: null }))
  expect(text()).toContain('Already up to date')
  expect(logCalls).toEqual([])
})

test('rolled_back: the previous version is still running, the message, and the log tail', async () => {
  logAnswer = async () => ({ runId: RUN_ID, lines: ['step: backend', 'bun install failed'], truncated: false })
  await render(
    finished({
      state: 'rolled_back',
      phase: 'installing',
      error: { code: 'install_failed', message: 'install.sh exited with status 1' },
      rollback: { attempted: true, ok: true },
    }),
  )
  expect(text()).toContain(
    'The update failed before changing the database; your previous version is still running.',
  )
  expect(text()).toContain('install.sh exited with status 1')
  expect(text()).toContain('bun install failed')
  expect(logCalls.map((c) => c.query)).toEqual([{ runId: RUN_ID, lines: 200 }])
})

test('failed: the message and the log tail, and no install.sh instruction before the migration', async () => {
  logAnswer = async () => ({ runId: RUN_ID, lines: ['verify: api answered 502'], truncated: false })
  await render(
    finished({
      state: 'failed',
      phase: 'verifying',
      pastMigration: false,
      error: { code: 'verify_failed', message: 'The new version did not answer /api/health' },
    }),
  )
  expect(text()).toContain('The update failed')
  expect(text()).toContain('The new version did not answer /api/health')
  expect(text()).toContain('verify: api answered 502')
  expect(commands()).not.toContain('sudo /opt/agentoo/install.sh')
  expect(text()).not.toContain('database had already been updated')
})

test('failed past the migration: also says to run the installer from a terminal to finish', async () => {
  logAnswer = async () => ({ runId: RUN_ID, lines: ['migrated'], truncated: false })
  await render(
    finished({
      state: 'failed',
      phase: 'restarting',
      pastMigration: true,
      error: { code: 'install_failed', message: 'The worker did not start' },
    }),
  )
  expect(text()).toContain('The update failed')
  expect(text()).toContain('The worker did not start')
  expect(text()).toContain('The database had already been updated')
  expect(text()).toContain('run this from a terminal')
  expect(commands()).toContain('sudo /opt/agentoo/install.sh')
  expect(text()).toContain('migrated')
})

test('refused: the message and the log tail', async () => {
  logAnswer = async () => ({ runId: RUN_ID, lines: ['refusing: checkout is dirty'], truncated: false })
  await render(
    finished({
      state: 'refused',
      phase: 'fetching',
      error: { code: 'dirty_checkout', message: 'The checkout has local changes' },
    }),
  )
  expect(text()).toContain('The update did not start')
  expect(text()).toContain('The checkout has local changes')
  expect(text()).toContain('refusing: checkout is dirty')
})

test('refused because the install lock stayed taken: the server\'s message, and a hint to try again once it is free', async () => {
  logAnswer = async () => ({ runId: RUN_ID, lines: ['lock: held by another install'], truncated: false })
  await render(
    finished({
      state: 'refused',
      phase: 'waiting_for_lock',
      error: { code: 'locked', message: 'Another install held the lock for 10 minutes' },
    }),
  )
  expect(text()).toContain('The update did not start')
  expect(text()).toContain('Another install held the lock for 10 minutes')
  expect(text()).toContain('Another install or update may be running on the server')
  expect(text()).toContain('installer started by hand')
  expect(text()).toContain('Try again once it finishes.')
  expect(text()).toContain('lock: held by another install')
})

test('refused for any other reason carries no lock hint', async () => {
  await render(
    finished({
      state: 'refused',
      phase: 'fetching',
      error: { code: 'dirty_checkout', message: 'The checkout has local changes' },
    }),
  )
  expect(text()).toContain('The checkout has local changes')
  expect(text()).not.toContain('Try again once it finishes.')
})

test('interrupted: the message and the log tail', async () => {
  logAnswer = async () => ({ runId: RUN_ID, lines: ['got SIGTERM'], truncated: false })
  await render(
    finished({
      state: 'interrupted',
      phase: 'installing',
      error: { code: 'interrupted', message: 'The updater was stopped' },
    }),
  )
  expect(text()).toContain('The update was interrupted')
  expect(text()).toContain('The updater was stopped')
  expect(text()).toContain('got SIGTERM')
})

test('a run that failed with no error object still says something', async () => {
  await render(finished({ state: 'failed', error: null }))
  expect(text()).toContain('The updater gave no details.')
})

test('the log tail says where the whole log is, and when it is cut short', async () => {
  logAnswer = async () => ({ runId: RUN_ID, lines: ['x'], truncated: true })
  await render(finished({ state: 'failed', error: { code: 'x', message: 'y' } }))
  expect(commands()).toContain(`/var/log/agentoo/update/${RUN_ID}.log`)
  expect(text()).toContain('Earlier lines are not shown.')
})

test('the log tail collapses and expands', async () => {
  logAnswer = async () => ({ runId: RUN_ID, lines: ['a distinctive log line'], truncated: false })
  await render(finished({ state: 'failed', error: { code: 'x', message: 'y' } }))
  expect(text()).toContain('a distinctive log line')

  await click(button('Hide log'))
  expect(text()).not.toContain('a distinctive log line')
  expect(button('Show log')).toBeDefined()

  await click(button('Show log'))
  expect(text()).toContain('a distinctive log line')
})

test('a log that cannot be read says so, and keeps the path to it', async () => {
  logAnswer = async () => {
    throw Object.assign(new Error('Request failed with status 404'), { status: 404 })
  }
  await render(finished({ state: 'failed', error: { code: 'x', message: 'y' } }))
  expect(text()).toContain("The log isn't available.")
  expect(commands()).toContain(`/var/log/agentoo/update/${RUN_ID}.log`)
})

test('an empty log says it is empty', async () => {
  await render(finished({ state: 'failed', error: { code: 'x', message: 'y' } }))
  expect(text()).toContain('The log is empty.')
})

test('a run that says "running" but stopped reporting: "The updater stopped reporting progress", with the log', async () => {
  logAnswer = async () => ({ runId: RUN_ID, lines: ['last words'], truncated: false })
  await render(makeState({ run: makeRun({ state: 'running', stale: true, heartbeatAt: iso(-10 * 60_000) }) }))
  expect(text()).toContain('The updater stopped reporting progress')
  expect(text()).toContain('last words')
})

// --- placeholders ----------------------------------------------------------------

test('a refusal with no readable config never prints the placeholder revision or source', async () => {
  await render(
    finished({
      ...PLACEHOLDER_RUN_FIELDS,
      state: 'refused',
      phase: 'starting',
      error: { code: 'no_config', message: '/etc/agentoo/update.conf is missing' },
    }),
  )
  expect(text()).toContain('/etc/agentoo/update.conf is missing')
  expect(text()).not.toContain('0.0.0')
  expect(text()).not.toContain(ZEROS)
  expect(text()).not.toContain('0000000')
  expect(text()).not.toContain('v0')
})

test('a succeeded run with a placeholder `from` says "Updated" without inventing a version', async () => {
  await render(
    finished({
      state: 'succeeded',
      from: PLACEHOLDER_RUN_FIELDS.from,
      source: PLACEHOLDER_RUN_FIELDS.source,
    }),
  )
  expect(text()).not.toContain('0.0.0')
  expect(text()).not.toContain('Updated v')
  expect(text()).toContain('Updated')
})

test('a run in flight with placeholders shows no "From v0.0.0 to …" line', async () => {
  await render(
    makeState({
      run: makeRun({
        from: PLACEHOLDER_RUN_FIELDS.from,
        source: PLACEHOLDER_RUN_FIELDS.source,
        phase: 'starting',
      }),
    }),
  )
  expect(text()).not.toContain('0.0.0')
  expect(text()).toContain('Checking')
})

// --- progress, phase by phase ----------------------------------------------------

const running = (overrides: Parameters<typeof makeRun>[0], state: Partial<State> = {}) =>
  makeState({ run: makeRun({ state: 'running', ...overrides }), ...state })

const labels: [string, string][] = [
  ['starting', 'Checking'],
  ['fetching', 'Checking'],
  ['checkout', 'Updating'],
  ['installing', 'Updating'],
  ['migrating', 'Updating the database'],
  ['restarting', 'Restarting…'],
  ['verifying', 'Verifying'],
  ['waiting_for_lock', 'Waiting for another install or update to finish'],
  ['resuming', 'Updating'],
  ['a-phase-from-a-newer-updater', 'Updating'],
  ['constructor', 'Updating'],
]
for (const [phase, label] of labels) {
  test(`phase "${phase}" reads "${label}" and names the versions`, async () => {
    await render(running({ phase }))
    const status = container.querySelector('[aria-live="polite"]')
    expect(status?.textContent).toContain(label)
    expect(text()).toContain('From v1.5.187 to v1.5.190')
  })
}

test('draining reads "Waiting for N running turns", with the deadline', async () => {
  const deadline = new Date(Date.now() + 25 * 60_000).toISOString()
  await render(
    running({ phase: 'draining', drain: { running: 3, waiting: 1, deadline } }),
  )
  expect(text()).toContain('Waiting for 3 running turns')
  expect(text()).toContain('The updater stops waiting at')
})

test('waiting_for_turns reads the same, singular for one', async () => {
  const deadline = new Date(Date.now() + 25 * 60_000).toISOString()
  await render(
    running({ phase: 'waiting_for_turns', drain: { running: 1, waiting: 0, deadline } }),
  )
  expect(text()).toContain('Waiting for 1 running turn')
  expect(text()).not.toContain('1 running turns')
})

test('waiting with nothing left running does not say "Waiting for 0 running turns"', async () => {
  const deadline = new Date(Date.now() + 25 * 60_000).toISOString()
  await render(
    running({ phase: 'draining', drain: { running: 0, waiting: 0, deadline } }),
  )
  expect(text()).toContain('Waiting for running turns')
  expect(text()).not.toContain('0 running')
})

test('draining with no drain figures says it plainly', async () => {
  await render(running({ phase: 'draining', drain: null }))
  expect(text()).toContain('Waiting for running turns')
})

test('installing shows the installer step when there is one', async () => {
  await render(running({ phase: 'installing', step: 'frontend' }))
  expect(text()).toContain('Step: frontend')
})

test('the step is left out when there is none', async () => {
  await render(running({ phase: 'installing', step: null }))
  expect(text()).not.toContain('Step:')
})

test('an update asked for and not started yet says it is waiting for the updater', async () => {
  await render(
    makeState({ runRequested: true, runRequestedAt: iso(-2_000), run: makeRun({ state: 'failed' }) }),
  )
  expect(text()).toContain('Update requested. Waiting for the updater to start…')
  // The previous run's failure is not this update's outcome.
  expect(text()).not.toContain('The update failed')
})

test('while the API is restarting it reads "Restarting…" and not as an error', async () => {
  await render(running({ phase: 'restarting' }), { connection: { kind: 'restarting', slow: false } })
  expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain('Restarting…')
  expect(text()).toContain('agentoo is restarting')
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(text()).not.toContain('longer than expected')
})

test('a restart that outlasts the window says so, and points at the log on the server', async () => {
  await render(running({ phase: 'restarting' }), { connection: { kind: 'restarting', slow: true } })
  expect(text()).toContain('The restart is taking longer than expected.')
  expect(commands()).toContain(`/var/log/agentoo/update/${RUN_ID}.log`)
})

test('earlier in the update an unreachable API reads "Reconnecting…", with the hint, and not as an error', async () => {
  await render(running({ phase: 'installing', step: 'backend' }), {
    connection: { kind: 'reconnecting', slow: false },
  })
  expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain('Reconnecting…')
  expect(text()).toContain('agentoo restarts parts of itself during an update')
  expect(text()).not.toContain('agentoo is restarting')
  expect(text()).not.toContain('Step:')
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(text()).not.toContain('longer than expected')
})

test('a reconnect that outlasts the window says so, and points at the log on the server', async () => {
  await render(running({ phase: 'installing' }), { connection: { kind: 'reconnecting', slow: true } })
  expect(text()).toContain('taking longer than expected')
  expect(commands()).toContain(`/var/log/agentoo/update/${RUN_ID}.log`)
  expect(container.querySelector('[role="alert"]')).toBeNull()
})

test('an update asked for, with the API unreachable, says it is reconnecting; with no run there is no log to name', async () => {
  const state = makeState({ runRequested: true, runRequestedAt: iso(-2_000) })
  await render(state, { connection: { kind: 'reconnecting', slow: true } })
  expect(text()).toContain('Reconnecting…')
  expect(text()).toContain('taking longer than expected')
  expect(commands()).toContain('/var/log/agentoo/update')
  expect(container.querySelector('[role="alert"]')).toBeNull()
})

test('an API that cannot be reached for no reason the update explains keeps the last known progress, and leaves the alarm to the page', async () => {
  await render(running({ phase: 'installing' }), { connection: { kind: 'offline' } })
  expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain('Updating')
  expect(container.querySelector('[role="alert"]')).toBeNull()
})

// --- Russian ---------------------------------------------------------------------

test('ru: plural forms of the running-turns count agree with the number', async () => {
  const deadline = new Date(Date.now() + 25 * 60_000).toISOString()
  const cases: [number, string][] = [
    [1, 'Ждём завершения 1 выполняющегося хода'],
    [2, 'Ждём завершения 2 выполняющихся ходов'],
    [5, 'Ждём завершения 5 выполняющихся ходов'],
  ]
  for (const [count, expected] of cases) {
    await render(
      running({ phase: 'draining', drain: { running: count, waiting: 0, deadline } }),
      {},
      ruI18n,
    )
    expect(text()).toContain(expected)
    await act(async () => {
      root?.unmount()
    })
    root = null
    container.remove()
  }
})

test('ru: waiting for the install lock, reconnecting, and the locked refusal are in Russian', async () => {
  await render(running({ phase: 'waiting_for_lock' }), {}, ruI18n)
  expect(text()).toContain('Ждём завершения другой установки или обновления')
  await act(async () => {
    root?.unmount()
  })
  root = null
  container.remove()

  await render(running({ phase: 'installing' }), { connection: { kind: 'reconnecting', slow: false } }, ruI18n)
  expect(text()).toContain('Переподключение…')
  expect(text()).toContain('Во время обновления agentoo перезапускает свои части')
  await act(async () => {
    root?.unmount()
  })
  root = null
  container.remove()

  await render(
    finished({
      state: 'refused',
      phase: 'waiting_for_lock',
      error: { code: 'locked', message: 'lock held' },
    }),
    {},
    ruI18n,
  )
  expect(text()).toContain('lock held')
  expect(text()).toContain('Попробуйте ещё раз, когда он завершится.')
})
