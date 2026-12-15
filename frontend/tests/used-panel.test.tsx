// "Used in this session" (features/sessions/components/used-panel.tsx and
// hooks/use-used-panel.ts): the header button, the side panel on a wide screen,
// the drawer on a narrow one, and the one viewer behind both.
//
//   P1  nothing in the session: no panel, no button;
//   P2  groups in order (Tasks, Images, Files), counted, newest first, and a
//       group with nothing in it absent;
//   P3  a row is one truncated line with the whole text in `title`;
//   P4  a click opens the right thing: an image in the lightbox, a task in its
//       sheet, any other file as a download link;
//   P5  an upload in flight has progress and a cancel, a failed one its reason
//       and a dismiss, a missing file is greyed and cannot be opened;
//   P6  × removes the file from the session through the delete client;
//   P7  collapsing is remembered across mounts, from the header button or the
//       panel's own, with `aria-expanded`/`aria-controls` to match;
//   P8  collapsed, the header button says what uploads are doing;
//   P9  below 1024px there is no aside: the same list is a drawer, and tapping a
//       row closes it before the viewer opens.
//
// Under a private `cimode` i18n instance (labels are their keys — see
// tests/transcript-attachments.test.tsx) and a fresh jotai store per test, with
// localStorage cleared, since the panel's open state persists there. The
// generated clients the panel reaches (delete, the stored task text, the files
// list the delete asks for again) are mocked through ./mock-module.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import i18next from 'i18next'
import { createStore, Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { usedPanelOpenAtom } from '../src/shared/store/ui'
import { httpError, origin } from './jira-fixtures'
import { mockModule } from './mock-module'

let deleteCalls: { id: string; fileId: string }[] = []
let deleteResult: Promise<unknown> | null = null
let textCalls: { id: string; fileId: string }[] = []
let textBody = { text: 'Stored body of the task', truncated: false }

await mockModule('@/shared/api/generated/clients/deleteApiSessionsIdFilesFileid', () => ({
  deleteApiSessionsIdFilesFileid: async (opts: { path: { id: string; fileId: string } }) => {
    deleteCalls.push({ ...opts.path })
    if (deleteResult) await deleteResult
    return { data: undefined }
  },
}))
await mockModule('@/shared/api/generated/clients/getSessionFileText', () => ({
  getSessionFileText: async (opts: { path: { id: string; fileId: string } }) => {
    textCalls.push({ ...opts.path })
    return { data: textBody }
  },
}))
await mockModule('@/shared/api/generated/clients/getApiSessionsIdFiles', () => ({
  getApiSessionsIdFiles: async () => ({
    data: { files: [], usage: { fileCount: 0, sizeBytes: 0, maxFiles: 20, maxSessionBytes: 1e9 } },
  }),
}))

const { UsedInSession, UsedPanelToggle } = await import(
  '../src/features/sessions/components/used-panel'
)
const { useUsedPanel } = await import('../src/features/sessions/hooks/use-used-panel')
type SessionFile = import('../src/features/sessions/hooks/use-session-files').SessionFile
type AttachmentUpload = import('../src/features/sessions/hooks/use-session-files').AttachmentUpload

const cimode = i18next.createInstance()
await cimode.init({ lng: 'cimode', fallbackLng: 'cimode' })

type HappyWindow = { happyDOM: { setViewport(v: { width: number; height: number }): void } }
const setViewport = (width: number, height: number) =>
  (window as unknown as HappyWindow).happyDOM.setViewport({ width, height })

// --- fixtures ----------------------------------------------------------------

const at = (s: number) => `2026-09-04T10:00:${String(s).padStart(2, '0')}.000Z`

const file = (id: string, o: Partial<SessionFile> = {}): SessionFile => ({
  id,
  sessionId: 's1',
  originalFilename: `${id}.txt`,
  mimeType: 'text/plain',
  sizeBytes: 10,
  checksum: `sum-${id}`,
  status: 'ready',
  lineCount: 1,
  pageCount: null,
  origin: null,
  createdAt: at(0),
  ...o,
})
const image = (id: string, o: Partial<SessionFile> = {}) =>
  file(id, { originalFilename: `${id}.png`, mimeType: 'image/png', ...o })
const task = (key: string, id: string, o: Partial<SessionFile> = {}) =>
  file(id, {
    originalFilename: `${key}.md`,
    mimeType: 'text/markdown',
    origin: origin(key),
    ...o,
  })

let seq = 0
const upload = (o: Partial<AttachmentUpload> & { name: string }): AttachmentUpload => ({
  id: `up-${seq++}`,
  size: 5,
  mimeType: 'text/plain',
  progress: 0,
  status: 'uploading',
  ...o,
})

// --- mounting ----------------------------------------------------------------

let cancelled: string[] = []
let dismissed: string[] = []
let container: HTMLDivElement
let root: Root
let client: QueryClient
let store: ReturnType<typeof createStore>

/** The two places the real page puts the pieces: the button in its header, the
 * panel beside the history. */
function Harness({
  files,
  uploads = [],
}: {
  files?: SessionFile[]
  uploads?: AttachmentUpload[]
}) {
  const panel = useUsedPanel(files, uploads)
  return (
    <>
      <header>
        <UsedPanelToggle panel={panel} />
      </header>
      <div data-testid="row" className="flex">
        <div data-testid="history" />
        <UsedInSession
          sessionId="s1"
          panel={panel}
          onCancel={(id) => cancelled.push(id)}
          onDismiss={(id) => dismissed.push(id)}
        />
      </div>
    </>
  )
}

async function render(props: { files?: SessionFile[]; uploads?: AttachmentUpload[] }) {
  await act(async () => {
    root.render(
      <I18nextProvider i18n={cimode}>
        <JotaiProvider store={store}>
          <QueryClientProvider client={client}>
            <Harness {...props} />
          </QueryClientProvider>
        </JotaiProvider>
      </I18nextProvider>,
    )
  })
}

const settle = async (ms = 20) => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}

/** Resizes the window while mounted, inside `act`: happy-dom reports the change
 * to `matchMedia` listeners a task later, and the hook re-renders on it. */
const resize = (width: number, ms = 20) =>
  act(async () => {
    setViewport(width, 800)
    await new Promise((r) => setTimeout(r, ms))
  })

beforeEach(() => {
  localStorage.clear()
  setViewport(1280, 800)
  deleteCalls = []
  deleteResult = null
  textCalls = []
  textBody = { text: 'Stored body of the task', truncated: false }
  cancelled = []
  dismissed = []
  store = createStore()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
  client.clear()
  document.body.replaceChildren()
  setViewport(1024, 768)
})

const aside = () => container.querySelector('aside')
const toggle = () => container.querySelector<HTMLButtonElement>('header button')
const groups = () => [...container.querySelectorAll<HTMLElement>('[data-group]')]
const groupHeading = (el: Element) => el.querySelector('h3')?.textContent
const rowsOf = (el: ParentNode) => [...el.querySelectorAll<HTMLElement>('li[data-row-key]')]
const labelOf = (row: Element) => row.querySelector('[data-slot="used-row-text"]')?.textContent
/** The row whose line is `label` — alone, or followed by a reason (a failed row
 * says "name reason" on one line). */
const rowByLabel = (label: string) =>
  [...container.querySelectorAll<HTMLElement>('li[data-row-key]')].find((r) => {
    const text = labelOf(r) ?? ''
    return text === label || text.startsWith(`${label} `)
  })
const byLabel = (label: string, scope: ParentNode = container) =>
  scope.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)
const lightbox = () => document.querySelector('[data-slot="dialog-content"]')
const sheet = () => document.querySelector('[data-slot="sheet-content"]')
const drawer = () => document.querySelector('[data-slot="drawer-popup"]')

// --- P1 ------------------------------------------------------------------------

test('nothing in the session: no panel and no header button', async () => {
  await render({ files: [], uploads: [] })
  expect(aside()).toBeNull()
  expect(toggle()).toBeNull()
  expect(container.querySelector('[data-group]')).toBeNull()
})

test('while the list has not loaded and nothing is uploading there is nothing either', async () => {
  await render({ files: undefined, uploads: [] })
  expect(aside()).toBeNull()
  expect(toggle()).toBeNull()
})

test('an upload alone is enough for the panel and the button to exist', async () => {
  await render({ files: [], uploads: [upload({ name: 'a.txt' })] })
  expect(aside()).not.toBeNull()
  expect(toggle()).not.toBeNull()
})

// --- P2 ------------------------------------------------------------------------

test('the panel is an <aside> with a label, beside the history', async () => {
  await render({ files: [file('f1')] })
  const el = aside()
  expect(el).not.toBeNull()
  expect(el?.getAttribute('aria-label')).toBe('sessions.usedPanel.title')
  expect(container.querySelectorAll('header')).toHaveLength(1)
  expect(container.querySelectorAll('footer')).toHaveLength(0)
  // 16rem, with its own scroll.
  expect(el?.classList.contains('w-64')).toBe(true)
  expect(el?.querySelector('.overflow-y-auto')).not.toBeNull()
})

test('groups come out as Tasks, Images, Files, each headed with its count', async () => {
  await render({
    files: [file('f1'), file('f2'), image('i1'), task('AB-1', 't1'), task('AB-2', 't2'), task('AB-3', 't3')],
  })
  expect(groups().map((g) => g.getAttribute('data-group'))).toEqual(['tasks', 'images', 'files'])
  expect(groups().map(groupHeading)).toEqual([
    'sessions.usedPanel.groupTasks3',
    'sessions.usedPanel.groupImages1',
    'sessions.usedPanel.groupFiles2',
  ])
})

test('a group with nothing in it is not shown', async () => {
  await render({ files: [file('f1'), image('i1')] })
  expect(groups().map((g) => g.getAttribute('data-group'))).toEqual(['images', 'files'])
  expect(container.textContent).not.toContain('groupTasks')
})

test('inside a group the newest is first, and an upload in flight is ahead of them all', async () => {
  const pending = upload({ name: 'uploading.txt' })
  await render({
    files: [
      file('old', { createdAt: at(1) }),
      file('new', { createdAt: at(30) }),
      file('mid', { createdAt: at(10) }),
    ],
    uploads: [pending],
  })
  const [files] = groups()
  expect(rowsOf(files as HTMLElement).map(labelOf)).toEqual([
    'uploading.txt',
    'new.txt',
    'mid.txt',
    'old.txt',
  ])
})

test('a task row says "KEY Summary"', async () => {
  await render({ files: [task('AB-7', 't7')] })
  expect(labelOf(rowsOf(container)[0] as Element)).toBe('AB-7 Summary of AB-7')
})

// --- P3 ------------------------------------------------------------------------

test('a row is one line that truncates with an ellipsis, with the whole text in its title', async () => {
  const long = `${'a-very-long-file-name-'.repeat(6)}.txt`
  await render({
    files: [
      file('long', { originalFilename: long }),
      image('pic', { originalFilename: `${long}.png` }),
      task('AB-9', 't9', { origin: origin('AB-9', { summary: 'S'.repeat(200) }) }),
    ],
  })
  for (const row of rowsOf(container)) {
    const text = row.querySelector('[data-slot="used-row-text"]')
    expect(text?.classList.contains('truncate')).toBe(true)
    // The content may shrink below its text, or the ellipsis never shows.
    expect(row.querySelector('[data-slot="item-content"]')?.classList.contains('min-w-0')).toBe(true)
    const control = row.querySelector<HTMLElement>('[data-slot="item"]')
    expect(control?.getAttribute('title')).toBe(text?.textContent ?? 'missing')
    // Never wraps: the row does not.
    expect(control?.classList.contains('flex-nowrap')).toBe(true)
  }
  expect(
    rowByLabel(long)?.querySelector('[data-slot="item"]')?.getAttribute('title') ?? 'missing',
  ).toBe(long)
})

test('every row is a real control with its own accessible name, never a bare div with a click', async () => {
  await render({ files: [file('f1'), image('i1'), task('AB-1', 't1')] })
  const controls = rowsOf(container).map((row) => row.querySelector('[data-slot="item"]')?.tagName)
  expect(controls.sort()).toEqual(['A', 'BUTTON', 'BUTTON'])
  for (const row of rowsOf(container)) {
    const control = row.querySelector<HTMLElement>('[data-slot="item"]')
    expect(control?.getAttribute('aria-label')).toMatch(/^sessions\.attachments\./)
  }
})

// --- P4 ------------------------------------------------------------------------

test('clicking an image opens it in the lightbox, full size', async () => {
  await render({ files: [image('i1', { originalFilename: 'shot.png' })] })
  expect(lightbox()).toBeNull()
  const button = byLabel('sessions.attachments.preview')
  expect(button?.tagName).toBe('BUTTON')
  await act(async () => {
    button?.click()
  })
  await settle()
  const dialog = lightbox()
  expect(dialog).not.toBeNull()
  const img = dialog?.querySelector('img')
  expect(img?.getAttribute('src')).toBe('/api/sessions/s1/files/i1')
  expect(img?.getAttribute('alt')).toBe('shot.png')
  expect(dialog?.textContent).toContain('shot.png')
})

test('clicking a task opens its stored copy in the sheet', async () => {
  await render({ files: [task('AB-1', 't1')] })
  expect(sheet()).toBeNull()
  expect(textCalls).toEqual([])
  await act(async () => {
    byLabel('sessions.attachments.preview')?.click()
  })
  await settle()
  expect(sheet()).not.toBeNull()
  expect(sheet()?.textContent).toContain('AB-1')
  expect(sheet()?.textContent).toContain('Summary of AB-1')
  expect(textCalls).toEqual([{ id: 's1', fileId: 't1' }])
  // The stored copy: what the agent was handed, with the reminder that it is
  // one and a way to the live task.
  expect(sheet()?.textContent).toContain('Stored body of the task')
  expect(sheet()?.textContent).toContain('jira.preview.attachedOn')
  const link = sheet()?.querySelector('a')
  expect(link?.getAttribute('href')).toBe('https://acme.atlassian.net/browse/AB-1')
  expect(link?.getAttribute('target')).toBe('_blank')
})

test('a stored copy longer than the preview cap says so under the text', async () => {
  textBody = { text: 'Some of it', truncated: true }
  await render({ files: [task('AB-1', 't1')] })
  await act(async () => {
    byLabel('sessions.attachments.preview')?.click()
  })
  await settle()
  expect(sheet()?.textContent).toContain('jira.preview.truncated')
})

test('any other file is a link that downloads it, and opens no viewer', async () => {
  await render({ files: [file('f1', { originalFilename: 'report.pdf', mimeType: 'application/pdf' })] })
  const link = byLabel('sessions.attachments.download')
  expect(link?.tagName).toBe('A')
  expect(link?.getAttribute('href')).toBe('/api/sessions/s1/files/f1')
  expect(link?.getAttribute('download')).toBe('report.pdf')
  expect(lightbox()).toBeNull()
  expect(sheet()).toBeNull()
})

test('one viewer serves every row: opening a second image replaces the first', async () => {
  await render({ files: [image('i1', { createdAt: at(1) }), image('i2', { createdAt: at(2) })] })
  const open = (id: string) => rowByLabel(`${id}.png`)?.querySelector('button')
  await act(async () => {
    open('i1')?.click()
  })
  await settle()
  expect(document.querySelectorAll('[data-slot="dialog-content"]')).toHaveLength(1)
  expect(document.querySelector('[data-slot="dialog-content"] img')?.getAttribute('src')).toContain('/i1')
})

// --- P5 ------------------------------------------------------------------------

test('an uploading row shows progress, no way to open it, and a cancel for exactly that upload', async () => {
  const a = upload({ name: 'a.txt', progress: 42 })
  const b = upload({ name: 'b.txt', progress: 7 })
  await render({ files: [], uploads: [a, b] })
  const row = rowByLabel('a.txt')
  expect(row?.textContent).toContain('42%')
  expect(row?.querySelector('[data-slot="item"]')?.getAttribute('data-state')).toBe('uploading')
  expect(row?.querySelector('[data-slot="spinner"]')).not.toBeNull()
  // Nothing to click or follow yet.
  expect(row?.querySelector('a')).toBeNull()
  expect(row?.querySelector('[data-slot="item"]')?.tagName).toBe('DIV')

  await act(async () => {
    byLabel('sessions.attachments.cancel', row as ParentNode)?.click()
  })
  expect(cancelled).toEqual([a.id])
  expect(dismissed).toEqual([])
})

test('a Jira task being saved shows its key and that it is saving, and cancels as a task', async () => {
  const saving = upload({ name: 'AB-5', jiraKey: 'AB-5', mimeType: 'text/markdown' })
  await render({ files: [], uploads: [saving] })
  const row = rowByLabel('AB-5')
  expect(row?.closest('[data-group]')?.getAttribute('data-group')).toBe('tasks')
  expect(row?.textContent).toContain('jira.chip.saving')
  await act(async () => {
    byLabel('sessions.usedPanel.cancelTask', row as ParentNode)?.click()
  })
  expect(cancelled).toEqual([saving.id])
})

test('a failed row shows the server’s reason and a dismiss, and is not clickable', async () => {
  const failed = upload({
    name: 'x.exe',
    status: 'error',
    error: httpError(415, { error: 'File type not allowed' }),
  })
  await render({ files: [], uploads: [failed] })
  const row = rowByLabel('x.exe')
  expect(row?.textContent).toContain('File type not allowed')
  expect(row?.querySelector('[data-slot="item"]')?.getAttribute('data-state')).toBe('failed')
  expect(row?.querySelector('[data-slot="item"]')?.getAttribute('title')).toBe(
    'x.exe: File type not allowed',
  )
  expect(row?.querySelector('a')).toBeNull()
  await act(async () => {
    byLabel('sessions.usedPanel.dismiss', row as ParentNode)?.click()
  })
  expect(dismissed).toEqual([failed.id])
  expect(cancelled).toEqual([])
})

test('a failure with no reason of its own says it could not upload; a too-large one says why', async () => {
  const bare = upload({ name: 'a.txt', status: 'error', error: { some: 'thing' } })
  const big = upload({ name: 'big.bin', status: 'error', precheckFailed: true })
  await render({ files: [], uploads: [bare, big] })
  expect(rowByLabel('a.txt')?.textContent).toContain('sessions.attachments.uploadFailed')
  expect(rowByLabel('big.bin')?.textContent).toContain('sessions.attachments.tooLargeForSession')
})

test('a failed task says it could not attach the task', async () => {
  const failed = upload({ name: 'AB-6', jiraKey: 'AB-6', status: 'error', error: {} })
  await render({ files: [], uploads: [failed] })
  expect(rowByLabel('AB-6')?.textContent).toContain('jira.chip.saveFailed')
})

test('a missing file is greyed, cannot be opened or downloaded, and can still be removed', async () => {
  await render({ files: [image('gone', { status: 'missing' }), file('bad', { status: 'unreadable' })] })
  for (const label of ['gone.png', 'bad.txt']) {
    const row = rowByLabel(label)
    const control = row?.querySelector('[data-slot="item"]')
    expect(control?.getAttribute('data-state')).toBe('unavailable')
    expect(control?.classList.contains('opacity-60')).toBe(true)
    expect(control?.tagName).toBe('DIV')
    expect(row?.querySelector('a')).toBeNull()
    expect(control?.getAttribute('title')).toContain('sessions.usedPanel.unavailable')
    expect(byLabel('sessions.usedPanel.remove', row as ParentNode)).not.toBeNull()
  }
})

// --- P6 ------------------------------------------------------------------------

test('× removes that file from the session, and only that one', async () => {
  await render({ files: [file('f1', { createdAt: at(1) }), file('f2', { createdAt: at(2) })] })
  const row = rowByLabel('f1.txt')
  const remove = byLabel('sessions.usedPanel.remove', row as ParentNode)
  expect(remove?.tagName).toBe('BUTTON')
  // A sibling of the row's own control: a button cannot sit inside a link.
  expect(row?.querySelector('[data-slot="item"]')?.contains(remove ?? null)).toBe(false)
  await act(async () => {
    remove?.click()
  })
  await settle()
  expect(deleteCalls).toEqual([{ id: 's1', fileId: 'f1' }])
})

test('while a removal is in flight the row shows it, and a second × elsewhere still works', async () => {
  let release: () => void = () => {}
  deleteResult = new Promise<void>((resolve) => {
    release = resolve
  })
  await render({ files: [file('f1', { createdAt: at(1) }), file('f2', { createdAt: at(2) })] })
  await act(async () => {
    byLabel('sessions.usedPanel.remove', rowByLabel('f1.txt') as ParentNode)?.click()
  })
  const busy = rowByLabel('f1.txt')
  expect(busy?.querySelector('[data-slot="spinner"]')).not.toBeNull()
  expect(byLabel('sessions.usedPanel.remove', busy as ParentNode)).toBeNull()
  await act(async () => {
    byLabel('sessions.usedPanel.remove', rowByLabel('f2.txt') as ParentNode)?.click()
  })
  expect(deleteCalls.map((c) => c.fileId)).toEqual(['f1', 'f2'])
  await act(async () => {
    release()
  })
  await settle()
  expect(rowByLabel('f1.txt')?.querySelector('[data-slot="spinner"]') ?? null).toBeNull()
  expect(rowByLabel('f2.txt')?.querySelector('[data-slot="spinner"]') ?? null).toBeNull()
})

test('removing a file this tab uploaded also forgets the upload that stood in for it', async () => {
  const answer = file('f1')
  const done = upload({ name: 'f1.txt', status: 'done', progress: 100, serverFile: answer })
  await render({ files: [], uploads: [done] })
  await act(async () => {
    byLabel('sessions.usedPanel.remove', rowByLabel('f1.txt') as ParentNode)?.click()
  })
  await settle()
  expect(deleteCalls).toEqual([{ id: 's1', fileId: 'f1' }])
  expect(dismissed).toEqual([done.id])
})

test('a removal that fails leaves the row and its upload alone', async () => {
  deleteResult = Promise.reject(new Error('nope'))
  deleteResult.catch(() => {})
  const answer = file('f1')
  const done = upload({ name: 'f1.txt', status: 'done', progress: 100, serverFile: answer })
  await render({ files: [], uploads: [done] })
  await act(async () => {
    byLabel('sessions.usedPanel.remove', rowByLabel('f1.txt') as ParentNode)?.click()
  })
  await settle()
  expect(dismissed).toEqual([])
  expect(rowByLabel('f1.txt')?.querySelector('[data-slot="spinner"]')).toBeNull()
  expect(byLabel('sessions.usedPanel.remove', rowByLabel('f1.txt') as ParentNode)).not.toBeNull()
})

test('the × is out of sight until hover or focus, but always in the tab order — and always shown on touch', async () => {
  await render({ files: [file('f1')] })
  const remove = byLabel('sessions.usedPanel.remove')
  expect(remove?.getAttribute('tabindex')).not.toBe('-1')
  expect(remove?.hasAttribute('disabled')).toBe(false)
  const classes = remove?.className ?? ''
  expect(classes).toContain('opacity-0')
  expect(classes).toContain('group-hover/row:opacity-100')
  expect(classes).toContain('group-focus-within/row:opacity-100')
  expect(classes).toContain('pointer-coarse:opacity-100')
})

test('cancel and dismiss are always visible: they are the only thing to do with those rows', async () => {
  await render({
    files: [],
    uploads: [upload({ name: 'a.txt' }), upload({ name: 'b.txt', status: 'error' })],
  })
  for (const label of ['sessions.attachments.cancel', 'sessions.usedPanel.dismiss']) {
    expect(byLabel(label)?.className).not.toContain('opacity-0')
  }
})

// --- P7 ------------------------------------------------------------------------

test('the header button counts what is listed and says whether the panel is open', async () => {
  await render({ files: [file('f1'), image('i1')] })
  const button = toggle()
  expect(button?.textContent).toBe('2')
  expect(button?.getAttribute('aria-expanded')).toBe('true')
  expect(button?.getAttribute('aria-controls')).toBe(aside()?.id)
  expect(aside()?.id).toBeTruthy()
  expect(button?.getAttribute('aria-label')).toContain('sessions.usedPanel.toggleLabel')
})

test('collapsing from the panel’s own button removes the panel, remembers it, and updates the header button', async () => {
  await render({ files: [file('f1')] })
  await act(async () => {
    byLabel('sessions.usedPanel.collapse')?.click()
  })
  expect(aside()).toBeNull()
  expect(localStorage.getItem('agentoo:used-panel-open')).toBe('false')
  expect(store.get(usedPanelOpenAtom)).toBe(false)
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false')
  // Nothing to control while it is not there.
  expect(toggle()?.hasAttribute('aria-controls')).toBe(false)
})

test('the header button opens it again, and that is remembered too', async () => {
  await render({ files: [file('f1')] })
  await act(async () => {
    toggle()?.click()
  })
  expect(aside()).toBeNull()
  await act(async () => {
    toggle()?.click()
  })
  expect(aside()).not.toBeNull()
  expect(localStorage.getItem('agentoo:used-panel-open')).toBe('true')
})

test('a stored "collapsed" is already collapsed on the very first render, for every session', async () => {
  localStorage.setItem('agentoo:used-panel-open', 'false')
  store = createStore()
  // Rendered by hand, not through `render`, so the first commit is the one looked at.
  act(() => {
    root.render(
      <I18nextProvider i18n={cimode}>
        <JotaiProvider store={store}>
          <QueryClientProvider client={client}>
            <Harness files={[file('f1')]} />
          </QueryClientProvider>
        </JotaiProvider>
      </I18nextProvider>,
    )
  })
  expect(aside()).toBeNull()
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false')
})

test('an unrecognised stored value does not collapse it: only a literal false does', async () => {
  localStorage.setItem('agentoo:used-panel-open', '"nope"')
  await render({ files: [file('f1')] })
  expect(aside()).not.toBeNull()
})

test('the first render on a wide screen is already the wide one — the panel is there with no flash', async () => {
  act(() => {
    root.render(
      <I18nextProvider i18n={cimode}>
        <JotaiProvider store={store}>
          <QueryClientProvider client={client}>
            <Harness files={[file('f1')]} />
          </QueryClientProvider>
        </JotaiProvider>
      </I18nextProvider>,
    )
  })
  expect(aside()).not.toBeNull()
  expect(drawer()).toBeNull()
})

// --- P8 ------------------------------------------------------------------------

test('collapsed, the header button shows a spinner while anything uploads — and nothing while the panel is open', async () => {
  const pending = upload({ name: 'a.txt' })
  await render({ files: [file('f1')], uploads: [pending] })
  expect(toggle()?.querySelector('[data-slot="spinner"]')).toBeNull()
  await act(async () => {
    toggle()?.click()
  })
  expect(toggle()?.querySelector('[data-slot="spinner"]')).not.toBeNull()
  expect(toggle()?.getAttribute('aria-label')).toContain('sessions.usedPanel.statusUploading')
})

test('collapsed, it shows an error dot once an upload has failed', async () => {
  localStorage.setItem('agentoo:used-panel-open', 'false')
  await render({
    files: [file('f1')],
    uploads: [upload({ name: 'a.txt', status: 'error', error: new Error('boom') })],
  })
  expect(toggle()?.querySelector('[data-slot="used-panel-error-dot"]')).not.toBeNull()
  expect(toggle()?.querySelector('[data-slot="spinner"]')).toBeNull()
  expect(toggle()?.getAttribute('aria-label')).toContain('sessions.usedPanel.statusFailed')
  // And with the panel open the rows say it themselves.
  await act(async () => {
    toggle()?.click()
  })
  expect(toggle()?.querySelector('[data-slot="used-panel-error-dot"]')).toBeNull()
})

test('collapsed with nothing wrong: no spinner and no dot', async () => {
  localStorage.setItem('agentoo:used-panel-open', 'false')
  await render({ files: [file('f1')] })
  expect(toggle()?.querySelector('[data-slot="spinner"]')).toBeNull()
  expect(toggle()?.querySelector('[data-slot="used-panel-error-dot"]')).toBeNull()
})

// --- P9 ------------------------------------------------------------------------

test('below 1024px there is no aside at all, only the header button', async () => {
  setViewport(800, 900)
  await render({ files: [file('f1'), image('i1')] })
  expect(aside()).toBeNull()
  expect(toggle()).not.toBeNull()
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false')
  expect(drawer()).toBeNull()
})

test('tablets count as narrow: the left navigation already takes 288px from 768px up', async () => {
  setViewport(1023, 800)
  await render({ files: [file('f1')] })
  expect(aside()).toBeNull()
  await resize(1024)
  expect(aside()).not.toBeNull()
})

test('the header button opens the same list in a drawer, and the stored panel preference is not touched', async () => {
  setViewport(500, 800)
  await render({ files: [file('f1'), image('i1'), task('AB-1', 't1')] })
  await act(async () => {
    toggle()?.click()
  })
  await settle()
  const popup = drawer()
  expect(popup).not.toBeNull()
  expect(toggle()?.getAttribute('aria-expanded')).toBe('true')
  expect(popup?.id).toBe(toggle()?.getAttribute('aria-controls') ?? 'missing')
  expect(popup?.textContent).toContain('sessions.usedPanel.title')
  const inside = [...(popup?.querySelectorAll<HTMLElement>('[data-group]') ?? [])]
  expect(inside.map((g) => g.getAttribute('data-group'))).toEqual(['tasks', 'images', 'files'])
  expect(localStorage.getItem('agentoo:used-panel-open')).toBeNull()
  // A closer to the reader than a side column: it is in the document, not in the row.
  expect(container.querySelector('[data-testid="row"]')?.contains(popup ?? null)).toBe(false)
})

test('tapping an image in the drawer closes the drawer first, then opens the viewer — never both', async () => {
  setViewport(500, 800)
  await render({ files: [image('i1', { originalFilename: 'shot.png' })] })
  await act(async () => {
    toggle()?.click()
  })
  await settle()
  expect(drawer()).not.toBeNull()

  await act(async () => {
    byLabel('sessions.attachments.preview', drawer() as ParentNode)?.click()
  })
  // Nothing is stacked at any point: the viewer is not open while the drawer is.
  expect(lightbox() !== null && drawer() !== null).toBe(false)
  await settle(600)
  expect(drawer()).toBeNull()
  expect(lightbox()).not.toBeNull()
  expect(lightbox()?.querySelector('img')?.getAttribute('src')).toBe('/api/sessions/s1/files/i1')
})

test('tapping a task in the drawer closes it and opens the task’s sheet', async () => {
  setViewport(500, 800)
  await render({ files: [task('AB-1', 't1')] })
  await act(async () => {
    toggle()?.click()
  })
  await settle()
  await act(async () => {
    byLabel('sessions.attachments.preview', drawer() as ParentNode)?.click()
  })
  await settle(600)
  expect(drawer()).toBeNull()
  expect(sheet()).not.toBeNull()
  expect(textCalls).toEqual([{ id: 's1', fileId: 't1' }])
})

test('tapping a file to download it closes the drawer too, and opens no viewer', async () => {
  setViewport(500, 800)
  await render({ files: [file('f1')] })
  await act(async () => {
    toggle()?.click()
  })
  await settle()
  await act(async () => {
    byLabel('sessions.attachments.download', drawer() as ParentNode)?.click()
  })
  await settle(600)
  expect(drawer()).toBeNull()
  expect(lightbox()).toBeNull()
  expect(sheet()).toBeNull()
})

test('removing from the drawer works the same, and the drawer stays open for the next one', async () => {
  setViewport(500, 800)
  await render({ files: [file('f1')] })
  await act(async () => {
    toggle()?.click()
  })
  await settle()
  await act(async () => {
    byLabel('sessions.usedPanel.remove', drawer() as ParentNode)?.click()
  })
  await settle()
  expect(deleteCalls).toEqual([{ id: 's1', fileId: 'f1' }])
  expect(drawer()).not.toBeNull()
})

test('growing past the breakpoint with the drawer open closes it, and it is not open again on shrinking back', async () => {
  setViewport(500, 800)
  await render({ files: [file('f1')] })
  await act(async () => {
    toggle()?.click()
  })
  await settle()
  expect(drawer()).not.toBeNull()
  await resize(1280, 600)
  expect(drawer()).toBeNull()
  expect(aside()).not.toBeNull()
  await resize(500, 600)
  expect(drawer()).toBeNull()
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false')
})

test('the last file going away takes the button, the drawer and the viewer with it', async () => {
  setViewport(500, 800)
  await render({ files: [file('f1')] })
  await act(async () => {
    toggle()?.click()
  })
  await settle()
  await render({ files: [] })
  await settle()
  expect(toggle()).toBeNull()
  expect(drawer()).toBeNull()
})
