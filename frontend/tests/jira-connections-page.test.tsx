// The System tab's Jira page (features/jira/components/jira-page.tsx): the list
// of connections and what each says about itself, adding one (the token is
// write-only and a failure keeps the form), re-checking, editing, replacing the
// token and removing.
//
// The five generated connection clients are replaced through ./mock-module with
// a small stateful fake server — a create/update/verify/delete really changes
// what the next list answers — the same idiom tests/git-identity-card.test.tsx
// uses. Rendered in English (wording is part of what is checked) with a
// `<Toaster />`, which the app mounts outside the page.

import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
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

const connection = (id: string, o: Partial<Connection> = {}): Connection => ({
  id,
  name: `Site ${id}`,
  kind: 'cloud',
  baseUrl: `https://${id}.atlassian.net`,
  email: 'ada@example.com',
  accountName: 'Ada Lovelace',
  lastVerifiedAt: T,
  lastError: null,
  projectCount: 0,
  createdAt: T,
  updatedAt: T,
  ...o,
})

// --- the fake server -----------------------------------------------------------

let connections: Connection[] = []
let listFailure: unknown = null
let creates: Record<string, unknown>[] = []
let createFailure: unknown = null
let updates: { id: string; body: Record<string, unknown> }[] = []
let updateFailure: unknown = null
let verifies: string[] = []
/** What a verify leaves on the connection: an error text, or null for "works". */
let verifyResult: string | null = null
let deletes: string[] = []
let deleteFailure: unknown = null

await mockModule('@/shared/api/generated/clients/listJiraConnections', () => ({
  listJiraConnections: async () => {
    if (listFailure) throw listFailure
    return { data: { connections } }
  },
}))
await mockModule('@/shared/api/generated/clients/createJiraConnection', () => ({
  createJiraConnection: async (opts: { body: Record<string, unknown> }) => {
    creates.push(opts.body)
    if (createFailure) throw createFailure
    const created = connection('new', {
      name: (opts.body.name as string | undefined) ?? 'acme.atlassian.net',
      baseUrl: opts.body.baseUrl as string,
      email: opts.body.email as string,
    })
    connections = [...connections, created]
    return { data: created }
  },
}))
await mockModule('@/shared/api/generated/clients/updateJiraConnection', () => ({
  updateJiraConnection: async (opts: { path: { id: string }; body: Record<string, unknown> }) => {
    updates.push({ id: opts.path.id, body: opts.body })
    if (updateFailure) throw updateFailure
    const next = {
      ...(connections.find((c) => c.id === opts.path.id) as Connection),
      ...(opts.body.name ? { name: opts.body.name as string } : {}),
      ...(opts.body.baseUrl ? { baseUrl: opts.body.baseUrl as string } : {}),
      ...(opts.body.email ? { email: opts.body.email as string } : {}),
    }
    connections = connections.map((c) => (c.id === next.id ? next : c))
    return { data: next }
  },
}))
await mockModule('@/shared/api/generated/clients/verifyJiraConnection', () => ({
  verifyJiraConnection: async (opts: { path: { id: string } }) => {
    verifies.push(opts.path.id)
    const next = {
      ...(connections.find((c) => c.id === opts.path.id) as Connection),
      lastError: verifyResult,
    }
    connections = connections.map((c) => (c.id === next.id ? next : c))
    return { data: next }
  },
}))
await mockModule('@/shared/api/generated/clients/deleteJiraConnection', () => ({
  deleteJiraConnection: async (opts: { path: { id: string } }) => {
    deletes.push(opts.path.id)
    if (deleteFailure) throw deleteFailure
    connections = connections.filter((c) => c.id !== opts.path.id)
    return { data: undefined }
  },
}))

const { JiraPage } = await import('../src/features/jira/components/jira-page')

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
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={english}>
        <QueryClientProvider client={client}>
          <Toaster />
          <JiraPage />
        </QueryClientProvider>
      </I18nextProvider>,
    )
  })
  await settle()
}

beforeEach(() => {
  connections = []
  listFailure = null
  creates = []
  createFailure = null
  updates = []
  updateFailure = null
  verifies = []
  verifyResult = null
  deletes = []
  deleteFailure = null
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
const cards = () => [...container.querySelectorAll<HTMLElement>('article')]
const cardFor = (name: string) => {
  const found = cards().find((c) => text(c.querySelector('[data-slot="item-title"]')) === name)
  if (!found) throw new Error(`no card named ${name} among ${cards().map((c) => text(c).slice(0, 30))}`)
  return found
}
const buttonIn = (scope: ParentNode, label: string) =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) => text(b) === label)
const requireButton = (scope: ParentNode, label: string) => {
  const found = buttonIn(scope, label)
  if (!found) throw new Error(`no "${label}" button`)
  return found
}
// By slot, not by role: a toast is a `role="dialog"` too.
const dialog = () =>
  document.body.querySelector<HTMLElement>(
    '[data-slot="dialog-content"], [data-slot="alert-dialog-content"]',
  )
const input = (scope: ParentNode, label: string) => {
  const lab = [...scope.querySelectorAll('label')].find((l) => text(l) === label)
  const id = lab?.getAttribute('for')
  const found = id ? scope.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`) : null
  if (!found) throw new Error(`no input labelled "${label}"`)
  return found
}
const addCard = () => {
  const found = [...container.querySelectorAll<HTMLElement>('[data-slot="card"]')].find(
    (c) => text(c.querySelector('[data-slot="card-title"]')) === 'Add a connection',
  )
  if (!found) throw new Error('no add card')
  return found
}
const destructiveAlerts = (scope: ParentNode) =>
  [...scope.querySelectorAll('[data-slot="alert"]')].filter((el) =>
    el.className.includes('text-destructive'),
  )
const toastTitles = () => [...document.body.querySelectorAll('[data-slot="toast-title"]')].map((el) => text(el))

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
const submit = async (form: HTMLFormElement) => {
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
  await settle()
}

// --- the list ----------------------------------------------------------------

test('lists each connection: name, site, who it is connected as, and how many projects use it', async () => {
  connections = [
    connection('acme', { name: 'Acme', accountName: 'Ada Lovelace', projectCount: 2 }),
    connection('solo', { name: 'Solo', accountName: null, lastVerifiedAt: null, projectCount: 1 }),
    connection('idle', { name: 'Idle', projectCount: 0 }),
  ]
  await mount()

  expect(cards()).toHaveLength(3)
  const acme = text(cardFor('Acme'))
  expect(acme).toContain('https://acme.atlassian.net')
  expect(acme).toContain('Connected as Ada Lovelace')
  expect(acme).toContain('ada@example.com')
  expect(acme).toContain('Used by 2 projects')
  expect(text(cardFor('Solo'))).toContain('Not checked yet')
  expect(text(cardFor('Solo'))).toContain('Used by 1 project')
  expect(text(cardFor('Idle'))).toContain('Used by 0 projects')
  expect(problems).toEqual([])
})

test('a connection whose last check failed shows the reason as a destructive alert', async () => {
  connections = [connection('acme', { name: 'Acme', lastError: 'Jira rejected the API token' })]
  await mount()

  const alerts = destructiveAlerts(cardFor('Acme'))
  expect(alerts).toHaveLength(1)
  expect(text(alerts[0])).toBe('Jira rejected the API token')
})

test('with no connections it says so, and the add form is there', async () => {
  await mount()

  expect(text(container)).toContain('No Jira connections yet')
  expect(cards()).toHaveLength(0)
  expect(addCard()).not.toBeNull()
})

test('a list that fails to load says so, and the add form is still there', async () => {
  listFailure = httpError(500, { error: 'database is down' })
  await mount()

  expect(text(destructiveAlerts(container)[0])).toBe('database is down')
  expect(addCard()).not.toBeNull()
})

// --- adding ------------------------------------------------------------------

test('the add form masks the token, never autofills it, and links to where an API token is made', async () => {
  await mount()

  const token = input(addCard(), 'API token')
  expect(token.type).toBe('password')
  expect(token.getAttribute('autocomplete')).toBe('off')
  const link = [...addCard().querySelectorAll('a')].find((a) => a.getAttribute('href')?.includes('atlassian.com'))
  expect(link?.getAttribute('href')).toBe('https://id.atlassian.com/manage-profile/security/api-tokens')
  expect(link?.getAttribute('target')).toBe('_blank')
  expect(link?.getAttribute('rel')).toContain('noopener')
})

test('submitting empty names what is missing and sends nothing', async () => {
  await mount()
  const form = addCard().querySelector('form') as HTMLFormElement

  await submit(form)

  expect(creates).toEqual([])
  const errors = [...addCard().querySelectorAll('[data-slot="field-error"]')].map((el) => text(el))
  expect(errors).toEqual(['Enter the Jira site', 'Enter the account email', 'Enter the API token'])
})

test('adding sends the trimmed fields, leaves the name out when blank, clears the form and says who it connected as', async () => {
  await mount()
  const card = addCard()

  await type(input(card, 'Jira site'), '  acme.atlassian.net ')
  await type(input(card, 'Account email'), ' ada@example.com ')
  await type(input(card, 'API token'), '  s3cr3t-token ')
  await submit(card.querySelector('form') as HTMLFormElement)

  expect(creates).toEqual([
    { baseUrl: 'acme.atlassian.net', email: 'ada@example.com', apiToken: 's3cr3t-token' },
  ])
  // The token is gone from the box the moment it was accepted.
  expect(input(card, 'API token').value).toBe('')
  expect(input(card, 'Jira site').value).toBe('')
  expect(toastTitles()).toEqual(['Connected as Ada Lovelace'])
  // And the new connection is in the list.
  expect(cards()).toHaveLength(1)
})

test('a name typed is sent as the connection\'s name', async () => {
  await mount()
  const card = addCard()

  await type(input(card, 'Jira site'), 'https://acme.atlassian.net')
  await type(input(card, 'Account email'), 'ada@example.com')
  await type(input(card, 'API token'), 'tok')
  await type(input(card, 'Name (optional)'), 'Acme prod')
  await submit(card.querySelector('form') as HTMLFormElement)

  expect(creates[0]).toMatchObject({ name: 'Acme prod' })
})

test('a refused token (400) shows the server\'s message and keeps everything typed, token included', async () => {
  createFailure = httpError(400, { error: 'Jira rejected this API token' })
  await mount()
  const card = addCard()

  await type(input(card, 'Jira site'), 'https://acme.atlassian.net')
  await type(input(card, 'Account email'), 'ada@example.com')
  await type(input(card, 'API token'), 'typo-token')
  await submit(card.querySelector('form') as HTMLFormElement)

  expect(text(destructiveAlerts(card)[0])).toBe('Jira rejected this API token')
  expect(input(card, 'API token').value).toBe('typo-token')
  expect(input(card, 'Jira site').value).toBe('https://acme.atlassian.net')
  expect(cards()).toHaveLength(0)
  expect(toastTitles()).toEqual([])
})

test('an unreachable site (503) shows the server\'s message too', async () => {
  createFailure = httpError(503, { error: 'Could not reach acme.atlassian.net' })
  await mount()
  const card = addCard()

  await type(input(card, 'Jira site'), 'acme.atlassian.net')
  await type(input(card, 'Account email'), 'ada@example.com')
  await type(input(card, 'API token'), 'tok')
  await submit(card.querySelector('form') as HTMLFormElement)

  expect(text(destructiveAlerts(card)[0])).toBe('Could not reach acme.atlassian.net')
})

// --- check again -------------------------------------------------------------

test('Check again re-verifies and shows the new result on the row: a failure as an alert', async () => {
  connections = [connection('acme', { name: 'Acme' })]
  verifyResult = 'Jira says the token expired'
  await mount()

  await click(requireButton(cardFor('Acme'), 'Check again'))

  expect(verifies).toEqual(['acme'])
  expect(text(destructiveAlerts(cardFor('Acme'))[0])).toBe('Jira says the token expired')
  expect(toastTitles()).toEqual([])
})

test('Check again on a working connection says so, and clears an old error', async () => {
  connections = [connection('acme', { name: 'Acme', lastError: 'old problem' })]
  verifyResult = null
  await mount()
  expect(destructiveAlerts(cardFor('Acme'))).toHaveLength(1)

  await click(requireButton(cardFor('Acme'), 'Check again'))

  expect(destructiveAlerts(cardFor('Acme'))).toHaveLength(0)
  expect(toastTitles()).toEqual(['The connection works'])
})

// --- edit --------------------------------------------------------------------

test('Edit opens a dialog prefilled with name, site and email; only what changed is sent', async () => {
  connections = [connection('acme', { name: 'Acme' })]
  await mount()

  await click(requireButton(cardFor('Acme'), 'Edit'))
  const d = dialog() as HTMLElement
  expect(input(d, 'Name').value).toBe('Acme')
  expect(input(d, 'Jira site').value).toBe('https://acme.atlassian.net')
  expect(input(d, 'Account email').value).toBe('ada@example.com')
  // Nothing changed yet: nothing to save.
  expect(requireButton(d, 'Save').disabled).toBe(true)

  await type(input(d, 'Name'), 'Acme prod')
  await submit(d.querySelector('form') as HTMLFormElement)

  expect(updates).toEqual([{ id: 'acme', body: { name: 'Acme prod' } }])
  expect(dialog()).toBeNull()
  expect(text(cardFor('Acme prod'))).toContain('https://acme.atlassian.net')
  expect(toastTitles()).toEqual(['Connection saved'])
})

test('a refused edit stays open with the server\'s message', async () => {
  connections = [connection('acme', { name: 'Acme' })]
  updateFailure = httpError(503, { error: 'Could not reach new.atlassian.net' })
  await mount()

  await click(requireButton(cardFor('Acme'), 'Edit'))
  const d = dialog() as HTMLElement
  await type(input(d, 'Jira site'), 'new.atlassian.net')
  await submit(d.querySelector('form') as HTMLFormElement)

  expect(text(destructiveAlerts(d)[0])).toBe('Could not reach new.atlassian.net')
  expect(dialog()).not.toBeNull()
})

// --- replace token -------------------------------------------------------------

test('Replace token sends only the token, from a masked write-only field, and closes', async () => {
  connections = [connection('acme', { name: 'Acme' })]
  await mount()

  await click(requireButton(cardFor('Acme'), 'Replace token'))
  const d = dialog() as HTMLElement
  const token = input(d, 'New API token')
  expect(token.type).toBe('password')
  expect(token.value).toBe('')

  await type(token, 'fresh-token')
  await submit(d.querySelector('form') as HTMLFormElement)

  expect(updates).toEqual([{ id: 'acme', body: { apiToken: 'fresh-token' } }])
  expect(dialog()).toBeNull()
  expect(toastTitles()).toEqual(['Token replaced'])
})

test('a refused new token keeps what was typed, so a typo can be fixed', async () => {
  connections = [connection('acme', { name: 'Acme' })]
  updateFailure = httpError(400, { error: 'Jira rejected this API token' })
  await mount()

  await click(requireButton(cardFor('Acme'), 'Replace token'))
  const d = dialog() as HTMLElement
  await type(input(d, 'New API token'), 'typo')
  await submit(d.querySelector('form') as HTMLFormElement)

  expect(text(destructiveAlerts(d)[0])).toBe('Jira rejected this API token')
  expect(input(d, 'New API token').value).toBe('typo')
})

// --- remove ------------------------------------------------------------------

test('Remove asks first, says how many projects will lose Jira, and removes only on confirm', async () => {
  connections = [connection('acme', { name: 'Acme', projectCount: 2 }), connection('other', { name: 'Other' })]
  await mount()

  await click(requireButton(cardFor('Acme'), 'Remove'))
  const d = dialog() as HTMLElement
  expect(text(d)).toContain('Remove Acme?')
  expect(text(d)).toContain('used by 2 projects')
  expect(text(d)).toContain('lose Jira')
  expect(deletes).toEqual([])

  await click(requireButton(d, 'Cancel'))
  expect(deletes).toEqual([])
  expect(cards()).toHaveLength(2)

  await click(requireButton(cardFor('Acme'), 'Remove'))
  await click(requireButton(dialog() as HTMLElement, 'Remove'))

  expect(deletes).toEqual(['acme'])
  expect(cards().map((c) => text(c.querySelector('[data-slot="item-title"]')))).toEqual(['Other'])
  expect(toastTitles()).toEqual(['Connection removed'])
})

test('removing a connection nothing uses says so', async () => {
  connections = [connection('acme', { name: 'Acme', projectCount: 0 })]
  await mount()

  await click(requireButton(cardFor('Acme'), 'Remove'))

  expect(text(dialog())).toContain('No project uses this connection')
})

test('a removal that fails keeps the connection and says why', async () => {
  connections = [connection('acme', { name: 'Acme' })]
  deleteFailure = httpError(500, { error: 'could not remove it' })
  await mount()

  await click(requireButton(cardFor('Acme'), 'Remove'))
  await click(requireButton(dialog() as HTMLElement, 'Remove'))

  expect(cards()).toHaveLength(1)
  expect(text(destructiveAlerts(cardFor('Acme'))[0])).toBe('could not remove it')
})
