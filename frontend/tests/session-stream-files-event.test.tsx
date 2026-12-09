// The session event stream's `files` event (`{ kind: 'files', sessionId }`,
// published by the backend whenever the set of files waiting for the next
// message changes: one added or removed, a message taking the waiting ones, a
// turn linking them or giving them back).
//
// use-session-stream.ts must answer it by reading the session's files list
// again — that list's `waiting` flag is what the composer's tray is built from
// (hooks/use-session-files.ts) — and nothing else: not the transcript, not the
// session row, and not another session's list. The `telegram_attached` event
// the same channel now carries (for the bot) is none of the browser's business
// and must be ignored like `turn` and `session` are
// (tests/session-stream-telegram-events.test.tsx).
//
// The real hook and the real query client, with only `EventSource` faked: the
// fake delivers a named frame only to that name's listeners, as a real one does.

import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useSessionStream } from '../src/features/sessions/hooks/use-session-stream'
import { sessionMessagesKey } from '../src/features/sessions/lib/message-cache'
import { getApiSessionsIdFilesQueryKey } from '../src/shared/api/generated/hooks/useGetApiSessionsIdFiles'
import { getApiSessionsIdQueryKey } from '../src/shared/api/generated/hooks/useGetApiSessionsId'

class FakeEventSource {
  static opened: FakeEventSource[] = []
  closed = false
  private readonly listeners = new Map<string, Set<(e: Event) => void>>()

  constructor(readonly url: string) {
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
  dispatch(type: string, data: unknown) {
    const event = new MessageEvent(type, { data: JSON.stringify(data) })
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
  }
}

const realEventSource = (globalThis as { EventSource?: unknown }).EventSource
const FILES_KEY: readonly unknown[] = getApiSessionsIdFilesQueryKey({ path: { id: 's1' } })
const OTHER_FILES_KEY: readonly unknown[] = getApiSessionsIdFilesQueryKey({ path: { id: 's2' } })
const SESSION_KEY: readonly unknown[] = getApiSessionsIdQueryKey({ path: { id: 's1' } })
const MESSAGES_KEY: readonly unknown[] = sessionMessagesKey('s1')

let client: QueryClient
let container: HTMLDivElement
let root: Root

beforeEach(() => {
  FakeEventSource.opened = []
  ;(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => {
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

const stateOf = (key: readonly unknown[]) => client.getQueryCache().find({ queryKey: key })?.state

function seed() {
  client.setQueryData(FILES_KEY, { files: [], usage: {} })
  client.setQueryData(OTHER_FILES_KEY, { files: [], usage: {} })
  client.setQueryData(SESSION_KEY, { id: 's1', status: 'idle' })
  client.setQueryData(MESSAGES_KEY, { pages: [{ messages: [], hasOlder: false }], pageParams: [undefined] })
}

test("a `files` event marks this session's files list for a re-read, and nothing else", async () => {
  seed()
  const source = await mount()
  expect(stateOf(FILES_KEY)?.isInvalidated).toBe(false)

  await act(async () => {
    source.dispatch('files', { kind: 'files', sessionId: 's1' })
  })

  expect(stateOf(FILES_KEY)?.isInvalidated).toBe(true)
  expect(stateOf(OTHER_FILES_KEY)?.isInvalidated).toBe(false)
  expect(stateOf(SESSION_KEY)?.isInvalidated).toBe(false)
  expect(stateOf(MESSAGES_KEY)?.isInvalidated).toBe(false)
  // The connection is the one it was.
  expect(FakeEventSource.opened).toHaveLength(1)
  expect(source.closed).toBe(false)

  await unmount()
})

test('every `files` event asks again, not just the first', async () => {
  seed()
  const source = await mount()

  await act(async () => {
    source.dispatch('files', { kind: 'files', sessionId: 's1' })
  })
  client.setQueryData(FILES_KEY, { files: [], usage: {} })
  expect(stateOf(FILES_KEY)?.isInvalidated).toBe(false)

  await act(async () => {
    source.dispatch('files', { kind: 'files', sessionId: 's1' })
  })
  expect(stateOf(FILES_KEY)?.isInvalidated).toBe(true)

  await unmount()
})

test('a `files` event refetches the list when something is showing it', async () => {
  let requests = 0
  client.setQueryDefaults(FILES_KEY, {
    queryFn: async () => {
      requests++
      return { files: [], usage: {} }
    },
  })
  const source = await mount()
  // An observer, as the composer's tray is: an invalidated query is only
  // read again when something is watching it.
  const unsubscribe = new QueryObserver(client, { queryKey: FILES_KEY }).subscribe(() => {})
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5))
  })
  const before = requests

  await act(async () => {
    source.dispatch('files', { kind: 'files', sessionId: 's1' })
    await new Promise((r) => setTimeout(r, 5))
  })

  expect(requests).toBe(before + 1)
  unsubscribe()
  await unmount()
})

test('the telegram_attached event is ignored: no throw, no cache touched, and a files event after it still works', async () => {
  seed()
  const source = await mount()

  await act(async () => {
    source.dispatch('telegram_attached', {
      kind: 'telegram_attached',
      sessionId: 's1',
      fileIds: ['f1', 'f2'],
    })
  })

  for (const key of [FILES_KEY, SESSION_KEY, MESSAGES_KEY]) {
    expect(stateOf(key)?.isInvalidated).toBe(false)
  }
  expect(source.closed).toBe(false)

  await act(async () => {
    source.dispatch('files', { kind: 'files', sessionId: 's1' })
  })
  expect(stateOf(FILES_KEY)?.isInvalidated).toBe(true)

  await unmount()
})
