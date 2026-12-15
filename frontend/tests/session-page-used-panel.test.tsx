// The "Used in this session" panel and the composer's busy note, through the
// real `SessionPage` — what the page does with the pieces
// tests/used-panel.test.tsx covers on their own:
//
//   PP1  the layout: the history and the panel are one row above a full-width
//        composer; the panel is an `<aside>` (the page keeps exactly one
//        `<header>` and its first `<footer>` is the composer), and the header
//        button that shows it sits in the header;
//   PP2  a session with no files has neither panel nor button;
//   PP3  collapsing is remembered, and the history takes the whole row;
//   PP4  on a narrow screen there is no aside at all — the header button opens
//        the list as a drawer;
//   PP5  there is no tray in the composer, and a message needs text: files
//        alone never bring up send;
//   PP6  while the session is busy the composer says where a message sent now
//        would go — into the running turn when it asks for the same mode,
//        after it when it does not — and how many wait behind it;
//   PP7  a message handed to the running turn shows its state in the page.
//
// Harness as tests/session-page-turn-mode.test.tsx: the real page and hooks,
// generated clients mocked per file through ./mock-module, a private `cimode`
// i18n instance, a fresh Jotai store and cleared localStorage per test.

import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import i18next from 'i18next'
import { createStore, Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import type { SessionFile } from '../src/features/sessions/hooks/use-session-files'
import type { GetApiSessionsIdStatus200 as SessionDto } from '../src/shared/api/generated/types/GetApiSessionsId'
import { composerModeAtom, usedPanelOpenAtom } from '../src/shared/store/ui'
import { mockModule } from './mock-module'

const testI18n = i18next.createInstance()
await testI18n.init({ lng: 'cimode', fallbackLng: 'cimode' })

const T = '2026-09-04T10:00:00.000Z'
const at = (s: number) => new Date(Date.parse(T) + s * 1000).toISOString()

let status: SessionDto['status'] = 'idle'
let pendingPrompts = 0

const sessionDto = (id: string): SessionDto => ({
  id,
  projectId: 'p1',
  ideaId: null,
  title: `Session ${id}`,
  status,
  orchestrator: 'claude',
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
  pendingPrompts,
  createdAt: T,
  updatedAt: T,
})

const sessionFile = (id: string, o: Partial<SessionFile> = {}): SessionFile => ({
  id,
  sessionId: 's-a',
  originalFilename: `${id}.txt`,
  mimeType: 'text/plain',
  sizeBytes: 10,
  checksum: `sum-${id}`,
  status: 'ready',
  lineCount: 1,
  pageCount: null,
  origin: null,
  createdAt: T,
  ...o,
})

type Row = Record<string, unknown>
let seq = 0
const row = (type: string, o: Row = {}): Row => ({
  id: `m${seq}`,
  sessionId: 's-a',
  seq: seq++,
  type,
  parentToolUseId: null,
  title: null,
  turnId: null,
  pending: false,
  delivery: null,
  steeredIntoId: null,
  payload: {},
  files: [],
  createdAt: T,
  ...o,
})
const prompt = (id: string, payload: Row, o: Row = {}) => row('prompt', { id, payload, ...o })
const step = (turnId: string) =>
  row('assistant', {
    title: 'orchestrator: reading',
    turnId,
    payload: {
      message: {
        content: [{ type: 'tool_use', id: `t${seq}`, name: 'Read', input: { file_path: '/srv/alpha/a.ts' } }],
      },
    },
  })

// --- mocked clients ----------------------------------------------------------

let files: SessionFile[] = []
let transcript: Row[] = []
let turns: Row[] = []
let sends: { sessionId: string; body: unknown }[] = []

await mockModule('@/shared/api/generated/clients/getApiSessionsId', () => ({
  getApiSessionsId: async (opts: { path: { id: string } }) => ({ data: sessionDto(opts.path.id) }),
}))
await mockModule('@/shared/api/generated/clients/getApiSessionsIdMessages', () => ({
  getApiSessionsIdMessages: async () => ({ data: { messages: transcript, turns, hasOlder: false } }),
}))
await mockModule('@/shared/api/generated/clients/getApiSessionsIdFiles', () => ({
  getApiSessionsIdFiles: async () => ({
    data: {
      files: files.map((f) => ({ ...f })),
      usage: { fileCount: files.length, sizeBytes: 0, maxFiles: 20, maxSessionBytes: 1e9 },
    },
  }),
}))
await mockModule('@/shared/api/generated/clients/postApiSessionsIdMessages', () => ({
  postApiSessionsIdMessages: async (opts: { path: { id: string }; body?: unknown }) => {
    sends.push({ sessionId: opts.path.id, body: opts.body })
    return { data: { id: 'x', seq: 999 } }
  },
}))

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

const { SessionPage } = await import('../src/features/sessions/components/session-page')

type HappyWindow = { happyDOM: { setViewport(v: { width: number; height: number }): void } }
const setViewport = (width: number, height: number) =>
  (window as unknown as HappyWindow).happyDOM.setViewport({ width, height })

// --- mounting ----------------------------------------------------------------

let client: QueryClient
let store: ReturnType<typeof createStore>
let container: HTMLDivElement | undefined
let root: Root | undefined

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } } })

async function settle(ticks = 10) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5))
    })
  }
}

async function show(sessionId = 's-a') {
  if (!root) {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  }
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={testI18n}>
        <JotaiProvider store={store}>
          <QueryClientProvider client={client}>
            <SessionPage projectId="p1" sessionId={sessionId} />
          </QueryClientProvider>
        </JotaiProvider>
      </I18nextProvider>,
    )
  })
  await settle()
  if (!container?.textContent?.includes(`Session ${sessionId}`)) {
    throw new Error(`session page for ${sessionId} never rendered its title`)
  }
}

async function unmount() {
  await act(async () => {
    root?.unmount()
  })
  root = undefined
  container?.remove()
  container = undefined
}

beforeEach(() => {
  status = 'idle'
  pendingPrompts = 0
  files = []
  transcript = []
  turns = []
  sends = []
  seq = 0
  localStorage.clear()
  setViewport(1280, 800)
  client = newClient()
  store = createStore()
  // Every test is written against the raw textarea, not the editor.
  store.set(composerModeAtom, 'raw')
})

afterEach(async () => {
  await unmount()
  client.clear()
  document.body.replaceChildren()
  setViewport(1024, 768)
})

const textarea = () => {
  const t = container?.querySelector('textarea')
  if (!t) throw new Error('no textarea')
  return t as HTMLTextAreaElement
}
async function type(value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  if (!setter) throw new Error('no native value setter')
  await act(async () => {
    setter.call(textarea(), value)
    textarea().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const byLabel = (label: string) =>
  [...(container?.querySelectorAll<HTMLButtonElement>('button') ?? [])].filter(
    (b) => b.getAttribute('aria-label') === label,
  )
const aside = () => container?.querySelector('aside') ?? null
const headerToggle = () =>
  container?.querySelector<HTMLButtonElement>(
    'header button[aria-label^="sessions.usedPanel.toggleLabel"]',
  ) ?? null
const composer = () => container?.querySelector('footer') ?? null
const pick = async (label: string) => {
  const found = [
    ...(container?.querySelectorAll<HTMLButtonElement>('[data-slot="toggle-group"] button') ?? []),
  ].filter((b) => b.textContent === label)
  await act(async () => {
    found[0]?.click()
  })
}
/** The composer's note about where a message would go, with the count line. */
const note = () => {
  const spans = [...(composer()?.querySelectorAll(':scope > span') ?? [])]
  return spans.map((s) => s.textContent).join('|')
}

const CODE = 'sessions.turnMode.code'
const QA = 'sessions.turnMode.qa'
const AUTO = 'sessions.turnMode.auto'

// --- PP1 -----------------------------------------------------------------------

test('the history and the panel are one row above the composer, the panel an <aside>, the history first', async () => {
  files = [sessionFile('f1')]
  await show()

  const panel = aside()
  expect(panel).not.toBeNull()
  expect(panel?.getAttribute('aria-label')).toBe('sessions.usedPanel.title')
  const row = panel?.parentElement
  expect(row?.nextElementSibling).toBe(composer())
  // The history is the row's first child, and the only other one.
  expect(row?.children).toHaveLength(2)
  expect(row?.firstElementChild?.classList.contains('overflow-y-auto')).toBe(true)
  expect(row?.firstElementChild?.classList.contains('min-w-0')).toBe(true)
  expect(row?.firstElementChild?.classList.contains('flex-1')).toBe(true)
  // The composer stays full width: a sibling of the row, not inside it.
  expect(row?.contains(composer())).toBe(false)
})

test('the page keeps exactly one <header> and its first <footer> is the composer', async () => {
  files = [sessionFile('f1')]
  await show()

  expect(container?.querySelectorAll('header')).toHaveLength(1)
  expect(container?.querySelector('footer')?.querySelector('textarea')).not.toBeNull()
  expect(container?.querySelectorAll('footer')).toHaveLength(1)
})

test('the header button that shows the panel sits in the header, next to the details button', async () => {
  files = [sessionFile('f1'), sessionFile('f2')]
  await show()

  const toggle = headerToggle()
  expect(toggle).not.toBeNull()
  expect(toggle?.textContent).toBe('2')
  expect(toggle?.getAttribute('aria-expanded')).toBe('true')
  expect(toggle?.getAttribute('aria-controls')).toBe(aside()?.id)
  const header = container?.querySelector('header')
  const details = byLabel('sessions.details')[0]
  expect(header?.contains(details ?? null)).toBe(true)
  expect(details?.parentElement).toBe(toggle?.parentElement)
})

// --- PP2 -----------------------------------------------------------------------

test('a session with no files has no panel and no header button', async () => {
  await show()
  expect(aside()).toBeNull()
  expect(headerToggle() === null).toBe(true)
  // The history is then the row's only child.
  expect(composer()?.previousElementSibling?.children).toHaveLength(1)
})

// --- PP3 -----------------------------------------------------------------------

test('collapsing the panel is remembered: it stays collapsed after a reload, and the history has the whole row', async () => {
  files = [sessionFile('f1')]
  await show()
  await act(async () => {
    byLabel('sessions.usedPanel.collapse')[0]?.click()
  })
  expect(aside()).toBeNull()
  expect(composer()?.previousElementSibling?.children).toHaveLength(1)
  expect(store.get(usedPanelOpenAtom)).toBe(false)
  expect(localStorage.getItem('agentoo:used-panel-open')).toBe('false')

  // A reload: nothing mounted, a new store and query cache — only storage survives.
  await unmount()
  client.clear()
  client = newClient()
  store = createStore()
  store.set(composerModeAtom, 'raw')
  await show()

  expect(aside()).toBeNull()
  expect(headerToggle()?.getAttribute('aria-expanded')).toBe('false')
})

test('the header button brings it back, for every session', async () => {
  files = [sessionFile('f1')]
  localStorage.setItem('agentoo:used-panel-open', 'false')
  await show()
  expect(aside()).toBeNull()

  await act(async () => {
    headerToggle()?.click()
  })
  expect(aside()).not.toBeNull()
  expect(localStorage.getItem('agentoo:used-panel-open')).toBe('true')
})

// --- PP4 -----------------------------------------------------------------------

test('on a narrow screen there is no aside, only the header button, which opens the list as a drawer', async () => {
  setViewport(700, 900)
  files = [sessionFile('f1'), sessionFile('f2')]
  await show()

  expect(aside()).toBeNull()
  expect(composer()?.previousElementSibling?.children).toHaveLength(1)
  expect(headerToggle()?.getAttribute('aria-expanded')).toBe('false')
  expect(document.querySelector('[data-slot="drawer-popup"]')).toBeNull()

  await act(async () => {
    headerToggle()?.click()
  })
  await settle()
  const drawer = document.querySelector('[data-slot="drawer-popup"]')
  expect(drawer).not.toBeNull()
  expect(drawer?.querySelectorAll('li[data-row-key]')).toHaveLength(2)
})

// --- PP5 -----------------------------------------------------------------------

test('the composer holds no tray, tile or usage line, with files in the session', async () => {
  files = [sessionFile('f1'), sessionFile('f2', { mimeType: 'image/png', originalFilename: 'p.png' })]
  await show()

  expect(composer()?.querySelector('[data-slot="attachment-group"]')).toBeNull()
  expect(composer()?.querySelector('[data-slot="attachment"]')).toBeNull()
  expect([...(composer()?.children ?? [])].map((c) => c.tagName)).toEqual(['INPUT', 'DIV'])
})

test('send needs text: files alone never bring up the button, and Enter sends nothing', async () => {
  files = [sessionFile('f1')]
  await show()

  expect(byLabel('sessions.send')).toHaveLength(0)
  await act(async () => {
    textarea().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await settle()
  expect(sends).toEqual([])

  await type('   ')
  expect(byLabel('sessions.send')).toHaveLength(0)

  await type('now there is text')
  expect(byLabel('sessions.send')[0]?.disabled).toBe(false)
})

test('a message is its text alone, however many files the session has', async () => {
  files = [sessionFile('f1'), sessionFile('f2')]
  await show()
  await type('look at these')
  await act(async () => {
    byLabel('sessions.send')[0]?.click()
  })
  await settle()

  expect(sends).toEqual([{ sessionId: 's-a', body: { text: 'look at these', mode: 'auto' } }])
  // Still there: they were never the message's.
  expect(container?.querySelectorAll('aside li[data-row-key]')).toHaveLength(2)
})

// --- PP6 -----------------------------------------------------------------------

/** A turn running in `mode` ('code' sends no key, as the backend stores it). */
function runningTurn(mode: 'code' | 'qa') {
  status = 'running'
  transcript = [
    prompt('p1', { text: 'working on it', ...(mode === 'qa' && { mode: 'qa' }) }),
    step('p1'),
  ]
  turns = [{ id: 'p1', promptSeq: 0, startedAt: at(0), endedAt: null, outcome: null, detail: null }]
}

test('while a Code turn runs: Code goes into it, Talk runs after it, Auto only if it picks the same mode', async () => {
  runningTurn('code')
  await show()

  // A session opens in Auto.
  expect(note()).toBe('sessions.steering.noteAuto')
  await pick(CODE)
  expect(note()).toBe('sessions.steering.noteInto')
  await pick(QA)
  expect(note()).toBe('sessions.steering.noteAfter')
  await pick(AUTO)
  expect(note()).toBe('sessions.steering.noteAuto')
})

test('while a Talk turn runs it is the other way round', async () => {
  runningTurn('qa')
  await show()

  await pick(QA)
  expect(note()).toBe('sessions.steering.noteInto')
  await pick(CODE)
  expect(note()).toBe('sessions.steering.noteAfter')
})

test('an idle session says nothing about where a message would go', async () => {
  await show()
  await pick(CODE)
  expect(note()).toBe('')
})

test('a session whose turn has not started yet cannot say which mode it is in, so it promises only "if it matches"', async () => {
  status = 'queued'
  await show()
  await pick(CODE)
  expect(note()).toBe('sessions.steering.noteUnknown')
})

test('a running turn whose mode Auto has not decided yet is the same', async () => {
  status = 'running'
  transcript = [prompt('p1', { text: 'x', mode: 'auto' }), step('p1')]
  turns = [{ id: 'p1', promptSeq: 0, startedAt: at(0), endedAt: null, outcome: null, detail: null }]
  await show()
  await pick(QA)
  expect(note()).toBe('sessions.steering.noteUnknown')
})

test('the messages waiting behind the turn are counted after the note — only different-mode ones wait now', async () => {
  runningTurn('code')
  pendingPrompts = 2
  await show()
  await pick(CODE)
  expect(note()).toBe('sessions.steering.noteInto · sessions.pendingPrompts')
})

test('the old "will queue" wording is gone', async () => {
  runningTurn('code')
  await show()
  expect(container?.textContent).not.toContain('willQueue')
})

// --- PP7 -----------------------------------------------------------------------

test('a message handed to the running turn shows in the page with its state, inside the turn', async () => {
  status = 'running'
  transcript = [
    prompt('p1', { text: 'refactor the router' }),
    step('p1'),
    prompt('p2', { text: 'and the docs' }, { delivery: 'steering', steeredIntoId: 'p1' }),
  ]
  turns = [{ id: 'p1', promptSeq: 0, startedAt: at(0), endedAt: null, outcome: null, detail: null }]
  await show()

  const rows = [...(container?.querySelectorAll('[data-transcript-row]') ?? [])]
  expect(rows.map((r) => r.textContent?.includes('and the docs'))).toEqual([false, false, true])
  expect(container?.querySelector('[data-delivery="steering"]')?.textContent).toBe(
    'sessions.steering.sending',
  )
})
