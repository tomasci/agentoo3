// The composer's tray as `useAttachmentUploads` builds it
// (features/sessions/hooks/use-session-files.ts + lib/tray.ts): this tab's own
// tiles merged with the server's list of the session's files, whose `waiting`
// flag is the one answer every client shares for "goes with the next message".
//
//   T1  a file the server says is waiting appears with no upload of this tab's
//       — how a task attached from the phone shows up on the desktop — and
//       only a waiting, readable one does;
//   T2  a tile this tab finished disappears when the server says the file is
//       not waiting any more (a message took it, from here or from Telegram) or
//       is gone, but is *not* dropped on the strength of a list that is still
//       being read, or that failed;
//   T3  in-flight and failed tiles are the tab's own business: the list never
//       removes them, and a Jira task still being saved is not shown twice
//       beside its own waiting copy;
//   T4  `clearSent` hides the sent files at once and until the list agrees —
//       then forgets them, so a file given back to the queue shows again;
//   T5  removing a tile (`dismiss`) hides its file the same way;
//   T6  order is stable: this tab's tiles as they were made, then the rest by
//       creation time.
//
// The generated clients are mocked through ./mock-module: the files list is a
// small fake server a test edits and asks the hook to read again (`refetch`,
// what a `files` stream event does), and an upload resolves when the test says.
// A fresh Jotai store and query client per test; session ids may repeat for
// that reason (the tray's atoms are keys, the values live in the store).

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createStore, Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  jiraKeyOf,
  type SessionFile,
  useAttachmentUploads,
} from '../src/features/sessions/hooks/use-session-files'
import { getApiSessionsIdFilesQueryKey } from '../src/shared/api/generated/hooks/useGetApiSessionsIdFiles'
import { origin } from './jira-fixtures'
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
}
let attachCalls: AttachCall[] = []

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
    new Promise((resolve) => {
      attachCalls.push({ key: opts.body.key, resolve: (data) => resolve({ data }) })
    }),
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

const T = (n: number) => `2026-09-04T10:00:0${n}.000Z`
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
  waiting: true,
  createdAt: T(0),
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
// biome-ignore lint/style/useConst: reassigned by <Probe> on every render
let tray: ReturnType<typeof useAttachmentUploads>

function Probe({ sessionId }: { sessionId: string }) {
  tray = useAttachmentUploads(sessionId)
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

/** What a `files` stream event makes the session page do. */
async function refetch() {
  await act(async () => {
    await client.invalidateQueries({ queryKey: getApiSessionsIdFilesQueryKey({ path: { id: S } }) })
  })
  await flush()
}

/** An upload finishing: the server stored the file, then answered with it. */
async function finishUpload(call: UploadCall | undefined, dto: SessionFile) {
  serverFiles.push(dto)
  await act(async () => {
    call?.resolve(dto)
  })
  await flush()
}

/** The tray, as `name:status`. */
const shown = () => tray.uploads.map((u) => `${u.name}:${u.status}`)
const ids = () => tray.uploads.map((u) => u.serverFile?.id ?? u.name)

beforeEach(() => {
  uploadCalls = []
  attachCalls = []
  serverFiles = []
  filesGate = null
  filesFail = false
  filesRequests = 0
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  store = createStore()
})

afterEach(async () => {
  await unmount()
  client.clear()
})

// --- T1. waiting files from elsewhere ----------------------------------------

test('a file the server says is waiting is in the tray with no upload of this tab', async () => {
  serverFiles = [sessionFile('f1', { originalFilename: 'photo.png', mimeType: 'image/png', sizeBytes: 4096 })]
  await mount()

  expect(tray.uploads).toHaveLength(1)
  const tile = tray.uploads[0]
  expect(tile?.status).toBe('done')
  expect(tile?.progress).toBe(100)
  expect(tile?.serverFile?.id).toBe('f1')
  expect(tile?.name).toBe('photo.png')
  expect(tile?.size).toBe(4096)
  expect(tile?.mimeType).toBe('image/png')
  // This tab never held it: no `File`, so no instant preview, only the server's.
  expect(tile?.file).toBeUndefined()
  expect(tray.pendingCount).toBe(0)
  expect(uploadCalls).toHaveLength(0)
})

test('a task attached from elsewhere shows as a Jira tile', async () => {
  serverFiles = [task('AB-7', 'f-7')]
  await mount()

  expect(tray.uploads).toHaveLength(1)
  const tile = tray.uploads[0]
  expect(tile ? jiraKeyOf(tile) : null).toBe('AB-7')
})

test('a file that is not waiting, or whose blob is not readable, is not in the tray', async () => {
  serverFiles = [
    sessionFile('ok'),
    sessionFile('taken', { waiting: false }),
    sessionFile('gone', { status: 'missing' }),
    sessionFile('bad', { status: 'unreadable' }),
  ]
  await mount()

  expect(ids()).toEqual(['ok'])
})

test('a file that becomes waiting later (attached on the phone while this is open) appears on the next read', async () => {
  await mount()
  expect(tray.uploads).toEqual([])

  serverFiles = [task('AB-1', 'f-1')]
  await refetch()

  expect(ids()).toEqual(['f-1'])
})

test('while the files list has not answered there is nothing to show but this tab’s own tiles', async () => {
  let release: () => void = () => {}
  filesGate = new Promise<void>((r) => {
    release = r
  })
  serverFiles = [sessionFile('f1')]
  await mount()
  await act(async () => {
    tray.attach([file('mine.txt')])
  })
  expect(shown()).toEqual(['mine.txt:uploading'])

  await act(async () => {
    release()
  })
  await flush()
  expect(shown()).toEqual(['mine.txt:uploading', 'f1.txt:done'])
})

// --- T2. a finished tile follows the server ----------------------------------

test('a tile this tab finished stays while the server lists its file as waiting, and keeps its File', async () => {
  await mount()
  await act(async () => {
    tray.attach([file('notes.txt')])
  })
  await finishUpload(uploadCalls[0], sessionFile('srv-1', { originalFilename: 'notes.txt' }))

  expect(shown()).toEqual(['notes.txt:done'])
  expect(tray.uploads[0]?.file).toBeInstanceOf(File)
  // One tile, not one for the upload and another built from the list.
  expect(tray.uploads).toHaveLength(1)
})

test('a finished tile disappears when the server says its file is no longer waiting', async () => {
  await mount()
  await act(async () => {
    tray.attach([file('notes.txt')])
  })
  await finishUpload(uploadCalls[0], sessionFile('srv-1', { originalFilename: 'notes.txt' }))
  expect(tray.uploads).toHaveLength(1)

  // A message sent from Telegram took it.
  const [stored] = serverFiles
  if (stored) stored.waiting = false
  await refetch()

  expect(tray.uploads).toEqual([])
})

test('a finished tile disappears when its file is gone from the server (deleted elsewhere)', async () => {
  await mount()
  await act(async () => {
    tray.attach([file('notes.txt')])
  })
  await finishUpload(uploadCalls[0], sessionFile('srv-1'))
  expect(tray.uploads).toHaveLength(1)

  serverFiles = []
  await refetch()

  expect(tray.uploads).toEqual([])
})

test('a tile whose upload just finished does not blink out while the list is still being read', async () => {
  // The list in the cache was read before the upload finished, so it does not
  // have the file yet; the read the finish asks for is still on its way.
  await mount()
  await act(async () => {
    tray.attach([file('notes.txt')])
  })
  let release: () => void = () => {}
  filesGate = new Promise<void>((r) => {
    release = r
  })
  serverFiles.push(sessionFile('srv-1', { originalFilename: 'notes.txt' }))
  await act(async () => {
    uploadCalls[0]?.resolve(serverFiles[0] as SessionFile)
  })
  await flush()
  expect(shown()).toEqual(['notes.txt:done'])

  await act(async () => {
    release()
  })
  await flush()
  expect(shown()).toEqual(['notes.txt:done'])
})

test('a list that failed to read is no evidence that a finished tile is gone', async () => {
  await mount()
  await act(async () => {
    tray.attach([file('notes.txt')])
  })
  filesFail = true
  serverFiles.push(sessionFile('srv-1'))
  await act(async () => {
    uploadCalls[0]?.resolve(serverFiles[0] as SessionFile)
  })
  await flush(5)

  expect(shown()).toEqual(['notes.txt:done'])
})

// --- T3. the tab's own in-flight and failed tiles ----------------------------

test('an upload in flight and a failed one stay whatever the list says', async () => {
  serverFiles = [sessionFile('other')]
  await mount()
  await act(async () => {
    tray.attach([file('slow.txt'), file('bad.txt')])
  })
  await act(async () => {
    uploadCalls[1]?.reject(new Error('413'))
  })
  await flush()
  await refetch()

  expect(shown()).toEqual(['slow.txt:uploading', 'bad.txt:error', 'other.txt:done'])
  expect(tray.pendingCount).toBe(1)
})

test('a task being saved here is not shown twice beside its own waiting copy', async () => {
  // The session's `files` event arrives, and the list is read, before the
  // attach request has been answered.
  await mount()
  await act(async () => {
    tray.attachJira(['AB-1'])
  })
  expect(shown()).toEqual(['AB-1:uploading'])

  serverFiles = [task('AB-1', 'f-1')]
  await refetch()
  expect(shown()).toEqual(['AB-1:uploading'])

  await act(async () => {
    attachCalls[0]?.resolve({ file: serverFiles[0] as SessionFile, alreadyInSession: false })
  })
  await flush()
  expect(shown()).toEqual(['AB-1.md:done'])
  expect(tray.uploads[0]?.serverFile?.id).toBe('f-1')
})

test('a task attached here and the same file in the list are one tile', async () => {
  await mount()
  await act(async () => {
    tray.attachJira(['AB-1'])
  })
  serverFiles = [task('AB-1', 'f-1')]
  await act(async () => {
    attachCalls[0]?.resolve({ file: serverFiles[0] as SessionFile, alreadyInSession: false })
  })
  await flush()

  expect(ids()).toEqual(['f-1'])
})

// --- T4. clearSent: hidden until the list agrees ------------------------------

test('clearSent hides the sent files at once, and leaves the others', async () => {
  serverFiles = [sessionFile('f1'), sessionFile('f2', { createdAt: T(1) })]
  await mount()
  expect(ids()).toEqual(['f1', 'f2'])

  // The send succeeded; the list in the cache still says both are waiting.
  await act(async () => {
    tray.clearSent(['f1'])
  })

  expect(ids()).toEqual(['f2'])
})

test('clearSent keeps them hidden while the list still says waiting, then forgets them once it does not', async () => {
  serverFiles = [sessionFile('f1')]
  await mount()
  await act(async () => {
    tray.clearSent(['f1'])
  })
  await flush()
  // The read clearSent asked for came back before the server had flipped it.
  expect(ids()).toEqual([])

  // The server catches up: the message took the file.
  const [stored] = serverFiles
  if (stored) stored.waiting = false
  await refetch()
  expect(ids()).toEqual([])

  // Forgotten: had the overlay lingered, a file given back to the queue (a
  // failed turn) would stay invisible although it will go with the next message.
  if (stored) stored.waiting = true
  await refetch()
  expect(ids()).toEqual(['f1'])
})

test('clearSent hides a finished tile of this tab, and it does not come back from the list', async () => {
  await mount()
  await act(async () => {
    tray.attach([file('notes.txt')])
  })
  await finishUpload(uploadCalls[0], sessionFile('srv-1'))
  expect(tray.uploads).toHaveLength(1)

  await act(async () => {
    tray.clearSent(['srv-1'])
  })
  expect(tray.uploads).toEqual([])
  await refetch()
  // The server has not flipped it in this fake: still hidden, not rebuilt.
  expect(tray.uploads).toEqual([])
})

test('clearSent asks for the files list again', async () => {
  serverFiles = [sessionFile('f1')]
  await mount()
  const before = filesRequests

  await act(async () => {
    tray.clearSent(['f1'])
  })
  await flush()

  expect(filesRequests).toBeGreaterThan(before)
})

test('clearSent with nothing to clear changes nothing and asks for nothing', async () => {
  serverFiles = [sessionFile('f1')]
  await mount()
  const before = filesRequests

  await act(async () => {
    tray.clearSent([])
  })
  await flush()

  expect(ids()).toEqual(['f1'])
  expect(filesRequests).toBe(before)
})

// --- T5. dismiss -------------------------------------------------------------

test('dismissing a tile built from the server hides its file until the list drops it', async () => {
  serverFiles = [sessionFile('f1'), sessionFile('f2', { createdAt: T(1) })]
  await mount()
  const tile = tray.uploads.find((u) => u.serverFile?.id === 'f1')
  expect(tile).toBeDefined()

  // The delete succeeded; the cached list still has the file.
  await act(async () => {
    if (tile) tray.dismiss(tile.id)
  })
  expect(ids()).toEqual(['f2'])

  serverFiles = serverFiles.filter((f) => f.id !== 'f1')
  await refetch()
  expect(ids()).toEqual(['f2'])
})

test('dismissing a failed tile removes just that tile', async () => {
  serverFiles = [sessionFile('f1')]
  await mount()
  await act(async () => {
    tray.attach([file('bad.txt')])
  })
  await act(async () => {
    uploadCalls[0]?.reject(new Error('413'))
  })
  await flush()
  const bad = tray.uploads.find((u) => u.status === 'error')

  await act(async () => {
    if (bad) tray.dismiss(bad.id)
  })

  expect(shown()).toEqual(['f1.txt:done'])
})

// --- T6. order ---------------------------------------------------------------

test('this tab’s tiles come first, in the order they were made, then the rest by creation time', async () => {
  serverFiles = [
    sessionFile('late', { createdAt: T(5) }),
    sessionFile('early', { createdAt: T(1) }),
    sessionFile('middle', { createdAt: T(3) }),
  ]
  await mount()
  await act(async () => {
    tray.attach([file('first.txt'), file('second.txt')])
  })
  await finishUpload(uploadCalls[1], sessionFile('srv-second', { originalFilename: 'second.txt', createdAt: T(7) }))
  await finishUpload(uploadCalls[0], sessionFile('srv-first', { originalFilename: 'first.txt', createdAt: T(8) }))

  expect(ids()).toEqual(['srv-first', 'srv-second', 'early', 'middle', 'late'])

  // And the same after another read: nothing reshuffles.
  await refetch()
  expect(ids()).toEqual(['srv-first', 'srv-second', 'early', 'middle', 'late'])
})

test('a remount shows the same tray: finished tiles from this tab’s memory, the rest from the list', async () => {
  await mount()
  await act(async () => {
    tray.attach([file('notes.txt')])
  })
  await finishUpload(uploadCalls[0], sessionFile('srv-1', { originalFilename: 'notes.txt' }))
  serverFiles.push(sessionFile('elsewhere', { createdAt: T(2) }))
  await refetch()
  await unmount()

  await mount()

  expect(ids()).toEqual(['srv-1', 'elsewhere'])
  // The tab still holds the File it uploaded.
  expect(tray.uploads[0]?.file).toBeInstanceOf(File)
})

test('a tray is per session: this tab’s tiles for one session never show under another', async () => {
  await mount(S)
  await act(async () => {
    tray.attach([file('mine.txt')])
  })
  expect(shown()).toEqual(['mine.txt:uploading'])
  await unmount()

  await mount('s2')
  expect(tray.uploads).toEqual([])
  await unmount()

  await mount(S)
  expect(shown()).toEqual(['mine.txt:uploading'])
})
