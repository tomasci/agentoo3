// The project Settings page's Jira card (features/jira/components/jira-card.tsx):
// what it offers before a connection exists, how the connection, the Jira
// project keys and the extra JQL are chosen and saved, the live parse of the
// keys field, validation before a round trip, the connection's own problem
// shown on the card, and Remove.
//
// Mounted alone (its own queries are all it needs) under a memory router — the
// card links to the Jira page — with the four generated clients it reads and
// writes replaced through ./mock-module as a small stateful fake server, the
// way tests/git-identity-card.test.tsx does for its card. Rendered in English.

import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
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
import en from '../src/shared/i18n/locales/en.json'
import { Toaster, toast } from '../src/shared/ui/toast'
import { httpError, T } from './jira-fixtures'
import { mockModule } from './mock-module'

interface Connection {
  id: string
  name: string
  kind: 'cloud'
  baseUrl: string
  email: string
  accountName: string | null
  lastVerifiedAt: string | null
  lastError: string | null
  projectCount: number
  createdAt: string
  updatedAt: string
}
const conn = (id: string, name: string, o: Partial<Connection> = {}): Connection => ({
  id,
  name,
  kind: 'cloud',
  baseUrl: `https://${id}.atlassian.net`,
  email: 'ada@example.com',
  accountName: 'Ada Lovelace',
  lastVerifiedAt: T,
  lastError: null,
  projectCount: 1,
  createdAt: T,
  updatedAt: T,
  ...o,
})

interface ProjectJiraState {
  connectionId: string | null
  connection: {
    id: string
    name: string
    baseUrl: string
    accountName: string | null
    lastError: string | null
  } | null
  projectKeys: string[]
  defaultJql: string | null
  agentChanges: boolean
  agentInstructions: string | null
}
const NONE: ProjectJiraState = {
  connectionId: null,
  connection: null,
  projectKeys: [],
  defaultJql: null,
  agentChanges: true,
  agentInstructions: null,
}
const configured = (c: Connection, o: Partial<ProjectJiraState> = {}): ProjectJiraState => ({
  connectionId: c.id,
  connection: {
    id: c.id,
    name: c.name,
    baseUrl: c.baseUrl,
    accountName: c.accountName,
    lastError: c.lastError,
  },
  projectKeys: [],
  defaultJql: null,
  agentChanges: true,
  agentInstructions: null,
  ...o,
})

const ACME = conn('acme', 'Acme')
const OTHER = conn('other', 'Other')

let connections: Connection[] = []
let state: ProjectJiraState = NONE
let getFailure: unknown = null
let puts: { id: string; body: Record<string, unknown> }[] = []
let putFailure: unknown = null
let deletes: string[] = []

await mockModule('@/shared/api/generated/clients/listJiraConnections', () => ({
  listJiraConnections: async () => ({ data: { connections } }),
}))
await mockModule('@/shared/api/generated/clients/getProjectJira', () => ({
  getProjectJira: async () => {
    if (getFailure) throw getFailure
    return { data: state }
  },
}))
await mockModule('@/shared/api/generated/clients/putProjectJira', () => ({
  putProjectJira: async (opts: { path: { id: string }; body: Record<string, unknown> }) => {
    puts.push({ id: opts.path.id, body: opts.body })
    if (putFailure) throw putFailure
    const chosen = connections.find((c) => c.id === opts.body.connectionId)
    state = chosen
      ? configured(chosen, {
          projectKeys: opts.body.projectKeys as string[],
          defaultJql: opts.body.defaultJql as string | null,
          agentChanges: (opts.body.agentChanges as boolean | undefined) ?? true,
          agentInstructions: (opts.body.agentInstructions as string | null | undefined) ?? null,
        })
      : NONE
    return { data: state }
  },
}))
await mockModule('@/shared/api/generated/clients/deleteProjectJira', () => ({
  deleteProjectJira: async (opts: { path: { id: string } }) => {
    deletes.push(opts.path.id)
    state = NONE
    return { data: undefined }
  },
}))

let permissionCalls: string[] = []
await mockModule('@/shared/api/generated/clients/getProjectJiraPermissions', () => ({
  getProjectJiraPermissions: async (opts: { path: { id: string } }) => {
    permissionCalls.push(opts.path.id)
    return {
      data: {
        checks: state.projectKeys.map((projectKey) => ({
          projectKey,
          browse: true,
          create: projectKey === 'AB',
          edit: projectKey === 'AB',
          transition: projectKey === 'AB',
          assign: projectKey === 'AB',
          comment: projectKey === 'AB',
        })),
      },
    }
  },
}))

const { JiraCard } = await import('../src/features/jira/components/jira-card')

const english = i18next.createInstance()
await english.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
})

const problems: string[] = []
const realError = console.error
console.error = (...args: unknown[]) => {
  problems.push(args.map((a) => String(a)).join(' ').slice(0, 300))
  realError(...args)
}
afterAll(() => {
  console.error = realError
})

// --- mounting ----------------------------------------------------------------

let container: HTMLDivElement
let root: Root | null = null
let client: QueryClient

const settle = async (ticks = 8) => {
  for (let i = 0; i < ticks; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5))
    })
}

async function mount() {
  container = document.createElement('div')
  document.body.append(container)
  const rootRoute = createRootRoute({ component: () => <JiraCard projectId="p1" /> })
  const jiraRoute = createRoute({ getParentRoute: () => rootRoute, path: '/jira', component: () => null })
  const router = createRouter({
    routeTree: rootRoute.addChildren([jiraRoute]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  await router.load()
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={english}>
        <QueryClientProvider client={client}>
          <Toaster />
          <RouterProvider router={router} />
        </QueryClientProvider>
      </I18nextProvider>,
    )
  })
  await settle()
}

beforeEach(() => {
  connections = []
  state = NONE
  getFailure = null
  puts = []
  putFailure = null
  deletes = []
  problems.length = 0
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = null
  container?.remove()
  client?.clear()
  toast.close()
  document.body.replaceChildren()
})

const text = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
const card = () => {
  const found = container.querySelector<HTMLElement>('[data-slot="card"]')
  if (!found) throw new Error('no card')
  return found
}
const button = (label: string) =>
  [...card().querySelectorAll<HTMLButtonElement>('button')].find((b) => text(b) === label)
const requireButton = (label: string) => {
  const found = button(label)
  if (!found) throw new Error(`no "${label}" button`)
  return found
}
const field = <T extends HTMLElement = HTMLInputElement>(label: string) => {
  const lab = [...card().querySelectorAll('label')].find((l) => text(l) === label)
  const id = lab?.getAttribute('for')
  const found = id ? card().querySelector<T>(`#${CSS.escape(id)}`) : null
  if (!found) throw new Error(`no field labelled "${label}"`)
  return found
}
const hasField = (label: string) => [...card().querySelectorAll('label')].some((l) => text(l) === label)
const fieldErrors = () => [...card().querySelectorAll('[data-slot="field-error"]')].map((el) => text(el))
const destructiveAlerts = () =>
  [...card().querySelectorAll('[data-slot="alert"]')].filter((el) => el.className.includes('text-destructive'))
const toastTitles = () => [...document.body.querySelectorAll('[data-slot="toast-title"]')].map((el) => text(el))
const parsedKeys = () => [...card().querySelectorAll('ul[aria-label] li')].map((el) => text(el))

const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  if (!setter) throw new Error('no native value setter to type through')
  await act(async () => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await settle(2)
}
const click = async (el: HTMLElement) => {
  await act(async () => {
    el.click()
  })
  await settle()
}
const submit = async () => {
  await act(async () => {
    card().querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
  await settle()
}
const choose = async (label: string) => {
  const trigger = card().querySelector<HTMLElement>('[data-slot="select-trigger"]')
  if (!trigger) throw new Error('no select')
  await click(trigger)
  const option = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (el) => text(el) === label,
  )
  if (!option) throw new Error(`no option ${label}`)
  await click(option)
}

// --- before there is anything to choose --------------------------------------------

test('with no connections anywhere it points at the Jira page and offers no form', async () => {
  await mount()

  expect(text(card())).toContain('There is no Jira connection yet')
  const link = [...card().querySelectorAll('a')].find((a) => text(a) === 'Open the Jira page')
  expect(link?.getAttribute('href')).toBe('/jira')
  expect(card().querySelector('form')).toBeNull()
  expect(problems).toEqual([])
})

test('a project whose Jira cannot be loaded says so', async () => {
  getFailure = httpError(500, { error: 'database is down' })
  await mount()

  expect(text(destructiveAlerts()[0])).toBe('database is down')
  expect(card().querySelector('form')).toBeNull()
})

// --- choosing a connection ------------------------------------------------------------

test('with connections but none chosen: the select shows None, and the keys and filter are not there yet', async () => {
  connections = [ACME, OTHER]
  await mount()

  expect(text(card().querySelector('[data-slot="select-value"]'))).toBe('None')
  expect(hasField('Jira projects')).toBe(false)
  expect(hasField('Extra JQL filter')).toBe(false)
  expect(requireButton('Save').disabled).toBe(true)
  // Nothing set up, so nothing to remove.
  expect(button('Remove Jira')).toBeUndefined()
})

test('choosing a connection reveals the keys and the filter and enables Save', async () => {
  connections = [ACME, OTHER]
  await mount()

  await choose('Acme — https://acme.atlassian.net')

  expect(hasField('Jira projects')).toBe(true)
  expect(hasField('Extra JQL filter')).toBe(true)
  expect(requireButton('Save').disabled).toBe(false)
})

test('Save sends the connection, the parsed upper-case keys and the trimmed filter, and shows what was saved', async () => {
  connections = [ACME, OTHER]
  await mount()

  await choose('Acme — https://acme.atlassian.net')
  await type(field('Jira projects'), 'ab, plat  ab;c_1')
  await type(field<HTMLTextAreaElement>('Extra JQL filter'), '  labels = backend  ')
  await submit()

  expect(puts).toEqual([
    {
      id: 'p1',
      body: {
        connectionId: 'acme',
        projectKeys: ['AB', 'PLAT', 'C_1'],
        defaultJql: 'labels = backend',
        agentChanges: true,
        agentInstructions: null,
      },
    },
  ])
  expect(toastTitles()).toEqual(['Jira settings saved'])
  // Shown back the way a save normalises it, and the form is clean again.
  expect(field('Jira projects').value).toBe('AB, PLAT, C_1')
  expect(field<HTMLTextAreaElement>('Extra JQL filter').value).toBe('labels = backend')
  expect(requireButton('Save').disabled).toBe(true)
  expect(text(card())).toContain('Connected as Ada Lovelace on https://acme.atlassian.net')
})

test('an empty filter is saved as no filter, and no keys as every project', async () => {
  connections = [ACME]
  await mount()

  await choose('Acme — https://acme.atlassian.net')
  await submit()

  expect(puts[0]?.body).toEqual({
    connectionId: 'acme',
    projectKeys: [],
    defaultJql: null,
    agentChanges: true,
    agentInstructions: null,
  })
})

test('the keys are parsed as they are typed: upper-cased, de-duplicated, a bad one flagged before Save', async () => {
  connections = [ACME]
  state = configured(ACME)
  await mount()

  await type(field('Jira projects'), 'ab pl_at ab')
  expect(parsedKeys()).toEqual(['AB', 'PL_AT'])
  expect(fieldErrors()).toEqual([])

  await type(field('Jira projects'), 'ab 1x')
  expect(parsedKeys()).toEqual(['AB', '1X'])
  expect(fieldErrors()).toEqual(['A Jira project key is letters, digits and underscores, starting with a letter'])
  expect(requireButton('Save').disabled).toBe(true)
  const bad = [...card().querySelectorAll('ul[aria-label] [data-slot="badge"]')].map((el) =>
    el.className.includes('text-destructive'),
  )
  expect(bad).toEqual([false, true])
})

test('a filter with ORDER BY is refused before a round trip', async () => {
  connections = [ACME]
  state = configured(ACME)
  await mount()

  await type(field<HTMLTextAreaElement>('Extra JQL filter'), 'project = AB order by created')

  expect(fieldErrors()).toEqual(['Leave out ORDER BY — the list is sorted for you'])
  expect(requireButton('Save').disabled).toBe(true)
  expect(puts).toEqual([])
})

test('a refused save shows the server\'s message and keeps what was typed', async () => {
  connections = [ACME]
  state = configured(ACME)
  putFailure = httpError(400, { error: 'Not a Jira project key' })
  await mount()

  await type(field('Jira projects'), 'AB')
  await submit()

  expect(text(destructiveAlerts()[0])).toBe('Not a Jira project key')
  expect(field('Jira projects').value).toBe('AB')
  expect(toastTitles()).toEqual([])
})

// --- a configured project ------------------------------------------------------------------

test('shows what is stored: the connection, its account, the keys and the filter', async () => {
  connections = [ACME, OTHER]
  state = configured(ACME, { projectKeys: ['AB', 'PLAT'], defaultJql: 'labels = backend' })
  await mount()

  expect(text(card().querySelector('[data-slot="select-value"]'))).toBe('Acme — https://acme.atlassian.net')
  expect(field('Jira projects').value).toBe('AB, PLAT')
  expect(field<HTMLTextAreaElement>('Extra JQL filter').value).toBe('labels = backend')
  expect(text(card())).toContain('Connected as Ada Lovelace on https://acme.atlassian.net')
  expect(requireButton('Save').disabled).toBe(true)
})

test('the connection\'s own problem shows on the card, with the way to fix it', async () => {
  const broken = conn('acme', 'Acme', { lastError: 'Jira rejected the API token' })
  connections = [broken]
  state = configured(broken)
  await mount()

  const alert = destructiveAlerts()[0]
  expect(text(alert)).toContain('Jira reports a problem with this connection: Jira rejected the API token')
  expect([...(alert?.querySelectorAll('a') ?? [])].map((a) => a.getAttribute('href'))).toEqual(['/jira'])
})

test('Remove Jira deletes the setup and goes back to the empty form', async () => {
  connections = [ACME]
  state = configured(ACME, { projectKeys: ['AB'] })
  await mount()

  await click(requireButton('Remove Jira'))

  expect(deletes).toEqual(['p1'])
  expect(toastTitles()).toEqual(['Jira removed from this project'])
  expect(text(card().querySelector('[data-slot="select-value"]'))).toBe('None')
  expect(hasField('Jira projects')).toBe(false)
  expect(button('Remove Jira')).toBeUndefined()
})

// --- the agent and Jira ------------------------------------------------------------

test('the agent’s switch and instructions are saved with the rest, the text trimmed', async () => {
  connections = [ACME]
  state = configured(ACME, { projectKeys: ['AB'] })
  await mount()

  const toggle = card().querySelector<HTMLElement>('[role="switch"]')
  expect(toggle?.getAttribute('aria-checked')).toBe('true')
  if (!toggle) throw new Error('no switch')
  await click(toggle)
  await type(
    field<HTMLTextAreaElement>('Instructions for the agent'),
    '  Backend bugs: type Bug, component Backend.  ',
  )
  await submit()

  expect(puts.at(-1)?.body).toEqual({
    connectionId: 'acme',
    projectKeys: ['AB'],
    defaultJql: null,
    agentChanges: false,
    agentInstructions: 'Backend bugs: type Bug, component Backend.',
  })
  expect(field<HTMLTextAreaElement>('Instructions for the agent').value).toBe(
    'Backend bugs: type Bug, component Backend.',
  )
})

test('the permission check asks only when pressed, and shows a row per saved key', async () => {
  permissionCalls = []
  connections = [ACME]
  state = configured(ACME, { projectKeys: ['AB', 'CD'] })
  await mount()
  expect(permissionCalls).toEqual([])

  await click(requireButton('Check what the token can do'))
  await settle()
  expect(permissionCalls).toEqual(['p1'])
  const rows = [...card().querySelectorAll('tbody tr')].map((row) =>
    [...row.querySelectorAll('td')].map((cell) =>
      cell.querySelector('svg')?.getAttribute('aria-label') ?? text(cell),
    ),
  )
  expect(rows).toEqual([
    ['AB', 'Yes', 'Yes', 'Yes', 'Yes', 'Yes', 'Yes'],
    ['CD', 'Yes', 'No', 'No', 'No', 'No', 'No'],
  ])
})
