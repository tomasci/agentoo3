// The composer's long-paste rule and its fade fix, in both text surfaces —
// raw (`<textarea>`) and visual (CodeMirror `MarkdownEditor`):
//
//   a no-files paste over 4,000 characters or over 80 lines is claimed:
//   default prevented, nothing inserted, `onAttach([file], usage)` once with
//   a `text/plain` `pasted-YYYY-MM-DD-HHmmss.txt` holding the text verbatim;
//   at or below both bounds the paste is left alone, as before;
//   a clipboard with files attaches only the files, never an extra text file;
//   a finished attachment alone does show send (it can be the whole message),
//   while one still uploading does not;
//   the composer's `InputGroup` never carries the `has-disabled:` dimming
//   classes, while the send/stop buttons stay natively disabled.
//
// Mounted the way tests/composer.test.tsx mounts the composer (private
// cimode i18n, `t()` returns the bare key); the visual surface is driven the
// way tests/markdown-editor.test.tsx drives CodeMirror (a real `paste` Event
// on `.cm-content` with a fake `clipboardData`). Paste-policy boundaries are
// pinned on their own in tests/paste-lib.test.ts; this file checks that both
// surfaces route through it identically. Class lists are checked, not the
// computed style: happy-dom does not run Tailwind, so how the box actually
// looks is not something this file can see.

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { EditorView } from '@codemirror/view'
import i18next from 'i18next'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { Composer, type ComposerAttachments } from '../src/features/sessions/components/composer'
import type {
  AttachmentUpload,
  SessionFilesUsage,
} from '../src/features/sessions/hooks/use-session-files'

const cimode = i18next.createInstance()
await cimode.init({ lng: 'cimode', fallbackLng: 'cimode' })

type ComposerProps = Parameters<typeof Composer>[0]
type Mode = 'raw' | 'visual'

// --- fixtures ---------------------------------------------------------------------

const usageA = {
  fileCount: 1,
  maxFiles: 10,
  sizeBytes: 1,
  maxSessionBytes: 1e6,
} as SessionFilesUsage
const usageB = {
  fileCount: 2,
  maxFiles: 10,
  sizeBytes: 2,
  maxSessionBytes: 1e6,
} as SessionFilesUsage

let calls: { onChange: string[]; onAttach: { files: File[]; usage?: SessionFilesUsage }[] }

const attachments = (o: Partial<ComposerAttachments> = {}): ComposerAttachments => ({
  uploads: [],
  usage: undefined,
  usagePending: false,
  usageError: null,
  pendingCount: 0,
  onAttach: (files, u) => calls.onAttach.push({ files, usage: u }),
  onCancel: () => {},
  onRemove: () => {},
  ...o,
})

const props = (mode: Mode, o: Partial<ComposerProps> = {}): ComposerProps => ({
  sessionId: 's1',
  value: '',
  onChange: (v) => calls.onChange.push(v),
  onSubmit: () => {},
  mode,
  onModeChange: () => {},
  turnMode: 'code',
  onTurnModeChange: () => {},
  sending: false,
  canSend: true,
  queueLine: '',
  error: null,
  attachments: attachments({ usage: usageA }),
  onStop: () => {},
  ...o,
})

const LONG_CHARS = 'x'.repeat(4001)
const EXACT_CHARS = 'x'.repeat(4000)
const nLines = (n: number, sep = '\n') => Array.from({ length: n }, (_, i) => `l${i}`).join(sep)

// --- mounting ---------------------------------------------------------------------

let container: HTMLDivElement
let root: Root | undefined

async function render(p: ComposerProps) {
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={cimode}>
        <Composer {...p} />
      </I18nextProvider>,
    )
  })
}

async function mount(p: ComposerProps) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await render(p)
}

beforeEach(() => {
  calls = { onChange: [], onAttach: [] }
})

afterEach(async () => {
  setSystemTime()
  await act(async () => {
    root?.unmount()
  })
  root = undefined
  document.body.replaceChildren()
})

const q = <T extends Element = HTMLElement>(sel: string) => container.querySelector<T>(sel)
const byLabel = (label: string) => q<HTMLButtonElement>(`[aria-label="${label}"]`)
const inputGroup = () => {
  const g = q('[data-slot="input-group"]')
  if (!g) throw new Error('no input group')
  return g
}

/** The element a paste lands on for `mode`: the textarea, or CodeMirror's content. */
function surface(mode: Mode): HTMLElement {
  const el = mode === 'raw' ? q('textarea') : q('.cm-content')
  if (!el) throw new Error(`no ${mode} text surface`)
  return el
}

/** What the surface currently shows as text. */
function shown(mode: Mode): string {
  if (mode === 'raw') return (q<HTMLTextAreaElement>('textarea') as HTMLTextAreaElement).value
  const v = EditorView.findFromDOM(q('.cm-editor') as HTMLElement)
  if (!v) throw new Error('no CodeMirror view mounted')
  return v.state.doc.toString()
}

function pasteEvent(o: { text?: string; files?: File[] }) {
  const ev = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'clipboardData', {
    value: {
      files: o.files ?? [],
      types: o.files?.length ? ['Files', 'text/plain'] : ['text/plain'],
      getData: (type: string) => (type === 'text/plain' ? (o.text ?? '') : ''),
    },
  })
  return ev
}

async function paste(mode: Mode, o: { text?: string; files?: File[] }) {
  const ev = pasteEvent(o)
  await act(async () => {
    surface(mode).dispatchEvent(ev)
  })
  return ev
}

const SEND = 'sessions.send'
const SENDING = 'sessions.sending'
const STOP = 'sessions.stop'
const DIMMING = [
  'has-disabled:opacity-50',
  'has-disabled:bg-input/50',
  'dark:has-disabled:bg-input/80',
]

for (const mode of ['raw', 'visual'] as const) {
  describe(`${mode} mode`, () => {
    // --- 1. long paste becomes an attachment ------------------------------------

    test('a 4,001-character paste is claimed: one onAttach([txt], usage), nothing inserted', async () => {
      await mount(props(mode, { value: 'draft' }))
      const ev = await paste(mode, { text: LONG_CHARS })
      expect(ev.defaultPrevented).toBe(true)
      expect(calls.onAttach).toHaveLength(1)
      const [{ files, usage }] = calls.onAttach as [{ files: File[]; usage?: SessionFilesUsage }]
      expect(usage).toBe(usageA)
      expect(files).toHaveLength(1)
      expect(files[0]).toBeInstanceOf(File)
      expect(files[0]?.type).toBe('text/plain')
      expect(files[0]?.name).toMatch(/^pasted-\d{4}-\d{2}-\d{2}-\d{6}\.txt$/)
      expect((await files[0]?.text()) === LONG_CHARS).toBe(true)
      expect(calls.onChange).toEqual([])
      expect(shown(mode)).toBe('draft')
    })

    test('an 81-line paste (short in characters) is claimed, CRLF content kept verbatim', async () => {
      await mount(props(mode))
      const text = `${nLines(81, '\r\n')}\r\n`
      const ev = await paste(mode, { text })
      expect(ev.defaultPrevented).toBe(true)
      expect(calls.onAttach).toHaveLength(1)
      expect((await calls.onAttach[0]?.files[0]?.text()) === text).toBe(true)
      expect(calls.onChange).toEqual([])
      expect(shown(mode)).toBe('')
    })

    test('an 81-line paste with lone \\r breaks is claimed', async () => {
      await mount(props(mode))
      const ev = await paste(mode, { text: nLines(81, '\r') })
      expect(ev.defaultPrevented).toBe(true)
      expect(calls.onAttach).toHaveLength(1)
    })

    test('the attached file is named from the local clock at paste time', async () => {
      await mount(props(mode))
      setSystemTime(new Date(2026, 1, 3, 4, 5, 6))
      await paste(mode, { text: LONG_CHARS })
      expect(calls.onAttach[0]?.files[0]?.name).toBe('pasted-2026-02-03-040506.txt')
    })

    test('onAttach gets the usage current at paste time, not at mount', async () => {
      await mount(props(mode))
      await render(props(mode, { attachments: attachments({ usage: usageB }) }))
      await paste(mode, { text: LONG_CHARS })
      expect(calls.onAttach).toHaveLength(1)
      expect(calls.onAttach[0]?.usage).toBe(usageB)
    })

    // --- 2. at the bounds the paste is left alone ---------------------------------

    for (const [label, text] of [
      ['exactly 4,000 characters', EXACT_CHARS],
      ['exactly 80 lines', nLines(80)],
      ['exactly 80 CRLF lines', nLines(80, '\r\n')],
      ['a short line', 'hello'],
    ] as const) {
      test(`${label}: not claimed, no onAttach${mode === 'visual' ? ', inserted verbatim' : ''}`, async () => {
        await mount(props(mode))
        const ev = await paste(mode, { text })
        expect(calls.onAttach).toEqual([])
        if (mode === 'raw') {
          // The browser would insert it; happy-dom's textarea does not, so
          // "left alone" is the un-prevented default.
          expect(ev.defaultPrevented).toBe(false)
        } else {
          // CodeMirror's own paste handler inserts it (and so prevents the
          // native default itself); line endings normalised to `\n`.
          const inserted = text.replace(/\r\n/g, '\n')
          expect(shown(mode) === inserted).toBe(true)
          expect(calls.onChange.at(-1) === inserted).toBe(true)
        }
      })
    }

    // --- 3. files win; no extra text attachment ------------------------------------

    test('files plus long text: only the files are attached, once', async () => {
      await mount(props(mode))
      const files = [new File(['png'], 'shot.png', { type: 'image/png' })]
      const ev = await paste(mode, { files, text: LONG_CHARS })
      expect(ev.defaultPrevented).toBe(true)
      expect(calls.onAttach).toHaveLength(1)
      expect(calls.onAttach[0]?.files).toEqual(files)
      expect(calls.onAttach[0]?.usage).toBe(usageA)
      expect(calls.onChange).toEqual([])
      expect(shown(mode)).toBe('')
    })

    test('files with no text: only the files are attached', async () => {
      await mount(props(mode))
      const files = [new File(['a'], 'a.txt', { type: 'text/plain' })]
      await paste(mode, { files })
      expect(calls.onAttach).toHaveLength(1)
      expect(calls.onAttach[0]?.files).toEqual(files)
    })

    // --- 6. an attachment alone: send once it is finished, not before -----------

    test('after a claimed long paste into an empty box, no send button appears — nothing has finished uploading', async () => {
      await mount(props(mode))
      await paste(mode, { text: LONG_CHARS })
      expect(calls.onAttach).toHaveLength(1)
      expect(byLabel(SEND)).toBeNull()
    })

    const pastedUpload = (status: AttachmentUpload['status']): AttachmentUpload => {
      const file = new File([LONG_CHARS], 'pasted-2026-02-03-040506.txt', { type: 'text/plain' })
      return {
        id: 'u1',
        progress: status === 'done' ? 100 : 40,
        status,
        name: file.name,
        size: file.size,
        mimeType: file.type,
        file,
      }
    }

    test('a done text attachment with an empty box shows an enabled send button: the attachment can be the whole message', async () => {
      await mount(
        props(mode, { attachments: attachments({ uploads: [pastedUpload('done')], usage: usageA }) }),
      )
      const send = byLabel(SEND)
      expect(send).not.toBeNull()
      expect(send?.disabled).toBe(false)
    })

    test('an attachment still uploading, with an empty box, shows no send button', async () => {
      await mount(
        props(mode, {
          attachments: attachments({
            uploads: [pastedUpload('uploading')],
            pendingCount: 1,
            usage: usageA,
          }),
        }),
      )
      expect(byLabel(SEND)).toBeNull()
    })

    // --- 7. no fade on the input group --------------------------------------------

    test('idle: the input group carries none of the dimming classes', async () => {
      await mount(props(mode, { value: 'hi' }))
      for (const cls of DIMMING) expect(inputGroup().classList.contains(cls)).toBe(false)
    })

    test('send disabled (canSend=false, text present): button natively disabled, group not dimmed', async () => {
      await mount(
        props(mode, { value: 'hi', canSend: false, attachments: attachments({ pendingCount: 1 }) }),
      )
      const send = byLabel(SEND)
      expect(send).not.toBeNull()
      expect(send?.disabled).toBe(true)
      expect(inputGroup().contains(send)).toBe(true)
      for (const cls of DIMMING) expect(inputGroup().classList.contains(cls)).toBe(false)
    })

    test('sending=true: the sending button is disabled, group not dimmed', async () => {
      await mount(props(mode, { value: 'hi', sending: true, canSend: false }))
      const sending = byLabel(SENDING)
      expect(sending?.disabled).toBe(true)
      expect(inputGroup().contains(sending)).toBe(true)
      for (const cls of DIMMING) expect(inputGroup().classList.contains(cls)).toBe(false)
    })

    test('canStop=true, stopping=true: the stop button is disabled, group not dimmed', async () => {
      await mount(props(mode, { value: 'hi', canStop: true, stopping: true }))
      const stop = byLabel(STOP)
      expect(stop?.disabled).toBe(true)
      expect(inputGroup().contains(stop)).toBe(true)
      for (const cls of DIMMING) expect(inputGroup().classList.contains(cls)).toBe(false)
    })

    test('the text surface stays editable (not disabled) while send is disabled', async () => {
      await mount(props(mode, { value: 'hi', canSend: false, sending: true }))
      if (mode === 'raw') {
        expect(q<HTMLTextAreaElement>('textarea')?.disabled).toBe(false)
      } else {
        expect(surface(mode).getAttribute('contenteditable')).toBe('true')
      }
    })
  })
}
