// `JiraTaskPickerBody` (features/jira/components/jira-task-picker.tsx), the one
// picker body that two shells draw: a Base UI dialog (the composer's) and a
// plain page (the Telegram Mini App's). The point of sharing it is that any
// change to search, the list or the preview lands in both, so what is checked
// here is that the two variants show the same thing — the same rows with the
// same marks, the same live preview, the same keyboard — and differ only in the
// three parts that belong to a shell: the title, the description and the
// footer, which on the page must not need a dialog around them.
//
// Mounted for each variant in turn with the same fixtures, under a real
// (memory) router like tests/jira-task-picker.test.tsx, whose helpers this
// follows (that file stays the authority on the picker's behaviour in the
// dialog). English, since the texts are part of what is compared.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import i18next from 'i18next'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { Dialog, DialogContent } from '../src/shared/ui/dialog'
import en from '../src/shared/i18n/locales/en.json'
import { httpError, issue } from './jira-fixtures'
import { mockModule } from './mock-module'

type ListPage = { issues: ReturnType<typeof issue>[]; nextCursor: string | null }
let listHandler: () => Promise<ListPage> | ListPage = () => ({ issues: [], nextCursor: null })
let issueCalls: string[] = []

await mockModule('@/shared/api/generated/clients/listProjectJiraIssues', () => ({
  listProjectJiraIssues: async () => ({ data: await listHandler() }),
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

const { JiraTaskPickerBody } = await import('../src/features/jira/components/jira-task-picker')
type Variant = 'dialog' | 'page'

const english = i18next.createInstance()
await english.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
})

// --- harness -----------------------------------------------------------------

let attached: string[][] = []
let cancels = 0
let navigations = 0
let inSession: ReadonlySet<string> = new Set()

function Shell({ variant }: { variant: Variant }) {
  const body = (
    <JiraTaskPickerBody
      variant={variant}
      projectId="p1"
      attachedKeys={inSession}
      onAttach={(keys) => attached.push(keys)}
      onCancel={() => cancels++}
      onNavigate={() => navigations++}
    />
  )
  // The dialog's own shell, minus `JiraTaskPicker`'s: the body in a flex column
  // of a definite height, which is what both shells give it.
  return variant === 'dialog' ? (
    <Dialog open>
      <DialogContent className="flex h-[40rem] max-w-5xl flex-col gap-0 p-0 sm:max-w-5xl">
        {body}
      </DialogContent>
    </Dialog>
  ) : (
    <div data-testid="page" className="flex h-[40rem] flex-col">
      {body}
    </div>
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

async function mount(variant: Variant) {
  container = document.createElement('div')
  document.body.append(container)
  const rootRoute = createRootRoute({ component: () => <Shell variant={variant} /> })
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

async function unmount() {
  await act(async () => {
    root?.unmount()
  })
  root = null
  container?.remove()
  client?.clear()
  document.body.replaceChildren()
}

beforeEach(() => {
  attached = []
  cancels = 0
  navigations = 0
  inSession = new Set()
  issueCalls = []
  listHandler = () => ({ issues: [], nextCursor: null })
})

afterEach(async () => {
  await unmount()
})

// --- DOM helpers ---------------------------------------------------------------

// happy-dom's own viewport, as tests/shell.test.tsx drives `useIsMobile` — not
// `window.innerWidth = …`, which happy-dom keeps for good and which would make
// every later `setViewport` in another file a no-op (see
// tests/jira-task-picker.test.tsx).
type HappyWindow = { happyDOM: { setViewport(v: { width: number; height: number }): void } }
const setViewport = (width: number, height: number) =>
  (window as unknown as HappyWindow).happyDOM.setViewport({ width, height })

const text = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
const rows = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
const row = (key: string) => {
  const found = rows().find((el) => el.dataset.key === key)
  if (!found) throw new Error(`no row for ${key}`)
  return found
}
const button = (label: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => text(b) === label || b.getAttribute('aria-label') === label,
  )
const click = async (el: Element | undefined) => {
  if (!el) throw new Error('nothing to click')
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await settle()
}
const press = async (el: Element, key: string) => {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
}

/** Everything about the list and the pane that must not depend on the shell:
 * each row's text, whether it is ticked or disabled, and the pane's text. */
function snapshot() {
  return {
    rows: rows().map((el) => ({
      key: el.dataset.key,
      text: text(el),
      selected: el.getAttribute('aria-selected'),
      disabled: el.getAttribute('aria-disabled'),
    })),
    tabs: [...document.body.querySelectorAll('[data-slot="toggle-group-item"]')].map((el) =>
      text(el),
    ),
    search: document.body.querySelector('input[type="search"]')?.getAttribute('placeholder'),
    // The pane beside the list: the grid's second child.
    pane: text(rows()[0]?.closest('.grid')?.lastElementChild),
  }
}

const VARIANTS: Variant[] = ['dialog', 'page']

// --- the same body, two shells ---------------------------------------------------

test('both variants show the same rows, tabs, marks and preview for the same data', async () => {
  inSession = new Set(['AB-2'])
  listHandler = () => ({
    issues: [
      issue('AB-1', { summary: 'Login fails', status: 'In Progress', issueType: 'Bug' }),
      issue('AB-2', { summary: 'Add export', status: 'Done', statusCategory: 'done', issueType: 'Story' }),
    ],
    nextCursor: null,
  })

  const seen: Record<Variant, ReturnType<typeof snapshot>> = {
    dialog: { rows: [], tabs: [], search: null, pane: '' },
    page: { rows: [], tabs: [], search: null, pane: '' },
  }
  for (const variant of VARIANTS) {
    await mount(variant)
    // The preview follows the highlight once it has rested.
    await settle(260)
    await settle(30)
    seen[variant] = snapshot()
    await unmount()
    issueCalls = []
  }

  expect(seen.dialog.rows.map((r) => r.key)).toEqual(['AB-1', 'AB-2'])
  expect(seen.page).toEqual(seen.dialog)
  // …and it really is the same body doing it: the mark, the preview text.
  expect(seen.page.rows[1]?.text).toContain('In session')
  expect(seen.page.rows[1]?.selected).toBe('true')
  expect(seen.page.rows[1]?.disabled).toBe('true')
  expect(seen.page.pane).toContain('Body of AB-1')
})

test('both variants hand the ticked keys, in order, to onAttach — and do not close anything themselves', async () => {
  listHandler = () => ({ issues: [issue('AB-1'), issue('AB-2'), issue('AB-3')], nextCursor: null })
  for (const variant of VARIANTS) {
    attached = []
    await mount(variant)

    await click(row('AB-3'))
    await click(row('AB-1'))
    expect(text(button('Attach (2)'))).toBe('Attach (2)')
    await click(button('Attach (2)'))

    expect(attached).toEqual([['AB-3', 'AB-1']])
    // What happens next is the shell's: the body is still there, ticks and all.
    expect(row('AB-3').getAttribute('aria-selected')).toBe('true')
    expect(cancels).toBe(0)
    await unmount()
  }
})

test('both variants attach from the keyboard the same way: Space ticks, Enter attaches', async () => {
  listHandler = () => ({ issues: [issue('AB-1'), issue('AB-2')], nextCursor: null })
  for (const variant of VARIANTS) {
    attached = []
    await mount(variant)
    const list = document.body.querySelector<HTMLElement>('[role="listbox"]')
    if (!list) throw new Error('no list')

    await press(list, 'ArrowDown')
    await press(list, ' ')
    await press(list, 'Enter')

    expect(attached).toEqual([['AB-2']])
    await unmount()
  }
})

test('Cancel calls onCancel in both variants', async () => {
  listHandler = () => ({ issues: [issue('AB-1')], nextCursor: null })
  for (const variant of VARIANTS) {
    cancels = 0
    await mount(variant)
    await click(button('Cancel'))
    expect(cancels).toBe(1)
    await unmount()
  }
})

test('an error state’s link out calls onNavigate in both variants', async () => {
  listHandler = () => {
    throw httpError(409, { error: 'This project has no Jira connection' })
  }
  for (const variant of VARIANTS) {
    navigations = 0
    await mount(variant)
    const link = [...document.body.querySelectorAll('a')].find(
      (a) => text(a) === 'Open project settings',
    )
    expect(link?.getAttribute('href')).toBe('/projects/p1/settings')
    await click(link)
    expect(navigations).toBe(1)
    await unmount()
  }
})

// --- what differs: the shell's own parts -------------------------------------------

test('the dialog variant titles itself with the dialog’s own title and footer', async () => {
  listHandler = () => ({ issues: [issue('AB-1')], nextCursor: null })
  await mount('dialog')

  expect(text(document.body.querySelector('[data-slot="dialog-title"]'))).toBe('Attach Jira tasks')
  expect(document.body.querySelector('[data-slot="dialog-header"]')).not.toBeNull()
  expect(document.body.querySelector('[data-slot="dialog-footer"]')).not.toBeNull()
})

test('the page variant draws its own title, description and footer, with no dialog around them', async () => {
  listHandler = () => ({ issues: [issue('AB-1')], nextCursor: null })
  await mount('page')

  expect(document.body.querySelector('[data-slot^="dialog"]')).toBeNull()
  const title = document.body.querySelector('[data-slot="jira-picker-title"]')
  expect(title?.tagName).toBe('H1')
  expect(text(title)).toBe('Attach Jira tasks')
  // The description is for assistive technology only, as in the dialog.
  const description = [...document.body.querySelectorAll('.sr-only')].find((el) =>
    text(el).startsWith('Search or browse tasks'),
  )
  expect(description).toBeDefined()
  expect(document.body.querySelector('[data-slot="jira-picker-header"]')).not.toBeNull()
  const footer = document.body.querySelector('[data-slot="jira-picker-footer"]')
  expect(text(footer)).toBe('CancelAttach')
})

test('on a phone the page variant also swaps the list for a row’s preview, with Back', async () => {
  setViewport(500, 800)
  try {
    listHandler = () => ({ issues: [issue('AB-1'), issue('AB-2')], nextCursor: null })
    await mount('page')
    await settle(260)
    expect(issueCalls).toEqual([])

    await click(button('Preview AB-2'))
    await settle(260)
    await settle(30)
    expect(button('Back to the list')).not.toBeUndefined()
    expect(text(document.body)).toContain('Body of AB-2')

    await click(button('Back to the list'))
    expect(button('Back to the list')).toBeUndefined()
    expect(rows()).toHaveLength(2)
  } finally {
    setViewport(1024, 768)
  }
})
