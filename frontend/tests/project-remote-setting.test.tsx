// The editable Remote fact in a project's Settings page (project-overview.tsx):
// rendered for every project, including one with no remote; prefilled with the
// current remote; Save enabled only for a non-empty trimmed value that differs
// from the current one and not while the request is in flight; Save sends
// exactly `PATCH /api/projects/<id>` with `{ remoteUrl }` (trimmed) and toasts;
// a 400/409 `{ error }` replaces the hint with a destructive alert that typing
// clears; a project still being set up (pending/cloning) locks the control and
// says why; the hint varies with status; a changed `remoteUrl` from a refetch
// resyncs the input; and the Authentication card follows an ssh remote for
// every source, with a hint that depends on whether the project was cloned.
//
// Mounted through the real router at `/projects/p1/settings`, with the shell's
// ambient queries seeded the way tests/project-disk-usage-settings.test.tsx
// seeds them, and the requests answered at the transport (the generated
// client's axios adapter, the idiom of tests/disk-usage-api.ts), so the PATCH
// asserted is the request the browser would send: method, URL and JSON body.

import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios'
import i18next from 'i18next'
import { Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { routeTree } from '../src/app/router'
import { client as apiClient } from '../src/shared/api/generated/.kubb/client'
import { getApiProjectsQueryKey } from '../src/shared/api/generated/hooks/useGetApiProjects'
import { getProjectGitIdentityQueryKey } from '../src/shared/api/generated/hooks/useGetProjectGitIdentity'
import en from '../src/shared/i18n/locales/en.json'
import { Toaster, toast } from '../src/shared/ui/toast'
import { seedDiskUsage } from './disk-usage-api'

const english = i18next.createInstance()
await english.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
})

type Source = 'clone' | 'empty' | 'existing'
type Status = 'pending' | 'cloning' | 'ready' | 'needs_manual' | 'failed'

const makeProject = (over: { source?: Source; status?: Status; remoteUrl?: string | null } = {}) => ({
  id: 'p1',
  name: 'Alpha',
  slug: 'alpha',
  source: over.source ?? 'clone',
  remoteUrl: over.remoteUrl === undefined ? 'git@github.com:acme/alpha.git' : over.remoteUrl,
  sourceName: null,
  sshKeyId: null,
  defaultBranch: 'main',
  status: over.status ?? 'ready',
  lastError: null,
  recoveryCommands: null,
  path: '/srv/alpha',
  createdAt: '',
  updatedAt: '',
})
type ProjectRow = ReturnType<typeof makeProject>

// ---- the fake server, at the transport ------------------------------------

type Call = { method: string; url: string; body: unknown }
const server = {
  project: makeProject() as ProjectRow,
  calls: [] as Call[],
  /** When set, the PATCH answers this status with `{ error: message }`. */
  patchFails: null as { status: number; message: string } | null,
  /** When set, the PATCH's answer waits for it. */
  patchGate: null as Promise<void> | null,
}

function answer(config: InternalAxiosRequestConfig, status: number, data: unknown) {
  const response: AxiosResponse = { data, status, statusText: '', headers: new AxiosHeaders(), config }
  if (status >= 200 && status < 300) return response
  throw new AxiosError(
    `Request failed with status code ${status}`,
    AxiosError.ERR_BAD_REQUEST,
    config,
    {},
    response,
  )
}

async function handle(config: InternalAxiosRequestConfig): Promise<AxiosResponse> {
  const method = (config.method ?? 'get').toUpperCase()
  const url = config.url ?? ''
  const body = typeof config.data === 'string' ? JSON.parse(config.data) : (config.data ?? null)
  server.calls.push({ method, url, body })
  if (method === 'GET' && url === '/api/projects') return answer(config, 200, [server.project])
  if (method === 'PATCH' && url === '/api/projects/p1') {
    if (server.patchGate) await server.patchGate
    if (server.patchFails)
      return answer(config, server.patchFails.status, { error: server.patchFails.message })
    server.project = { ...server.project, ...(body as Partial<ProjectRow>) }
    return answer(config, 200, server.project)
  }
  if (method === 'GET' && url === '/api/projects/disk-usage') return answer(config, 200, [])
  return method === 'GET' ? answer(config, 404, { error: 'Not faked' }) : answer(config, 200, {})
}

apiClient.setConfig({ options: { adapter: handle } })
afterAll(() => {
  apiClient.setConfig({ options: undefined })
})

const patches = () => server.calls.filter((c) => c.method === 'PATCH')

// ---- mounting -------------------------------------------------------------

let container: HTMLDivElement
let root: Root | null = null
let client: QueryClient

const settle = async () => {
  for (let i = 0; i < 8; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5))
    })
}

async function mount(project: ProjectRow) {
  server.project = project
  container = document.createElement('div')
  document.body.append(container)
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ['/projects/p1/settings'] }),
  })
  await router.load()
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  client.setQueryData([{ url: '/api/projects' }], [project])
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
  client.setQueryData(getProjectGitIdentityQueryKey({ path: { id: 'p1' } }), {
    available: false,
    configPath: null,
    local: { name: null, email: null },
    effective: { name: null, email: null },
  })
  seedDiskUsage(client, ['p1'])
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={english}>
        <JotaiProvider>
          <QueryClientProvider client={client}>
            <Toaster />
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
  document.body.innerHTML = ''
  server.calls = []
  server.patchFails = null
  server.patchGate = null
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = null
  container?.remove()
  client?.clear()
  toast.close()
  document.body.innerHTML = ''
})

// ---- queries --------------------------------------------------------------

const text = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? ''

/** The `dd` of the "Remote" fact. */
const remoteFact = (): HTMLElement => {
  const dt = [...container.querySelectorAll('dt')].find((el) => text(el) === en.projects.meta.remote)
  const dd = dt?.nextElementSibling as HTMLElement | null | undefined
  if (!dd) throw new Error('no "Remote" fact on the page')
  return dd
}
const remoteInput = (): HTMLInputElement => {
  const input = container.querySelector(
    `input[aria-label="${en.projects.meta.remote}"]`,
  ) as HTMLInputElement | null
  if (!input) throw new Error('no input labelled "Remote"')
  return input
}
const saveButton = (): HTMLButtonElement => {
  const found = [...remoteFact().querySelectorAll('button')].find((b) => text(b) === en.common.save)
  if (!found) throw new Error('no Save button in the Remote fact')
  return found as HTMLButtonElement
}
const destructiveAlerts = (scope: Element) =>
  [...scope.querySelectorAll('[data-slot="alert"]')].filter((el) =>
    el.className.includes('text-destructive'),
  )
const toastTitles = () =>
  [...document.body.querySelectorAll('[data-slot="toast-title"]')].map((el) => text(el))
const authCard = (): HTMLElement | null => {
  const title = [...container.querySelectorAll('[data-slot="card-title"]')].find(
    (el) => text(el) === en.projects.overview.authentication,
  )
  return (title?.closest('[data-slot="card"]') as HTMLElement | null | undefined) ?? null
}

const type = async (el: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  if (!setter) throw new Error('no native value setter to type through')
  await act(async () => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const click = async (el: HTMLElement) => {
  await act(async () => {
    el.click()
  })
  await settle()
}

// 1. Always rendered --------------------------------------------------------

for (const source of ['empty', 'existing', 'clone'] as const) {
  test(`a ${source} project with no remote still shows an empty Remote input`, async () => {
    await mount(makeProject({ source, remoteUrl: null }))
    expect(remoteInput().value).toBe('')
    expect(remoteInput().placeholder).toBe(en.projects.remotePlaceholder)
    expect(saveButton().disabled).toBe(true)
  })
}

// 2. Prefill and Save enablement --------------------------------------------

test('prefilled with the current remote, and Save starts disabled', async () => {
  await mount(makeProject({ remoteUrl: 'git@github.com:acme/alpha.git' }))
  expect(remoteInput().value).toBe('git@github.com:acme/alpha.git')
  expect(saveButton().disabled).toBe(true)
})

test('Save is enabled after typing a different non-empty value', async () => {
  await mount(makeProject())
  await type(remoteInput(), 'https://github.com/acme/alpha.git')
  expect(saveButton().disabled).toBe(false)
})

test('Save stays disabled for whitespace only', async () => {
  await mount(makeProject({ remoteUrl: null, source: 'empty' }))
  await type(remoteInput(), '    ')
  expect(saveButton().disabled).toBe(true)
})

test('Save stays disabled when the trimmed value equals the current remote', async () => {
  await mount(makeProject({ remoteUrl: 'git@github.com:acme/alpha.git' }))
  await type(remoteInput(), '  git@github.com:acme/alpha.git  ')
  expect(saveButton().disabled).toBe(true)
})

test('Save is disabled while the request is in flight', async () => {
  let release = () => {}
  server.patchGate = new Promise<void>((r) => {
    release = r
  })
  await mount(makeProject())
  await type(remoteInput(), 'https://github.com/acme/alpha.git')
  await click(saveButton())
  expect(patches()).toHaveLength(1)
  expect(saveButton().disabled).toBe(true)
  await act(async () => {
    release()
  })
  await settle()
  expect(toastTitles()).toContain(en.projects.remoteSaved)
})

// 3. The request ------------------------------------------------------------

test('Save sends PATCH /api/projects/p1 with exactly { remoteUrl: <trimmed> } and toasts', async () => {
  await mount(makeProject())
  await type(remoteInput(), '  https://github.com/acme/alpha.git  ')
  await click(saveButton())

  expect(patches()).toEqual([
    { method: 'PATCH', url: '/api/projects/p1', body: { remoteUrl: 'https://github.com/acme/alpha.git' } },
  ])
  expect(toastTitles()).toContain(en.projects.remoteSaved)
  expect(destructiveAlerts(remoteFact())).toHaveLength(0)
  // The list refetch after success brings the saved value back as the prop.
  expect(remoteInput().value).toBe('https://github.com/acme/alpha.git')
  expect(saveButton().disabled).toBe(true)
})

test('adding a first remote to an empty project sends it', async () => {
  await mount(makeProject({ source: 'empty', remoteUrl: null }))
  await type(remoteInput(), 'git@gitlab.com:acme/new.git')
  await click(saveButton())
  expect(patches().map((c) => c.body)).toEqual([{ remoteUrl: 'git@gitlab.com:acme/new.git' }])
})

// 4. Errors -----------------------------------------------------------------

for (const status of [400, 409]) {
  test(`a ${status} { error } shows the server message in place of the hint; typing clears it`, async () => {
    server.patchFails = { status, message: `Server says no (${status})` }
    await mount(makeProject())
    await type(remoteInput(), 'https://github.com/acme/alpha.git')
    await click(saveButton())

    const alerts = destructiveAlerts(remoteFact())
    expect(alerts.map((a) => text(a))).toEqual([`Server says no (${status})`])
    expect(text(remoteFact())).not.toContain(en.projects.remoteHint)
    expect(toastTitles()).not.toContain(en.projects.remoteSaved)

    await type(remoteInput(), 'https://github.com/acme/alpha2.git')
    expect(destructiveAlerts(remoteFact())).toHaveLength(0)
    expect(text(remoteFact())).toContain(en.projects.remoteHint)
  })
}

// 5. Status-dependent lock and hint -----------------------------------------

for (const status of ['pending', 'cloning'] as const) {
  test(`a ${status} project locks the input and Save and shows the pending hint`, async () => {
    await mount(makeProject({ status }))
    expect(remoteInput().disabled).toBe(true)
    expect(saveButton().disabled).toBe(true)
    expect(text(remoteFact())).toContain(en.projects.remotePendingHint)
    expect(text(remoteFact())).not.toContain(en.projects.remoteHint)
    expect(text(remoteFact())).not.toContain(en.projects.remoteRetryHint)
  })
}

test('a ready project shows the plain hint and an enabled input', async () => {
  await mount(makeProject({ status: 'ready' }))
  expect(remoteInput().disabled).toBe(false)
  expect(text(remoteFact())).toContain(en.projects.remoteHint)
  expect(text(remoteFact())).not.toContain(en.projects.remoteRetryHint)
  expect(text(remoteFact())).not.toContain(en.projects.remotePendingHint)
})

for (const status of ['needs_manual', 'failed'] as const) {
  test(`a ${status} project shows the retry hint and an enabled input`, async () => {
    await mount(makeProject({ status }))
    expect(remoteInput().disabled).toBe(false)
    expect(text(remoteFact())).toContain(en.projects.remoteRetryHint)
    expect(text(remoteFact())).not.toContain(en.projects.remoteHint)
    expect(text(remoteFact())).not.toContain(en.projects.remotePendingHint)
  })
}

// 6. Resync -----------------------------------------------------------------

test('a refetched remoteUrl resyncs the input', async () => {
  await mount(makeProject({ remoteUrl: 'git@github.com:acme/alpha.git' }))
  await act(async () => {
    client.setQueryData(getApiProjectsQueryKey(), [
      makeProject({ remoteUrl: 'https://github.com/acme/moved.git' }),
    ])
  })
  await settle()
  expect(remoteInput().value).toBe('https://github.com/acme/moved.git')
})

test('a refetched remoteUrl going to null empties the input', async () => {
  await mount(makeProject({ remoteUrl: 'git@github.com:acme/alpha.git' }))
  await act(async () => {
    client.setQueryData(getApiProjectsQueryKey(), [makeProject({ remoteUrl: null })])
  })
  await settle()
  expect(remoteInput().value).toBe('')
})

// 7. Authentication card ----------------------------------------------------

for (const [source, hint] of [
  ['clone', en.projects.keyRetryHint],
  ['empty', en.projects.keyAppliesHint],
  ['existing', en.projects.keyAppliesHint],
] as const) {
  for (const remote of ['git@github.com:acme/alpha.git', 'ssh://git@github.com/acme/alpha.git']) {
    test(`Authentication card shows for a ${source} project with ${remote}, with its hint`, async () => {
      await mount(makeProject({ source, remoteUrl: remote }))
      const card = authCard()
      expect(card).not.toBeNull()
      expect(text(card)).toContain(hint)
      const other = hint === en.projects.keyRetryHint ? en.projects.keyAppliesHint : en.projects.keyRetryHint
      expect(text(card)).not.toContain(other)
    })
  }
}

for (const source of ['clone', 'empty', 'existing'] as const) {
  for (const remote of ['https://github.com/acme/alpha.git', null]) {
    test(`no Authentication card for a ${source} project with remote ${remote}`, async () => {
      await mount(makeProject({ source, remoteUrl: remote }))
      expect(authCard()).toBeNull()
    })
  }
}

test('saving an ssh remote on an empty project brings up the Authentication card', async () => {
  await mount(makeProject({ source: 'empty', remoteUrl: null }))
  expect(authCard()).toBeNull()
  await type(remoteInput(), 'git@github.com:acme/alpha.git')
  await click(saveButton())
  expect(text(authCard())).toContain(en.projects.keyAppliesHint)
})

// A double-click: two clicks ~30 ms apart, the way a real one arrives, while
// the first request is still unanswered — the button is disabled by then, so
// only one PATCH goes out.
test('a double-click on Save sends one PATCH', async () => {
  let release = () => {}
  server.patchGate = new Promise<void>((r) => {
    release = r
  })
  await mount(makeProject())
  await type(remoteInput(), 'https://github.com/acme/alpha.git')
  const btn = saveButton()
  await act(async () => {
    btn.click()
    await new Promise((r) => setTimeout(r, 30))
    btn.click()
  })
  await act(async () => {
    release()
  })
  await settle()
  expect(patches()).toHaveLength(1)
})
