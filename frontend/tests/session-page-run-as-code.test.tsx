// "Run as Code" through the real `SessionPage`: the button under the operator's
// latest message when Auto decided to run it as Talk, and what clicking it
// sends.
//
//   R1  it appears only on the latest prompt, only when Auto decided Talk, and
//       only once the session is no longer queued or running;
//   R2  clicking it sends the same text through the composer's own send path as
//       `{ text, mode: 'code' }`, and leaves the composer's draft and mode alone;
//   R3  it is disabled while a send is in flight, and a failed send is shown in
//       the composer's error line without losing anything.
//
// Harness as tests/session-page-turn-mode.test.tsx: the real page and hooks,
// generated clients mocked per file through ./mock-module, a private `cimode`
// i18n instance (so the button's label is its bare key), a fresh Jotai store and
// cleared localStorage per test.

import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import i18next from 'i18next'
import { createStore, Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import type { GetApiSessionsIdStatus200 as SessionDto } from '../src/shared/api/generated/types/GetApiSessionsId'
import { composerModeAtom } from '../src/shared/store/ui'
import { mockModule } from './mock-module'

const testI18n = i18next.createInstance()
await testI18n.init({ lng: 'cimode', fallbackLng: 'cimode' })

const T = '2026-09-04T10:00:00.000Z'

const sessionDto = (id: string, status: SessionDto['status']): SessionDto => ({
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
  pendingPrompts: 0,
  createdAt: T,
  updatedAt: T,
})

type Row = {
  id: string
  sessionId: string
  seq: number
  type: string
  parentToolUseId: null
  title: string | null
  pending: boolean
  payload: unknown
  files: never[]
  createdAt: string
}

let seq = 0
const row = (type: string, payload: unknown, title: string | null = null): Row => ({
  id: `m${seq}`,
  sessionId: 's-a',
  seq: seq++,
  type,
  parentToolUseId: null,
  title,
  pending: false,
  payload,
  files: [],
  createdAt: T,
})
const prompt = (payload: unknown) => row('prompt', payload)
const reply = (text: string) =>
  row('assistant', { message: { content: [{ type: 'text', text }] } }, 'orchestrator: reply')
const turnEnd = () => row('result', { subtype: 'success' }, 'Turn complete')

/** A prompt Auto decided, as the backend stores it once the turn has started. */
const decided = (text: string, mode: 'code' | 'qa', verdict: string, reason = 'because') =>
  prompt({ text, mode, modeDecision: { verdict, reason } })

// --- mocked clients ----------------------------------------------------------

let status: SessionDto['status'] = 'idle'
let transcript: Row[] = []
let sends: { sessionId: string; body: unknown }[] = []
let sendReject: unknown = null
let sendGate: Promise<void> | null = null

await mockModule('@/shared/api/generated/clients/getApiSessionsId', () => ({
  getApiSessionsId: async (opts: { path: { id: string } }) => ({
    data: sessionDto(opts.path.id, status),
  }),
}))
await mockModule('@/shared/api/generated/clients/getApiSessionsIdMessages', () => ({
  getApiSessionsIdMessages: async () => ({ data: { messages: transcript, hasOlder: false } }),
}))
await mockModule('@/shared/api/generated/clients/getApiSessionsIdFiles', () => ({
  getApiSessionsIdFiles: async () => ({
    data: {
      files: [],
      usage: { fileCount: 0, sizeBytes: 0, maxFiles: 20, maxSessionBytes: 1e9 },
    },
  }),
}))
await mockModule('@/shared/api/generated/clients/postApiSessionsIdMessages', () => ({
  postApiSessionsIdMessages: async (opts: { path: { id: string }; body?: unknown }) => {
    sends.push({ sessionId: opts.path.id, body: opts.body })
    if (sendGate) await sendGate
    if (sendReject) throw sendReject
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

// --- mounting ----------------------------------------------------------------

let client: QueryClient
let store: ReturnType<typeof createStore>
let container: HTMLDivElement | undefined
let root: Root | undefined

async function settle(ticks = 10) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5))
    })
  }
}

async function show(sessionId = 's-a') {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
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
  if (!container.textContent?.includes(`Session ${sessionId}`)) {
    throw new Error(`session page for ${sessionId} never rendered its title`)
  }
}

beforeEach(() => {
  seq = 0
  status = 'idle'
  transcript = []
  sends = []
  sendReject = null
  sendGate = null
  localStorage.clear()
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  store = createStore()
  store.set(composerModeAtom, 'raw')
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = undefined
  container?.remove()
  container = undefined
  client.clear()
  document.body.replaceChildren()
})

const RUN = 'sessions.turnMode.runAsCode'
const runButtons = () =>
  [...(container?.querySelectorAll<HTMLButtonElement>('button') ?? [])].filter(
    (b) => b.textContent === RUN,
  )
const runButton = () => {
  const found = runButtons()
  if (found.length !== 1) throw new Error(`expected one Run as Code button, got ${found.length}`)
  return found[0] as HTMLButtonElement
}
const clickRun = async () => {
  await act(async () => {
    runButton().click()
  })
  await settle()
}
const textarea = () => container?.querySelector('textarea') as HTMLTextAreaElement
async function type(value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  if (!setter) throw new Error('no native value setter')
  await act(async () => {
    setter.call(textarea(), value)
    textarea().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const pressed = () =>
  [...(container?.querySelectorAll<HTMLButtonElement>('[data-slot="toggle-group"] button') ?? [])]
    .filter((b) => b.getAttribute('aria-pressed') === 'true')
    .map((b) => b.textContent)

// --- R1. when it appears ------------------------------------------------------

test('an idle session whose latest message Auto ran as Talk offers Run as Code on that message', async () => {
  transcript = [decided('why is the build slow?', 'qa', 'read_only'), reply('Because of X.'), turnEnd()]
  await show()
  const button = runButton()
  expect(button.closest('[data-transcript-row]')?.textContent).toContain('why is the build slow?')
  expect(button.disabled).toBe(false)
})

test('a failed or unclear decision, which also ran as Talk, offers it too', async () => {
  for (const verdict of ['failed', 'unclear']) {
    seq = 0
    transcript = [decided('do the thing', 'qa', verdict), turnEnd()]
    client.clear()
    await show()
    expect(runButtons()).toHaveLength(1)
    await act(async () => {
      root?.unmount()
    })
    container?.remove()
  }
})

test('while the session is queued or running there is no button, and it comes back when the turn is over', async () => {
  transcript = [decided('why?', 'qa', 'read_only'), reply('Because.')]
  for (const busy of ['queued', 'running'] as const) {
    status = busy
    client.clear()
    await show()
    expect(runButtons()).toEqual([])
    await act(async () => {
      root?.unmount()
    })
    container?.remove()
  }

  status = 'idle'
  client.clear()
  await show()
  expect(runButtons()).toHaveLength(1)
})

test('no button when the latest message was Talk by hand, Code by hand, Code by Auto or still undecided', async () => {
  for (const latest of [
    prompt({ text: 'x', mode: 'qa' }),
    prompt({ text: 'x' }),
    decided('x', 'code', 'make_changes'),
    prompt({ text: 'x', mode: 'auto' }),
  ]) {
    seq = 0
    transcript = [row('assistant', { message: { content: [] } }), { ...latest, seq: seq++ }]
    client.clear()
    await show()
    expect(runButtons()).toEqual([])
    await act(async () => {
      root?.unmount()
    })
    container?.remove()
  }
})

test('no button on an older Auto-as-Talk message once a later message exists', async () => {
  transcript = [
    decided('first question', 'qa', 'read_only'),
    turnEnd(),
    prompt({ text: 'then I said do it, in Code' }),
    turnEnd(),
  ]
  await show()
  expect(runButtons()).toEqual([])
})

test('an auto-continuation after the Auto-as-Talk message does not take the button away', async () => {
  transcript = [
    decided('first question', 'qa', 'read_only'),
    turnEnd(),
    prompt({ text: 'continue', auto: true, mode: 'qa' }),
    turnEnd(),
  ]
  await show()
  expect(runButton().closest('[data-transcript-row]')?.textContent).toContain('first question')
})

// --- R2. what clicking sends -----------------------------------------------------

test('clicking sends the same text again as { text, mode: "code" } to this session, and nothing else', async () => {
  transcript = [decided('  please fix the build\n', 'qa', 'unclear'), turnEnd()]
  await show()
  await clickRun()
  expect(sends).toStrictEqual([
    { sessionId: 's-a', body: { text: '  please fix the build\n', mode: 'code' } },
  ])
})

test('it does not touch the composer: the draft stays, and the switch keeps the mode it had', async () => {
  transcript = [decided('a question', 'qa', 'read_only'), turnEnd()]
  await show()
  await type('half-written next message')
  expect(pressed()).toEqual(['sessions.turnMode.auto'])
  await clickRun()
  expect(textarea().value).toBe('half-written next message')
  expect(pressed()).toEqual(['sessions.turnMode.auto'])
  expect(sends).toHaveLength(1)
})

// --- R3. in flight and failure ----------------------------------------------------

test('while the send is in flight the button is disabled, so a second click sends nothing', async () => {
  transcript = [decided('a question', 'qa', 'read_only'), turnEnd()]
  let release: () => void = () => {}
  sendGate = new Promise<void>((resolve) => {
    release = resolve
  })
  await show()
  await clickRun()
  expect(sends).toHaveLength(1)
  expect(runButton().disabled).toBe(true)
  await act(async () => {
    runButton().click()
  })
  expect(sends).toHaveLength(1)

  await act(async () => {
    release()
  })
  await settle()
  expect(runButton().disabled).toBe(false)
})

test('a failed send shows the error in the composer and leaves the button there to try again', async () => {
  transcript = [decided('a question', 'qa', 'read_only'), turnEnd()]
  sendReject = { response: { status: 500, data: { error: 'boom' } } }
  await show()
  await type('my next message')
  await clickRun()
  expect(container?.textContent ?? '').toContain('boom')
  expect(textarea().value).toBe('my next message')
  expect(runButton().disabled).toBe(false)

  sendReject = null
  await clickRun()
  expect(container?.textContent ?? '').not.toContain('boom')
  expect(sends.map((s) => s.body)).toStrictEqual([
    { text: 'a question', mode: 'code' },
    { text: 'a question', mode: 'code' },
  ])
})
