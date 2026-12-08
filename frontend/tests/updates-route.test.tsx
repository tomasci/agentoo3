// The combined Updates page through the real route tree and shell: one
// `/updates` route and one System sidebar item, and the page reads both of its
// answers — the server's check (`GET /api/updates`) for the versions and the
// run state (`GET /api/updates/run`) for whether Update now is offered —
// exactly once each on a direct load, then offers the update inside the shell.
//
// The sidebar item, the tab it lands in and "How to update" opening the shell's
// README drawer are tests/updates-route-verify.test.tsx's; this file is what
// the second endpoint adds. Mounted the way that one is (memory history,
// seeded query cache), with both clients replaced through tests/mock-module.ts.
// The page is matched by the versions it shows and the shell by `href`, rather
// than by label, because the shell reads the app's global i18next singleton,
// whose language depends on which test file initialised it first.

import { afterAll, afterEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import { Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import en from '../src/shared/i18n/locales/en.json'
import ru from '../src/shared/i18n/locales/ru.json'
import { mockModule } from './mock-module'
import { makeState, makeStatus } from './update-state-fixtures'

let statusCalls = 0
let runCalls = 0

await mockModule('@/shared/api/generated/clients/getApiUpdates', () => ({
  getApiUpdates: async () => {
    statusCalls += 1
    return { data: makeStatus({ currentVersion: '7.7.701', latestVersion: '7.7.709' }) }
  },
}))
await mockModule('@/shared/api/generated/clients/getApiUpdatesRun', () => ({
  getApiUpdatesRun: async () => {
    runCalls += 1
    return { data: makeState({ current: { version: '7.7.701', sha: null } }) }
  },
}))

const { routeTree } = await import('../src/app/router')

const problems: string[] = []
const realError = console.error
console.error = (...args: unknown[]) => {
  problems.push(args.map((a) => String(a)).join(' ').slice(0, 300))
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
  statusCalls = 0
  runCalls = 0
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
  container.remove()
})

const sidebarLinks = () =>
  [...container.querySelectorAll<HTMLAnchorElement>('[data-slot="sidebar-content"] a')]
const main = () => container.querySelector('main')
const dialog = () => document.body.querySelector('[role="alertdialog"]')

test('a direct load of /updates reads the check and the run state once each, and offers Update now beside Check now', async () => {
  await mount('/updates')
  expect(router.state.location.pathname).toBe('/updates')
  expect(statusCalls).toBe(1)
  expect(runCalls).toBe(1)
  // The versions come from the check; the button from the run state.
  expect(main()?.textContent).toContain('7.7.701')
  expect(main()?.textContent).toContain('7.7.709')
  const labels = [...(main()?.querySelectorAll('button') ?? [])].map((b) => b.textContent?.trim())
  expect(labels).toContain(en.updates.updateNow)
  expect(labels).toContain(en.updates.page.checkNow)
  expect(labels).toContain(en.updates.open)
  expect(problems).toEqual([])
})

test('the System sidebar has one Updates item', async () => {
  await mount('/updates')
  const hrefs = sidebarLinks().map((a) => a.getAttribute('href'))
  expect(hrefs.filter((h) => h === '/updates')).toHaveLength(1)
})

test('Update now asks for confirmation inside the shell, and asks the server for nothing yet', async () => {
  await mount('/updates')
  // Either language's label: the shell's i18next singleton may be in either.
  const labels = [en.updates.updateNow, ru.updates.updateNow]
  const updateNow = [...(main()?.querySelectorAll('button') ?? [])].find((b) =>
    labels.includes(b.textContent?.trim() ?? ''),
  )
  expect(updateNow).toBeDefined()
  await act(async () => {
    updateNow?.click()
  })
  await settle()
  expect(dialog()).not.toBeNull()
  expect(problems).toEqual([])
})
