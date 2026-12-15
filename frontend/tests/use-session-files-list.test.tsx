// What `useAttachmentUploads` (features/sessions/hooks/use-session-files.ts)
// keeps next to the server's files list, now that a file belongs to the session
// from the moment it is attached and nothing waits for a message: this tab's own
// entries — an upload in flight, a failure, a Jira task being saved — and for a
// finished one only as long as it takes the list to be read again.
//
//   L1  a finished entry holds the file until the list has been read again, and
//       then goes — whatever that read says, since the list is the server's
//       word — except when the read failed, which says nothing;
//   L2  in-flight and failed entries are this tab's business: a list read never
//       removes them;
//   L3  entries are per session, kept across a remount, and keep working with
//       nobody watching (the reader navigated away mid-upload);
//   L4  a Jira task: saving, saved, already attached, the same file twice,
//       failed, taken back while it saves (and deleted again if the server
//       saved it anyway), asked for twice;
//   L5  every failure is also a toast, and a cancelled one is not.
//
// The generated clients are mocked through ./mock-module: the files list is a
// small fake server a test edits, an upload or a task save resolves when the
// test says. A fresh Jotai store and query client per test; session ids may
// repeat for that reason (the atoms are keyed by id, the values live in the
// store). Toasts are observed by spying on the toast manager, not by mounting
// the Toaster.

import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createStore, Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  jiraKeyOf,
  type SessionFile,
  useAttachmentUploads,
  useSessionFiles,
} from '../src/features/sessions/hooks/use-session-files'
import { toast } from '../src/shared/components'
import { httpError, origin } from './jira-fixtures'
import { mockModule } from './mock-module'

// --- the fake server ---------------------------------------------------------

const S = 's1'

interface UploadCall {
  resolve: (data: SessionFile) => void
  reject: (err: unknown) => void
}
let uploadCalls: UploadCall[] = []
interface AttachCall {
  key: string
  resolve: (data: { file: SessionFile; alreadyInSession: boolean }) => void
  reject: (err: unknown) => void
}
let attachCalls: AttachCall[] = []
let deletes: { id: string; fileId: string }[] = []

/** What the files list answers. */
let serverFiles: SessionFile[] = []
/** When set, the files request waits on it before answering. */
let filesGate: Promise<void> | null = null
let filesFail = false
let filesRequests = 0

await mockModule('@/shared/api/generated/clients/postApiSessionsIdFiles', () => ({
  postApiSessionsIdFiles: (opts: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      uploadCalls.push({ resolve: (data) => resolve({ data }), reject })
      opts.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }),
}))
await mockModule('@/shared/api/generated/clients/attachSessionJiraIssue', () => ({
  attachSessionJiraIssue: (opts: { body: { key: string } }) =>
    new Promise((resolve, reject) => {
      attachCalls.push({ key: opts.body.key, resolve: (data) => resolve({ data }), reject })
    }),
}))
await mockModule('@/shared/api/generated/clients/deleteApiSessionsIdFilesFileid', () => ({
  deleteApiSessionsIdFilesFileid: async (opts: { path: { id: string; fileId: string } }) => {
    deletes.push({ ...opts.path })
    serverFiles = serverFiles.filter((f) => f.id !== opts.path.fileId)
    return { data: undefined }
  },
}))
await mockModule('@/shared/api/generated/clients/getApiSessionsIdFiles', () => ({
  getApiSessionsIdFiles: async () => {
    filesRequests++
    if (filesGate) await filesGate
    if (filesFail) throw new Error('files list failed')
    // A copy, as a response is: later edits to the fake server must not leak
    // into data a query already holds.
    const files = serverFiles.map((f) => ({ ...f }))
    return {
      data: {
        files,
        usage: { fileCount: files.length, sizeBytes: 0, maxFiles: 20, maxSessionBytes: 1e9 },
      },
    }
  },
}))

// --- fixtures ----------------------------------------------------------------

const sessionFile = (id: string, o: Partial<SessionFile> = {}): SessionFile => ({
  id,
  sessionId: S,
  originalFilename: `${id}.txt`,
  mimeType: 'text/plain',
  sizeBytes: 123,
  checksum: 'abc',
  status: 'ready',
  lineCount: 1,
  pageCount: null,
  origin: null,
  createdAt: '2026-09-04T10:00:00.000Z',
  ...o,
})
const task = (key: string, id: string, o: Partial<SessionFile> = {}) =>
  sessionFile(id, {
    originalFilename: `${key}.md`,
    mimeType: 'text/markdown',
    origin: origin(key),
    ...o,
  })
const file = (name = 'a.txt') => new File(['hello'], name, { type: 'text/plain' })

// --- mounting ----------------------------------------------------------------

let client: QueryClient
let store: ReturnType<typeof createStore>
let container: HTMLDivElement | undefined
let root: Root | undefined
let toasts: ReturnType<typeof spyOn<typeof toast, 'add'>>
// biome-ignore lint/style/useConst: reassigned by <Probe> on every render
let state: ReturnType<typeof useAttachmentUploads>
// biome-ignore lint/style/useConst: reassigned by <Probe> on every render
let list: ReturnType<typeof useSessionFiles>

/** The page's own pair: this tab's uploads, and the files list they sit beside
 * — mounted, so the list is an active query, as it is on the session page. */
function Probe({ sessionId }: { sessionId: string }) {
  state = useAttachmentUploads(sessionId)
  list = useSessionFiles(sessionId)
  return null
}

async function mount(sessionId = S) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <JotaiProvider store={store}>
        <QueryClientProvider client={client}>
          <Probe sessionId={sessionId} />
        </QueryClientProvider>
      </JotaiProvider>,
    )
  })
  await flush()
}

async function unmount() {
  await act(async () => {
    root?.unmount()
  })
  root = undefined
  container?.remove()
  container = undefined
}

async function flush(ticks = 3) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
  }
}

/** An upload finishing: the server stored the file, then answered with it. */
async function finishUpload(call: UploadCall | undefined, dto: SessionFile) {
  serverFiles.push(dto)
  await act(async () => {
    call?.resolve(dto)
  })
  await flush()
}

/** This tab's entries, as `name:status`. */
const shown = () => state.uploads.map((u) => `${u.name}:${u.status}`)
const toastTitles = () => toasts.mock.calls.map(([options]) => (options as { title?: string }).title)

beforeEach(() => {
  uploadCalls = []
  attachCalls = []
  deletes = []
  serverFiles = []
  filesGate = null
  filesFail = false
  filesRequests = 0
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  store = createStore()
  toasts = spyOn(toast, 'add')
})

afterEach(async () => {
  await unmount()
  client.clear()
  toasts.mockRestore()
})

// --- L1. a finished entry follows the list -----------------------------------

test('a finished upload holds its file until the list has been read again, then goes', async () => {
  await mount()
  await act(async () => {
    state.attach([file('notes.txt')])
  })
  let release: () => void = () => {}
  filesGate = new Promise<void>((r) => {
    release = r
  })
  await finishUpload(uploadCalls[0], sessionFile('srv-1', { originalFilename: 'notes.txt' }))

  // The read the finish asked for is still on its way: the row does not blink out.
  expect(shown()).toEqual(['notes.txt:done'])
  expect(state.uploads[0]?.serverFile?.id).toBe('srv-1')

  await act(async () => {
    release()
  })
  await flush()
  expect(shown()).toEqual([])
  // And the file is the list's now.
  expect(list.data?.files.map((f) => f.id)).toEqual(['srv-1'])
})

test('finishing asks for the files list again', async () => {
  await mount()
  await act(async () => {
    state.attach([file()])
  })
  const before = filesRequests
  await finishUpload(uploadCalls[0], sessionFile('srv-1'))
  expect(filesRequests).toBeGreaterThan(before)
})

test('the list is the server’s word: a file that is not in it any more is not kept on the entry’s say-so', async () => {
  await mount()
  await act(async () => {
    state.attach([file('notes.txt')])
  })
  // Deleted elsewhere between the upload finishing and the list being read.
  await act(async () => {
    uploadCalls[0]?.resolve(sessionFile('srv-1'))
  })
  await flush()

  expect(shown()).toEqual([])
  expect(list.data?.files).toEqual([])
})

test('a list that failed to read says nothing, so the finished entry stays', async () => {
  await mount()
  await act(async () => {
    state.attach([file('notes.txt')])
  })
  filesFail = true
  serverFiles.push(sessionFile('srv-1'))
  await act(async () => {
    uploadCalls[0]?.resolve(serverFiles[0] as SessionFile)
  })
  await flush(5)

  expect(shown()).toEqual(['notes.txt:done'])
})

test('with nobody watching the list, finishing still reads it and the entry still goes', async () => {
  await mount()
  await act(async () => {
    state.attach([file('notes.txt')])
  })
  // The reader left the page mid-upload.
  await unmount()
  serverFiles.push(sessionFile('srv-1'))
  await act(async () => {
    uploadCalls[0]?.resolve(serverFiles[0] as SessionFile)
  })
  await flush()

  await mount()
  expect(shown()).toEqual([])
  expect(list.data?.files.map((f) => f.id)).toEqual(['srv-1'])
})

// --- L2. in flight and failed ------------------------------------------------

test('an upload in flight and a failed one stay whatever the list says', async () => {
  serverFiles = [sessionFile('other')]
  await mount()
  await act(async () => {
    state.attach([file('slow.txt'), file('bad.txt')])
  })
  await act(async () => {
    uploadCalls[1]?.reject(new Error('413'))
  })
  await flush()
  await act(async () => {
    await client.invalidateQueries()
  })
  await flush()

  expect(shown()).toEqual(['slow.txt:uploading', 'bad.txt:error'])
})

test('dismissing a failed entry removes just that entry', async () => {
  await mount()
  await act(async () => {
    state.attach([file('a.txt'), file('bad.txt')])
  })
  await act(async () => {
    uploadCalls[1]?.reject(new Error('413'))
  })
  await flush()
  const bad = state.uploads.find((u) => u.status === 'error')

  await act(async () => {
    if (bad) state.dismiss(bad.id)
  })

  expect(shown()).toEqual(['a.txt:uploading'])
})

// --- L3. per session, across remounts ----------------------------------------

test('entries are per session: one session’s never show under another, and come back with it', async () => {
  await mount(S)
  await act(async () => {
    state.attach([file('mine.txt')])
  })
  expect(shown()).toEqual(['mine.txt:uploading'])
  await unmount()

  await mount('s2')
  expect(state.uploads).toEqual([])
  await unmount()

  await mount(S)
  expect(shown()).toEqual(['mine.txt:uploading'])
})

// --- L4. Jira tasks ----------------------------------------------------------

test('a task being saved is an entry at once, in the state an upload has, named by its key', async () => {
  await mount()
  await act(async () => {
    state.attachJira(['AB-1', 'AB-2'])
  })

  expect(shown()).toEqual(['AB-1:uploading', 'AB-2:uploading'])
  expect(state.uploads.map((u) => jiraKeyOf(u))).toEqual(['AB-1', 'AB-2'])
  // Both requests are out before either has answered.
  expect(attachCalls.map((c) => c.key)).toEqual(['AB-1', 'AB-2'])
})

test('a saved task becomes a done entry holding its file, then is the list’s', async () => {
  await mount()
  await act(async () => {
    state.attachJira(['AB-1'])
  })
  let release: () => void = () => {}
  filesGate = new Promise<void>((r) => {
    release = r
  })
  const saved = task('AB-1', 'f-1')
  serverFiles.push(saved)
  await act(async () => {
    attachCalls[0]?.resolve({ file: saved, alreadyInSession: false })
  })
  await flush()

  expect(shown()).toEqual(['AB-1.md:done'])
  expect(state.uploads[0]?.serverFile?.id).toBe('f-1')
  expect(state.uploads[0] ? jiraKeyOf(state.uploads[0]) : null).toBe('AB-1')

  await act(async () => {
    release()
  })
  await flush()
  expect(shown()).toEqual([])
})

test('"already attached": nothing is added, no entry stays, and a toast says why', async () => {
  await mount()
  await act(async () => {
    state.attachJira(['AB-1'])
  })
  await act(async () => {
    attachCalls[0]?.resolve({ file: task('AB-1', 'f-old'), alreadyInSession: true })
  })
  await flush()

  expect(shown()).toEqual([])
  expect(toastTitles()).toEqual(['jira.chip.alreadyInSession'])
  expect(deletes).toEqual([])
})

test('the same file answered for two entries is one entry: the later one is dropped', async () => {
  await mount()
  await act(async () => {
    state.attachJira(['AB-1'])
  })
  // Hold the list read, so the first entry is still there, done, when the
  // second answer lands.
  filesGate = new Promise<void>(() => {})
  const saved = task('AB-1', 'f-1')
  await act(async () => {
    attachCalls[0]?.resolve({ file: saved, alreadyInSession: false })
  })
  await flush()
  expect(shown()).toEqual(['AB-1.md:done'])

  await act(async () => {
    state.attachJira(['AB-1'])
  })
  expect(attachCalls).toHaveLength(2)
  await act(async () => {
    attachCalls[1]?.resolve({ file: saved, alreadyInSession: false })
  })
  await flush()

  expect(shown()).toEqual(['AB-1.md:done'])
})

test('a key already being saved is not asked for a second time', async () => {
  await mount()
  await act(async () => {
    state.attachJira(['AB-1'])
    state.attachJira(['AB-1'])
  })
  expect(attachCalls.map((c) => c.key)).toEqual(['AB-1'])
  expect(shown()).toEqual(['AB-1:uploading'])
})

test('a failed save is an error entry with the server’s error, which can be asked for again', async () => {
  await mount()
  await act(async () => {
    state.attachJira(['AB-1'])
  })
  const error = httpError(502, { error: 'Jira rejected the API token' })
  await act(async () => {
    attachCalls[0]?.reject(error)
  })
  await flush()

  expect(shown()).toEqual(['AB-1:error'])
  expect(state.uploads[0]?.error).toBe(error)

  // Picking it again is the retry: the failed entry does not block it.
  await act(async () => {
    state.attachJira(['AB-1'])
  })
  expect(attachCalls.map((c) => c.key)).toEqual(['AB-1', 'AB-1'])
})

test('taking a task back while it saves drops the entry at once, and deletes the file the request then saved', async () => {
  await mount()
  await act(async () => {
    state.attachJira(['AB-1'])
  })
  await act(async () => {
    state.cancel(state.uploads[0]?.id ?? '')
  })
  expect(shown()).toEqual([])

  const saved = task('AB-1', 'f-late')
  serverFiles.push(saved)
  await act(async () => {
    attachCalls[0]?.resolve({ file: saved, alreadyInSession: false })
  })
  await flush()

  expect(deletes).toEqual([{ id: S, fileId: 'f-late' }])
  expect(shown()).toEqual([])
  expect(toastTitles()).toEqual([])
})

test('taking it back and picking it again before the first answer lands does not delete what the second is handed', async () => {
  await mount()
  await act(async () => {
    state.attachJira(['AB-1'])
  })
  await act(async () => {
    state.cancel(state.uploads[0]?.id ?? '')
  })
  await act(async () => {
    state.attachJira(['AB-1'])
  })
  expect(attachCalls).toHaveLength(2)

  const saved = task('AB-1', 'f-same')
  serverFiles.push(saved)
  await act(async () => {
    attachCalls[0]?.resolve({ file: saved, alreadyInSession: false })
  })
  await flush()
  expect(deletes).toEqual([])

  await act(async () => {
    attachCalls[1]?.resolve({ file: saved, alreadyInSession: false })
  })
  await flush()
  expect(deletes).toEqual([])
})

test('a task taken back that then fails shows nothing, entry or toast', async () => {
  await mount()
  await act(async () => {
    state.attachJira(['AB-1'])
  })
  await act(async () => {
    state.cancel(state.uploads[0]?.id ?? '')
  })
  await act(async () => {
    attachCalls[0]?.reject(httpError(503, { error: 'down' }))
  })
  await flush()

  expect(shown()).toEqual([])
  expect(toastTitles()).toEqual([])
})

test('cancelling does nothing to an entry that is not still being saved or uploaded', async () => {
  await mount()
  await act(async () => {
    state.attach([file('bad.txt')])
  })
  await act(async () => {
    uploadCalls[0]?.reject(new Error('nope'))
  })
  await flush()
  await act(async () => {
    state.cancel(state.uploads[0]?.id ?? '')
  })
  expect(shown()).toEqual(['bad.txt:error'])
})

// --- L5. failures are told, cancellations are not ------------------------------

test('an upload the server refused is a toast with its reason as well as an error entry', async () => {
  await mount()
  await act(async () => {
    state.attach([file('x.exe')])
  })
  await act(async () => {
    uploadCalls[0]?.reject(httpError(415, { error: 'File type not allowed' }))
  })
  await flush()

  expect(toastTitles()).toEqual(['sessions.usedPanel.failedToast'])
  expect(toasts.mock.calls[0]?.[0]).toMatchObject({
    description: 'File type not allowed',
    type: 'error',
  })
})

test('a failed upload with no reason of its own says it could not upload', async () => {
  await mount()
  await act(async () => {
    state.attach([file('x.txt')])
  })
  await act(async () => {
    uploadCalls[0]?.reject({})
  })
  await flush()

  expect(toasts.mock.calls[0]?.[0]).toMatchObject({
    description: 'sessions.attachments.uploadFailed',
  })
})

test('a file that would obviously bust the session’s quota is refused before the network, and told', async () => {
  await mount()
  const budget = { fileCount: 1, sizeBytes: 990, maxFiles: 10, maxSessionBytes: 1000 }
  await act(async () => {
    state.attach([new File(['x'.repeat(20)], 'big.txt')], budget)
  })

  expect(uploadCalls).toHaveLength(0)
  expect(shown()).toEqual(['big.txt:error'])
  expect(state.uploads[0]?.precheckFailed).toBe(true)
  expect(toastTitles()).toEqual(['sessions.usedPanel.failedToast'])
  expect(toasts.mock.calls[0]?.[0]).toMatchObject({
    description: 'sessions.attachments.tooLargeForSession',
  })
})

test('an upload the reader cancelled is dropped, not shown as a failure, and no toast', async () => {
  await mount()
  await act(async () => {
    state.attach([file()])
  })
  await act(async () => {
    state.cancel(state.uploads[0]?.id ?? '')
  })
  await flush()

  expect(shown()).toEqual([])
  expect(toastTitles()).toEqual([])
})

test('a failed task save is a toast too, with the server’s reason', async () => {
  await mount()
  await act(async () => {
    state.attachJira(['AB-1'])
  })
  await act(async () => {
    attachCalls[0]?.reject(httpError(502, { error: 'Jira rejected the API token' }))
  })
  await flush()

  expect(toastTitles()).toEqual(['sessions.usedPanel.failedToast'])
  expect(toasts.mock.calls[0]?.[0]).toMatchObject({ description: 'Jira rejected the API token' })
})

test('a failed task save with no reason of its own says it could not attach the task', async () => {
  await mount()
  await act(async () => {
    state.attachJira(['AB-1'])
  })
  await act(async () => {
    attachCalls[0]?.reject({})
  })
  await flush()

  expect(toasts.mock.calls[0]?.[0]).toMatchObject({ description: 'jira.chip.saveFailed' })
})
