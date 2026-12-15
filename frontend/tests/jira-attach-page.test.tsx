// The Jira task picker page (features/jira/components/jira-attach-page.tsx) —
// what the Telegram bot opens as a Mini App at
// `/projects/:id/sessions/:id/jira`, and a browser can open too.
//
//   A1  a project with no Jira says so and links to its settings; loading and a
//       failed load have their own states;
//   A2  tasks already attached to the session (its readable files with a Jira
//       origin, however they got there) are marked in the list;
//   A3  Attach asks for every ticked key at once and shows how each ended —
//       saved, already in the session, failed with the server's message — with
//       Try again for the failed ones only; the files list is read again;
//   A4  inside Telegram: the bot is told which files were newly saved (not the
//       already-in-session ones), then the Mini App closes after a short
//       success flash — unless something failed, which stays up to be read;
//       a bot that cannot be told does not keep the Mini App open; Cancel and
//       Close close it;
//   A5  in a plain browser: nothing is told or closed; the result offers the
//       way back to the session, and so does Cancel;
//   A6  the page is full-height and padded by Telegram's safe areas.
//
// Under a memory router with stand-in pages for the places it links to, the
// generated clients mocked through ./mock-module, English. Inside Telegram is
// simulated the way tests/telegram-mini-app.test.tsx does: the webview's
// sessionStorage flag, and a stub `window.Telegram.WebApp` (which web-app.ts
// takes without loading the SDK).

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import i18next from 'i18next'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import type { SessionFile } from '../src/features/sessions/hooks/use-session-files'
import en from '../src/shared/i18n/locales/en.json'
import { httpError, issue, taskFile } from './jira-fixtures'
import { mockModule } from './mock-module'

const P = 'p1'
const S = 's1'
const PAGE_PATH = `/projects/${P}/sessions/${S}/jira`
const SESSION_PATH = `/projects/${P}/sessions/${S}`
const MINI_APP_KEY = 'agentoo:tg-mini-app'

// --- mocked clients ----------------------------------------------------------

/** `'loading'` never answers; `'error'` rejects; otherwise the project's Jira. */
let projectJira: { connectionId: string | null } | 'loading' | 'error' = { connectionId: 'c1' }
let projectJiraRequests = 0
let filesOnServer: SessionFile[] = []
let filesRequests = 0

interface AttachCall {
  key: string
  resolve: (result: { file: SessionFile; alreadyInSession: boolean }) => void
  reject: (e: unknown) => void
}
let attachCalls: AttachCall[] = []
/** What happened outside the page, in order: `notify:<ids>`, `close`. */
let events: string[] = []
let notifyFails = false
let notifyGate: Promise<void> | null = null

await mockModule('@/shared/api/generated/clients/getProjectJira', () => ({
  getProjectJira: async () => {
    projectJiraRequests++
    if (projectJira === 'loading') return new Promise(() => {})
    if (projectJira === 'error') throw httpError(500, { error: 'boom' })
    return {
      data: {
        connectionId: projectJira.connectionId,
        connection: projectJira.connectionId
          ? {
              id: projectJira.connectionId,
              name: 'Acme',
              baseUrl: 'https://acme.atlassian.net',
              accountName: 'Ada',
              lastError: null,
            }
          : null,
        projectKeys: ['AB'],
        defaultJql: null,
      },
    }
  },
}))
await mockModule('@/shared/api/generated/clients/listProjectJiraIssues', () => ({
  listProjectJiraIssues: async () => ({
    data: {
      issues: [issue('AB-1'), issue('AB-2'), issue('AB-3'), issue('AB-4')],
      nextCursor: null,
    },
  }),
}))
await mockModule('@/shared/api/generated/clients/getProjectJiraIssue', () => ({
  getProjectJiraIssue: async (opts: { path: { key: string } }) => ({
    data: { ...issue(opts.path.key), issueUpdatedAt: null, markdown: `Live ${opts.path.key}` },
  }),
}))
await mockModule('@/shared/api/generated/clients/getApiSessionsIdFiles', () => ({
  getApiSessionsIdFiles: async () => {
    filesRequests++
    const files = filesOnServer.map((f) => ({ ...f }))
    return {
      data: {
        files,
        usage: { fileCount: files.length, sizeBytes: 0, maxFiles: 20, maxSessionBytes: 1e9 },
      },
    }
  },
}))
await mockModule('@/shared/api/generated/clients/attachSessionJiraIssue', () => ({
  attachSessionJiraIssue: (opts: { body: { key: string } }) =>
    new Promise((resolve, reject) => {
      attachCalls.push({
        key: opts.body.key,
        resolve: (data) => {
          if (!data.alreadyInSession) filesOnServer.push({ ...data.file })
          resolve({ data })
        },
        reject,
      })
    }),
}))
await mockModule('@/shared/api/generated/clients/notifyTelegramAttached', () => ({
  notifyTelegramAttached: async (opts: { path: { id: string }; body: { fileIds: string[] } }) => {
    events.push(`notify:${opts.path.id}:${opts.body.fileIds.join(',')}`)
    if (notifyGate) await notifyGate
    if (notifyFails) throw httpError(404, { error: 'No topic' })
    return { data: undefined }
  },
}))

const { JiraAttachPage } = await import('../src/features/jira/components/jira-attach-page')

const english = i18next.createInstance()
await english.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
})

// --- harness -----------------------------------------------------------------

let container: HTMLDivElement | undefined
let root: Root | undefined
let client: QueryClient
let router: ReturnType<typeof createRouter>

const settle = async (ms = 20) => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}

/** Waits — in short ticks, up to `ms` — until `done()`, so a test does not rest
 * on a fixed pause being long enough for the page's requests on a busy
 * machine. Gives up quietly: the assertions that follow say what was missing. */
const until = async (done: () => boolean, ms = 2000) => {
  for (let waited = 0; waited < ms && !done(); waited += 10) await settle(10)
}

/** The stub `window.Telegram.WebApp`: only what the app calls, and `close`
 * recording itself in `events`. */
function stubTelegram() {
  const noop = () => {}
  ;(window as { Telegram?: unknown }).Telegram = {
    WebApp: {
      isVersionAtLeast: () => true,
      ready: noop,
      expand: noop,
      close: () => events.push('close'),
      disableVerticalSwipes: noop,
      setHeaderColor: noop,
      setBackgroundColor: noop,
      BackButton: { show: noop, hide: noop, onClick: noop, offClick: noop },
    },
  }
  sessionStorage.setItem(MINI_APP_KEY, 'true')
}

async function mount() {
  container = document.createElement('div')
  document.body.append(container)
  const rootRoute = createRootRoute()
  const page = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$projectId/sessions/$sessionId/jira',
    component: function Page() {
      const { projectId, sessionId } = page.useParams()
      return <JiraAttachPage projectId={projectId} sessionId={sessionId} />
    },
  })
  const standIn = (path: string, label: string) =>
    createRoute({ getParentRoute: () => rootRoute, path, component: () => <p>{label}</p> })
  router = createRouter({
    routeTree: rootRoute.addChildren([
      page,
      standIn('/projects/$projectId/sessions/$sessionId', 'The session page'),
      standIn('/projects/$projectId/settings', 'The project settings page'),
    ]),
    history: createMemoryHistory({ initialEntries: [PAGE_PATH] }),
  })
  await router.load()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={english}>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </I18nextProvider>,
    )
  })
  await settle()
  // Past the loading states: the project's Jira has answered and, where the
  // picker is showing, its first list is in. (A project whose Jira never
  // answers is the one test that wants to stay in the first.)
  if (projectJira !== 'loading') {
    await until(
      () =>
        !qa('[data-slot="skeleton"]').length &&
        !qa('[role="status"]').some((el) => text(el) === 'Loading…'),
    )
  }
}

beforeEach(() => {
  projectJira = { connectionId: 'c1' }
  projectJiraRequests = 0
  filesOnServer = []
  filesRequests = 0
  attachCalls = []
  events = []
  notifyFails = false
  notifyGate = null
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = undefined
  container?.remove()
  container = undefined
  client?.clear()
  document.body.replaceChildren()
  delete (window as { Telegram?: unknown }).Telegram
  sessionStorage.removeItem(MINI_APP_KEY)
})

// --- DOM helpers ---------------------------------------------------------------

const text = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
const q = <T extends Element = HTMLElement>(sel: string) => document.body.querySelector<T>(sel)
const qa = <T extends Element = HTMLElement>(sel: string) => [...document.body.querySelectorAll<T>(sel)]
const rows = () => qa('[role="option"]')
const row = (key: string) => {
  const found = rows().find((el) => el.dataset.key === key)
  if (!found) throw new Error(`no row for ${key}`)
  return found
}
const button = (label: string) =>
  qa<HTMLButtonElement>('button').find(
    (b) => text(b) === label || b.getAttribute('aria-label') === label,
  )
const link = (label: string) => qa<HTMLAnchorElement>('a').find((a) => text(a) === label)
const click = async (el: Element | undefined) => {
  if (!el) throw new Error('nothing to click')
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await settle()
}
/** The result view's rows as `KEY:outcome`. */
const results = () => qa('[data-outcome]').map((el) => `${el.getAttribute('data-key')}:${el.getAttribute('data-outcome')}`)
const rowText = (key: string) => text(q(`[data-outcome][data-key="${key}"]`))
const path = () => router.state.location.pathname

/** Ticks `keys` and presses Attach. */
async function attachKeys(keys: string[]) {
  for (const key of keys) await click(row(key))
  await click(button(`Attach (${keys.length})`))
}

const saved = (key: string) => ({ file: taskFile(key, `f-${key}`, S), alreadyInSession: false })
const already = (key: string) => ({ file: taskFile(key, `f-old-${key}`, S), alreadyInSession: true })
const resolveAll = async (...results: Parameters<AttachCall['resolve']>[0][]) => {
  await act(async () => {
    results.forEach((r, i) => attachCalls[i]?.resolve(r))
  })
  await settle()
}

// --- A1. the project's Jira ----------------------------------------------------

test('a project with no Jira says so, links to its settings, and shows no picker', async () => {
  projectJira = { connectionId: null }
  await mount()

  expect(text(document.body)).toContain('Jira is not set up for this project')
  expect(text(document.body)).toContain('Choose a Jira connection in the project settings first.')
  expect(link('Open project settings')?.getAttribute('href')).toBe(`/projects/${P}/settings`)
  expect(q('[role="listbox"]')).toBeNull()
  expect(q('input[type="search"]')).toBeNull()

  await click(link('Open project settings'))
  expect(path()).toBe(`/projects/${P}/settings`)
})

test('while the project’s Jira is loading there is a loading state, not the picker and not the empty state', async () => {
  projectJira = 'loading'
  await mount()

  expect(text(q('[role="status"]'))).toBe('Loading…')
  expect(q('input[type="search"]')).toBeNull()
  expect(text(document.body)).not.toContain('not set up')
})

test('a project whose Jira could not be loaded says why, and Retry asks again', async () => {
  projectJira = 'error'
  await mount()

  expect(text(q('[role="alert"]'))).toContain('boom')
  expect(projectJiraRequests).toBe(1)

  projectJira = { connectionId: 'c1' }
  await click(button('Retry'))
  expect(projectJiraRequests).toBe(2)
  expect(q('input[type="search"]')).not.toBeNull()
})

test('a later read of the project’s Jira that fails does not swap the picker for an error page', async () => {
  await mount()
  expect(q('input[type="search"]')).not.toBeNull()

  projectJira = 'error'
  await act(async () => {
    await client.invalidateQueries({ queryKey: [{ url: '/api/projects/:id/jira', params: { id: P } }] })
  })
  await settle()

  expect(projectJiraRequests).toBe(2)
  expect(q('[role="alert"]')).toBeNull()
  expect(q('input[type="search"]')).not.toBeNull()
})

test('a project with Jira shows the picker, in the page variant', async () => {
  await mount()

  expect(rows().map((r) => r.dataset.key)).toEqual(['AB-1', 'AB-2', 'AB-3', 'AB-4'])
  expect(text(q('[data-slot="jira-picker-title"]'))).toBe('Attach Jira tasks')
  expect(q('[data-slot="dialog-content"]')).toBeNull()
})

// --- A2. tasks already in the session ---------------------------------------------

test('tasks already attached to the session are marked, from the server’s own list', async () => {
  filesOnServer = [
    taskFile('AB-2', 'f-2', S),
    // Attached long ago: still in the session, so still marked.
    taskFile('AB-3', 'f-3', S),
    // A file, but not a task.
    { ...taskFile('AB-4', 'f-4', S), origin: null },
    // A task, but its blob is gone — attaching it again is how to mend it.
    { ...taskFile('AB-1', 'f-1', S), status: 'missing' as const },
  ]
  await mount()

  for (const key of ['AB-2', 'AB-3']) {
    expect(text(row(key))).toContain('In session')
    expect(row(key).getAttribute('aria-disabled')).toBe('true')
  }
  for (const key of ['AB-1', 'AB-4']) {
    expect(text(row(key))).not.toContain('In session')
    expect(row(key).getAttribute('aria-disabled')).toBeNull()
  }
})

test('a task already in the session cannot be attached again from here', async () => {
  filesOnServer = [taskFile('AB-2', 'f-2', S)]
  await mount()

  await click(row('AB-2'))
  expect(button('Attach')?.disabled).toBe(true)
  expect(attachCalls).toEqual([])
})

// --- A3. attaching and the outcome ------------------------------------------------

test('Attach asks for every ticked key at once, and each key has its row while it saves', async () => {
  await mount()
  await attachKeys(['AB-1', 'AB-3'])

  // Both requests are out before either has answered.
  expect(attachCalls.map((c) => c.key)).toEqual(['AB-1', 'AB-3'])
  expect(results()).toEqual(['AB-1:pending', 'AB-3:pending'])
  expect(text(q('[role="status"]'))).toContain('Attaching tasks…')
  // Nothing to do meanwhile but wait.
  expect(button('Attach more')?.disabled).toBe(true)
  // The picker is gone: the page is the result now.
  expect(q('[role="listbox"]')).toBeNull()
})

test('each key ends as saved, already in the session, or failed with the server’s message', async () => {
  await mount()
  await attachKeys(['AB-1', 'AB-2', 'AB-3'])

  await act(async () => {
    attachCalls[0]?.resolve(saved('AB-1'))
    attachCalls[1]?.resolve(already('AB-2'))
    attachCalls[2]?.reject(httpError(502, { error: 'Jira rejected the API token' }))
  })
  await settle()

  expect(results()).toEqual(['AB-1:saved', 'AB-2:already', 'AB-3:failed'])
  expect(rowText('AB-1')).toContain('In the session now')
  expect(rowText('AB-2')).toContain('Already attached to this session')
  expect(rowText('AB-3')).toContain('Jira rejected the API token')
  expect(text(q('[role="status"]'))).toContain('Some tasks could not be attached')
})

test('a failure with no message from the server still says it failed', async () => {
  await mount()
  await attachKeys(['AB-1'])
  await act(async () => {
    attachCalls[0]?.reject({})
  })
  await settle()

  expect(rowText('AB-1')).toContain('Could not attach the task')
})

test('outcomes arrive one by one: a saved key shows while another is still being saved', async () => {
  await mount()
  await attachKeys(['AB-1', 'AB-3'])

  await act(async () => {
    attachCalls[1]?.resolve(saved('AB-3'))
  })
  await settle()

  expect(results()).toEqual(['AB-1:pending', 'AB-3:saved'])
})

test('Try again asks only for the failed keys, and the page ends in all-saved', async () => {
  await mount()
  await attachKeys(['AB-1', 'AB-2'])
  await resolveAll(saved('AB-1'))
  await act(async () => {
    attachCalls[1]?.reject(httpError(503, { error: 'Jira is not answering' }))
  })
  await settle()
  expect(results()).toEqual(['AB-1:saved', 'AB-2:failed'])
  expect(attachCalls).toHaveLength(2)

  await click(button('Try again'))
  // Only the failed one went out again, and its row is saving.
  expect(attachCalls.map((c) => c.key)).toEqual(['AB-1', 'AB-2', 'AB-2'])
  expect(results()).toEqual(['AB-1:saved', 'AB-2:pending'])

  await act(async () => {
    attachCalls[2]?.resolve(saved('AB-2'))
  })
  await settle()
  expect(results()).toEqual(['AB-1:saved', 'AB-2:saved'])
  expect(button('Try again')).toBeUndefined()
  expect(text(q('[role="status"]'))).toContain('Tasks attached')
})

test('with nothing failed there is no Try again; with everything already in the session there is nothing new', async () => {
  await mount()
  await attachKeys(['AB-1'])
  await resolveAll(already('AB-1'))

  expect(button('Try again')).toBeUndefined()
  expect(text(q('[role="status"]'))).toContain('Nothing new to attach')
})

test('the files list is read again after an attach, so the picker marks what was just saved', async () => {
  await mount()
  const before = filesRequests
  await attachKeys(['AB-1'])
  await resolveAll(saved('AB-1'))
  expect(filesRequests).toBeGreaterThan(before)

  await click(button('Attach more'))
  expect(text(row('AB-1'))).toContain('In session')
  expect(row('AB-2').getAttribute('aria-disabled')).toBeNull()
})

test('Attach more goes back to the picker with the choice cleared', async () => {
  await mount()
  await attachKeys(['AB-1'])
  await resolveAll(already('AB-1'))

  await click(button('Attach more'))

  expect(rows()).toHaveLength(4)
  expect(rows().every((r) => r.getAttribute('aria-selected') === 'false')).toBe(true)
})

// --- A4. inside Telegram ---------------------------------------------------------------

test('inside Telegram: the bot is told which files were newly saved, then the Mini App closes after a short flash', async () => {
  stubTelegram()
  await mount()
  await attachKeys(['AB-1', 'AB-2', 'AB-3'])

  await resolveAll(saved('AB-1'), already('AB-2'), saved('AB-3'))

  // Told at once, with the saved files only — not the one that was already
  // in the session.
  expect(events).toEqual([`notify:${S}:f-AB-1,f-AB-3`])
  // The success flash: the page says so, and the Mini App is still open.
  expect(text(q('[role="status"]'))).toContain('Tasks attached')
  expect(text(document.body)).toContain('Returning to Telegram…')
  // Not now: that would close the Mini App under someone starting to pick more.
  expect(button('Attach more')?.disabled).toBe(true)

  await settle(800)
  expect(events).toEqual([`notify:${S}:f-AB-1,f-AB-3`, 'close'])
})

test('inside Telegram: the Mini App is not closed under a notification still on its way', async () => {
  stubTelegram()
  let release: () => void = () => {}
  notifyGate = new Promise<void>((r) => {
    release = r
  })
  await mount()
  await attachKeys(['AB-1'])
  await resolveAll(saved('AB-1'))

  await settle(800)
  expect(events).toEqual([`notify:${S}:f-AB-1`])

  await act(async () => {
    release()
  })
  await settle(20)
  expect(events).toEqual([`notify:${S}:f-AB-1`, 'close'])
})

test('inside Telegram: when the bot cannot be told, the tasks are attached all the same and the Mini App still closes', async () => {
  stubTelegram()
  notifyFails = true
  await mount()
  await attachKeys(['AB-1'])
  await resolveAll(saved('AB-1'))

  await settle(800)
  expect(events).toEqual([`notify:${S}:f-AB-1`, 'close'])
  expect(filesOnServer.map((f) => f.id)).toEqual(['f-AB-1'])
})

test('inside Telegram: a failure keeps the page up to be read — the saved ones are still told to the bot — and a retry that works then closes it', async () => {
  stubTelegram()
  await mount()
  await attachKeys(['AB-1', 'AB-2'])
  await act(async () => {
    attachCalls[0]?.resolve(saved('AB-1'))
    attachCalls[1]?.reject(httpError(503, { error: 'Jira is not answering' }))
  })
  await settle()

  expect(events).toEqual([`notify:${S}:f-AB-1`])
  await settle(900)
  // Not closed: there is something to read, and to retry.
  expect(events).toEqual([`notify:${S}:f-AB-1`])
  expect(results()).toEqual(['AB-1:saved', 'AB-2:failed'])
  expect(text(document.body)).not.toContain('Returning to Telegram…')

  await click(button('Try again'))
  await act(async () => {
    attachCalls[2]?.resolve(saved('AB-2'))
  })
  await settle()
  // The retry's own saved file is what the bot is told about this time.
  expect(events).toEqual([`notify:${S}:f-AB-1`, `notify:${S}:f-AB-2`])

  await settle(800)
  expect(events.at(-1)).toBe('close')
})

test('inside Telegram: when every key failed the bot is not told and nothing closes', async () => {
  stubTelegram()
  await mount()
  await attachKeys(['AB-1'])
  await act(async () => {
    attachCalls[0]?.reject(httpError(502, { error: 'Jira rejected the API token' }))
  })
  await settle(900)

  expect(events).toEqual([])
})

test('inside Telegram: when nothing was newly saved (all already in the session) the bot is not told and nothing closes on its own', async () => {
  stubTelegram()
  await mount()
  await attachKeys(['AB-1'])
  await resolveAll(already('AB-1'))
  await settle(900)

  expect(events).toEqual([])
  // The reader closes it themselves.
  await click(button('Close'))
  expect(events).toEqual(['close'])
})

test('inside Telegram: Cancel in the picker closes the Mini App, and the picker offers no way “back to the session”', async () => {
  stubTelegram()
  await mount()

  await click(button('Cancel'))

  expect(events).toEqual(['close'])
  expect(path()).toBe(PAGE_PATH)
  expect(link('Back to the session')).toBeUndefined()
})

test('inside Telegram: Close on the result closes the Mini App; there is no link back to the session', async () => {
  stubTelegram()
  await mount()
  await attachKeys(['AB-1', 'AB-2'])
  await act(async () => {
    attachCalls[0]?.resolve(saved('AB-1'))
    attachCalls[1]?.reject(httpError(503, { error: 'down' }))
  })
  await settle()
  events.length = 0

  await click(button('Close'))

  expect(events).toEqual(['close'])
  expect(link('Back to the session')).toBeUndefined()
})

test('inside Telegram with no project Jira: Close closes the Mini App', async () => {
  stubTelegram()
  projectJira = { connectionId: null }
  await mount()

  await click(button('Close'))

  expect(events).toEqual(['close'])
})

// --- A5. in a plain browser -------------------------------------------------------------

test('in a browser nothing is told to the bot and nothing closes; the result links back to the session', async () => {
  await mount()
  await attachKeys(['AB-1'])
  await resolveAll(saved('AB-1'))
  await settle(900)

  expect(events).toEqual([])
  expect(text(q('[role="status"]'))).toContain('Tasks attached')
  expect(text(document.body)).not.toContain('Returning to Telegram…')
  expect(path()).toBe(PAGE_PATH)

  const back = link('Back to the session')
  expect(back?.getAttribute('href')).toBe(SESSION_PATH)
  await click(back)
  expect(path()).toBe(SESSION_PATH)
  expect(text(document.body)).toContain('The session page')
})

test('in a browser a failed key stays up with Try again, and the way back is still offered', async () => {
  await mount()
  await attachKeys(['AB-1'])
  await act(async () => {
    attachCalls[0]?.reject(httpError(502, { error: 'Jira rejected the API token' }))
  })
  await settle(900)

  expect(button('Try again')).not.toBeUndefined()
  expect(link('Back to the session')).not.toBeUndefined()
  expect(events).toEqual([])
})

test('in a browser Cancel goes back to the session', async () => {
  await mount()

  await click(button('Cancel'))

  expect(path()).toBe(SESSION_PATH)
  expect(events).toEqual([])
})

test('in a browser with no project Jira the way out is back to the session', async () => {
  projectJira = { connectionId: null }
  await mount()

  await click(button('Back to the session'))

  expect(path()).toBe(SESSION_PATH)
})

// --- A6. the page itself ---------------------------------------------------------------------

test('the page fills the viewport and is padded by Telegram’s safe areas, falling back to the device’s', async () => {
  await mount()

  const page = q('[data-slot="jira-attach-page"]')
  expect(page).not.toBeNull()
  const classes = page?.className ?? ''
  expect(classes).toContain('h-dvh')
  expect(classes).toContain('pt-[var(--mini-app-inset-top,env(safe-area-inset-top))]')
  expect(classes).toContain('pb-[var(--mini-app-inset-bottom,env(safe-area-inset-bottom))]')
})
