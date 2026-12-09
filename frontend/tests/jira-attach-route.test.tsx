// The Jira task picker's route through the real router
// (`/projects/:id/sessions/:id/jira`, app/router.tsx → project-routes.tsx's
// `SessionJiraRoute` → features/jira's `JiraAttachPage`): it is a bare route
// like the editor launcher (shared/store/tabs.ts's `isBareShellPath`), so
//
//   - the page is the whole screen: no tab bar, sidebar or status bar, with or
//     without a trailing slash;
//   - visiting it adds no tab to the workspace row — the stored row is never
//     even read, and the project layout's own "project not found" gate does not
//     stand in front of it (the page reads its own project and says so itself);
//   - the route gives the page its ids from the URL.
//
// The editor launcher's own versions of these claims, and the harness proving
// an ordinary page does get the shell, are in tests/editor-page.test.tsx; the
// path predicates themselves are in tests/tabs.test.ts.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import i18next from 'i18next'
import { Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { issue } from './jira-fixtures'
import { mockModule } from './mock-module'

let projectJiraRequests: string[] = []
let fileRequests: string[] = []

await mockModule('@/shared/api/generated/clients/getProjectJira', () => ({
  getProjectJira: async (opts: { path: { id: string } }) => {
    projectJiraRequests.push(opts.path.id)
    return {
      data: {
        connectionId: 'c1',
        connection: {
          id: 'c1',
          name: 'Acme',
          baseUrl: 'https://acme.atlassian.net',
          accountName: 'Ada',
          lastError: null,
        },
        projectKeys: [],
        defaultJql: null,
      },
    }
  },
}))
await mockModule('@/shared/api/generated/clients/listProjectJiraIssues', () => ({
  listProjectJiraIssues: async () => ({ data: { issues: [issue('AB-1')], nextCursor: null } }),
}))
await mockModule('@/shared/api/generated/clients/getProjectJiraIssue', () => ({
  getProjectJiraIssue: async (opts: { path: { key: string } }) => ({
    data: { ...issue(opts.path.key), issueUpdatedAt: null, markdown: `Live ${opts.path.key}` },
  }),
}))
await mockModule('@/shared/api/generated/clients/getApiSessionsIdFiles', () => ({
  getApiSessionsIdFiles: async (opts: { path: { id: string } }) => {
    fileRequests.push(opts.path.id)
    return {
      data: { files: [], usage: { fileCount: 0, sizeBytes: 0, maxFiles: 20, maxSessionBytes: 1e9 } },
    }
  },
}))

const { routeTree } = await import('../src/app/router')

const cimode = i18next.createInstance()
await cimode.init({ lng: 'cimode', fallbackLng: 'cimode' })

let container: HTMLDivElement
let root: Root | null = null
let client: QueryClient

const settle = async () => {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5))
    })
  }
}

async function mount(path: string) {
  container = document.createElement('div')
  document.body.append(container)
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [path] }) })
  await router.load()
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  // The workspace's project list, with no project in it: were the project
  // layout's lookup in front of this page, it would say "not found" here.
  client.setQueryData([{ url: '/api/projects' }], [])
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={cimode}>
        <JotaiProvider>
          <QueryClientProvider client={client}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </JotaiProvider>
      </I18nextProvider>,
    )
  })
  await settle()
}

beforeEach(() => {
  localStorage.clear()
  projectJiraRequests = []
  fileRequests = []
  document.body.innerHTML = ''
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = null
  document.body.innerHTML = ''
  client?.clear()
})

for (const path of ['/projects/p9/sessions/s9/jira', '/projects/p9/sessions/s9/jira/']) {
  test(`${path} renders the picker page alone — no tab bar, sidebar or status bar — for the ids in the URL`, async () => {
    await mount(path)

    expect(container.querySelector('[data-slot="jira-attach-page"]')).not.toBeNull()
    // The picker, for the project and session in the URL.
    expect(container.querySelector('[role="listbox"]')).not.toBeNull()
    expect(projectJiraRequests).toContain('p9')
    expect(fileRequests).toContain('s9')

    expect(container.querySelector('nav')).toBeNull()
    expect(container.querySelector('[data-slot="sidebar"]')).toBeNull()
    expect(container.querySelector('[data-slot="sidebar-wrapper"]')).toBeNull()
    expect(container.querySelector('footer')).toBeNull()
  })

  test(`${path} is not held up by the project lookup, and adds no workspace tab`, async () => {
    await mount(path)

    expect(container.textContent).not.toContain('projects.notFound')
    // `useWorkspaceSync` never mounts on a bare route, so the stored row is
    // never read, let alone adopted into.
    expect(localStorage.getItem('agentoo:tabs')).toBeNull()
  })
}
