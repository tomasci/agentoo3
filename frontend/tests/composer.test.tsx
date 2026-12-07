// The session composer on its own: layout of the footer (queue line, tray,
// input box, alerts), the compact/expanded input-group switch, the attach and
// send buttons, paste/drop, and the tray's per-upload tiles (state,
// description, object-URL preview and its cleanup, lightbox vs the X action).
//
// Rendered under a private `cimode` i18n instance so `t()` returns the bare
// key — see tests/transcript-attachments.test.tsx for why this must never be
// react-i18next's process-wide default. One test uses a second, private `en`
// instance to check the usage line's interpolated values, which cimode hides.
//
// Only the literal-newline path into expanded mode is exercised here: the
// wrap-by-width path compares real layout heights, and happy-dom reports 0
// for all of them.
//
// Every test above the "mode toggle" section (14) is pinned to `mode: 'raw'`
// — written against the plain textarea before the visual/raw toggle existed,
// and still the composer's only surface as far as they are concerned. Section
// 14 is the toggle's own coverage, including visual mode's CodeMirror surface
// — see tests/markdown-editor.test.tsx for that editor's own contract on its
// own; this file only checks what composer.tsx does with it (which surface
// renders, the shared Enter rule, the caret handover on toggle).

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { EditorView } from '@codemirror/view'
import i18next, { type i18n } from 'i18next'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { Composer, type ComposerAttachments, hasWrapped } from '../src/features/sessions/components/composer'
import type {
  AttachmentUpload,
  SessionFilesUsage,
} from '../src/features/sessions/hooks/use-session-files'
import en from '../src/shared/i18n/locales/en.json'

const cimode = i18next.createInstance()
await cimode.init({ lng: 'cimode', fallbackLng: 'cimode' })

const english = i18next.createInstance()
await english.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
})

type ComposerProps = Parameters<typeof Composer>[0]

// --- URL.createObjectURL / revokeObjectURL stubs ---------------------------

let created: { url: string; file: unknown }[] = []
let revoked: string[] = []
let urlSeq = 0
const realCreate = URL.createObjectURL
const realRevoke = URL.revokeObjectURL

beforeEach(() => {
  created = []
  revoked = []
  URL.createObjectURL = ((obj: unknown) => {
    const url = `blob:http://localhost/test-${urlSeq++}`
    created.push({ url, file: obj })
    return url
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((url: string) => {
    revoked.push(url)
  }) as typeof URL.revokeObjectURL
})

// --- fixtures ---------------------------------------------------------------

const usage: SessionFilesUsage = {
  fileCount: 2,
  maxFiles: 10,
  sizeBytes: 1024,
  maxSessionBytes: 1024 * 1024,
} as SessionFilesUsage

const mkFile = (name: string, type: string, size = 2048) =>
  new File([new Uint8Array(size)], name, { type })

let uploadSeq = 0
// `name`/`size`/`mimeType` default from `o.file` — the shape a real `attach()`
// produces — so every existing call site here (all of which pass a `file`)
// needs no change of its own; `o` can still override any of the three, the
// same as it can `id`/`progress`/`status`.
const upload = (o: Partial<AttachmentUpload> & { file: File }): AttachmentUpload => ({
  id: `u-${uploadSeq++}`,
  progress: 0,
  status: 'done',
  name: o.file.name,
  size: o.file.size,
  mimeType: o.file.type,
  ...o,
})

let calls: {
  onChange: string[]
  onSubmit: number
  onAttach: { files: File[]; usage?: SessionFilesUsage }[]
  onCancel: string[]
  onRemove: AttachmentUpload[]
}

const attachments = (o: Partial<ComposerAttachments> = {}): ComposerAttachments => ({
  uploads: [],
  usage: undefined,
  usagePending: false,
  usageError: null,
  pendingCount: 0,
  onAttach: (files, u) => calls.onAttach.push({ files, usage: u }),
  onCancel: (id) => calls.onCancel.push(id),
  onRemove: (u) => calls.onRemove.push(u),
  ...o,
})

const props = (o: Partial<ComposerProps> = {}): ComposerProps => ({
  sessionId: 's1',
  value: '',
  onChange: (v) => calls.onChange.push(v),
  onSubmit: () => {
    calls.onSubmit++
  },
  // Pinned to raw so every existing test here — written against the plain
  // textarea, before the visual/raw toggle existed — still finds one. Visual
  // mode gets its own tests, below.
  mode: 'raw',
  onModeChange: () => {},
  turnMode: 'code',
  onTurnModeChange: () => {},
  sending: false,
  canSend: true,
  queueLine: '',
  error: null,
  attachments: attachments(),
  ...o,
})

// --- mounting ---------------------------------------------------------------

let container: HTMLDivElement
let root: Root | undefined
let mounted = false

function render(p: ComposerProps, instance: i18n = cimode) {
  act(() => {
    root?.render(
      <I18nextProvider i18n={instance}>
        <Composer {...p} />
      </I18nextProvider>,
    )
  })
}

function mount(p: ComposerProps, instance: i18n = cimode) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  mounted = true
  render(p, instance)
}

function unmount() {
  if (!mounted) return
  act(() => {
    root?.unmount()
  })
  mounted = false
}

beforeEach(() => {
  calls = { onChange: [], onSubmit: 0, onAttach: [], onCancel: [], onRemove: [] }
})

afterEach(() => {
  unmount()
  root = undefined
  document.body.replaceChildren()
  URL.createObjectURL = realCreate
  URL.revokeObjectURL = realRevoke
})

const flush = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
  })
}

const q = <T extends Element = HTMLElement>(sel: string, scope: ParentNode = container) =>
  scope.querySelector<T>(sel)
const qa = <T extends Element = HTMLElement>(sel: string, scope: ParentNode = container) =>
  Array.from(scope.querySelectorAll<T>(sel))
const byLabel = (label: string, scope: ParentNode = container) =>
  q<HTMLButtonElement>(`[aria-label="${label}"]`, scope)
const footer = () => {
  const f = container.firstElementChild
  if (!f) throw new Error('composer rendered nothing')
  return f as HTMLElement
}
const inputGroup = () => {
  const g = q('[data-slot="input-group"]')
  if (!g) throw new Error('no input group')
  return g
}
const addon = (align: string) =>
  q(`[data-slot="input-group-addon"][data-align="${align}"]`, inputGroup())
const textarea = () => {
  const t = q<HTMLTextAreaElement>('textarea')
  if (!t) throw new Error('no textarea')
  return t
}
const tiles = () => qa('[data-slot="attachment"]')
const before = (a: Node, b: Node) =>
  (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

const ATTACH = 'sessions.attachments.attach'
const SEND = 'sessions.send'
const SENDING = 'sessions.sending'
// The formatted/source toggle — present in every layout regardless of
// canStop/value, unlike attach/stop/send, so it shows up in every addon
// assertion below that pins an exact list of labels.
const TOGGLE = 'sessions.composerMode.source'
// The Auto / Code / Talk switch's three items. Text-only, so they have no
// aria-label to find them by — `labelsIn` below names a button by its text when
// it has no label, which is what lets the order assertions pin where the switch
// sits. `QA` is Talk: the key and the stored value are still `qa`.
const AUTO = 'sessions.turnMode.auto'
const CODE = 'sessions.turnMode.code'
const QA = 'sessions.turnMode.qa'

// --- 1. footer layout -------------------------------------------------------

test('root is a <footer> ordering queue line, tray, input box, then the alert', () => {
  mount(
    props({
      queueLine: 'QUEUE-LINE',
      error: 'SEND-FAILED',
      attachments: attachments({ uploads: [upload({ file: mkFile('a.txt', 'text/plain') })] }),
    }),
  )

  const f = footer()
  expect(f.tagName).toBe('FOOTER')

  const queue = Array.from(f.querySelectorAll('span')).find((s) => s.textContent === 'QUEUE-LINE')
  const tray = q('[data-slot="attachment-group"]')
  const group = inputGroup()
  const alerts = qa('[data-slot="alert"], [role="alert"]', f)
  const destructive = alerts.find((a) => a.textContent?.includes('SEND-FAILED'))

  expect(queue).toBeDefined()
  expect(tray).not.toBeNull()
  expect(destructive).toBeDefined()
  if (!queue || !tray || !destructive) throw new Error('missing a region')

  expect(before(queue, tray)).toBe(true)
  expect(before(tray, group)).toBe(true)
  expect(before(group, destructive)).toBe(true)
  // The alert does not live inside the input box.
  expect(group.contains(destructive)).toBe(false)
})

test('an empty queueLine renders no queue line, and no alert without its flag', () => {
  mount(props())
  expect(qa('[data-slot="alert"]').length).toBe(0)
  // The footer holds only the hidden file input and the input group.
  const kids = Array.from(footer().children)
  expect(kids.map((k) => k.tagName)).toEqual(['INPUT', 'DIV'])
})

// --- 2. tray + usage only with uploads -------------------------------------

test('with zero uploads there is no tray and no usage/blocking/usage-error text, even with usage given', () => {
  mount(
    props({
      attachments: attachments({
        usage,
        usagePending: true,
        usageError: new Error('USAGE-BOOM'),
        pendingCount: 2,
      }),
    }),
  )
  expect(q('[data-slot="attachment-group"]')).toBeNull()
  const text = container.textContent ?? ''
  expect(text).not.toContain('sessions.attachments.usage')
  expect(text).not.toContain('USAGE-BOOM')
  expect(text).not.toContain('sessions.attachments.usageLoadFailed')
  expect(text).not.toContain('sessions.attachments.blockingSend')
  expect(q('[data-slot="spinner"]')).toBeNull()
})

test('with zero uploads the real English usage string is absent too', () => {
  mount(props({ attachments: attachments({ usage }) }), english)
  expect(container.textContent ?? '').not.toContain('files ·')
})

test('with uploads the usage line sits directly below the tray, above the input box', () => {
  mount(
    props({
      attachments: attachments({
        usage,
        uploads: [upload({ file: mkFile('a.txt', 'text/plain') })],
      }),
    }),
  )
  const tray = q('[data-slot="attachment-group"]')
  const usageSpan = Array.from(container.querySelectorAll('span')).find(
    (s) => s.textContent === 'sessions.attachments.usage',
  )
  expect(tray).not.toBeNull()
  expect(usageSpan).toBeDefined()
  if (!tray || !usageSpan) return
  expect(tray.contains(usageSpan)).toBe(false)
  expect(before(tray, usageSpan)).toBe(true)
  expect(before(usageSpan, inputGroup())).toBe(true)
})

test('the usage line interpolates count, maxFiles, used and max', () => {
  mount(
    props({
      attachments: attachments({
        usage,
        uploads: [upload({ file: mkFile('a.txt', 'text/plain') })],
      }),
    }),
    english,
  )
  expect(container.textContent).toContain('2 of 10 files · 1.0 KB of 1.0 MB')
})

test('with uploads, the usage spinner, the usage error and the blocking line show when their inputs say so', () => {
  mount(
    props({
      attachments: attachments({
        usagePending: true,
        usageError: new Error('USAGE-BOOM'),
        pendingCount: 1,
        uploads: [upload({ file: mkFile('a.txt', 'text/plain') })],
      }),
    }),
  )
  expect(q('[data-slot="spinner"]', footer())).not.toBeNull()
  expect(container.textContent).toContain('USAGE-BOOM')
  expect(container.textContent).toContain('sessions.attachments.blockingSend')
  // None of it inside the input box.
  expect(inputGroup().textContent).not.toContain('USAGE-BOOM')
})

test('a usage error with no message of its own falls back to usageLoadFailed', () => {
  mount(
    props({
      attachments: attachments({
        usageError: { some: 'thing' },
        uploads: [upload({ file: mkFile('a.txt', 'text/plain') })],
      }),
    }),
  )
  expect(container.textContent).toContain('sessions.attachments.usageLoadFailed')
})

test('pendingCount 0 with uploads shows no blocking line', () => {
  mount(
    props({
      attachments: attachments({ uploads: [upload({ file: mkFile('a.txt', 'text/plain') })] }),
    }),
  )
  expect(container.textContent).not.toContain('sessions.attachments.blockingSend')
})

// --- 3. empty value ---------------------------------------------------------

test('empty value: attach button at the start, inline-end holds only the toggle', () => {
  mount(props({ value: '' }))
  const attach = byLabel(ATTACH)
  expect(attach).not.toBeNull()
  expect(addon('inline-start')?.contains(attach)).toBe(true)
  expect(byLabel(SEND)).toBeNull()
  expect(byLabel(SENDING)).toBeNull()
  expect(labelsIn(addon('inline-end'))).toEqual([TOGGLE])
  expect(addon('block-end')).toBeNull()
})

test('whitespace-only value is treated as empty for the send button', () => {
  mount(props({ value: '   ' }))
  expect(byLabel(SEND)).toBeNull()
})

test('clicking attach clicks the hidden multi-file input, which sits outside the input group', () => {
  mount(props())
  const input = q<HTMLInputElement>('input[type="file"]')
  expect(input).not.toBeNull()
  if (!input) return
  expect(input.multiple).toBe(true)
  expect(inputGroup().contains(input)).toBe(false)

  let clicks = 0
  input.click = () => {
    clicks++
  }
  act(() => {
    byLabel(ATTACH)?.click()
  })
  expect(clicks).toBe(1)
})

// --- 4. compact, non-empty --------------------------------------------------

test('non-empty single-line value: attach inline-start, icon-only send inline-end', () => {
  mount(props({ value: 'hello' }))
  const attach = byLabel(ATTACH)
  const send = byLabel(SEND)
  expect(attach).not.toBeNull()
  expect(send).not.toBeNull()
  expect(addon('inline-start')?.contains(attach)).toBe(true)
  expect(addon('inline-end')?.contains(send)).toBe(true)
  expect(addon('block-end')).toBeNull()
  expect(send?.textContent).toBe('')
  expect(send?.querySelector('svg')).not.toBeNull()
  expect(send?.querySelector('[data-slot="spinner"]')).toBeNull()
})

test('send is disabled when canSend is false, and clicking it then does nothing', () => {
  mount(props({ value: 'hello', canSend: false }))
  const send = byLabel(SEND)
  expect(send?.disabled).toBe(true)
  act(() => {
    send?.click()
  })
  expect(calls.onSubmit).toBe(0)
})

test('send enabled: clicking it calls onSubmit once', () => {
  mount(props({ value: 'hello', canSend: true }))
  const send = byLabel(SEND)
  expect(send?.disabled).toBe(false)
  act(() => {
    send?.click()
  })
  expect(calls.onSubmit).toBe(1)
})

test('sending with an empty value still shows the send button, with a spinner and the sending label', () => {
  mount(props({ value: '', sending: true, canSend: false }))
  expect(byLabel(SEND)).toBeNull()
  const sending = byLabel(SENDING)
  expect(sending).not.toBeNull()
  expect(sending?.querySelector('[data-slot="spinner"]')).not.toBeNull()
  expect(addon('inline-end')?.contains(sending)).toBe(true)
})

test('typing calls onChange with the new value', async () => {
  mount(props())
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  if (!setter) throw new Error('no native value setter')
  await act(async () => {
    setter.call(textarea(), 'hi')
    textarea().dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(calls.onChange).toEqual(['hi'])
})

// --- 5/6/7. expanded mode ---------------------------------------------------

test('a newline moves attach, the switch, the toggle and send into one block-end addon, attach first, send last', () => {
  mount(props({ value: 'line one\nline two' }))
  const block = addon('block-end')
  expect(block).not.toBeNull()
  expect(addon('inline-start')).toBeNull()
  expect(addon('inline-end')).toBeNull()
  expect(labelsIn(block)).toEqual([ATTACH, AUTO, CODE, QA, TOGGLE, SEND])
})

test('expanded is sticky until the value is emptied; rows follow it; the textarea node never remounts', () => {
  mount(props({ value: '' }))
  const ta = textarea()
  expect(ta.getAttribute('rows')).toBe('1')
  expect(addon('block-end')).toBeNull()

  render(props({ value: 'a\nb' }))
  expect(textarea()).toBe(ta)
  expect(ta.getAttribute('rows')).toBe('3')
  expect(addon('block-end')).not.toBeNull()
  expect(addon('inline-start')).toBeNull()

  // No newline any more — still expanded.
  render(props({ value: 'ab' }))
  expect(textarea()).toBe(ta)
  expect(ta.getAttribute('rows')).toBe('3')
  expect(addon('block-end')).not.toBeNull()
  expect(addon('inline-start')).toBeNull()
  expect(addon('inline-end')).toBeNull()

  // Whitespace only is not '' — still expanded.
  render(props({ value: ' ' }))
  expect(addon('block-end')).not.toBeNull()

  // Only '' collapses.
  render(props({ value: '' }))
  expect(textarea()).toBe(ta)
  expect(ta.getAttribute('rows')).toBe('1')
  expect(addon('block-end')).toBeNull()
  expect(addon('inline-start')?.contains(byLabel(ATTACH))).toBe(true)

  // And a plain single line afterwards stays compact.
  render(props({ value: 'plain' }))
  expect(textarea()).toBe(ta)
  expect(ta.getAttribute('rows')).toBe('1')
  expect(addon('inline-end')?.contains(byLabel(SEND))).toBe(true)
})

test('focus survives the compact -> expanded switch', () => {
  mount(props({ value: 'a' }))
  const ta = textarea()
  ta.focus()
  expect(document.activeElement).toBe(ta)
  render(props({ value: 'a\n' }))
  expect(addon('block-end')).not.toBeNull()
  expect(document.activeElement).toBe(ta)
})

test('expanded with empty value but sending shows attach and the sending button in block-end', () => {
  mount(props({ value: 'a\nb' }))
  render(props({ value: 'a\nb', sending: true }))
  const block = addon('block-end')
  expect(labelsIn(block)).toEqual([ATTACH, AUTO, CODE, QA, TOGGLE, SENDING])
})

// --- 8. paste / drop --------------------------------------------------------

function eventWith(type: string, key: 'clipboardData' | 'dataTransfer', files: File[]) {
  const ev = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(ev, key, { value: { files, types: files.length ? ['Files'] : [] } })
  return ev
}

test('pasting clipboard files calls onAttach(files, usage) and prevents the default paste', () => {
  const withUsage = attachments({ usage })
  mount(props({ attachments: withUsage }))
  const files = [mkFile('shot.png', 'image/png'), mkFile('b.txt', 'text/plain')]
  const ev = eventWith('paste', 'clipboardData', files)
  act(() => {
    textarea().dispatchEvent(ev)
  })
  expect(calls.onAttach.length).toBe(1)
  expect(calls.onAttach[0]?.files).toEqual(files)
  expect(calls.onAttach[0]?.usage).toBe(usage)
  expect(ev.defaultPrevented).toBe(true)
})

test('pasting plain text (no files) does not call onAttach and leaves the paste alone', () => {
  mount(props())
  const ev = eventWith('paste', 'clipboardData', [])
  act(() => {
    textarea().dispatchEvent(ev)
  })
  expect(calls.onAttach.length).toBe(0)
  expect(ev.defaultPrevented).toBe(false)
})

test('dropping files onto the footer calls onAttach(files, usage)', () => {
  mount(props({ attachments: attachments({ usage }) }))
  const files = [mkFile('a.md', 'text/markdown')]
  act(() => {
    footer().dispatchEvent(eventWith('drop', 'dataTransfer', files))
  })
  expect(calls.onAttach.length).toBe(1)
  expect(calls.onAttach[0]?.files).toEqual(files)
  expect(calls.onAttach[0]?.usage).toBe(usage)
})

test('dropping with no files does not call onAttach', () => {
  mount(props())
  act(() => {
    footer().dispatchEvent(eventWith('drop', 'dataTransfer', []))
  })
  expect(calls.onAttach.length).toBe(0)
})

test('dragover on the footer is prevented so it is a valid drop target', () => {
  mount(props())
  const ev = eventWith('dragover', 'dataTransfer', [])
  act(() => {
    footer().dispatchEvent(ev)
  })
  expect(ev.defaultPrevented).toBe(true)
})

// --- 9/10. tile state + description ----------------------------------------

test('every tray tile is vertical and carries data-state from the upload status', () => {
  mount(
    props({
      attachments: attachments({
        uploads: [
          upload({ file: mkFile('a.txt', 'text/plain'), status: 'uploading', progress: 10 }),
          upload({ file: mkFile('b.txt', 'text/plain'), status: 'error' }),
          upload({ file: mkFile('c.txt', 'text/plain'), status: 'done' }),
        ],
      }),
    }),
  )
  const t = tiles()
  expect(t.length).toBe(3)
  expect(t.map((x) => x.getAttribute('data-orientation'))).toEqual([
    'vertical',
    'vertical',
    'vertical',
  ])
  expect(t.map((x) => x.getAttribute('data-state'))).toEqual(['uploading', 'error', 'done'])
  // Every tile sits inside the attachment group.
  const group = q('[data-slot="attachment-group"]')
  for (const x of t) expect(group?.contains(x)).toBe(true)
})

const description = (tile: Element) => q('[data-slot="attachment-description"]', tile)
const title = (tile: Element) => q('[data-slot="attachment-title"]', tile)

test('done tile: title is the filename, description is "<EXT> · <size>", no title attribute', () => {
  mount(
    props({
      attachments: attachments({
        uploads: [upload({ file: mkFile('report.pdf', 'application/pdf', 2048) })],
      }),
    }),
  )
  const [tile] = tiles()
  if (!tile) throw new Error('no tile')
  expect(title(tile)?.textContent).toBe('report.pdf')
  expect(description(tile)?.textContent).toBe('PDF · 2.0 KB')
  expect(description(tile)?.hasAttribute('title')).toBe(false)
})

test('uploading tile: description is "<EXT> · <progress>%"', () => {
  mount(
    props({
      attachments: attachments({
        uploads: [
          upload({ file: mkFile('notes.md', 'text/markdown'), status: 'uploading', progress: 42 }),
        ],
      }),
    }),
  )
  const [tile] = tiles()
  if (!tile) throw new Error('no tile')
  expect(description(tile)?.textContent).toBe('MD · 42%')
})

test('error tile with precheckFailed: tooLargeForSession, mirrored into title', () => {
  mount(
    props({
      attachments: attachments({
        uploads: [
          upload({ file: mkFile('big.bin', ''), status: 'error', precheckFailed: true }),
        ],
      }),
    }),
  )
  const [tile] = tiles()
  if (!tile) throw new Error('no tile')
  const d = description(tile)
  expect(d?.textContent).toBe('sessions.attachments.tooLargeForSession')
  expect(d?.getAttribute('title')).toBe('sessions.attachments.tooLargeForSession')
})

test('error tile from the server: the server message, mirrored into title', () => {
  mount(
    props({
      attachments: attachments({
        uploads: [
          upload({
            file: mkFile('x.exe', ''),
            status: 'error',
            error: { response: { data: { error: 'File type not allowed' } } },
          }),
        ],
      }),
    }),
  )
  const [tile] = tiles()
  if (!tile) throw new Error('no tile')
  const d = description(tile)
  expect(d?.textContent).toBe('File type not allowed')
  expect(d?.getAttribute('title')).toBe('File type not allowed')
})

test('error tile with no usable message falls back to uploadFailed, mirrored into title', () => {
  mount(
    props({
      attachments: attachments({
        uploads: [upload({ file: mkFile('x.txt', 'text/plain'), status: 'error' })],
      }),
    }),
  )
  const [tile] = tiles()
  if (!tile) throw new Error('no tile')
  const d = description(tile)
  expect(d?.textContent).toBe('sessions.attachments.uploadFailed')
  expect(d?.getAttribute('title')).toBe('sessions.attachments.uploadFailed')
})

// --- 11. object-URL previews ------------------------------------------------

for (const type of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
  test(`a ${type} upload shows an <img> from URL.createObjectURL(file)`, () => {
    const file = mkFile('pic', type)
    mount(props({ attachments: attachments({ uploads: [upload({ file })] }) }))
    expect(created.length).toBe(1)
    expect(created[0]?.file).toBe(file)
    const img = q<HTMLImageElement>('[data-slot="attachment"] img')
    expect(img?.getAttribute('src')).toBe(created[0]?.url ?? 'missing')
  })
}

for (const type of ['text/markdown', 'image/heic', '', 'image/svg+xml']) {
  test(`a "${type}" upload shows no <img> and creates no object URL`, () => {
    mount(
      props({
        attachments: attachments({ uploads: [upload({ file: mkFile('file.x', type) })] }),
      }),
    )
    expect(tiles().length).toBe(1)
    expect(q('img')).toBeNull()
    expect(created.length).toBe(0)
    expect(byLabel('sessions.attachments.preview')).toBeNull()
  })
}

test('an uploading image already shows its preview', () => {
  mount(
    props({
      attachments: attachments({
        uploads: [upload({ file: mkFile('a.png', 'image/png'), status: 'uploading', progress: 3 })],
      }),
    }),
  )
  expect(q('[data-slot="attachment"] img')).not.toBeNull()
})

test('removing an image upload from uploads revokes exactly its object URL', () => {
  const a = upload({ file: mkFile('a.png', 'image/png') })
  const b = upload({ file: mkFile('b.png', 'image/png') })
  mount(props({ attachments: attachments({ uploads: [a, b] }) }))
  expect(created.length).toBe(2)
  const urlA = created.find((c) => c.file === a.file)?.url
  const urlB = created.find((c) => c.file === b.file)?.url
  expect(revoked).toEqual([])

  render(props({ attachments: attachments({ uploads: [b] }) }))
  expect(revoked).toEqual([urlA ?? 'missing'])
  expect(q<HTMLImageElement>('img')?.getAttribute('src')).toBe(urlB ?? 'missing')
})

test('a status change on the same file does not recreate or revoke its URL', () => {
  const file = mkFile('a.png', 'image/png')
  const u = upload({ file, status: 'uploading', progress: 50 })
  mount(props({ attachments: attachments({ uploads: [u] }) }))
  render(props({ attachments: attachments({ uploads: [{ ...u, status: 'done', progress: 100 }] }) }))
  expect(created.length).toBe(1)
  expect(revoked).toEqual([])
})

test('unmounting the composer revokes every object URL it created', () => {
  mount(
    props({
      attachments: attachments({
        uploads: [
          upload({ file: mkFile('a.png', 'image/png') }),
          upload({ file: mkFile('b.gif', 'image/gif') }),
          upload({ file: mkFile('c.txt', 'text/plain') }),
        ],
      }),
    }),
  )
  expect(created.length).toBe(2)
  unmount()
  expect([...revoked].sort()).toEqual(created.map((c) => c.url).sort())
})

test('an <img> that fails to decode falls back to the icon tile', () => {
  mount(
    props({
      attachments: attachments({ uploads: [upload({ file: mkFile('a.png', 'image/png') })] }),
    }),
  )
  const img = q('img')
  expect(img).not.toBeNull()
  act(() => {
    img?.dispatchEvent(new Event('error'))
  })
  const [tile] = tiles()
  expect(tile).toBeDefined()
  expect(q('img')).toBeNull()
  expect(q('[data-slot="attachment-media"] svg', tile)).not.toBeNull()
  // No preview onto a broken image either.
  expect(byLabel('sessions.attachments.preview')).toBeNull()
})

// --- 12. preview trigger vs X action ---------------------------------------

const dialogContent = () => document.querySelector('[data-slot="dialog-content"]')

test('an image tile preview trigger opens a dialog showing the image', async () => {
  mount(
    props({
      attachments: attachments({ uploads: [upload({ file: mkFile('shot.png', 'image/png') })] }),
    }),
  )
  const trigger = byLabel('sessions.attachments.preview')
  expect(trigger).not.toBeNull()
  const [tile] = tiles()
  expect(tile?.contains(trigger)).toBe(true)
  expect(dialogContent()).toBeNull()

  await act(async () => {
    trigger?.click()
  })
  await flush()

  const dlg = dialogContent()
  expect(dlg).not.toBeNull()
  const img = dlg?.querySelector('img')
  expect(img?.getAttribute('src')).toBe(created[0]?.url ?? 'missing')
  expect(img?.getAttribute('alt')).toBe('shot.png')
  expect(dlg?.textContent).toContain('shot.png')
})

test('the X on a done image tile calls onRemove(upload) and does not open the dialog', async () => {
  const u = upload({ file: mkFile('shot.png', 'image/png') })
  mount(props({ attachments: attachments({ uploads: [u] }) }))
  const x = byLabel('sessions.attachments.remove')
  const trigger = byLabel('sessions.attachments.preview')
  expect(x).not.toBeNull()
  expect(trigger?.contains(x)).toBe(false)
  expect(x?.contains(trigger)).toBe(false)

  await act(async () => {
    x?.click()
  })
  await flush()
  expect(calls.onRemove).toEqual([u])
  expect(calls.onCancel).toEqual([])
  expect(dialogContent()).toBeNull()
})

test('the X on an uploading image tile calls onCancel(id) and does not open the dialog', async () => {
  const u = upload({ file: mkFile('shot.png', 'image/png'), status: 'uploading', progress: 5 })
  mount(props({ attachments: attachments({ uploads: [u] }) }))
  const x = byLabel('sessions.attachments.cancel')
  expect(x).not.toBeNull()
  expect(byLabel('sessions.attachments.remove')).toBeNull()

  await act(async () => {
    x?.click()
  })
  await flush()
  expect(calls.onCancel).toEqual([u.id])
  expect(calls.onRemove).toEqual([])
  expect(dialogContent()).toBeNull()
})

test('the X on an error tile calls onRemove(upload)', () => {
  const u = upload({ file: mkFile('x.txt', 'text/plain'), status: 'error' })
  mount(props({ attachments: attachments({ uploads: [u] }) }))
  act(() => {
    byLabel('sessions.attachments.remove')?.click()
  })
  expect(calls.onRemove).toEqual([u])
})

// --- 13. the stop button ----------------------------------------------------
//
// `canStop`/`stopping`/`onStop` moved the session's stop control out of the
// page header and into the composer, immediately before send. Everything
// below is located by aria-label and addon slot/align, never by class.

const STOP = 'sessions.stop'

let stops = 0
const stopProps = (o: Partial<ComposerProps> = {}): ComposerProps =>
  props({
    onStop: () => {
      stops++
    },
    ...o,
  })

beforeEach(() => {
  stops = 0
})

const labelsIn = (scope: Element | null) =>
  qa<HTMLButtonElement>('button', scope ?? document.createElement('div')).map(
    (b) => b.getAttribute('aria-label') ?? b.textContent,
  )

test('canStop renders an icon-only stop button with an svg; absent or false renders none anywhere', () => {
  mount(stopProps({ value: 'hello', canStop: true }))
  const stop = byLabel(STOP)
  expect(stop).not.toBeNull()
  expect(stop?.tagName).toBe('BUTTON')
  expect(stop?.textContent).toBe('')
  expect(stop?.querySelector('svg')).not.toBeNull()
  unmount()
  document.body.replaceChildren()

  for (const canStop of [false, undefined]) {
    for (const value of ['', 'hello', 'a\nb']) {
      mount(stopProps({ value, canStop }))
      expect(document.body.querySelectorAll(`[aria-label="${STOP}"]`).length).toBe(0)
      unmount()
      document.body.replaceChildren()
    }
  }
})

test('compact with text: inline-end holds the toggle, then stop, then send, in that DOM order', () => {
  mount(stopProps({ value: 'hello', canStop: true }))
  const end = addon('inline-end')
  expect(end).not.toBeNull()
  expect(labelsIn(end)).toEqual([TOGGLE, STOP, SEND])
  // Attach is untouched, still on its own at the start.
  expect(labelsIn(addon('inline-start'))).toEqual([ATTACH, AUTO, CODE, QA])
  expect(addon('block-end')).toBeNull()
})

test('compact while sending with an empty value: stop precedes the sending button', () => {
  mount(stopProps({ value: '', sending: true, canSend: false, canStop: true }))
  expect(labelsIn(addon('inline-end'))).toEqual([TOGGLE, STOP, SENDING])
})

test('empty value with canStop: an inline-end addon exists holding the toggle then stop', () => {
  mount(stopProps({ value: '', canStop: true }))
  const end = addon('inline-end')
  expect(end).not.toBeNull()
  expect(labelsIn(end)).toEqual([TOGGLE, STOP])
  expect(byLabel(SEND)).toBeNull()
  expect(addon('block-end')).toBeNull()
})

test('empty value, no canStop, not sending: inline-end still exists, holding only the toggle', () => {
  mount(stopProps({ value: '', canStop: false }))
  expect(labelsIn(addon('inline-end'))).toEqual([TOGGLE])
})

test('expanded: one block-end addon, attach first, then the toggle, stop and send grouped at the end', () => {
  mount(stopProps({ value: 'line one\nline two', canStop: true }))
  const blocks = qa('[data-slot="input-group-addon"][data-align="block-end"]', inputGroup())
  expect(blocks.length).toBe(1)
  const block = blocks[0] ?? null
  expect(addon('inline-start')).toBeNull()
  expect(addon('inline-end')).toBeNull()
  expect(labelsIn(block)).toEqual([ATTACH, AUTO, CODE, QA, TOGGLE, STOP, SEND])

  const toggle = byLabel(TOGGLE, block ?? container)
  const stop = byLabel(STOP, block ?? container)
  const send = byLabel(SEND, block ?? container)
  if (!toggle || !stop || !send) throw new Error('toggle, stop or send missing')
  // "Together at the end": toggle, stop and send share one parent, which is
  // the last child of the addon, and attach is not in it.
  expect(toggle.parentElement).toBe(stop.parentElement)
  expect(stop.parentElement).toBe(send.parentElement)
  expect(block?.lastElementChild).toBe(stop.parentElement)
  expect(stop.parentElement?.contains(byLabel(ATTACH))).toBe(false)
})

test('expanded with an emptied-but-whitespace value: attach then the toggle then stop, no send', () => {
  mount(stopProps({ value: 'a\nb', canStop: true }))
  render(stopProps({ value: ' ', canStop: true }))
  expect(labelsIn(addon('block-end'))).toEqual([ATTACH, AUTO, CODE, QA, TOGGLE, STOP])
})

test('stopping disables stop, and a click on it then calls nothing', () => {
  mount(stopProps({ value: 'hello', canStop: true, stopping: true }))
  const stop = byLabel(STOP)
  expect(stop?.disabled).toBe(true)
  act(() => {
    stop?.click()
  })
  expect(stops).toBe(0)
  expect(calls.onSubmit).toBe(0)
})

test('an enabled stop calls onStop exactly once and never onSubmit', () => {
  mount(stopProps({ value: 'hello', canStop: true, stopping: false }))
  const stop = byLabel(STOP)
  expect(stop?.disabled).toBe(false)
  act(() => {
    stop?.click()
  })
  expect(stops).toBe(1)
  expect(calls.onSubmit).toBe(0)
})

test('an enabled stop in expanded mode also calls onStop once and never onSubmit', () => {
  mount(stopProps({ value: 'a\nb', canStop: true }))
  act(() => {
    byLabel(STOP)?.click()
  })
  expect(stops).toBe(1)
  expect(calls.onSubmit).toBe(0)
})

test('stop is not a submit button: clicking it inside a form submits nothing', () => {
  // The composer sits in no <form> today, but a stop that defaulted to
  // type="submit" would send the prompt the moment one wrapped it.
  mount(stopProps({ value: 'hello', canStop: true }))
  expect(byLabel(STOP)?.getAttribute('type')).toBe('button')
})

test('toggling canStop never changes compact/expanded mode and never remounts the textarea', () => {
  mount(stopProps({ value: 'hello', canStop: false }))
  const ta = textarea()
  expect(ta.getAttribute('rows')).toBe('1')

  render(stopProps({ value: 'hello', canStop: true }))
  expect(textarea()).toBe(ta)
  expect(ta.getAttribute('rows')).toBe('1')
  expect(addon('block-end')).toBeNull()
  expect(addon('inline-start')).not.toBeNull()

  render(stopProps({ value: 'hello', canStop: false }))
  expect(textarea()).toBe(ta)
  expect(addon('block-end')).toBeNull()

  // Empty value: the inline-end addon is always there now (it holds the
  // toggle regardless), but stop still comes and goes with canStop — the
  // textarea it sits beside must not be rebuilt either way.
  render(stopProps({ value: '', canStop: false }))
  expect(labelsIn(addon('inline-end'))).toEqual([TOGGLE])
  render(stopProps({ value: '', canStop: true }))
  expect(textarea()).toBe(ta)
  expect(labelsIn(addon('inline-end'))).toEqual([TOGGLE, STOP])
  render(stopProps({ value: '', canStop: false }))
  expect(textarea()).toBe(ta)
  expect(labelsIn(addon('inline-end'))).toEqual([TOGGLE])

  // Expanded stays expanded across a toggle.
  render(stopProps({ value: 'a\nb', canStop: false }))
  expect(ta.getAttribute('rows')).toBe('3')
  render(stopProps({ value: 'a\nb', canStop: true }))
  expect(textarea()).toBe(ta)
  expect(ta.getAttribute('rows')).toBe('3')
  expect(addon('block-end')).not.toBeNull()
  expect(addon('inline-start')).toBeNull()
  render(stopProps({ value: 'a\nb', canStop: false }))
  expect(textarea()).toBe(ta)
  expect(addon('block-end')).not.toBeNull()
  expect(labelsIn(addon('block-end'))).toEqual([ATTACH, AUTO, CODE, QA, TOGGLE, SEND])
})

test('focus survives canStop toggling on and off', () => {
  mount(stopProps({ value: '', canStop: false }))
  const ta = textarea()
  ta.focus()
  render(stopProps({ value: '', canStop: true }))
  expect(document.activeElement).toBe(ta)
  render(stopProps({ value: '', canStop: false }))
  expect(document.activeElement).toBe(ta)
})

// --- 14. mode toggle / visual surface ---------------------------------------

const MODE_TOGGLE = 'sessions.composerMode.source'

function cmEditorEl(scope: ParentNode = container) {
  return q('.cm-editor', scope)
}
function cmContentEl(scope: ParentNode = container) {
  return q('.cm-content', scope)
}
/** The live `EditorView` behind whichever `.cm-editor` is currently mounted
 * — see tests/markdown-editor.test.tsx's own header comment on why a real
 * transaction, not a DOM input event, is how this suite drives it. */
function cmView() {
  const el = cmEditorEl()
  if (!el) throw new Error('no CodeMirror editor mounted')
  const view = EditorView.findFromDOM(el)
  if (!view) throw new Error('no CodeMirror view for the mounted editor')
  return view
}

test('visual mode renders no textarea, and mounts a CodeMirror editor showing the same text instead', () => {
  mount(props({ mode: 'visual', value: 'hello' }))
  expect(q('textarea')).toBeNull()
  expect(cmEditorEl()).not.toBeNull()
  expect(cmContentEl()?.textContent).toBe('hello')
})

test('raw mode: Enter calls onSubmit; Shift+Enter and a still-composing Enter do not', () => {
  mount(props({ value: 'hi', mode: 'raw' }))
  const ta = textarea()
  const key = (init: KeyboardEventInit) =>
    act(() => {
      ta.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
    })
  key({ key: 'Enter' })
  expect(calls.onSubmit).toBe(1)
  key({ key: 'Enter', shiftKey: true })
  expect(calls.onSubmit).toBe(1)
  key({ key: 'Enter', isComposing: true })
  expect(calls.onSubmit).toBe(1)
})

test('visual mode: Enter calls onSubmit; Shift+Enter falls through to CodeMirror and a still-composing Enter does neither', async () => {
  mount(props({ value: 'hi', mode: 'visual' }))
  const content = cmContentEl()
  if (!content) throw new Error('no editor content')
  const key = (init: KeyboardEventInit) =>
    act(async () => {
      content.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
    })
  await key({ key: 'Enter' })
  expect(calls.onSubmit).toBe(1)

  await act(async () => {
    cmView().dispatch({ selection: { anchor: cmView().state.doc.length } })
  })
  await key({ key: 'Enter', shiftKey: true })
  expect(calls.onSubmit).toBe(1)
  // Not claimed, so CodeMirror's own Shift+Enter handling ran: a real newline.
  expect(cmView().state.doc.toString()).toBe('hi\n')

  await key({ key: 'Enter', isComposing: true })
  expect(calls.onSubmit).toBe(1)
})

test('visual mode: pasting a file reaches onAttach with the usage, and inserts nothing', async () => {
  mount(props({ mode: 'visual', attachments: attachments({ usage }) }))
  const content = cmContentEl()
  if (!content) throw new Error('no editor content')
  const files = [mkFile('shot.png', 'image/png')]
  const ev = eventWith('paste', 'clipboardData', files)
  await act(async () => {
    content.dispatchEvent(ev)
  })
  expect(calls.onAttach.length).toBe(1)
  expect(calls.onAttach[0]?.files).toEqual(files)
  expect(calls.onAttach[0]?.usage).toBe(usage)
  expect(cmView().state.doc.toString()).toBe('')
})

test('the toggle sits first in the compact inline-end addon, and aria-pressed reflects mode', () => {
  mount(props({ mode: 'raw', value: 'hi' }))
  const toggle = byLabel(MODE_TOGGLE)
  expect(toggle).not.toBeNull()
  expect(addon('inline-end')?.firstElementChild).toBe(toggle)
  expect(toggle?.getAttribute('aria-pressed')).toBe('true')

  render(props({ mode: 'visual', value: 'hi' }))
  expect(byLabel(MODE_TOGGLE)?.getAttribute('aria-pressed')).toBe('false')
})

test('expanded: no block-start addon exists; the toggle sits in block-end, immediately before send', () => {
  mount(props({ mode: 'raw', value: 'line one\nline two' }))
  expect(addon('block-start')).toBeNull()
  const block = addon('block-end')
  expect(block).not.toBeNull()
  expect(labelsIn(block)).toEqual([ATTACH, AUTO, CODE, QA, MODE_TOGGLE, SEND])
  const toggle = byLabel(MODE_TOGGLE, block ?? container)
  const send = byLabel(SEND, block ?? container)
  // Grouped with send, the same right-hand cluster stop shares when present
  // (see the block-end tests above), not off on its own row any more.
  expect(toggle?.parentElement).toBe(send?.parentElement)
  expect(block?.lastElementChild).toBe(toggle?.parentElement)
})

test('clicking the toggle calls onModeChange with the other mode', () => {
  const changedTo: ('visual' | 'raw')[] = []
  mount(props({ mode: 'raw', onModeChange: (m) => changedTo.push(m) }))
  act(() => {
    byLabel(MODE_TOGGLE)?.click()
  })
  expect(changedTo).toEqual(['visual'])
})

// A stateful wrapper the way `SessionPage` actually drives `mode` — through
// `onModeChange` and back down as a prop — since `Composer` itself is
// deliberately presentational and never changes `mode` on its own.
function StatefulComposer(
  p: Omit<ComposerProps, 'mode' | 'onModeChange'> & { initialMode: 'visual' | 'raw' },
) {
  const [mode, setMode] = useState<'visual' | 'raw'>(p.initialMode)
  return <Composer {...p} mode={mode} onModeChange={setMode} />
}

function mountStateful(
  p: Omit<ComposerProps, 'mode' | 'onModeChange'>,
  initialMode: 'visual' | 'raw',
) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  mounted = true
  act(() => {
    root?.render(
      <I18nextProvider i18n={cimode}>
        <StatefulComposer {...p} initialMode={initialMode} />
      </I18nextProvider>,
    )
  })
}

test('caret carries over raw -> visual, focus included when the textarea was focused', async () => {
  mountStateful(props({ value: 'hello world' }), 'raw')
  const ta = textarea()
  ta.focus()
  ta.setSelectionRange(2, 5)
  await act(async () => {
    byLabel(MODE_TOGGLE)?.click()
  })
  const content = cmContentEl()
  if (!content) throw new Error('no editor content')
  expect(q('textarea')).toBeNull()
  expect(document.activeElement).toBe(content)
  const sel = cmView().state.selection.main
  expect([sel.anchor, sel.head].sort()).toEqual([2, 5])
})

test('caret carries over visual -> raw, and focus does not follow when the editor was never focused', async () => {
  mountStateful(props({ value: 'hello world' }), 'visual')
  await act(async () => {
    cmView().dispatch({ selection: { anchor: 2, head: 5 } })
  })
  // Never focused the editor — the toggle click below is a keyboard-style
  // activation with the text itself unfocused.
  await act(async () => {
    byLabel(MODE_TOGGLE)?.click()
  })
  const ta = textarea()
  expect(ta.selectionStart).toBe(2)
  expect(ta.selectionEnd).toBe(5)
  expect(document.activeElement).not.toBe(ta)
})

// --- 15. hasWrapped: the expand-detection threshold, as pure numbers --------
//
// happy-dom has no layout engine, so none of the composer's own
// `clientHeight`/`scrollHeight` measurements are exercisable here — this
// pins the function itself against the exact numbers an operator measured
// in real Chromium (a 736px-wide box) that used to false-trip the visual
// surface into expanded on a single short line.

test('raw: unchanged — scrollHeight over clientHeight, or clientHeight over baseline+1, still counts as wrapped', () => {
  expect(hasWrapped('raw', { clientHeight: 20, scrollHeight: 20, baseline: 20 })).toBe(false)
  expect(hasWrapped('raw', { clientHeight: 20, scrollHeight: 40, baseline: 20 })).toBe(true)
  expect(hasWrapped('raw', { clientHeight: 22, scrollHeight: 22, baseline: 20 })).toBe(true)
  // Exactly baseline+1: the tolerance the `+ 1` was already there for, not
  // enough on its own to count as wrapped.
  expect(hasWrapped('raw', { clientHeight: 21, scrollHeight: 21, baseline: 20 })).toBe(false)
})

test('visual: inline code and a heading grow one line a few px without wrapping — no false expand', () => {
  // Inline code's own mono font and padding: ~21-22px against a 20px empty
  // line, measured in real Chromium.
  expect(hasWrapped('visual', { clientHeight: 22, scrollHeight: 22, baseline: 20 })).toBe(false)
  // A `# heading` line: ~28px against the same 20px baseline.
  expect(hasWrapped('visual', { clientHeight: 28, scrollHeight: 28, baseline: 20 })).toBe(false)
  // Crossing the `md` breakpoint after the baseline was captured the other
  // side of it (16px/24px mobile vs 14px/20px desktop) — neither direction
  // trips it on its own.
  expect(hasWrapped('visual', { clientHeight: 20, scrollHeight: 20, baseline: 24 })).toBe(false)
  expect(hasWrapped('visual', { clientHeight: 24, scrollHeight: 24, baseline: 20 })).toBe(false)
})

test('visual: a genuine two-line wrap (roughly double the baseline) does expand', () => {
  expect(hasWrapped('visual', { clientHeight: 40, scrollHeight: 40, baseline: 20 })).toBe(true)
  // Exactly at the boundary: strictly greater than baseline*1.5, not equal.
  expect(hasWrapped('visual', { clientHeight: 30, scrollHeight: 30, baseline: 20 })).toBe(false)
  expect(hasWrapped('visual', { clientHeight: 31, scrollHeight: 31, baseline: 20 })).toBe(true)
})

test('visual: scrollHeight alone never trips it — the visual surface never internally overflows itself', () => {
  expect(hasWrapped('visual', { clientHeight: 20, scrollHeight: 100, baseline: 20 })).toBe(false)
})

// --- 16. the Auto / Code / Talk switch --------------------------------------
//
// Text-only items in a shadcn ToggleGroup, straight after attach in both
// layouts. `turnMode` is controlled from outside (`SessionPage` owns it, see
// hooks/use-turn-mode.ts), so the stay-selected and never-empty cases need a
// stateful parent the way section 14's `StatefulComposer` does for `mode`.

const TURN_MODE_GROUP = 'sessions.turnMode.label'

const turnGroup = () => {
  const g = q(`[data-slot="toggle-group"][aria-label="${TURN_MODE_GROUP}"]`)
  if (!g) throw new Error('no Auto / Code / Talk switch')
  return g
}
const turnItem = (label: string) => {
  const found = qa<HTMLButtonElement>('button', turnGroup()).filter((b) => b.textContent === label)
  if (found.length !== 1) throw new Error(`expected one "${label}" item, got ${found.length}`)
  return found[0] as HTMLButtonElement
}
const pressedItems = () =>
  qa<HTMLButtonElement>('button', turnGroup())
    .filter((b) => b.getAttribute('aria-pressed') === 'true')
    .map((b) => b.textContent)

type TurnModeValue = ComposerProps['turnMode']

function StatefulTurnComposer(
  p: Omit<ComposerProps, 'turnMode' | 'onTurnModeChange'> & {
    initial: TurnModeValue
    changes: TurnModeValue[]
  },
) {
  const [turnMode, setTurnMode] = useState<TurnModeValue>(p.initial)
  return (
    <Composer
      {...p}
      turnMode={turnMode}
      onTurnModeChange={(m) => {
        p.changes.push(m)
        setTurnMode(m)
      }}
    />
  )
}

function mountStatefulTurn(initial: TurnModeValue, changes: TurnModeValue[], o: Partial<ComposerProps> = {}) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  mounted = true
  const { turnMode: _t, onTurnModeChange: _c, ...rest } = props(o)
  act(() => {
    root?.render(
      <I18nextProvider i18n={cimode}>
        <StatefulTurnComposer {...rest} initial={initial} changes={changes} />
      </I18nextProvider>,
    )
  })
}

test('the switch is one labelled group whose only items are Auto, Code, then Talk, text only, no icon', () => {
  mount(props())
  const group = turnGroup()
  expect(group.getAttribute('role')).toBe('group')
  const items = qa<HTMLButtonElement>('button', group)
  expect(items.map((b) => b.textContent)).toEqual([AUTO, CODE, QA])
  expect(qa('svg', group).length).toBe(0)
  for (const item of items) {
    expect(item.getAttribute('type')).toBe('button')
    expect(item.getAttribute('data-slot')).toBe('toggle-group-item')
  }
})

test('compact: the switch is the next sibling of attach, inside the inline-start addon', () => {
  mount(props({ value: 'hello' }))
  const attach = byLabel(ATTACH)
  expect(addon('inline-start')?.contains(attach)).toBe(true)
  expect(attach?.nextElementSibling).toBe(turnGroup())
  expect(addon('inline-start')?.contains(turnGroup())).toBe(true)
  // Nothing of it leaks into the right-hand addon.
  expect(addon('inline-end')?.contains(turnGroup())).toBe(false)
})

test('expanded: attach and the switch share the left cluster, and the right cluster stays last', () => {
  mount(props({ value: 'line one\nline two', canStop: true }))
  const block = addon('block-end')
  const attach = byLabel(ATTACH)
  const group = turnGroup()
  expect(block?.contains(group)).toBe(true)
  expect(attach?.nextElementSibling).toBe(group)
  expect(attach?.parentElement).toBe(group.parentElement)
  // `justify-between` only pushes toggle/stop/send right if the left side is
  // one child and the right side another.
  expect(block?.children.length).toBe(2)
  expect(block?.firstElementChild).toBe(group.parentElement)
  const right = block?.lastElementChild
  expect(right?.contains(byLabel(SEND))).toBe(true)
  expect(right?.contains(group)).toBe(false)
})

test('the switch is rendered in both layouts without ever being mounted twice', () => {
  mount(props({ value: '' }))
  expect(qa('[data-slot="toggle-group"]').length).toBe(1)
  render(props({ value: 'a\nb' }))
  expect(qa('[data-slot="toggle-group"]').length).toBe(1)
})

test('the turnMode prop decides which one item is pressed: auto, code or qa, and only it', () => {
  mount(props({ turnMode: 'auto' }))
  expect(pressedItems()).toEqual([AUTO])
  expect(turnItem(AUTO).getAttribute('aria-pressed')).toBe('true')
  expect(turnItem(CODE).getAttribute('aria-pressed')).toBe('false')
  expect(turnItem(QA).getAttribute('aria-pressed')).toBe('false')
  render(props({ turnMode: 'code' }))
  expect(pressedItems()).toEqual([CODE])
  render(props({ turnMode: 'qa' }))
  expect(pressedItems()).toEqual([QA])
})

test('clicking each item reports its own mode once, and never calls onSubmit', () => {
  for (const [item, mode] of [
    [AUTO, 'auto'],
    [CODE, 'code'],
    [QA, 'qa'],
  ] as const) {
    const picked: string[] = []
    // Pressed on a different item each time, so the click is a real change.
    mount(props({ turnMode: mode === 'code' ? 'qa' : 'code', onTurnModeChange: (m) => picked.push(m) }))
    act(() => {
      turnItem(item).click()
    })
    expect(picked).toEqual([mode])
    unmount()
    document.body.replaceChildren()
  }
  expect(calls.onSubmit).toBe(0)
})

test('clicking the already-selected item calls nothing', () => {
  const picked: string[] = []
  mount(props({ turnMode: 'qa', onTurnModeChange: (m) => picked.push(m) }))
  act(() => {
    turnItem(QA).click()
  })
  expect(picked).toEqual([])
  expect(pressedItems()).toEqual([QA])
})

test('the selection can never be emptied: re-clicking the selected item leaves it selected', () => {
  const changes: TurnModeValue[] = []
  mountStatefulTurn('code', changes)
  act(() => {
    turnItem(QA).click()
  })
  expect(pressedItems()).toEqual([QA])
  act(() => {
    turnItem(QA).click()
  })
  act(() => {
    turnItem(QA).click()
  })
  expect(pressedItems()).toEqual([QA])
  act(() => {
    turnItem(CODE).click()
  })
  expect(pressedItems()).toEqual([CODE])
  act(() => {
    turnItem(CODE).click()
  })
  expect(pressedItems()).toEqual([CODE])
  expect(changes).toEqual(['qa', 'code'])
})

test('the switch is operable while the session is running or a send is in flight', () => {
  for (const o of [{ canStop: true }, { sending: true, value: 'hello' }, { canSend: false }]) {
    const picked: string[] = []
    mount(props({ ...o, onTurnModeChange: (m) => picked.push(m) }))
    const items = qa<HTMLButtonElement>('button', turnGroup())
    for (const item of items) {
      expect(item.disabled).toBe(false)
      expect(item.hasAttribute('disabled')).toBe(false)
    }
    expect(turnGroup().hasAttribute('data-disabled')).toBe(false)
    act(() => {
      turnItem(QA).click()
    })
    expect(picked).toEqual(['qa'])
    unmount()
    document.body.replaceChildren()
  }
})

test('the items are keyboard reachable: one is in the tab order and ArrowRight moves focus to the next', async () => {
  mount(props())
  const items = qa<HTMLButtonElement>('button', turnGroup())
  expect(items.some((b) => b.tabIndex === 0)).toBe(true)
  const [first, second] = items
  if (!first || !second) throw new Error('expected two items')
  await act(async () => {
    first.focus()
  })
  expect(document.activeElement).toBe(first)
  await act(async () => {
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
  })
  expect(document.activeElement).toBe(second)
})

test('mousedown on an item is default-prevented, so the caret stays in the text surface', () => {
  mount(props({ mode: 'raw' }))
  const ta = textarea()
  ta.focus()
  for (const label of [AUTO, CODE, QA]) {
    const ev = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    act(() => {
      turnItem(label).dispatchEvent(ev)
    })
    expect(ev.defaultPrevented).toBe(true)
  }
  expect(document.activeElement).toBe(ta)
})

test('the items match the icon-xs buttons beside them: h-6 and text-xs, not shadcn sm\'s h-7', () => {
  mount(props())
  for (const label of [AUTO, CODE, QA]) {
    const item = turnItem(label)
    expect(item.classList.contains('h-6')).toBe(true)
    expect(item.classList.contains('h-7')).toBe(false)
    expect(item.classList.contains('text-xs')).toBe(true)
  }
})

test('the switch has no tooltip trigger slot of its own left on its items', () => {
  mount(props())
  expect(qa('[data-slot="tooltip-trigger"]', turnGroup()).length).toBe(0)
})

// --- 16b. the switch: keyboard selection and the expanded layout while running --
//
// Enter is not covered here: a native <button> turns Enter into a click in a
// real browser, but happy-dom does not emulate that, so a test of it here would
// pin the DOM shim rather than the composer.

const key = async (el: HTMLElement, k: string) => {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
    el.dispatchEvent(new KeyboardEvent('keyup', { key: k, bubbles: true, cancelable: true }))
  })
}

test('keyboard: ArrowRight to Talk then Space selects it; ArrowLeft back to Code then Space selects Code', async () => {
  const changes: TurnModeValue[] = []
  mountStatefulTurn('code', changes)
  const code = turnItem(CODE)
  await act(async () => {
    code.focus()
  })
  await key(code, 'ArrowRight')
  expect(document.activeElement).toBe(turnItem(QA))
  // Moving focus alone selects nothing.
  expect(changes).toEqual([])
  expect(pressedItems()).toEqual([CODE])

  await key(turnItem(QA), ' ')
  expect(changes).toEqual(['qa'])
  expect(pressedItems()).toEqual([QA])

  await key(turnItem(QA), 'ArrowLeft')
  expect(document.activeElement).toBe(turnItem(CODE))
  await key(turnItem(CODE), ' ')
  expect(changes).toEqual(['qa', 'code'])
  expect(pressedItems()).toEqual([CODE])
})

test('keyboard: ArrowLeft from Code reaches Auto, and Space selects it', async () => {
  const changes: TurnModeValue[] = []
  mountStatefulTurn('code', changes)
  const code = turnItem(CODE)
  await act(async () => {
    code.focus()
  })
  await key(code, 'ArrowLeft')
  expect(document.activeElement).toBe(turnItem(AUTO))
  expect(changes).toEqual([])
  await key(turnItem(AUTO), ' ')
  expect(changes).toEqual(['auto'])
  expect(pressedItems()).toEqual([AUTO])
})

test('keyboard: Space on the already-selected item keeps it selected and reports nothing', async () => {
  const changes: TurnModeValue[] = []
  mountStatefulTurn('qa', changes)
  const item = turnItem(QA)
  await act(async () => {
    item.focus()
  })
  await key(item, ' ')
  expect(changes).toEqual([])
  expect(pressedItems()).toEqual([QA])
})

test('keyboard: Space on an item never submits, even with a sendable draft', async () => {
  const changes: TurnModeValue[] = []
  mountStatefulTurn('code', changes, { value: 'a draft', canSend: true })
  const item = turnItem(QA)
  await act(async () => {
    item.focus()
  })
  await key(item, ' ')
  expect(changes).toEqual(['qa'])
  expect(calls.onSubmit).toBe(0)
})

test('expanded and running: the switch is still enabled, text only, and clicking it works', () => {
  const picked: string[] = []
  mount(props({ value: 'line one\nline two', canStop: true, onTurnModeChange: (m) => picked.push(m) }))
  // Really the expanded layout, not the compact one.
  expect(addon('block-end')?.contains(turnGroup())).toBe(true)
  expect(addon('inline-start')).toBeFalsy()
  expect(qa('svg', turnGroup()).length).toBe(0)
  for (const item of qa<HTMLButtonElement>('button', turnGroup())) {
    expect(item.disabled).toBe(false)
    expect(item.textContent?.length).toBeGreaterThan(0)
  }
  act(() => {
    turnItem(QA).click()
  })
  expect(picked).toEqual(['qa'])
  expect(calls.onSubmit).toBe(0)
})

test('a selected Talk survives the compact -> expanded reflow (same pressed item after the newline)', () => {
  const changes: TurnModeValue[] = []
  mountStatefulTurn('code', changes, { value: 'one line' })
  act(() => {
    turnItem(QA).click()
  })
  expect(pressedItems()).toEqual([QA])
  expect(addon('inline-start')?.contains(turnGroup())).toBe(true)
  // The stateful parent owns turnMode; re-rendering with a multi-line value
  // flips the layout, which must not reset what was picked.
  const { turnMode: _t, onTurnModeChange: _c, ...rest } = props({ value: 'one line\nand another' })
  act(() => {
    root?.render(
      <I18nextProvider i18n={cimode}>
        <StatefulTurnComposer {...rest} initial="code" changes={changes} />
      </I18nextProvider>,
    )
  })
  expect(addon('block-end')?.contains(turnGroup())).toBe(true)
  expect(pressedItems()).toEqual([QA])
  expect(changes).toEqual(['qa'])
})

// --- 17. the empty placeholder stays on one line ----------------------------
//
// Pinned as classes, not geometry: happy-dom has no layout, so nothing here can
// see a placeholder wrap. What these guard is the *scope* of the fix — it must
// reach the placeholder only. A bare `truncate` / `whitespace-nowrap` /
// `min-w-0` on the surface itself would also stop typed text from wrapping,
// which is what the expanded-layout check (`hasWrapped`) keys off.

test('raw mode, empty: the placeholder is truncated, and only the placeholder', () => {
  mount(props({ mode: 'raw', value: '' }))
  const ta = textarea()
  expect(ta.classList.contains('placeholder:truncate')).toBe(true)
  expect(ta.classList.contains('placeholder-shown:min-w-0')).toBe(true)
  // Unscoped, these would change how typed text wraps.
  expect(ta.classList.contains('truncate')).toBe(false)
  expect(ta.classList.contains('whitespace-nowrap')).toBe(false)
  expect(ta.classList.contains('min-w-0')).toBe(false)
})

test('visual mode, empty: the editor host truncates only the placeholder', () => {
  mount(props({ mode: 'visual', value: '' }))
  // The host is the element `MarkdownEditor` hands its `className` to — the
  // parent of the `.cm-editor` it mounts.
  const host = cmEditorEl()?.parentElement
  if (!host) throw new Error('no editor host')
  expect(host.classList.contains('[&_.cm-placeholder]:w-0')).toBe(true)
  expect(host.classList.contains('[&_.cm-placeholder]:min-w-full')).toBe(true)
  expect(host.classList.contains('[&_.cm-placeholder]:truncate')).toBe(true)
  // Unscoped, it would also stop typed text from wrapping.
  expect(host.classList.contains('truncate')).toBe(false)
})
