// System → Updates, through the real route tree and shell: the System
// sidebar's Updates item is the last one (after Configuration), navigates to
// `/updates`, is marked current there (and only there), the page it lands on
// is `UpdatesPage`, the tab you are on is the system tab, and the page's "How
// to update" opens the README drawer the Shell itself mounts.
//
// Mounted the way tests/usage-route-verify.test.tsx mounts the shell (memory
// history, seeded query cache), with the updates client replaced through
// tests/mock-module.ts. Links are matched by `href` and the page by the
// version it shows rather than by label, because the shell reads the app's
// global i18next singleton, whose language depends on which test file
// initialised it first (the one button found by label accepts either locale).

import { afterAll, afterEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import { Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import en from '../src/shared/i18n/locales/en.json'
import ru from '../src/shared/i18n/locales/ru.json'
import { mockModule } from './mock-module'
import { makeState } from './update-state-fixtures'

let updatesCalls = 0

// Versions with no other meaning anywhere in the shell, so finding one on the
// page proves it is UpdatesPage's summary.
const CURRENT = '7.7.701'
const LATEST = '7.7.709'

await mockModule('@/shared/api/generated/clients/getApiUpdates', () => ({
  getApiUpdates: async () => {
    updatesCalls += 1
    return {
      data: {
        currentVersion: CURRENT,
        latestVersion: LATEST,
        updateAvailable: true,
        lastCheckedAt: '2026-12-08T12:00:00.000Z',
        lastCheckOk: true,
        lastError: null,
      },
    }
  },
}))

// The page also reads the update run for its Update now button (see
// tests/updates-route.test.tsx); without this it would ask the real API.
await mockModule('@/shared/api/generated/clients/getApiUpdatesRun', () => ({
  getApiUpdatesRun: async () => ({ data: makeState() }),
}))

const { routeTree } = await import('../src/app/router')
const { activeTabIdForPath, SYSTEM_TAB_ID } = await import('../src/shared/store/tabs')

const problems: string[] = []
const realError = console.error
console.error = (...args: unknown[]) => {
  problems.push(
    args
      .map((a) => String(a))
      .join(' ')
      .slice(0, 300),
  )
  realError(...args)
}
afterAll(() => {
  console.error = realError
})

let container: HTMLDivElement
let root: Root | null = null
let router: ReturnType<typeof createRouter>

const settle = async () => {
  for (let i = 0; i < 8; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5))
    })
}

async function mount(path: string) {
  updatesCalls = 0
  problems.length = 0
  container = document.createElement('div')
  document.body.append(container)
  router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [path] }) })
  await router.load()
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  client.setQueryData([{ url: '/api/projects' }], [])
  client.setQueryData([{ url: '/api/ssh-keys' }], [])
  client.setQueryData([{ url: '/api/health' }], { claudeCredential: true, version: '0.1.41' })
  client.setQueryData([{ url: '/api/whats-new' }], {
    installedVersion: null,
    installedAt: null,
    pending: false,
  })
  client.setQueryData([{ url: '/api/notifications' }], {
    items: [],
    hasUnread: false,
    truncated: false,
  })
  client.setQueryData([{ url: '/api/docker/detection' }], { enabled: true, projects: [] })
  client.setQueryData([{ url: '/api/sessions/overview' }, { window: '1d' }], {
    running: [],
    unchecked: [],
    recent: [],
    window: '1d',
  })
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <JotaiProvider>
        <QueryClientProvider client={client}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </JotaiProvider>,
    )
  })
  await settle()
}

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = null
  container?.remove()
  document.body.replaceChildren()
})

const sidebarLinks = () => [
  ...container.querySelectorAll<HTMLAnchorElement>('[data-slot="sidebar-content"] a'),
]
const sidebarLink = (href: string) => sidebarLinks().find((a) => a.getAttribute('href') === href)
/** The desktop tab row's tab buttons claiming to be the page you are on. */
const currentTabs = () =>
  [...container.querySelectorAll('nav ul > li button')].filter(
    (b) => b.getAttribute('aria-current') === 'page',
  )
/** The system tab is the only one drawn with an icon (app/tab-bar.tsx). */
const isSystemTab = (el: Element | undefined) => Boolean(el?.querySelector('svg'))
const main = () => container.querySelector('main')
const drawer = () => document.querySelector('[data-slot="drawer-popup"]')

test('/updates resolves to the system tab', () => {
  expect(activeTabIdForPath('/updates')).toBe(SYSTEM_TAB_ID)
})

test('Updates is the last item of the System nav, right after Configuration', async () => {
  await mount('/sessions')
  const hrefs = sidebarLinks().map((a) => a.getAttribute('href'))
  expect(hrefs.length).toBeGreaterThan(2)
  expect(hrefs.at(-1)).toBe('/updates')
  expect(hrefs.at(-2)).toBe('/settings')
  expect(hrefs.filter((h) => h === '/updates')).toHaveLength(1)
})

test('clicking the System sidebar Updates item lands on /updates, marks it current, and renders the page', async () => {
  await mount('/sessions')
  const updates = sidebarLink('/updates')
  expect(updates !== undefined).toBe(true)
  expect(updates?.getAttribute('aria-current')).toBeNull()
  expect(updatesCalls).toBe(0)

  await act(async () => {
    updates?.click()
  })
  await settle()

  expect(router.state.location.pathname).toBe('/updates')
  expect(sidebarLink('/updates')?.getAttribute('aria-current')).toBe('page')
  expect(sidebarLink('/updates')?.hasAttribute('data-active')).toBe(true)
  expect(sidebarLink('/settings')?.getAttribute('aria-current')).toBeNull()
  expect(sidebarLink('/sessions')?.getAttribute('aria-current')).toBeNull()
  expect(updatesCalls).toBe(1)
  expect(main()?.textContent).toContain(CURRENT)
  expect(main()?.textContent).toContain(LATEST)
  expect(problems).toEqual([])
})

test('a direct load of /updates renders the page in the system tab with the Updates item current', async () => {
  await mount('/updates')
  expect(sidebarLink('/updates')?.getAttribute('aria-current')).toBe('page')
  expect(
    sidebarLinks()
      .filter((a) => a.getAttribute('aria-current') === 'page')
      .map((a) => a.getAttribute('href')),
  ).toEqual(['/updates'])
  const tabs = currentTabs()
  expect(tabs).toHaveLength(1)
  expect(isSystemTab(tabs[0])).toBe(true)
  expect(main()?.textContent).toContain(LATEST)
  expect(updatesCalls).toBe(1)
  expect(problems).toEqual([])
})

test("the page's How to update opens the README drawer the Shell mounts", async () => {
  await mount('/updates')
  expect(drawer() == null).toBe(true)
  // Either language's label: the shell's i18next singleton may be in either.
  const labels = [en.updates.open, ru.updates.open]
  const howTo = [...(main()?.querySelectorAll('button') ?? [])].find((b) =>
    labels.includes(b.textContent?.trim() ?? ''),
  )
  expect(howTo !== undefined).toBe(true)
  await act(async () => {
    howTo?.click()
  })
  await settle()
  const headings = [...(drawer()?.querySelectorAll('h1, h2') ?? [])].map((h) =>
    h.textContent?.trim(),
  )
  expect(headings).toContain('agentoo')
  expect(headings).toContain('Install')
  expect(problems).toEqual([])
})
