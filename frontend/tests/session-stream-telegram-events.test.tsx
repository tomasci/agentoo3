// The session event stream (`/api/sessions/:id/events`) now also carries two
// named events the browser has no use for — `turn` (a turn's outcome, for the
// Telegram bot) and `session` (a rename) — published on the same channel the
// transcript stream relays verbatim (backend/src/lib/events.ts,
// backend/src/features/sessions/routes.ts: `send(event.kind, event)`).
//
// use-session-stream.ts must ignore both: delivering them, with the payloads
// the backend actually writes, must not throw, must not touch the transcript
// cache or the session row, and must not stop the `message` and `status`
// events that follow from doing their job.
//
// Same rule as tests/use-session-stream-hook.test.tsx and
// tests/session-stream-malformed-frame.test.tsx: the real hook and the real
// cache, with only `EventSource` faked. The fake dispatches a named event only
// to that name's listeners, the way a real EventSource does — an `event: turn`
// frame never reaches a `message` listener.

import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useSessionStream } from '../src/features/sessions/hooks/use-session-stream'
import { type MessagesData, sessionMessagesKey } from '../src/features/sessions/lib/message-cache'
import { getApiSessionsIdQueryKey } from '../src/shared/api/generated/hooks/useGetApiSessionsId'

type M = {
  id: string
  sessionId: string
  seq: number
  type: string
  parentToolUseId: string | null
  title: string | null
  pending: boolean
  payload: unknown
  createdAt: string
}

const msg = (seq: number): M => ({
  id: `m${seq}`,
  sessionId: 's1',
  seq,
  type: 'assistant',
  parentToolUseId: null,
  title: null,
  pending: false,
  payload: { message: { content: [{ type: 'text', text: `body ${seq}` }] } },
  createdAt: '2026-09-04T10:00:00.000Z',
})

class FakeEventSource {
  static opened: FakeEventSource[] = []
  readonly url: string
  closed = false
  private readonly listeners = new Map<string, Set<(e: Event) => void>>()

  constructor(url: string) {
    this.url = url
    FakeEventSource.opened.push(this)
  }
  addEventListener(type: string, fn: (e: Event) => void) {
    const set = this.listeners.get(type) ?? new Set()
    set.add(fn)
    this.listeners.set(type, set)
  }
  removeEventListener(type: string, fn: (e: Event) => void) {
    this.listeners.get(type)?.delete(fn)
  }
  close() {
    this.closed = true
  }
  /** One `event: <type>\ndata: <json>` frame, delivered as a real EventSource
   *  would: a MessageEvent of that type, to that type's listeners only. */
  dispatch(type: string, data: unknown) {
    const event = new MessageEvent(type, { data: JSON.stringify(data) })
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
  }
}

const realEventSource = (globalThis as { EventSource?: unknown }).EventSource
// Widened to plain keys: the fixtures below are deliberately minimal rows, not
// the generated DTO types these keys are tagged with.
const MESSAGES_KEY: readonly unknown[] = sessionMessagesKey('s1')
const SESSION_KEY: readonly unknown[] = getApiSessionsIdQueryKey({ path: { id: 's1' } })

// The payloads exactly as the backend writes them: the whole SessionEvent,
// `kind` included (routes.ts sends `event` itself as the data).
const TURN_EVENTS = [
  {
    kind: 'turn',
    sessionId: 's1',
    promptMessageId: 'm0',
    promptSeq: 0,
    outcome: 'completed',
    detail: null,
  },
  {
    kind: 'turn',
    sessionId: 's1',
    promptMessageId: 'm0',
    promptSeq: 0,
    outcome: 'stopped_api_error',
    detail: 'API Error: 529 overloaded',
  },
  {
    kind: 'turn',
    sessionId: 's1',
    promptMessageId: 'm7',
    promptSeq: 7,
    outcome: 'continuing',
    detail: null,
  },
]
const SESSION_EVENTS = [
  { kind: 'session', sessionId: 's1', title: 'Renamed from Telegram' },
  { kind: 'session', sessionId: 's1', title: null },
]

let client: QueryClient
let container: HTMLDivElement
let root: Root
const problems: string[] = []
const realError = console.error

beforeEach(() => {
  FakeEventSource.opened = []
  ;(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  problems.length = 0
  console.error = (...args: unknown[]) => {
    problems.push(
      args
        .map((a) => String(a))
        .join(' ')
        .slice(0, 300),
    )
    realError(...args)
  }
})

afterEach(() => {
  console.error = realError
  client.clear()
})

afterAll(() => {
  ;(globalThis as { EventSource?: unknown }).EventSource = realEventSource
})

function Probe() {
  useSessionStream('s1', true)
  return null
}

async function mount() {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    )
  })
  const source = FakeEventSource.opened.at(-1)
  if (!source) throw new Error('the hook opened no EventSource')
  return source
}

async function unmount() {
  await act(async () => {
    root.unmount()
  })
  container.remove()
}

/** Deliver one named frame and let the rAF-batched flush run. */
async function deliver(source: FakeEventSource, type: string, data: unknown) {
  await act(async () => {
    source.dispatch(type, data)
  })
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
  })
}

const SESSION_ROW = { id: 's1', projectId: 'p1', status: 'running', title: 'Original title' }
function seed() {
  client.setQueryData(MESSAGES_KEY, {
    pages: [{ messages: [msg(0)], hasOlder: false }],
    pageParams: [undefined],
  })
  client.setQueryData(SESSION_KEY, SESSION_ROW)
}
const messagesState = () => client.getQueryCache().find({ queryKey: MESSAGES_KEY })?.state
const sessionState = () => client.getQueryCache().find({ queryKey: SESSION_KEY })?.state
const tail = (): unknown =>
  (client.getQueryData(MESSAGES_KEY) as MessagesData | undefined)?.pages.at(-1)?.messages

test('turn and session events are delivered without throwing and leave both caches untouched', async () => {
  seed()
  const source = await mount()
  const messagesBefore = client.getQueryData(MESSAGES_KEY)
  const messagesUpdatedAt = messagesState()?.dataUpdatedAt
  const sessionUpdatedAt = sessionState()?.dataUpdatedAt

  for (const event of TURN_EVENTS) await deliver(source, 'turn', event)
  for (const event of SESSION_EVENTS) await deliver(source, 'session', event)

  // Same object, not merely equal: nothing wrote to the transcript cache.
  expect(client.getQueryData(MESSAGES_KEY) === messagesBefore).toBe(true)
  expect(tail()).toEqual([msg(0)])
  expect(messagesState()?.dataUpdatedAt).toBe(messagesUpdatedAt)
  expect(messagesState()?.isInvalidated).toBe(false)
  // The session row keeps its old title: a `session` event is not applied…
  expect(client.getQueryData(SESSION_KEY) as unknown).toEqual(SESSION_ROW)
  expect(sessionState()?.dataUpdatedAt).toBe(sessionUpdatedAt)
  // …nor treated like a `status` event (which invalidates the row).
  expect(sessionState()?.isInvalidated).toBe(false)
  // And the connection is still the one it was: no error path, no reconnect.
  expect(FakeEventSource.opened).toHaveLength(1)
  expect(source.closed).toBe(false)
  expect(problems).toEqual([])

  await unmount()
})

test('a message right after turn/session events still lands in the transcript', async () => {
  seed()
  const source = await mount()

  await deliver(source, 'turn', TURN_EVENTS[0])
  await deliver(source, 'session', SESSION_EVENTS[0])
  await deliver(source, 'message', { kind: 'message', message: msg(1) })
  await deliver(source, 'turn', TURN_EVENTS[2])
  await deliver(source, 'message', { kind: 'message', message: msg(2) })

  expect(tail()).toEqual([msg(0), msg(1), msg(2)])
  expect(problems).toEqual([])

  await unmount()
})

test('a status event right after turn/session events still invalidates the session row', async () => {
  seed()
  const source = await mount()

  await deliver(source, 'session', SESSION_EVENTS[0])
  await deliver(source, 'turn', TURN_EVENTS[1])
  expect(sessionState()?.isInvalidated).toBe(false)

  await deliver(source, 'status', { kind: 'status', sessionId: 's1', status: 'completed' })
  expect(sessionState()?.isInvalidated).toBe(true)
  expect(problems).toEqual([])

  await unmount()
})

test('a reconnect after turn/session events resumes from the last real message seq, not a promptSeq', async () => {
  seed()
  const source = await mount()

  await deliver(source, 'message', { kind: 'message', message: msg(1) })
  // A turn event naming a later prompt seq must not move the cursor.
  await deliver(source, 'turn', { ...TURN_EVENTS[0], promptSeq: 99 })
  await unmount()

  const next = await mount()
  expect(next.url).toBe('/api/sessions/s1/events?after=1')

  await unmount()
})
