// `MarkdownEditor`'s `onPasteText` prop on its own, mounted and driven the
// same way tests/markdown-editor.test.tsx does (a real `paste` Event on
// `.cm-content` with a fake `clipboardData`):
//
//   called only for a paste whose clipboard carries no files, with the
//   clipboard's `text/plain`; returning `true` claims the paste (default
//   prevented, nothing inserted, no onChange); `false` or no handler at all
//   lets CodeMirror insert the text verbatim, as before; a clipboard with
//   files goes to `onPasteFiles` and never reaches `onPasteText`; the
//   handler is read fresh each render, not captured once at mount.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { EditorView } from '@codemirror/view'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MarkdownEditor, type MarkdownEditorProps } from '../src/shared/components/markdown-editor'

let container: HTMLDivElement
let root: Root | undefined

async function mount(props: MarkdownEditorProps) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(<MarkdownEditor {...props} />)
  })
}

async function rerender(props: MarkdownEditorProps) {
  await act(async () => {
    root?.render(<MarkdownEditor {...props} />)
  })
}

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = undefined
  document.body.replaceChildren()
})

const cmContent = () => container.querySelector('.cm-content') as HTMLElement
const doc = () => {
  const v = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement)
  if (!v) throw new Error('no CodeMirror view mounted')
  return v.state.doc.toString()
}

function pasteEvent(o: { text?: string; files?: File[]; noGetData?: boolean }) {
  const ev = new Event('paste', { bubbles: true, cancelable: true })
  const data: Record<string, unknown> = {
    files: o.files ?? [],
    types: o.files?.length ? ['Files'] : ['text/plain'],
  }
  if (!o.noGetData) {
    data.getData = (type: string) => (type === 'text/plain' ? (o.text ?? '') : '')
  }
  Object.defineProperty(ev, 'clipboardData', { value: data })
  return ev
}

async function paste(ev: Event) {
  await act(async () => {
    cmContent().dispatchEvent(ev)
  })
  return ev
}

let changes: string[]
let seen: string[]
beforeEach(() => {
  changes = []
  seen = []
})

const base = (o: Partial<MarkdownEditorProps> = {}): MarkdownEditorProps => ({
  value: '',
  onChange: (v) => changes.push(v),
  ...o,
})

test('onPasteText returning true: called with the text, default prevented, nothing inserted', async () => {
  await mount(
    base({
      onPasteText: (t) => {
        seen.push(t)
        return true
      },
    }),
  )
  const ev = await paste(pasteEvent({ text: 'claimed text' }))
  expect(seen).toEqual(['claimed text'])
  expect(ev.defaultPrevented).toBe(true)
  expect(doc()).toBe('')
  expect(changes).toEqual([])
})

test('onPasteText returning false: called with the text, and the text is inserted verbatim', async () => {
  await mount(
    base({
      onPasteText: (t) => {
        seen.push(t)
        return false
      },
    }),
  )
  const text = '**x** snake_case <B>\r\n\tline2'
  await paste(pasteEvent({ text }))
  expect(seen).toEqual([text])
  // CodeMirror normalises line endings to its own `\n` inside the doc.
  expect(doc()).toBe('**x** snake_case <B>\n\tline2')
  expect(changes.at(-1)).toBe('**x** snake_case <B>\n\tline2')
})

test('no onPasteText at all: plain text is inserted verbatim, as before', async () => {
  await mount(base())
  const text = 'plain _paste_'
  const ev = await paste(pasteEvent({ text }))
  expect(ev.defaultPrevented).toBe(true) // CodeMirror's own paste handler claims and inserts
  expect(doc()).toBe(text)
})

test('a clipboard with files never reaches onPasteText, even when it also has text', async () => {
  let files: File[] = []
  await mount(
    base({
      onPasteFiles: (f) => {
        files = f
      },
      onPasteText: (t) => {
        seen.push(t)
        return true
      },
    }),
  )
  const file = new File(['x'], 'shot.png', { type: 'image/png' })
  const ev = await paste(pasteEvent({ files: [file], text: 'also text' }))
  expect(seen).toEqual([])
  expect(files).toEqual([file])
  expect(ev.defaultPrevented).toBe(true)
  expect(doc()).toBe('')
})

test('a clipboard with no getData is offered as the empty string', async () => {
  // Claimed (`true`) so CodeMirror's own paste handler — which calls
  // `getData` unguarded — never runs against this fake clipboard.
  await mount(
    base({
      onPasteText: (t) => {
        seen.push(t)
        return true
      },
    }),
  )
  await paste(pasteEvent({ noGetData: true }))
  expect(seen).toEqual([''])
})

test('onPasteText is read fresh each render, not captured at mount', async () => {
  await mount(
    base({
      onPasteText: () => {
        seen.push('first')
        return false
      },
    }),
  )
  await rerender(
    base({
      onPasteText: () => {
        seen.push('second')
        return true
      },
    }),
  )
  const ev = await paste(pasteEvent({ text: 'x' }))
  expect(seen).toEqual(['second'])
  expect(ev.defaultPrevented).toBe(true)
  expect(doc()).toBe('')
})
