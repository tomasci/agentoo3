// Attaching Jira tasks through the real `SessionPage` — the composer's `+`
// menu, the picker, `useAttachmentUploads`' `attachJira`, the tray and the send,
// end to end, with only the generated clients replaced
// (through ./mock-module), the way tests/session-page-drafts.test.tsx does for
// uploads:
//
//   J1  `+` is the one-click file button unless the project has Jira — also
//       while that is still unknown or failed to load;
//   J2  Attach asks the server for every ticked key, in parallel, and each task
//       is a saving tile at once, which holds send back like an upload does;
//   J3  a saved task is a done tile holding the file; `alreadyInSession` adds
//       nothing and says so; a failure is an error tile; the same pending copy
//       twice is one tile;
//   J4  taking a task back out while it saves removes the tile at once and
//       deletes the file the request then saved;
//   J5  a message may be only attachments: send works with empty text once
//       something finished is in the tray, and never without;
//   J6  a task the server says is waiting — attached from the phone, or before
//       a reload — is a Jira tile, and the picker marks it "Waiting".
//
// The files list is a small fake server: a saved task is in it, waiting, until
// a message is sent (which takes it) or it is deleted — the tray keeps a
// finished tile only while the server says so.
//
// A private `cimode` i18n instance, so every label is its key.

import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import i18next from 'i18next'
import { createStore, Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import type { SessionFile } from '../src/features/sessions/hooks/use-session-files'
import type { GetApiSessionsIdStatus200 as SessionDto } from '../src/shared/api/generated/types/GetApiSessionsId'
import { composerModeAtom } from '../src/shared/store/ui'
import { Toaster, toast } from '../src/shared/ui/toast'
import { httpError, issue, T, taskFile } from './jira-fixtures'
import { mockModule } from './mock-module'

const testI18n = i18next.createInstance()
await testI18n.init({ lng: 'cimode', fallbackLng: 'cimode' })

const sessionDto = (id: string, projectId = 'p1'): SessionDto => ({
  id,
  projectId,
  ideaId: null,
  title: `Session ${id}`,
  status: 'idle',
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

// --- mocked clients ----------------------------------------------------------

interface ProjectJiraState {
  connectionId: string | null
}
/** `'loading'` never answers; `'error'` rejects; otherwise the project's Jira. */
let projectJira: ProjectJiraState | 'loading' | 'error' = { connectionId: 'c1' }
let filesBySession: Record<string, SessionFile[]> = {}
let sends: { sessionId: string; body: unknown }[] = []
let deletes: { id: string; fileId: string }[] = []
interface AttachCall {
  sessionId: string
  key: string
  resolve: (result: { file: SessionFile; alreadyInSession: boolean }) => void
  reject: (e: unknown) => void
}
let attachCalls: AttachCall[] = []

await mockModule('@/shared/api/generated/clients/getApiSessionsId', () => ({
  getApiSessionsId: async (opts: { path: { id: string } }) => ({ data: sessionDto(opts.path.id) }),
}))
await mockModule('@/shared/api/generated/clients/getApiSessionsIdMessages', () => ({
  getApiSessionsIdMessages: async () => ({ data: { messages: [], hasOlder: false } }),
}))
await mockModule('@/shared/api/generated/clients/getApiSessionsIdFiles', () => ({
  getApiSessionsIdFiles: async (opts: { path: { id: string } }) => {
    // A copy, as a response is.
    const files = (filesBySession[opts.path.id] ?? []).map((f) => ({ ...f }))
    return {
      data: {
        files,
        usage: { fileCount: files.length, sizeBytes: 0, maxFiles: 20, maxSessionBytes: 1e9 },
      },
    }
  },
}))
await mockModule('@/shared/api/generated/clients/postApiSessionsIdMessages', () => ({
  postApiSessionsIdMessages: async (opts: { path: { id: string }; body?: unknown }) => {
    sends.push({ sessionId: opts.path.id, body: opts.body })
    // The message takes every file waiting for it.
    for (const f of filesBySession[opts.path.id] ?? []) f.waiting = false
    return { data: { id: 'x', seq: 999 } }
  },
}))
await mockModule('@/shared/api/generated/clients/postApiSessionsIdFiles', () => ({
  postApiSessionsIdFiles: () => new Promise(() => {}),
}))
await mockModule('@/shared/api/generated/clients/deleteApiSessionsIdFilesFileid', () => ({
  deleteApiSessionsIdFilesFileid: async (opts: { path: { id: string; fileId: string } }) => {
    deletes.push({ ...opts.path })
    const list = filesBySession[opts.path.id]
    if (list) filesBySession[opts.path.id] = list.filter((f) => f.id !== opts.path.fileId)
    return { data: undefined }
  },
}))
await mockModule('@/shared/api/generated/clients/getProjectJira', () => ({
  getProjectJira: async () => {
    if (projectJira === 'loading') return new Promise(() => {})
    if (projectJira === 'error') throw httpError(500, { error: 'boom' })
    return {
      data: {
        connectionId: projectJira.connectionId,
        connection: projectJira.connectionId
          ? { id: projectJira.connectionId, name: 'Acme', baseUrl: 'https://acme.atlassian.net', accountName: 'Ada', lastError: null }
          : null,
        projectKeys: ['AB'],
        defaultJql: null,
      },
    }
  },
}))
await mockModule('@/shared/api/generated/clients/listProjectJiraIssues', () => ({
  listProjectJiraIssues: async () => ({
    data: { issues: [issue('AB-1'), issue('AB-2'), issue('AB-3')], nextCursor: null },
  }),
}))
await mockModule('@/shared/api/generated/clients/getProjectJiraIssue', () => ({
  getProjectJiraIssue: async (opts: { path: { key: string } }) => ({
    data: { ...issue(opts.path.key), issueUpdatedAt: null, markdown: `Live ${opts.path.key}` },
  }),
}))
await mockModule('@/shared/api/generated/clients/attachSessionJiraIssue', () => ({
  attachSessionJiraIssue: (opts: { path: { id: string }; body: { key: string } }) =>
    new Promise((resolve, reject) => {
      attachCalls.push({
        sessionId: opts.path.id,
        key: opts.body.key,
        resolve: (data) => {
          // The server stored the copy (once: the same pending copy is
          // handed back for a second request) before answering.
          const list = (filesBySession[opts.path.id] ??= [])
          if (!data.alreadyInSession && !list.some((f) => f.id === data.file.id)) {
            list.push({ ...data.file })
          }
          resolve({ data })
        },
        reject,
      })
    }),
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

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } } })

async function settle(ticks = 10) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5))
    })
  }
}

async function show(sessionId: string) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={testI18n}>
        <JotaiProvider store={store}>
          <QueryClientProvider client={client}>
            <Toaster />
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

// The tray keeps one module-level atom per session id for the whole file, so
// every test uses a session id nothing else has.
let seq = 0
const fresh = (label: string) => `${label}-${++seq}-${Math.random().toString(36).slice(2, 8)}`

const q = <T extends Element = HTMLElement>(sel: string) => document.body.querySelector<T>(sel)
const qa = <T extends Element = HTMLElement>(sel: string) => [...document.body.querySelectorAll<T>(sel)]
const byLabel = (label: string) =>
  qa<HTMLButtonElement>('button').filter((b) => b.getAttribute('aria-label') === label)
const textarea = () => {
  const t = q<HTMLTextAreaElement>('textarea')
  if (!t) throw new Error('no textarea')
  return t
}
async function type(value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  if (!setter) throw new Error('no native value setter')
  await act(async () => {
    setter.call(textarea(), value)
    textarea().dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const click = async (el: Element | null | undefined) => {
  if (!el) throw new Error('nothing to click')
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await settle()
}

const key = (id: string) => `agentoo:draft:${id}`

/** Every Jira tile in the tray as `KEY:state`. */
const tasks = () =>
  qa('[data-jira-key]').map((el) => `${el.getAttribute('data-jira-key')}:${el.getAttribute('data-state')}`)
const toastTitles = () => qa('[data-slot="toast-title"]').map((el) => el.textContent ?? '')
const row = (k: string) => q(`[role="option"][data-key="${k}"]`)
const sendButton = () => byLabel('sessions.send')[0]

/** `+` → "Jira task…" → tick `keys` → Attach. */
async function attachFromPicker(keys: string[]) {
  await click(byLabel('sessions.attachments.attachMenu')[0])
  await click(qa('[role="menuitem"]').find((el) => el.textContent === 'sessions.attachments.menuJira'))
  for (const k of keys) await click(row(k))
  await click(qa('button').find((b) => b.textContent === 'jira.picker.attachCount'))
}

const attachResult = (k: string, fileId = `f-${k}`, alreadyInSession = false) => ({
  file: taskFile(k, fileId),
  alreadyInSession,
})

beforeEach(() => {
  projectJira = { connectionId: 'c1' }
  filesBySession = {}
  sends = []
  deletes = []
  attachCalls = []
  localStorage.clear()
  client = newClient()
  store = createStore()
  store.set(composerModeAtom, 'raw')
})

afterEach(async () => {
  await unmount()
  client.clear()
  toast.close()
  document.body.replaceChildren()
})

// --- J1. + ---------------------------------------------------------------------

test('a project with Jira: + is the menu', async () => {
  await show(fresh('j1'))

  expect(byLabel('sessions.attachments.attachMenu')).toHaveLength(1)
  expect(byLabel('sessions.attachments.attach')).toHaveLength(0)
})

test('a project without Jira: + is the one-click file button', async () => {
  projectJira = { connectionId: null }
  await show(fresh('j1'))

  expect(byLabel('sessions.attachments.attach')).toHaveLength(1)
  expect(byLabel('sessions.attachments.attachMenu')).toHaveLength(0)
})

test('while the project\'s Jira is still loading, + is the one-click file button', async () => {
  projectJira = 'loading'
  await show(fresh('j1'))

  expect(byLabel('sessions.attachments.attach')).toHaveLength(1)
})

test('if the project\'s Jira failed to load, + is the one-click file button', async () => {
  projectJira = 'error'
  await show(fresh('j1'))

  expect(byLabel('sessions.attachments.attach')).toHaveLength(1)
  expect(byLabel('sessions.attachments.attachMenu')).toHaveLength(0)
})

// --- J2. attaching ---------------------------------------------------------------

test('Attach asks for every ticked key at once, closes the dialog, and each task is a saving tile that holds send back', async () => {
  const S = fresh('j2')
  await show(S)
  await type('see these')
  expect(sendButton()?.disabled).toBe(false)

  await attachFromPicker(['AB-1', 'AB-3'])

  // Both requests are out before either has answered: parallel, not one by one.
  expect(attachCalls.map((c) => [c.sessionId, c.key])).toEqual([
    [S, 'AB-1'],
    [S, 'AB-3'],
  ])
  expect(q('[data-slot="dialog-content"]')).toBeNull()
  expect(tasks()).toEqual(['AB-1:uploading', 'AB-3:uploading'])
  expect(qa('[data-jira-key] [data-slot="spinner"]')).toHaveLength(2)
  // The same rule an upload in flight has: send waits for it.
  expect(sendButton()?.disabled).toBe(true)
  expect(container?.textContent).toContain('sessions.attachments.blockingSend')
})

// --- J3. outcomes ----------------------------------------------------------------

test('a saved task becomes a done tile holding its file; send is open again', async () => {
  const S = fresh('j3')
  await show(S)
  await type('see these')
  await attachFromPicker(['AB-1', 'AB-3'])

  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1'))
    attachCalls[1]?.resolve(attachResult('AB-3'))
  })
  await settle()

  expect(tasks()).toEqual(['AB-1:done', 'AB-3:done'])
  expect(sendButton()?.disabled).toBe(false)
  // The task, not a file tile: the summary is on it, no byte size.
  expect(q('[data-jira-key="AB-1"]')?.textContent).toContain('Summary of AB-1')
})

test('"already in this session": nothing is added, no tile stays, and a toast says why', async () => {
  const S = fresh('j3')
  await show(S)
  await attachFromPicker(['AB-1'])
  expect(tasks()).toEqual(['AB-1:uploading'])

  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1', 'f-old', true))
  })
  await settle()

  expect(tasks()).toEqual([])
  expect(toastTitles()).toEqual(['jira.chip.alreadyInSession'])
  expect(filesBySession[S] ?? []).toEqual([])
})

test('a failed save is an error tile with the server\'s message, which can be dismissed, and does not block send', async () => {
  await show(fresh('j3'))
  await type('hello')
  await attachFromPicker(['AB-1'])

  await act(async () => {
    attachCalls[0]?.reject(httpError(502, { error: 'Jira rejected the API token' }))
  })
  await settle()

  expect(tasks()).toEqual(['AB-1:error'])
  expect(q('[data-jira-key="AB-1"]')?.textContent).toContain('Jira rejected the API token')
  expect(sendButton()?.disabled).toBe(false)

  await click(byLabel('jira.chip.remove')[0])
  expect(tasks()).toEqual([])
})

test('a failed task can be picked again: the picker does not mark it as waiting', async () => {
  await show(fresh('j3'))
  await attachFromPicker(['AB-1'])
  await act(async () => {
    attachCalls[0]?.reject(httpError(503, { error: 'Jira is not answering' }))
  })
  await settle()

  await click(byLabel('sessions.attachments.attachMenu')[0])
  await click(qa('[role="menuitem"]').find((el) => el.textContent === 'sessions.attachments.menuJira'))

  expect(row('AB-1')?.textContent).not.toContain('jira.picker.waiting')
})

test('a task waiting in the tray is marked in the picker, and is not asked for twice', async () => {
  await show(fresh('j3'))
  await attachFromPicker(['AB-1'])

  await click(byLabel('sessions.attachments.attachMenu')[0])
  await click(qa('[role="menuitem"]').find((el) => el.textContent === 'sessions.attachments.menuJira'))

  expect(row('AB-1')?.textContent).toContain('jira.picker.waiting')
  expect(row('AB-1')?.getAttribute('aria-selected')).toBe('true')
  expect(attachCalls).toHaveLength(1)
})

test('the same pending copy coming back twice (the server dedupes it) is one tile', async () => {
  const S = fresh('j3')
  await show(S)
  await attachFromPicker(['AB-1'])
  // A second route in for the same key while the first is still out: only
  // possible by the server answering both with the one file.
  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1', 'f-same'))
  })
  await settle()
  expect(tasks()).toEqual(['AB-1:done'])
  expect(filesBySession[S]?.map((f) => f.id)).toEqual(['f-same'])
})

test('removing a saved task deletes its file and drops the tile, like removing any file', async () => {
  const S = fresh('j3')
  await show(S)
  await attachFromPicker(['AB-1'])
  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1', 'f-1'))
  })
  await settle()

  await click(byLabel('jira.chip.remove')[0])

  expect(deletes).toEqual([{ id: S, fileId: 'f-1' }])
  expect(tasks()).toEqual([])
})

// --- J4. taking a task back while it saves ------------------------------------------

test('stopping a task mid-save drops the tile at once and unblocks send', async () => {
  await show(fresh('j4'))
  await type('hello')
  await attachFromPicker(['AB-1'])
  expect(sendButton()?.disabled).toBe(true)

  await click(byLabel('jira.chip.cancel')[0])

  expect(tasks()).toEqual([])
  expect(sendButton()?.disabled).toBe(false)
})

test('the file a stopped task still got saved is deleted again, so it cannot ride along with the next message', async () => {
  const S = fresh('j4')
  await show(S)
  await attachFromPicker(['AB-1'])
  await click(byLabel('jira.chip.cancel')[0])

  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1', 'f-late'))
  })
  await settle()

  expect(deletes).toEqual([{ id: S, fileId: 'f-late' }])
  expect(tasks()).toEqual([])
})

test('stopping a task and picking it again before the first answer lands does not delete the file the second is handed', async () => {
  const S = fresh('j4')
  await show(S)
  await attachFromPicker(['AB-1'])
  await click(byLabel('jira.chip.cancel')[0])
  await attachFromPicker(['AB-1'])
  expect(attachCalls).toHaveLength(2)

  // The server answers both with the one pending copy. The first answer is for
  // the stopped request — and the file it names is the second one's too.
  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1', 'f-same'))
  })
  await settle()
  expect(deletes).toEqual([])

  await act(async () => {
    attachCalls[1]?.resolve(attachResult('AB-1', 'f-same'))
  })
  await settle()
  expect(tasks()).toEqual(['AB-1:done'])
  expect(filesBySession[S]?.map((f) => f.id)).toEqual(['f-same'])
  expect(deletes).toEqual([])
})

test('a stopped task that then fails shows nothing', async () => {
  await show(fresh('j4'))
  await attachFromPicker(['AB-1'])
  await click(byLabel('jira.chip.cancel')[0])

  await act(async () => {
    attachCalls[0]?.reject(httpError(503, { error: 'down' }))
  })
  await settle()

  expect(tasks()).toEqual([])
  expect(deletes).toEqual([])
})

// --- J5. a message that is only attachments -------------------------------------------

test('with nothing typed and nothing attached there is no send button, and Enter sends nothing', async () => {
  await show(fresh('j5'))

  expect(sendButton()).toBeUndefined()
  await act(async () => {
    textarea().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await settle()
  expect(sends).toEqual([])
})

test('whitespace alone is still nothing', async () => {
  await show(fresh('j5'))
  await type('   \n  ')

  expect(sendButton()).toBeUndefined()
})

test('a saved task alone is a message: send is enabled with empty text, sends empty text, and clears the tray', async () => {
  const S = fresh('j5')
  await show(S)
  await attachFromPicker(['AB-1'])
  // Still saving: nothing to send yet, and the button (there is nothing done
  // to make it appear) is not there.
  expect(sendButton()).toBeUndefined()

  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1', 'f-1'))
  })
  await settle()
  expect(sendButton()?.disabled).toBe(false)

  await click(sendButton())

  expect(sends).toEqual([{ sessionId: S, body: { text: '', mode: 'auto' } }])
  expect(tasks()).toEqual([])
  expect(localStorage.getItem(key(S))).toBeNull()
})

test('Enter in an empty box sends the waiting task too', async () => {
  const S = fresh('j5')
  await show(S)
  await attachFromPicker(['AB-1'])
  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1', 'f-1'))
  })
  await settle()

  await act(async () => {
    textarea().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await settle()

  expect(sends).toEqual([{ sessionId: S, body: { text: '', mode: 'auto' } }])
})

test('text and a task together send the text, and the task goes with it', async () => {
  const S = fresh('j5')
  await show(S)
  await type('  please look  ')
  await attachFromPicker(['AB-1'])
  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1', 'f-1'))
  })
  await settle()

  await click(sendButton())

  expect(sends).toEqual([{ sessionId: S, body: { text: 'please look', mode: 'auto' } }])
  expect(tasks()).toEqual([])
})

// --- J6. waiting on the server ------------------------------------------------------------

test('a task the server says is waiting comes back after a reload as a Jira tile, not a file tile', async () => {
  const S = fresh('j6')
  filesBySession[S] = [taskFile('AB-7', 'f-7', S)]

  await show(S)

  expect(tasks()).toEqual(['AB-7:done'])
  expect(q('[data-jira-key="AB-7"]')?.textContent).toContain('Summary of AB-7')
  // Found and openable again — and enough, on its own, to send.
  expect(byLabel('jira.chip.preview')).toHaveLength(1)
  expect(sendButton()?.disabled).toBe(false)
})

test('a task attached from the phone is marked "Waiting" in the composer\'s picker, and is not asked for again', async () => {
  const S = fresh('j6')
  filesBySession[S] = [taskFile('AB-2', 'f-2', S)]
  await show(S)

  await click(byLabel('sessions.attachments.attachMenu')[0])
  await click(qa('[role="menuitem"]').find((el) => el.textContent === 'sessions.attachments.menuJira'))

  expect(row('AB-2')?.textContent).toContain('jira.picker.waiting')
  expect(row('AB-1')?.textContent).not.toContain('jira.picker.waiting')
  expect(attachCalls).toHaveLength(0)
})

test('a task that was sent (the message took it) is no longer in the tray or marked in the picker', async () => {
  const S = fresh('j6')
  filesBySession[S] = [taskFile('AB-2', 'f-2', S)]
  await show(S)
  expect(tasks()).toEqual(['AB-2:done'])

  await click(sendButton())
  expect(tasks()).toEqual([])

  await click(byLabel('sessions.attachments.attachMenu')[0])
  await click(qa('[role="menuitem"]').find((el) => el.textContent === 'sessions.attachments.menuJira'))
  expect(row('AB-2')?.textContent).not.toContain('jira.picker.waiting')
})
