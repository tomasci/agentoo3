// The notification bell's `update` row (features/notifications'
// NotificationList → UpdateRow): the item the server adds once its update
// check has found a newer release. Unlike a session or suggestion row it has
// nowhere to navigate to, so it is not a link; it carries a "How to update"
// button that closes the popover and opens the README drawer
// (features/updates' UpdateReadmeDrawer, mounted once in the app's Shell —
// mounted alongside the bell here, under one jotai Provider, the same way).
//
// Harness from tests/notification-bell.test.tsx: the real bell, real hooks, a
// real QueryClient, the two notification clients mocked per-file through
// ./mock-module, and a small memory router with the routes the other rows link
// to. Rendered under the real English bundle rather than `cimode`, because the
// row's title and description interpolate the versions, which `cimode` drops.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import i18next from 'i18next'
import { Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import type { NotificationFeed } from '../src/shared/api/generated/types/NotificationFeed'
import type { NotificationItem } from '../src/shared/api/generated/types/NotificationItem'
import en from '../src/shared/i18n/locales/en.json'
import { mockModule } from './mock-module'

const english = i18next.createInstance()
await english.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
})

// ── fixtures ────────────────────────────────────────────────────────────────

const U1: NotificationItem = {
  source: 'update',
  id: '1.5.190',
  at: '2026-12-08T09:30:00.000Z',
  unread: true,
  version: '1.5.190',
  currentVersion: '1.5.188',
}
const S1: NotificationItem = {
  source: 'session',
  id: 'aaaabbbb-sess-one',
  at: '2026-12-08T08:00:00.000Z',
  unread: true,
  projectId: 'proj-alpha',
  projectName: 'Alpha',
  title: 'Fix the login bug',
  status: 'completed',
}
const G1: NotificationItem = {
  source: 'suggestion',
  id: 'sug-one',
  at: '2026-12-08T07:00:00.000Z',
  unread: false,
  kind: 'agent',
  action: 'create',
  name: 'reviewer',
  title: 'Add a reviewer agent',
}

const read = (item: NotificationItem): NotificationItem => ({ ...item, unread: false })
const feedOf = (items: NotificationItem[]): NotificationFeed => ({
  items,
  hasUnread: items.some((i) => i.unread),
  truncated: false,
})

// ── mocked clients ──────────────────────────────────────────────────────────

let feed: NotificationFeed = feedOf([U1, S1, G1])
let postBodies: unknown[] = []

await mockModule('@/shared/api/generated/clients/getApiNotifications', () => ({
  getApiNotifications: async () => ({ data: feed }),
}))
await mockModule('@/shared/api/generated/clients/postApiNotificationsRead', () => ({
  postApiNotificationsRead: async (opts: { body: unknown }) => {
    postBodies.push(opts.body)
    return { data: { items: feed.items.map(read), hasUnread: false, truncated: false } }
  },
}))

const { NotificationBell } = await import('../src/features/notifications')
const { UpdateReadmeDrawer } = await import('../src/features/updates')
const { formatNotificationTime } = await import('../src/features/notifications/lib/format')

// ── harness ─────────────────────────────────────────────────────────────────

let container: HTMLDivElement
let client: QueryClient
let root: Root | undefined
let router: ReturnType<typeof buildRouter>

async function settle(ticks = 10) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5))
    })
  }
}

function buildRouter() {
  const rootRoute = createRootRoute({
    component: () => (
      <>
        <header>
          <NotificationBell />
        </header>
        <main>
          <Outlet />
        </main>
      </>
    ),
  })
  const page = (path: string, label: string) =>
    createRoute({ getParentRoute: () => rootRoute, path, component: () => <p>{label}</p> })
  const routeTree = rootRoute.addChildren([
    page('/', 'home'),
    page('/sessions', 'all sessions'),
    page('/library/suggested', 'suggested'),
    page('/library/suggestions/$id', 'suggestion page'),
    page('/projects/$projectId/sessions/$sessionId', 'session page'),
  ])
  return createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ['/'] }) })
}

async function mount() {
  container = document.createElement('div')
  document.body.append(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  router = buildRouter()
  await router.load()
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={english}>
        <JotaiProvider>
          <QueryClientProvider client={client}>
            <RouterProvider router={router} />
            <UpdateReadmeDrawer />
          </QueryClientProvider>
        </JotaiProvider>
      </I18nextProvider>,
    )
  })
  await settle()
}

const bell = () => {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button')].filter((b) =>
    [en.notifications.bell, en.notifications.bellUnread].includes(
      b.getAttribute('aria-label') ?? '',
    ),
  )
  if (found.length !== 1) throw new Error(`expected one bell, got ${found.length}`)
  return found[0] as HTMLButtonElement
}
const panel = () => document.querySelector('[data-slot="popover-content"]')
const panelOpen = () => panel() !== null
const rows = () => [...(panel()?.querySelectorAll<HTMLElement>('li > [data-slot="item"]') ?? [])]
const titleOf = (row: HTMLElement | undefined) =>
  row?.querySelector('[data-slot="item-title"]')?.textContent ?? ''
const descriptionOf = (row: HTMLElement | undefined) =>
  row?.querySelector('[data-slot="item-description"]')?.textContent ?? ''
/** Booleans and strings, never elements, in assertions (see notification-bell.test.tsx). */
const isHighlighted = (row: HTMLElement) => {
  const title = row.querySelector('[data-slot="item-title"]')
  const first = title?.firstElementChild
  return {
    muted: row.getAttribute('data-variant') === 'muted',
    leadingDot: Boolean(first?.matches('[data-fixed-tone].bg-destructive')),
    srLabel: [...(title?.querySelectorAll('.sr-only') ?? [])].some(
      (el) => el.textContent === en.notifications.unread,
    ),
  }
}
const NOT_HIGHLIGHTED = { muted: false, leadingDot: false, srLabel: false }
const HIGHLIGHTED = { muted: true, leadingDot: true, srLabel: true }

/** The drawer's popup — found by slot, not role (the popover is a dialog too). */
const drawer = () => document.querySelector('[data-slot="drawer-popup"]')
const drawerOpen = () => drawer() !== null
const howTo = (row: HTMLElement | undefined) =>
  [...(row?.querySelectorAll('button') ?? [])].find(
    (b) => b.textContent?.trim() === en.notifications.update.howTo,
  )

const click = async (el: Element | null | undefined) => {
  if (!el) throw new Error('nothing to click')
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await settle()
}
const openPanel = async () => {
  if (panel()) throw new Error('panel already open')
  await click(bell())
  if (!panel()) throw new Error('panel did not open')
}

beforeEach(() => {
  feed = feedOf([U1, S1, G1])
  postBodies = []
  document.body.replaceChildren()
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = undefined
  client?.clear()
  document.body.replaceChildren()
})

// ── the row ─────────────────────────────────────────────────────────────────

test('the update row is not a link and contains none', async () => {
  await mount()
  await openPanel()
  const [update] = rows()
  expect(update?.tagName).toBe('DIV')
  expect(update?.hasAttribute('href')).toBe(false)
  expect(update?.querySelectorAll('a').length).toBe(0)
  expect(update?.closest('a') == null).toBe(true)
})

test('its title names the new version, its description the running one and the time', async () => {
  await mount()
  await openPanel()
  const [update] = rows()
  expect(titleOf(update).replace(en.notifications.unread, '')).toBe('Update 1.5.190 available')
  const time = formatNotificationTime(U1.at, 'en')
  // A positive control on the formatter, so the next line cannot pass on an
  // empty string.
  expect(time).toMatch(/2026/)
  expect(descriptionOf(update)).toBe(`You're on 1.5.188 · ${time}`)
  expect(howTo(update)?.getAttribute('type')).toBe('button')
})

test('session and suggestion rows still render as links alongside it, in server order', async () => {
  await mount()
  await openPanel()
  const [update, session, suggestion] = rows()
  expect(rows()).toHaveLength(3)
  expect(update?.tagName).toBe('DIV')
  expect(session?.tagName).toBe('A')
  expect(session?.getAttribute('href')).toBe(`/projects/${S1.projectId}/sessions/${S1.id}`)
  expect(titleOf(session)).toContain('Fix the login bug')
  expect(suggestion?.tagName).toBe('A')
  expect(suggestion?.getAttribute('href')).toBe(`/library/suggestions/${G1.id}`)
  expect(titleOf(suggestion)).toBe('Add a reviewer agent')
  // The other rows carry no "How to update" button.
  expect(howTo(session) === undefined && howTo(suggestion) === undefined).toBe(true)
})

// ── unread highlight ────────────────────────────────────────────────────────

test('an unread update row is highlighted like any other, and the mark-read POST covers it', async () => {
  await mount()
  expect(bell().getAttribute('aria-label')).toBe(en.notifications.bellUnread)
  await openPanel()
  await settle()
  // The update is the newest item, so it is what `upTo` names.
  expect(postBodies).toEqual([{ upTo: U1.at }])
  const [update, session, suggestion] = rows()
  expect(update && isHighlighted(update)).toEqual(HIGHLIGHTED)
  expect(session && isHighlighted(session)).toEqual(HIGHLIGHTED)
  expect(suggestion && isHighlighted(suggestion)).toEqual(NOT_HIGHLIGHTED)
})

test('a read update row is not highlighted', async () => {
  feed = feedOf([read(U1), S1, G1])
  await mount()
  await openPanel()
  await settle()
  const [update, session] = rows()
  expect(update && isHighlighted(update)).toEqual(NOT_HIGHLIGHTED)
  expect(session && isHighlighted(session)).toEqual(HIGHLIGHTED)
  expect(titleOf(update)).toBe('Update 1.5.190 available')
})

// ── How to update ───────────────────────────────────────────────────────────

test('"How to update" closes the popover and opens the drawer showing the README', async () => {
  await mount()
  await openPanel()
  expect(drawerOpen()).toBe(false)

  await click(howTo(rows()[0]))

  expect(panelOpen()).toBe(false)
  expect(drawerOpen()).toBe(true)
  const dialog = drawer()
  expect(dialog?.getAttribute('role')).toBe('dialog')
  expect(dialog?.getAttribute('data-swipe-direction')).toBe('right')
  expect(dialog?.textContent).toContain(en.updates.drawerTitle)
  const h1 = [...(dialog?.querySelectorAll('h1') ?? [])].map((h) => h.textContent?.trim())
  expect(h1).toContain('agentoo')
  const headings = [...(dialog?.querySelectorAll('h1, h2, h3') ?? [])].map((h) =>
    h.textContent?.trim(),
  )
  expect(headings).toContain('Install')
  // A button, not a link: nothing navigated.
  expect(router.state.location.pathname).toBe('/')
})

test('after "How to update", the drawer closes from its own button and reopening the bell highlights nothing', async () => {
  await mount()
  await openPanel()
  await settle()
  expect(postBodies).toHaveLength(1)
  await click(howTo(rows()[0]))
  expect(drawerOpen()).toBe(true)

  const close = [...(drawer()?.querySelectorAll('button') ?? [])].find(
    (b) => b.textContent?.trim() === en.updates.close,
  )
  await click(close)
  await settle()
  expect(drawerOpen()).toBe(false)

  // Closing through the row resets the panel the same way a navigation does.
  await openPanel()
  await settle()
  expect(rows().map(isHighlighted)).toEqual([NOT_HIGHLIGHTED, NOT_HIGHLIGHTED, NOT_HIGHLIGHTED])
  expect(postBodies).toHaveLength(1)
})
