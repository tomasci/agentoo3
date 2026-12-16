// The flag on a project's session list (SessionFlagButton, features/sessions/
// components/session-flag-button.tsx, through useSetSessionFlag):
//
//   - an unflagged row's flag is hidden until its row is hovered (opacity-0
//     plus group-hover/row, and the row really is named group/row) and reads
//     "Flag"; a flagged row's is always visible, filled, and reads
//     "Remove flag";
//   - clicking an unflagged flag PUTs /sessions/{id}/flag and the row shows
//     flagged straight away, before the request answers; clicking a flagged
//     one DELETEs it;
//   - a failure puts that row's flag back and toasts the API's message;
//   - two quick clicks on one row run in order, the second only once the
//     first has answered, so the server ends where the icon does.
//
// Mounted through the real router exactly like
// tests/sessions-table-rename.test.tsx, with the generated clients mocked
// per-file through ./mock-module and the real English bundle.
//
// Assertions compare primitives, never DOM nodes: bun pretty-printing a
// happy-dom element on failure takes minutes.

import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import { Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Session } from '../src/features/sessions/hooks/use-sessions'
import { mockModule } from './mock-module'

const LIST_CLIENT = '@/shared/api/generated/clients/getApiProjectsIdSessions'
const PUT_CLIENT = '@/shared/api/generated/clients/putApiSessionsIdFlag'
const DELETE_CLIENT = '@/shared/api/generated/clients/deleteApiSessionsIdFlag'
const SESSION_CLIENT = '@/shared/api/generated/clients/getApiSessionsId'

const T = '2026-09-04T10:00:00.000Z'
const FLAGGED_AT = '2026-09-04T11:00:00.000Z'

const session = (overrides: Partial<Session> = {}): Session => ({
  id: 's1',
  projectId: 'p1',
  ideaId: null,
  automationId: null,
  title: 'A session',
  status: 'completed',
  orchestrator: null,
  worktreePath: null,
  branch: null,
  baseBranch: null,
  baseSha: null,
  baseNote: null,
  workingDir: '/srv/alpha',
  isolated: false,
  sdkSessionId: null,
  maxBudgetUsd: null,
  lastError: null,
  messageCount: 0,
  totalCostUsd: 0,
  pendingPrompts: 0,
  createdAt: T,
  updatedAt: T,
  lastMessageAt: null,
  settledAt: null,
  seenAt: null,
  flaggedAt: null,
  unchecked: false,
  ...overrides,
})

/** Every flag request in the order it reached the server. */
let calls: string[] = []
let sessions: Session[] = []
let failure: unknown = null
/** When set, a flag request awaits this before answering. */
let gate: Promise<void> | null = null

const answer = async (method: 'PUT' | 'DELETE', id: string) => {
  calls.push(`${method} ${id}`)
  const failWith = failure
  if (gate) await gate
  if (failWith) throw failWith
  sessions = sessions.map((s) =>
    s.id === id ? { ...s, flaggedAt: method === 'PUT' ? (s.flaggedAt ?? FLAGGED_AT) : null } : s,
  )
  return { data: sessions.find((s) => s.id === id) as Session }
}

await mockModule(LIST_CLIENT, () => ({
  getApiProjectsIdSessions: async () => ({ data: sessions }),
}))
await mockModule(PUT_CLIENT, () => ({
  putApiSessionsIdFlag: (opts: { path: { id: string } }) => answer('PUT', opts.path.id),
}))
await mockModule(DELETE_CLIENT, () => ({
  deleteApiSessionsIdFlag: (opts: { path: { id: string } }) => answer('DELETE', opts.path.id),
}))
await mockModule(SESSION_CLIENT, () => ({
  getApiSessionsId: async (opts: { path: { id: string } }) => ({
    data: sessions.find((s) => s.id === opts.path.id) ?? session({ id: opts.path.id }),
  }),
}))

/** happy-dom ships no EventSource. */
class InertEventSource {
  constructor(readonly url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
const realEventSource = (globalThis as { EventSource?: unknown }).EventSource
;(globalThis as { EventSource?: unknown }).EventSource = InertEventSource
afterAll(() => {
  ;(globalThis as { EventSource?: unknown }).EventSource = realEventSource
})

const { routeTree } = await import('../src/app/router')
const { Toaster, toast } = await import('../src/shared/ui/toast')

const project = {
  id: 'p1',
  name: 'Alpha',
  slug: 'alpha',
  source: 'clone',
  remoteUrl: null,
  sourceName: null,
  sshKeyId: null,
  defaultBranch: 'main',
  status: 'ready',
  lastError: null,
  recoveryCommands: null,
  path: '/srv/alpha',
  createdAt: '',
  updatedAt: '',
}

let container: HTMLDivElement
let root: Root
let client: QueryClient

const settle = async (ticks = 8) => {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5))
    })
  }
}

async function mount() {
  container = document.createElement('div')
  document.body.append(container)
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ['/projects/p1/sessions'] }),
  })
  await router.load()
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  client.setQueryData([{ url: '/api/projects' }], [project])
  client.setQueryData([{ url: '/api/ssh-keys' }], [])
  client.setQueryData([{ url: '/api/health' }], { claudeCredential: true, version: '0.1.41' })
  client.setQueryData([{ url: '/api/library/agents' }], [])

  root = createRoot(container)
  await act(async () => {
    root.render(
      <JotaiProvider>
        <QueryClientProvider client={client}>
          <Toaster />
          <RouterProvider router={router} />
        </QueryClientProvider>
      </JotaiProvider>,
    )
  })
  await settle()
  if (!main().querySelector('table')) throw new Error('sessions table never rendered')
}

beforeEach(() => {
  localStorage.clear()
  calls = []
  sessions = []
  failure = null
  gate = null
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
  client.clear()
  toast.close()
  document.body.replaceChildren()
})

// --- helpers ---------------------------------------------------------------

const main = () => {
  const m = container.querySelector('main')
  if (!m) throw new Error('no <main>')
  return m as HTMLElement
}

/** The data rows, keyed by the title link they carry — headings have none. */
const rowFor = (title: string) => {
  const row = [...main().querySelectorAll('tbody tr')].find(
    (r) => r.querySelector('td a')?.textContent === title,
  )
  if (!row) throw new Error(`no row titled "${title}"`)
  return row as HTMLElement
}

/** The flag button is the row's only button labelled Flag / Remove flag. */
const flagOf = (title: string) => {
  const button = [...rowFor(title).querySelectorAll('button')].find((b) =>
    ['Flag', 'Remove flag'].includes(b.getAttribute('aria-label') ?? ''),
  )
  if (!button) throw new Error(`no flag button on "${title}"`)
  return button as HTMLButtonElement
}

const state = (title: string) => {
  const button = flagOf(title)
  const classes = button.className.split(/\s+/)
  return {
    label: button.getAttribute('aria-label'),
    hiddenUntilHover: classes.includes('opacity-0') && classes.includes('group-hover/row:opacity-100'),
    filled: (button.querySelector('svg')?.getAttribute('class') ?? '').includes('fill-current'),
  }
}

const click = async (title: string) => {
  await act(async () => {
    flagOf(title).click()
  })
}

/** Holds every flag request that starts from now until the returned release
 *  — or until a later hold takes over, which keeps holding requests that
 *  start after this one is released. */
const holdRequests = () => {
  let release: () => void = () => {}
  const held = new Promise<void>((r) => {
    release = r
  })
  gate = held
  return async () => {
    if (gate === held) gate = null
    await act(async () => {
      release()
    })
    await settle()
  }
}

// --- tests -----------------------------------------------------------------

test('an unflagged flag waits for hover; a flagged one is always shown, filled', async () => {
  sessions = [
    session({ id: 'a', title: 'Plain' }),
    session({ id: 'b', title: 'Flagged', flaggedAt: FLAGGED_AT }),
  ]
  await mount()

  expect(rowFor('Plain').className.split(/\s+/)).toContain('group/row')
  expect(state('Plain')).toEqual({ label: 'Flag', hiddenUntilHover: true, filled: false })
  expect(state('Flagged')).toEqual({ label: 'Remove flag', hiddenUntilHover: false, filled: true })
})

test('clicking an unflagged flag PUTs and shows the flag before the answer arrives', async () => {
  sessions = [session({ id: 'a', title: 'Plain' })]
  await mount()

  const release = holdRequests()
  await click('Plain')
  await settle(2)
  expect(calls).toEqual(['PUT a'])
  expect(state('Plain')).toEqual({ label: 'Remove flag', hiddenUntilHover: false, filled: true })

  await release()
  expect(state('Plain').label).toBe('Remove flag')
  expect(sessions[0]?.flaggedAt).toBe(FLAGGED_AT)
})

test('clicking a flagged flag DELETEs it and the flag goes back to hover-only', async () => {
  sessions = [session({ id: 'b', title: 'Flagged', flaggedAt: FLAGGED_AT })]
  await mount()

  await click('Flagged')
  await settle()
  expect(calls).toEqual(['DELETE b'])
  expect(state('Flagged')).toEqual({ label: 'Flag', hiddenUntilHover: true, filled: false })
})

test("a failure puts that row's flag back and says why", async () => {
  sessions = [session({ id: 'a', title: 'Plain' })]
  await mount()

  failure = Object.assign(new Error('boom'), { response: { data: { error: 'Session not found' } } })
  await click('Plain')
  await settle()

  expect(calls).toEqual(['PUT a'])
  expect(state('Plain')).toEqual({ label: 'Flag', hiddenUntilHover: true, filled: false })
  expect(document.body.textContent).toContain('Session not found')
})

test('two quick clicks run in order, so the server ends where the icon does', async () => {
  sessions = [session({ id: 'a', title: 'Plain' })]
  await mount()

  const releasePut = holdRequests()
  await click('Plain')
  await settle(2)
  await click('Plain')
  await settle(2)
  // The DELETE waits on the PUT it would otherwise race.
  expect(calls).toEqual(['PUT a'])
  expect(state('Plain').label).toBe('Flag')

  // The PUT answers "flagged" while the DELETE is still out: the row must not
  // flicker back to flagged on the strength of an answer already superseded.
  const releaseDelete = holdRequests()
  await releasePut()
  expect(calls).toEqual(['PUT a', 'DELETE a'])
  expect(state('Plain').label).toBe('Flag')

  await releaseDelete()
  expect(state('Plain').label).toBe('Flag')
  expect(sessions[0]?.flaggedAt).toBeNull()
})
