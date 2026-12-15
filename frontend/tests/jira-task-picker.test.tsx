// The Jira task picker (features/jira/components/jira-task-picker.tsx) on its
// own: what it asks the list endpoint for, how rows are ticked and kept across
// tabs and searches, what Attach hands back, the keyboard, the empty and error
// states, paging, and the preview pane following the highlighted row.
//
// Mounted under a real (memory) router, because the error states carry `Link`s
// to the settings pages, with the two generated clients it reads
// (`listProjectJiraIssues`, `getProjectJiraIssue`) replaced through
// ./mock-module — the same arrangement tests/git-identity-card.test.tsx uses.
// Rendered in English, since what a row, a tab and the Attach button say is
// part of what is being checked.
//
// Real timers: the search is debounced 250 ms and the preview 200 ms, and
// waiting those out is the behaviour under test, so `settle(300)` after typing.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import i18next from 'i18next'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import en from '../src/shared/i18n/locales/en.json'
import { httpError, issue } from './jira-fixtures'
import { mockModule } from './mock-module'

interface ListQuery {
  q?: string
  tab?: string
  cursor?: string
  limit?: number
}
type ListPage = { issues: ReturnType<typeof issue>[]; nextCursor: string | null }

let listCalls: ListQuery[] = []
let listSignals: AbortSignal[] = []
let listHandler: (query: ListQuery) => Promise<ListPage> | ListPage = () => ({
  issues: [],
  nextCursor: null,
})
let issueCalls: string[] = []

await mockModule('@/shared/api/generated/clients/listProjectJiraIssues', () => ({
  listProjectJiraIssues: async (opts: { query: ListQuery; signal?: AbortSignal }) => {
    listCalls.push({ ...opts.query })
    if (opts.signal) listSignals.push(opts.signal)
    return { data: await listHandler(opts.query) }
  },
}))
await mockModule('@/shared/api/generated/clients/getProjectJiraIssue', () => ({
  getProjectJiraIssue: async (opts: { path: { key: string } }) => {
    issueCalls.push(opts.path.key)
    return {
      data: {
        ...issue(opts.path.key),
        issueUpdatedAt: '2026-09-04T10:00:00.000Z',
        markdown: `# ${opts.path.key}\n\nBody of ${opts.path.key}`,
      },
    }
  },
}))

const { JiraTaskPicker } = await import('../src/features/jira/components/jira-task-picker')

const english = i18next.createInstance()
await english.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
})

// --- harness -----------------------------------------------------------------

let attached: string[][] = []
let openChanges: boolean[] = []
let inSession: ReadonlySet<string> = new Set()

function Harness() {
  const [open, setOpen] = useState(true)
  return (
    <JiraTaskPicker
      projectId="p1"
      open={open}
      onOpenChange={(next) => {
        openChanges.push(next)
        setOpen(next)
      }}
      attachedKeys={inSession}
      onAttach={(keys) => attached.push(keys)}
    />
  )
}

let container: HTMLDivElement
let root: Root | null = null
let client: QueryClient

const settle = async (ms = 20) => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}
/** Waits out a debounce *and* the answer to the request it then makes: a state
 * change a timer makes inside an `act` is only rendered when that `act` ends,
 * so the request it starts is still in flight when the first wait returns. */
const settleDebounce = async (ms: number) => {
  await settle(ms)
  await settle(30)
}

async function mount() {
  container = document.createElement('div')
  document.body.append(container)
  const rootRoute = createRootRoute({ component: Harness })
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ['/'] }),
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
}

beforeEach(() => {
  listCalls = []
  listSignals = []
  issueCalls = []
  attached = []
  openChanges = []
  inSession = new Set()
  listHandler = () => ({ issues: [], nextCursor: null })
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = null
  container?.remove()
  client?.clear()
  document.body.replaceChildren()
})

// --- DOM helpers ---------------------------------------------------------------

// The way tests/shell.test.tsx and the others drive `useIsMobile`. Not
// `window.innerWidth = …`: happy-dom keeps an assigned width for good, and a
// later `setViewport` in another file (every phone test of the shell) would
// then change nothing, depending on which file bun happened to run first.
type HappyWindow = { happyDOM: { setViewport(v: { width: number; height: number }): void } }
const setViewport = (width: number, height: number) =>
  (window as unknown as HappyWindow).happyDOM.setViewport({ width, height })

const text = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
const dialog = () => document.body.querySelector<HTMLElement>('[data-slot="dialog-content"]')
const rows = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
const row = (key: string) => {
  const found = rows().find((el) => el.dataset.key === key)
  if (!found) throw new Error(`no row for ${key} among ${rows().map((r) => r.dataset.key)}`)
  return found
}
const listbox = () => {
  const found = document.body.querySelector<HTMLElement>('[role="listbox"]')
  if (!found) throw new Error('no list')
  return found
}
const searchBox = () => {
  const found = document.body.querySelector<HTMLInputElement>('input[type="search"]')
  if (!found) throw new Error('no search box')
  return found
}
const button = (label: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => text(b) === label || b.getAttribute('aria-label') === label,
  )
const tab = (label: string) => {
  const found = [...document.body.querySelectorAll<HTMLElement>('[data-slot="toggle-group-item"]')].find(
    (el) => text(el) === label,
  )
  if (!found) throw new Error(`no tab ${label}`)
  return found
}

const click = async (el: Element) => {
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await settle()
}
const type = async (value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  if (!setter) throw new Error('no native value setter to type through')
  await act(async () => {
    setter.call(searchBox(), value)
    searchBox().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const press = async (el: Element, key: string) => {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
}

const page = (...keys: string[]): ListPage => ({ issues: keys.map((k) => issue(k)), nextCursor: null })

// --- the list ----------------------------------------------------------------

test('opens on "Assigned to me" and lists each task with its key, summary, status, type and assignee', async () => {
  listHandler = () => ({
    issues: [
      issue('AB-1', { summary: 'Login fails', status: 'In Progress', issueType: 'Bug' }),
      issue('AB-2', { summary: 'Add export', status: 'Done', statusCategory: 'done', issueType: 'Story' }),
    ],
    nextCursor: null,
  })
  await mount()

  expect(listCalls).toEqual([{ tab: 'mine', limit: 25 }])
  expect(rows().map((r) => r.dataset.key)).toEqual(['AB-1', 'AB-2'])
  expect(text(row('AB-1'))).toContain('Login fails')
  expect(text(row('AB-1'))).toContain('In Progress')
  expect(text(row('AB-1'))).toContain('Bug')
  expect(text(row('AB-1'))).toContain('Ada Lovelace')
  expect(text(row('AB-2'))).toContain('Done')
  // Not an option the reader can attach yet: nothing is ticked.
  expect(rows().every((r) => r.getAttribute('aria-selected') === 'false')).toBe(true)
  expect(button('Attach')?.disabled).toBe(true)
})

test('shows skeleton rows while the first page loads, then replaces them', async () => {
  let release: (page: ListPage) => void = () => {}
  listHandler = () => new Promise<ListPage>((resolve) => (release = resolve))
  await mount()

  // The list pane is skeletons, not a list; the pane beside it has its own
  // skeleton too, so what is looked for is the list that is not there yet.
  expect(document.body.querySelector('[role="listbox"]')).toBeNull()
  expect(document.body.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0)
  expect(rows()).toHaveLength(0)

  await act(async () => {
    release(page('AB-1'))
  })
  await settle()
  expect(document.body.querySelector('[role="listbox"]')).not.toBeNull()
  expect(rows()).toHaveLength(1)
})

// --- ticking, across tabs and searches -----------------------------------------

test('ticks persist across a tab switch and a search; Attach hands back every ticked key, in the order ticked', async () => {
  listHandler = (query) =>
    query.q ? page('AB-9') : query.tab === 'all' ? page('AB-3', 'AB-4') : page('AB-1', 'AB-2')
  await mount()

  await click(row('AB-2'))
  expect(row('AB-2').getAttribute('aria-selected')).toBe('true')

  await click(tab('All'))
  expect(listCalls.at(-1)).toEqual({ tab: 'all', limit: 25 })
  await click(row('AB-3'))

  await type('login')
  await settleDebounce(320)
  // With text in the box the server searches the whole scope: no tab is sent.
  expect(listCalls.at(-1)).toEqual({ q: 'login', limit: 25 })
  await click(row('AB-9'))

  expect(text(button('Attach (3)'))).toBe('Attach (3)')
  await click(button('Attach (3)') as HTMLElement)

  expect(attached).toEqual([['AB-2', 'AB-3', 'AB-9']])
  expect(openChanges).toEqual([false])
  expect(dialog()).toBeNull()
})

test('clicking a ticked row again unticks it', async () => {
  listHandler = () => page('AB-1', 'AB-2')
  await mount()

  await click(row('AB-1'))
  await click(row('AB-2'))
  await click(row('AB-1'))

  expect(row('AB-1').getAttribute('aria-selected')).toBe('false')
  expect(text(button('Attach (1)'))).toBe('Attach (1)')
})

test('the tabs are disabled while the search box has text, and come back when it is cleared', async () => {
  listHandler = () => page('AB-1')
  await mount()

  expect(tab('Recent').hasAttribute('data-disabled')).toBe(false)
  await type('login')
  expect(tab('Recent').hasAttribute('data-disabled')).toBe(true)
  expect(tab('All').hasAttribute('data-disabled')).toBe(true)

  await click(button('Clear search') as HTMLElement)
  expect(searchBox().value).toBe('')
  expect(tab('Recent').hasAttribute('data-disabled')).toBe(false)
  // Cleared means the tab's list straight away, not a debounce later.
  expect(listCalls.at(-1)).toEqual({ tab: 'mine', limit: 25 })
})

test('a stale search is cancelled when the text changes again', async () => {
  listHandler = (query) => (query.q === 'lo' ? new Promise<ListPage>(() => {}) : page('AB-1'))
  await mount()

  await type('lo')
  await settleDebounce(320)
  expect(listCalls.at(-1)).toEqual({ q: 'lo', limit: 25 })
  const first = listSignals.at(-1)
  expect(first?.aborted).toBe(false)

  await type('login')
  await settleDebounce(320)
  expect(first?.aborted).toBe(true)
  expect(listCalls.at(-1)).toEqual({ q: 'login', limit: 25 })
})

test('a task already attached to the session shows ticked with an "In session" badge, cannot be unticked, and is not handed back', async () => {
  inSession = new Set(['AB-2'])
  listHandler = () => page('AB-1', 'AB-2')
  await mount()

  expect(row('AB-2').getAttribute('aria-selected')).toBe('true')
  expect(row('AB-2').getAttribute('aria-disabled')).toBe('true')
  expect(text(row('AB-2'))).toContain('In session')
  expect(text(row('AB-1'))).not.toContain('In session')

  await click(row('AB-2'))
  // Still nothing of the reader's own ticked, so nothing to attach.
  expect(button('Attach')?.disabled).toBe(true)

  await click(row('AB-1'))
  await click(button('Attach (1)') as HTMLElement)
  expect(attached).toEqual([['AB-1']])
})

test('Cancel closes without attaching anything', async () => {
  listHandler = () => page('AB-1')
  await mount()

  await click(row('AB-1'))
  await click(button('Cancel') as HTMLElement)

  expect(attached).toEqual([])
  expect(openChanges).toEqual([false])
})

// --- keyboard ----------------------------------------------------------------

test('arrow keys move the highlight, Space ticks the highlighted row, Enter attaches the ticked rows', async () => {
  listHandler = () => page('AB-1', 'AB-2', 'AB-3')
  await mount()
  const list = listbox()
  const active = () => list.getAttribute('aria-activedescendant')
  const id = (key: string) => row(key).id

  // The first row is highlighted before anything is pressed.
  expect(active()).toBe(id('AB-1'))
  await press(list, 'ArrowDown')
  expect(active()).toBe(id('AB-2'))
  await press(list, ' ')
  expect(row('AB-2').getAttribute('aria-selected')).toBe('true')
  await press(list, 'End')
  expect(active()).toBe(id('AB-3'))
  await press(list, 'ArrowDown')
  expect(active()).toBe(id('AB-3'))
  await press(list, 'Home')
  expect(active()).toBe(id('AB-1'))

  await press(list, 'Enter')
  expect(attached).toEqual([['AB-2']])
  expect(openChanges).toEqual([false])
})

test('Enter with nothing ticked attaches just the highlighted row', async () => {
  listHandler = () => page('AB-1', 'AB-2')
  await mount()

  await press(listbox(), 'ArrowDown')
  await press(listbox(), 'Enter')

  expect(attached).toEqual([['AB-2']])
})

test('ArrowDown in the search box moves into the list; Enter there attaches only what is already ticked', async () => {
  listHandler = () => page('AB-1', 'AB-2')
  await mount()

  await press(searchBox(), 'ArrowDown')
  expect(document.activeElement).toBe(listbox())

  // Never "attach whatever is first" from the search box.
  searchBox().focus()
  await press(searchBox(), 'Enter')
  expect(attached).toEqual([])

  await click(row('AB-2'))
  await press(searchBox(), 'Enter')
  expect(attached).toEqual([['AB-2']])
})

// --- empty states --------------------------------------------------------------

test('an empty "Assigned to me" says so and offers the full list', async () => {
  listHandler = (query) => (query.tab === 'all' ? page('AB-7') : page())
  await mount()

  expect(text(dialog())).toContain('Nothing assigned to you')
  expect(rows()).toHaveLength(0)

  await click(button('Show all tasks') as HTMLElement)
  expect(listCalls.at(-1)).toEqual({ tab: 'all', limit: 25 })
  expect(rows().map((r) => r.dataset.key)).toEqual(['AB-7'])
})

test('a search with no hits says what was searched for', async () => {
  listHandler = () => page()
  await mount()

  await type('zzz')
  await settleDebounce(320)
  expect(text(dialog())).toContain('No tasks found')
  expect(text(dialog())).toContain('“zzz”')
})

// --- errors --------------------------------------------------------------------

test('409: Jira is not set up for the project, with a way to its settings and no Retry', async () => {
  listHandler = () => {
    throw httpError(409, { error: 'This project has no Jira connection' })
  }
  await mount()

  expect(text(dialog())).toContain('Jira is not set up for this project')
  expect(text(dialog())).toContain('This project has no Jira connection')
  const link = [...document.body.querySelectorAll('a')].find((a) => text(a) === 'Open project settings')
  expect(link?.getAttribute('href')).toBe('/projects/p1/settings')
  expect(button('Retry')).toBeUndefined()
})

test('502: Jira refused the token, with a way to the Jira settings page', async () => {
  listHandler = () => {
    throw httpError(502, { error: 'Jira rejected the API token' })
  }
  await mount()

  expect(text(dialog())).toContain('Jira refused the connection')
  const link = [...document.body.querySelectorAll('a')].find((a) => text(a) === 'Open Jira settings')
  expect(link?.getAttribute('href')).toBe('/jira')
})

test('503: Jira could not be reached; Retry asks again and shows the rows when it answers', async () => {
  let attempts = 0
  listHandler = () => {
    attempts++
    if (attempts === 1) throw httpError(503, { error: 'Jira is not answering' })
    return page('AB-1')
  }
  await mount()

  expect(text(dialog())).toContain('Could not reach Jira')
  expect(text(dialog())).toContain('Jira is not answering')
  await click(button('Retry') as HTMLElement)

  expect(attempts).toBe(2)
  expect(rows().map((r) => r.dataset.key)).toEqual(['AB-1'])
})

// --- paging ------------------------------------------------------------------

test('"Load more" asks for the next page with the cursor and appends it; it goes when there is no cursor left', async () => {
  listHandler = (query) =>
    query.cursor === 'c1'
      ? { issues: [issue('AB-3')], nextCursor: null }
      : { issues: [issue('AB-1'), issue('AB-2')], nextCursor: 'c1' }
  await mount()

  expect(rows().map((r) => r.dataset.key)).toEqual(['AB-1', 'AB-2'])
  await click(button('Load more') as HTMLElement)

  expect(listCalls.at(-1)).toEqual({ tab: 'mine', limit: 25, cursor: 'c1' })
  expect(rows().map((r) => r.dataset.key)).toEqual(['AB-1', 'AB-2', 'AB-3'])
  expect(button('Load more')).toBeUndefined()
})

test('a task that comes back on two pages is listed once', async () => {
  listHandler = (query) =>
    query.cursor
      ? { issues: [issue('AB-2'), issue('AB-3')], nextCursor: null }
      : { issues: [issue('AB-1'), issue('AB-2')], nextCursor: 'c1' }
  await mount()
  await click(button('Load more') as HTMLElement)

  expect(rows().map((r) => r.dataset.key)).toEqual(['AB-1', 'AB-2', 'AB-3'])
})

// --- the preview pane ----------------------------------------------------------

test('the pane previews the highlighted row from Jira, once the highlight has rested on it', async () => {
  listHandler = () => page('AB-1', 'AB-2')
  await mount()
  await settleDebounce(260)

  expect(issueCalls).toEqual(['AB-1'])
  expect(text(dialog())).toContain('Body of AB-1')
  const open = [...document.body.querySelectorAll('a')].find((a) => text(a) === 'Open in Jira')
  expect(open?.getAttribute('href')).toBe('https://acme.atlassian.net/browse/AB-1')
  expect(open?.getAttribute('target')).toBe('_blank')
  expect(open?.getAttribute('rel')).toContain('noreferrer')

  await press(listbox(), 'ArrowDown')
  await settleDebounce(260)
  expect(issueCalls).toEqual(['AB-1', 'AB-2'])
  expect(text(dialog())).toContain('Body of AB-2')
})

test('moving through rows faster than the pause fetches only the one the highlight lands on', async () => {
  listHandler = () => page('AB-1', 'AB-2', 'AB-3')
  await mount()
  await settleDebounce(260)
  issueCalls = []

  await press(listbox(), 'ArrowDown')
  await press(listbox(), 'ArrowDown')
  await settleDebounce(260)

  expect(issueCalls).toEqual(['AB-3'])
})

// --- a phone ---------------------------------------------------------------------

test('on a phone each row has an eye button that swaps the list for its preview; Back returns to the list with the ticks kept', async () => {
  setViewport(500, 800)
  try {
    listHandler = () => page('AB-1', 'AB-2')
    await mount()
    // The preview pane is not on screen, so nothing is fetched for it.
    await settleDebounce(260)
    expect(issueCalls).toEqual([])
    expect(button('Back to the list')).toBeUndefined()

    await click(button('Preview AB-2') as HTMLElement)
    expect(button('Back to the list')).not.toBeUndefined()
    // The list pane is hidden below `md`, the preview pane shown.
    expect(listbox().parentElement?.classList.contains('max-md:hidden')).toBe(true)
    await settleDebounce(260)
    expect(issueCalls).toEqual(['AB-2'])
    expect(text(dialog())).toContain('Body of AB-2')

    // The preview can tick its task: the list is not on screen to do it from.
    await click(button('Select') as HTMLElement)
    await click(button('Back to the list') as HTMLElement)

    expect(button('Back to the list')).toBeUndefined()
    expect(listbox().parentElement?.classList.contains('max-md:hidden')).toBe(false)
    expect(row('AB-2').getAttribute('aria-selected')).toBe('true')
    expect(text(button('Attach (1)'))).toBe('Attach (1)')
  } finally {
    setViewport(1024, 768)
  }
})

test('from md up there is no Back button and both panes are always there', async () => {
  listHandler = () => page('AB-1')
  await mount()

  expect(button('Back to the list')).toBeUndefined()
  expect(listbox().parentElement?.classList.contains('max-md:hidden')).toBe(false)
})
