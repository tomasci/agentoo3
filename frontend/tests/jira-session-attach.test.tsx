// Attaching Jira tasks through the real `SessionPage` — the composer's `+`
// menu, the picker, `useAttachmentUploads`' `attachJira`, the session's "Used in
// this session" panel and the send, end to end, with only the generated clients
// replaced (through ./mock-module), the way tests/session-page-drafts.test.tsx
// does for uploads:
//
//   J1  `+` is the one-click file button unless the project has Jira — also
//       while that is still unknown or failed to load;
//   J2  Attach asks the server for every ticked key, in parallel, and each task
//       is a saving row in the panel at once — which holds nothing back: a
//       message is its text and goes whenever it is written;
//   J3  a saved task is a row holding the file; `alreadyInSession` adds nothing
//       and says so; a failure is a row with the reason (and a toast), which
//       can be dismissed; the same copy twice is one row;
//   J4  taking a task back out while it saves removes the row at once and
//       deletes the file the request then saved;
//   J5  a message is only its text: with none there is no send button however
//       many tasks are attached, and sending leaves them where they are — in
//       the session;
//   J6  a task the server lists — attached from the phone, or before a reload —
//       is a row of the panel, and the picker marks it "In session", also
//       after a message has been sent.
//
// The files list is a small fake server: a saved task is in it until it is
// deleted. Nothing about a message changes it.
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

// This tab's uploads are one module-level atom per session id for the whole
// file, so every test uses a session id nothing else has.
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

/** Every task row in the panel as `KEY:state` — `uploading` while it saves,
 * `ready` once it is a file of the session, `failed` with the reason. */
const tasks = () =>
  qa('aside [data-group="tasks"] li[data-row-key]').map((li) => {
    const text = li.querySelector('[data-slot="used-row-text"]')?.textContent ?? ''
    const state = li.querySelector('[data-slot="item"]')?.getAttribute('data-state')
    return `${text.split(' ')[0]}:${state}`
  })
const taskRow = (k: string) =>
  qa('aside [data-group="tasks"] li[data-row-key]').find((li) =>
    li.querySelector('[data-slot="used-row-text"]')?.textContent?.startsWith(k),
  )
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

test('Attach asks for every ticked key at once, closes the dialog, and each task is a saving row — with send untouched', async () => {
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
  // Newest first, in the Tasks group of the panel.
  expect(tasks()).toEqual(['AB-3:uploading', 'AB-1:uploading'])
  expect(qa('aside [data-group="tasks"] [data-slot="spinner"]')).toHaveLength(2)
  // Nothing waits on them: a message is its text.
  expect(sendButton()?.disabled).toBe(false)
  expect(container?.textContent).not.toContain('blockingSend')
})

// --- J3. outcomes ----------------------------------------------------------------

test('a saved task becomes a row holding its file, and stays one after the list is read', async () => {
  const S = fresh('j3')
  await show(S)
  await attachFromPicker(['AB-1', 'AB-3'])

  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1'))
    attachCalls[1]?.resolve(attachResult('AB-3'))
  })
  await settle()

  expect(tasks().sort()).toEqual(['AB-1:ready', 'AB-3:ready'])
  // The task, not a file: its summary is on the row.
  expect(taskRow('AB-1')?.textContent).toContain('Summary of AB-1')
  // Once, not once from this tab's own answer and once from the list.
  expect(qa('aside [data-group="tasks"] li[data-row-key]')).toHaveLength(2)
  expect(filesBySession[S]?.map((f) => f.id).sort()).toEqual(['f-AB-1', 'f-AB-3'])
})

test('"already in this session": nothing is added, no row stays, and a toast says why', async () => {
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

test('a failed save is a row with the server\'s message and a toast, which can be dismissed', async () => {
  await show(fresh('j3'))
  await type('hello')
  await attachFromPicker(['AB-1'])

  await act(async () => {
    attachCalls[0]?.reject(httpError(502, { error: 'Jira rejected the API token' }))
  })
  await settle()

  expect(tasks()).toEqual(['AB-1:failed'])
  expect(taskRow('AB-1')?.textContent).toContain('Jira rejected the API token')
  expect(toastTitles()).toEqual(['sessions.usedPanel.failedToast'])
  expect(sendButton()?.disabled).toBe(false)

  await click(byLabel('sessions.usedPanel.dismiss')[0])
  expect(tasks()).toEqual([])
})

test('a failed task can be picked again: the picker does not mark it', async () => {
  await show(fresh('j3'))
  await attachFromPicker(['AB-1'])
  await act(async () => {
    attachCalls[0]?.reject(httpError(503, { error: 'Jira is not answering' }))
  })
  await settle()

  await click(byLabel('sessions.attachments.attachMenu')[0])
  await click(qa('[role="menuitem"]').find((el) => el.textContent === 'sessions.attachments.menuJira'))

  expect(row('AB-1')?.textContent).not.toContain('jira.picker.inSession')
})

test('a task being saved, or saved, is marked in the picker and is not asked for twice', async () => {
  await show(fresh('j3'))
  await attachFromPicker(['AB-1'])

  await click(byLabel('sessions.attachments.attachMenu')[0])
  await click(qa('[role="menuitem"]').find((el) => el.textContent === 'sessions.attachments.menuJira'))

  expect(row('AB-1')?.textContent).toContain('jira.picker.inSession')
  expect(row('AB-1')?.getAttribute('aria-selected')).toBe('true')
  expect(attachCalls).toHaveLength(1)
})

test('the same file answered twice (the server dedupes it) is one row', async () => {
  const S = fresh('j3')
  await show(S)
  await attachFromPicker(['AB-1'])
  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1', 'f-same'))
  })
  await settle()
  expect(tasks()).toEqual(['AB-1:ready'])
  expect(filesBySession[S]?.map((f) => f.id)).toEqual(['f-same'])
})

test('removing a saved task deletes its file from the session and drops the row, like removing any file', async () => {
  const S = fresh('j3')
  await show(S)
  await attachFromPicker(['AB-1'])
  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1', 'f-1'))
  })
  await settle()

  await click(byLabel('sessions.usedPanel.remove')[0])
  await settle()

  expect(deletes).toEqual([{ id: S, fileId: 'f-1' }])
  expect(tasks()).toEqual([])
  expect(filesBySession[S] ?? []).toEqual([])
})

test('clicking a saved task opens its stored copy', async () => {
  await show(fresh('j3'))
  await attachFromPicker(['AB-1'])
  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1', 'f-1'))
  })
  await settle()

  await click(byLabel('sessions.attachments.preview')[0])
  await settle()

  expect(q('[data-slot="sheet-content"]')?.textContent).toContain('Summary of AB-1')
})

// --- J4. taking a task back while it saves ------------------------------------------

test('stopping a task mid-save drops the row at once', async () => {
  await show(fresh('j4'))
  await type('hello')
  await attachFromPicker(['AB-1'])
  expect(tasks()).toEqual(['AB-1:uploading'])

  await click(byLabel('sessions.usedPanel.cancelTask')[0])

  expect(tasks()).toEqual([])
  expect(sendButton()?.disabled).toBe(false)
})

test('the file a stopped task still got saved is deleted again, so the agent is not left using what was cancelled', async () => {
  const S = fresh('j4')
  await show(S)
  await attachFromPicker(['AB-1'])
  await click(byLabel('sessions.usedPanel.cancelTask')[0])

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
  await click(byLabel('sessions.usedPanel.cancelTask')[0])
  await attachFromPicker(['AB-1'])
  expect(attachCalls).toHaveLength(2)

  // The server answers both with the one copy. The first answer is for the
  // stopped request — and the file it names is the second one's too.
  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1', 'f-same'))
  })
  await settle()
  expect(deletes).toEqual([])

  await act(async () => {
    attachCalls[1]?.resolve(attachResult('AB-1', 'f-same'))
  })
  await settle()
  expect(tasks()).toEqual(['AB-1:ready'])
  expect(filesBySession[S]?.map((f) => f.id)).toEqual(['f-same'])
  expect(deletes).toEqual([])
})

test('a stopped task that then fails shows nothing, in the panel or as a toast', async () => {
  await show(fresh('j4'))
  await attachFromPicker(['AB-1'])
  await click(byLabel('sessions.usedPanel.cancelTask')[0])

  await act(async () => {
    attachCalls[0]?.reject(httpError(503, { error: 'down' }))
  })
  await settle()

  expect(tasks()).toEqual([])
  expect(toastTitles()).toEqual([])
  expect(deletes).toEqual([])
})

// --- J5. a message is its text ------------------------------------------------------------

test('with nothing typed there is no send button, and Enter sends nothing', async () => {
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

test('a saved task alone is not a message: no send button, and Enter sends nothing', async () => {
  const S = fresh('j5')
  await show(S)
  await attachFromPicker(['AB-1'])
  await act(async () => {
    attachCalls[0]?.resolve(attachResult('AB-1', 'f-1'))
  })
  await settle()
  expect(tasks()).toEqual(['AB-1:ready'])
  expect(sendButton()).toBeUndefined()

  await act(async () => {
    textarea().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await settle()
  expect(sends).toEqual([])
})

test('text and a task: the message is the text alone, and the task stays in the session', async () => {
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
  expect(tasks()).toEqual(['AB-1:ready'])
  expect(deletes).toEqual([])
})

// --- J6. what the server lists ------------------------------------------------------------

test('a task the server lists comes back after a reload as a task row, not a file row', async () => {
  const S = fresh('j6')
  filesBySession[S] = [taskFile('AB-7', 'f-7', S)]

  await show(S)

  expect(tasks()).toEqual(['AB-7:ready'])
  expect(taskRow('AB-7')?.textContent).toContain('Summary of AB-7')
  // Found and openable again.
  expect(byLabel('sessions.attachments.preview')).toHaveLength(1)
  expect(qa('aside [data-group="files"]')).toHaveLength(0)
})

test('a task attached from the phone is marked "In session" in the composer\'s picker, and is not asked for again', async () => {
  const S = fresh('j6')
  filesBySession[S] = [taskFile('AB-2', 'f-2', S)]
  await show(S)

  await click(byLabel('sessions.attachments.attachMenu')[0])
  await click(qa('[role="menuitem"]').find((el) => el.textContent === 'sessions.attachments.menuJira'))

  expect(row('AB-2')?.textContent).toContain('jira.picker.inSession')
  expect(row('AB-1')?.textContent).not.toContain('jira.picker.inSession')
  expect(attachCalls).toHaveLength(0)
})

test('a message does not take a task out of the panel or the picker: it is the session’s, not the message’s', async () => {
  const S = fresh('j6')
  filesBySession[S] = [taskFile('AB-2', 'f-2', S)]
  await show(S)
  expect(tasks()).toEqual(['AB-2:ready'])

  await type('and now?')
  await click(sendButton())
  expect(sends).toHaveLength(1)
  expect(tasks()).toEqual(['AB-2:ready'])

  await click(byLabel('sessions.attachments.attachMenu')[0])
  await click(qa('[role="menuitem"]').find((el) => el.textContent === 'sessions.attachments.menuJira'))
  expect(row('AB-2')?.textContent).toContain('jira.picker.inSession')
})
