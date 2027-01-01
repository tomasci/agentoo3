// "Export all data" on the Configuration page: the card, the dialog behind
// it, and the download URL it hands the browser. The summary client is
// replaced with a fake (tests/mock-module.ts) and the browser's download is
// observed by stubbing HTMLAnchorElement#click — the dialog downloads through
// a programmatic anchor, never a fetch, so the href is the whole request.
//
// Mounted through the real router/shell at /settings with a private English
// I18nextProvider, the way tests/session-limit-card.test.tsx does (see that
// file and tests/settings-page.test.tsx for why not the ambient singleton).

import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import i18next from 'i18next'
import { Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import en from '../src/shared/i18n/locales/en.json'
import { mockModule } from './mock-module'

const ALPHA = '11111111-1111-4111-8111-111111111111'
const BETA = '22222222-2222-4222-8222-222222222222'

const summaryProject = (
  id: string,
  name: string,
  n: { sessions: number; files: number; bytes: number; env: number; ideas: number; autos: number },
) => ({
  id,
  name,
  slug: name.toLowerCase(),
  sessions: n.sessions,
  assets: { count: n.files, bytes: n.bytes },
  envFiles: n.env,
  ideas: n.ideas,
  automations: n.autos,
})

const SUMMARY = {
  projects: [
    summaryProject(ALPHA, 'Alpha', {
      sessions: 3,
      files: 2,
      bytes: 2048,
      env: 1,
      ideas: 1,
      autos: 1,
    }),
    summaryProject(BETA, 'Beta', {
      sessions: 1,
      files: 1,
      bytes: 1024,
      env: 0,
      ideas: 0,
      autos: 0,
    }),
  ],
}

let summaryCalls = 0
let summaryFailure: unknown = null

await mockModule('@/shared/api/generated/clients/getApiExportSummary', () => ({
  getApiExportSummary: async () => {
    summaryCalls++
    if (summaryFailure) throw summaryFailure
    return { data: SUMMARY }
  },
}))

const { routeTree } = await import('../src/app/router')
const { Toaster, toast } = await import('../src/shared/ui/toast')

const english = i18next.createInstance()
await english.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
})

// Every download the page starts, by the href it gave the anchor.
const downloads: string[] = []
const realClick = HTMLAnchorElement.prototype.click
HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
  if (this.hasAttribute('download')) {
    downloads.push(this.getAttribute('href') ?? '')
    return
  }
  realClick.call(this)
}
afterAll(() => {
  HTMLAnchorElement.prototype.click = realClick
})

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
let client: QueryClient

const settle = async () => {
  for (let i = 0; i < 8; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5))
    })
}

async function mount() {
  container = document.createElement('div')
  document.body.append(container)
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ['/settings'] }),
  })
  await router.load()
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  // The shell's and the page's own queries, seeded so nothing reaches for a
  // backend — the same set tests/session-limit-card.test.tsx seeds.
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
  client.setQueryData([{ url: '/api/system/settings' }], {
    maxConcurrentSessions: { value: 2, source: 'default', defaultValue: 2 },
  })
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
  problems.length = 0
  downloads.length = 0
  summaryCalls = 0
  summaryFailure = null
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

const text = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? ''

const click = async (el: Element | null | undefined, what: string) => {
  if (!el) throw new Error(`no ${what} to click`)
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await settle()
}

const buttonByText = (label: string, scope: ParentNode = document.body) =>
  [...scope.querySelectorAll('button')].find((b) => text(b) === label)

const dialog = () => document.body.querySelector('[role="dialog"]')

/** Whether the dialog is open — a boolean, never the element itself: a
 * closing dialog stays in the DOM through its exit animation, and handing a
 * live happy-dom node to a matcher makes it format the whole tree (see
 * tests/settings-page.test.tsx's `ref`). */
const dialogOpen = () => document.body.querySelector('[role="dialog"][data-open]') !== null

/** The checkbox in the same field row as the label reading `label`. */
const checkboxFor = (label: string): HTMLElement => {
  const field = [...document.body.querySelectorAll('[role="dialog"] [data-slot="field"]')].find(
    (f) => text(f.querySelector('[data-slot="field-label"]')) === label,
  )
  const box = field?.querySelector('[role="checkbox"]') as HTMLElement | null | undefined
  if (!box) throw new Error(`no checkbox labelled "${label}"`)
  return box
}

/** The count shown at the end of a part's row. */
const countFor = (label: string) => {
  const field = [...document.body.querySelectorAll('[role="dialog"] [data-slot="field"]')].find(
    (f) => text(f.querySelector('[data-slot="field-label"]')) === label,
  )
  return text(field?.querySelector('span.tabular-nums'))
}

async function openDialog() {
  await mount()
  await click(buttonByText('Export all data…', container), 'the export button')
  expect(dialogOpen()).toBe(true)
}

test('the card sits on the Configuration page and asks the server nothing until opened', async () => {
  await mount()
  const title = [...container.querySelectorAll('[data-slot="card-title"]')].find(
    (el) => text(el) === 'Data export',
  )
  expect(title !== undefined).toBe(true)
  expect(buttonByText('Export all data…', container) !== undefined).toBe(true)
  expect(summaryCalls).toBe(0)
  expect(dialogOpen()).toBe(false)
})

test('everything starts ticked, with counts summed over every project', async () => {
  await openDialog()
  expect(summaryCalls).toBe(1)
  expect(text(dialog()?.querySelector('[data-slot="dialog-title"]'))).toBe('Export data')

  for (const label of ['Sessions', 'Assets', 'Env files', 'Ideas', 'Automations', 'System data']) {
    expect({ label, checked: checkboxFor(label).getAttribute('aria-checked') }).toEqual({
      label,
      checked: 'true',
    })
  }
  expect(countFor('Sessions')).toBe('4 sessions')
  expect(countFor('Assets')).toBe('3 files, 3.0 KB')
  expect(countFor('Env files')).toBe('1 file')
  expect(countFor('Ideas')).toBe('1 idea')
  expect(countFor('Automations')).toBe('1 automation')
  expect(text(dialog())).toContain('2 of 2')
  expect(checkboxFor('Alpha').getAttribute('aria-checked')).toBe('true')
  expect(checkboxFor('Beta').getAttribute('aria-checked')).toBe('true')
  expect(problems).toEqual([])
})

test('Export with everything ticked downloads every part of every project, then closes', async () => {
  await openDialog()
  await click(buttonByText('Export', dialog() ?? document.body), 'Export')

  expect(downloads).toEqual([
    '/api/export?include=sessions,assets,envFiles,ideas,automations,system',
  ])
  expect(dialogOpen()).toBe(false)
  expect(text(document.body)).toContain('Export started')
})

test('unticked parts and projects are left out of the request, and the counts follow', async () => {
  await openDialog()
  await click(checkboxFor('Assets'), 'Assets')
  await click(checkboxFor('Env files'), 'Env files')
  await click(checkboxFor('Beta'), 'Beta')

  expect(text(dialog())).toContain('1 of 2')
  expect(countFor('Sessions')).toBe('3 sessions')

  await click(buttonByText('Export', dialog() ?? document.body), 'Export')
  expect(downloads).toEqual([
    `/api/export?include=sessions,ideas,automations,system&projects=${ALPHA}`,
  ])
})

test('no projects and no system data leaves nothing to export, and says so', async () => {
  await openDialog()
  await click(buttonByText('None', dialog() ?? document.body), 'None')
  expect(text(dialog())).toContain('0 of 2')
  expect(countFor('Sessions')).toBe('0 sessions')

  // System data alone is still an export: of the system folder, no projects.
  const exportButton = () => buttonByText('Export', dialog() ?? document.body)
  expect(exportButton()?.disabled).toBe(false)

  await click(checkboxFor('System data'), 'System data')
  expect(exportButton()?.disabled).toBe(true)
  expect(text(dialog())).toContain('Choose at least one thing to export.')

  await click(checkboxFor('System data'), 'System data')
  await click(exportButton(), 'Export')
  expect(downloads).toEqual([
    '/api/export?include=sessions,assets,envFiles,ideas,automations,system&projects=',
  ])
})

test('All ticks every project again', async () => {
  await openDialog()
  await click(buttonByText('None', dialog() ?? document.body), 'None')
  await click(buttonByText('All', dialog() ?? document.body), 'All')
  expect(text(dialog())).toContain('2 of 2')
  await click(buttonByText('Export', dialog() ?? document.body), 'Export')
  expect(downloads[0]).not.toContain('projects=')
})

test('reopening starts from everything ticked again', async () => {
  await openDialog()
  await click(checkboxFor('Assets'), 'Assets')
  await click(buttonByText('Cancel', dialog() ?? document.body), 'Cancel')
  expect(dialogOpen()).toBe(false)
  expect(downloads).toEqual([])

  await click(buttonByText('Export all data…', container), 'the export button')
  expect(checkboxFor('Assets').getAttribute('aria-checked')).toBe('true')
})

test('when the project list cannot load, the export still works, for every project', async () => {
  summaryFailure = new Error('network down')
  await openDialog()
  expect(text(dialog())).toContain(
    'Could not load the project list, so every project will be exported.',
  )
  await click(checkboxFor('Assets'), 'Assets')
  await click(buttonByText('Export', dialog() ?? document.body), 'Export')
  expect(downloads).toEqual(['/api/export?include=sessions,envFiles,ideas,automations,system'])
})
