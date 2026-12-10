// One Jira draft on a page of its own (features/jira/components/jira-draft-page.tsx):
// what the Telegram bot's draft card opens as a Mini App from its Edit button,
// at `/projects/:id/sessions/:id/jira/drafts/:actionId`, and a browser can open too.
//
//   D1  the draft opens in its editor, and saving sends the whole request with the change;
//   D2  Send from here; inside Telegram the Mini App closes once the draft is sent
//       (or discarded), after a moment; a draft already sent when the page opened
//       stays up to be read;
//   D3  a draft that is not in the session says so;
//   D4  the route is a bare one, with no app shell, like the task picker's.
//
// Under a memory router, the generated clients mocked through ./mock-module,
// English. Inside Telegram is simulated as in tests/jira-attach-page.test.tsx.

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
import type { JiraAction } from '../src/shared/api/generated/types/JiraAction'
import en from '../src/shared/i18n/locales/en.json'
import { isBareShellPath } from '../src/shared/store/tabs'
import { mockModule } from './mock-module'

const P = 'p1'
const S = 's1'
const DRAFT = 'd-1'
const MINI_APP_KEY = 'agentoo:tg-mini-app'
const T = '2026-12-10T10:00:00.000Z'

const comment = (o: Partial<JiraAction> = {}): JiraAction => ({
  id: DRAFT,
  sessionId: S,
  turnId: 't1',
  kind: 'comment',
  state: 'draft',
  request: { kind: 'comment', key: 'AB-1', body: 'QA is reproducing it.' },
  result: null,
  context: {
    target: { key: 'AB-1', summary: 'Login fails', status: 'In Progress', statusCategory: 'indeterminate' },
  },
  error: null,
  sentBy: null,
  createdAt: T,
  updatedAt: T,
  doneAt: null,
  ...o,
})

let actions: JiraAction[] = []
let revisions: Record<string, unknown>[] = []
let sends: unknown[] = []
let events: string[] = []

await mockModule('@/shared/api/generated/clients/listSessionJiraActions', () => ({
  listSessionJiraActions: async () => ({ data: { actions: actions.map((a) => ({ ...a })) } }),
}))
await mockModule('@/shared/api/generated/clients/reviseSessionJiraDraft', () => ({
  reviseSessionJiraDraft: async (opts: { body: { request: Record<string, unknown> } }) => {
    revisions.push(opts.body.request)
    actions = actions.map((a) => (a.id === DRAFT ? { ...a, request: opts.body.request } : a))
    return { data: actions.find((a) => a.id === DRAFT) }
  },
}))
await mockModule('@/shared/api/generated/clients/sendSessionJiraDraft', () => ({
  sendSessionJiraDraft: async (opts: { body: unknown }) => {
    sends.push(opts.body)
    actions = actions.map((a) =>
      a.id === DRAFT
        ? {
            ...a,
            state: 'done',
            sentBy: 'user',
            result: {
              key: 'AB-1',
              url: 'https://acme.atlassian.net/browse/AB-1',
              summary: 'Login fails',
              status: 'In Progress',
              statusCategory: 'indeterminate',
              commentUrl: 'https://acme.atlassian.net/browse/AB-1?focusedCommentId=7',
              fileId: null,
            },
          }
        : a,
    )
    return { data: actions.find((a) => a.id === DRAFT) }
  },
}))
await mockModule('@/shared/api/generated/clients/discardSessionJiraDraft', () => ({
  discardSessionJiraDraft: async () => {
    actions = actions.map((a) => (a.id === DRAFT ? { ...a, state: 'discarded' } : a))
    return { data: actions.find((a) => a.id === DRAFT) }
  },
}))
await mockModule('@/shared/api/generated/clients/getApiSessionsIdFiles', () => ({
  getApiSessionsIdFiles: async () => ({
    data: { files: [], usage: { fileCount: 0, sizeBytes: 0, maxFiles: 20, maxSessionBytes: 1e9 } },
  }),
}))

const { JiraDraftPage } = await import('../src/features/jira/components/jira-draft-page')

const english = i18next.createInstance()
await english.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
})

let container: HTMLDivElement | undefined
let root: Root | undefined
let client: QueryClient

const settle = async (ms = 20) => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}
const until = async (done: () => boolean, ms = 2000) => {
  for (let waited = 0; waited < ms && !done(); waited += 10) await settle(10)
}
const text = () => container?.textContent ?? ''
const button = (label: string) =>
  [...(container?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === label)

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

async function mount(actionId = DRAFT) {
  container = document.createElement('div')
  document.body.append(container)
  const rootRoute = createRootRoute()
  const page = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$projectId/sessions/$sessionId/jira/drafts/$actionId',
    component: function Page() {
      const params = page.useParams()
      return <JiraDraftPage {...params} />
    },
  })
  const session = createRoute({
    getParentRoute: () => rootRoute,
    path: '/projects/$projectId/sessions/$sessionId',
    component: () => <p>The session page</p>,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([page, session]),
    history: createMemoryHistory({
      initialEntries: [`/projects/${P}/sessions/${S}/jira/drafts/${actionId}`],
    }),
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
  await until(() => !text().includes('Loading'))
}

beforeEach(() => {
  actions = [comment()]
  revisions = []
  sends = []
  events = []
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

test('D1: the draft opens in its editor; Save sends the whole request with the new text', async () => {
  await mount()
  expect(text()).toContain('Jira draft')
  const body = container?.querySelector<HTMLTextAreaElement>(`#jira-draft-${DRAFT}-text`)
  expect(body?.value).toBe('QA is reproducing it.')
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  await act(async () => {
    setter?.call(body, 'QA has reproduced it.')
    body?.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    button('Save draft')?.click()
  })
  await settle()
  expect(revisions).toEqual([{ kind: 'comment', key: 'AB-1', body: 'QA has reproduced it.' }])
  // Saved: the card is back, with its buttons.
  expect(button('Post comment')).toBeDefined()
})

test('D2: sent from the page inside Telegram, the Mini App closes after a moment', async () => {
  stubTelegram()
  await mount()
  await act(async () => {
    button('Cancel')?.click()
  })
  await act(async () => {
    button('Post comment')?.click()
  })
  await until(() => events.includes('close'))
  expect(sends).toEqual([{ actor: 'user' }])
  expect(text()).toContain('Commented on AB-1')
  expect(events).toEqual(['close'])
})

test('D2: a draft already sent when the page opened stays up to be read', async () => {
  stubTelegram()
  actions = [comment({ state: 'done' })]
  await mount()
  await settle(1200)
  expect(text()).toContain('Commented on AB-1')
  expect(events).toEqual([])
})

test('D3: a draft that is not in the session says so, with the way back', async () => {
  await mount('d-404')
  expect(text()).toContain('No such draft')
  expect(button('Back to the session')).toBeDefined()
})

test('D4: the draft page is a bare route, like the task picker', () => {
  expect(isBareShellPath(`/projects/${P}/sessions/${S}/jira/drafts/${DRAFT}`)).toBe(true)
  expect(isBareShellPath(`/projects/${P}/sessions/${S}/jira`)).toBe(true)
  expect(isBareShellPath(`/projects/${P}/sessions/${S}/jira/drafts`)).toBe(false)
  expect(isBareShellPath(`/projects/${P}/sessions/${S}/jira/drafts/${DRAFT}/x`)).toBe(false)
})
