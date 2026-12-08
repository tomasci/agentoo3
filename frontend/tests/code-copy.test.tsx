// The copy icon every code area carries: `Code` (inline and block), the
// markdown renderer's inline code and fenced blocks, and the three log panes
// (container logs, a Docker operation's console, an editor start's log).
//
// What is asserted is what lands on the clipboard and which buttons exist,
// through the rendered components and real clicks. Mounted under a private
// `cimode` i18next instance, the same isolation as
// tests/transcript-copy-markdown.test.tsx, so the icon's accessible name is
// the raw key `common.copyCode`. Never `.use(initReactI18next)` on it — see
// tests/settings-page.test.tsx.
//
// The two Docker hooks are replaced with fixed state: what is under test is
// how the panes turn their lines into one copied text, not the streams.

import { afterEach, expect, test } from 'bun:test'
import i18next from 'i18next'
import { act, cloneElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { mockModule } from './mock-module'

type LogEntry = import('../src/features/docker/hooks/use-container-logs').LogEntry
type OperationLine = import('../src/features/docker/hooks/use-operation-stream').OperationOutputLine

const logsState: { entries: LogEntry[] } = { entries: [] }
const operationState: { lines: OperationLine[] } = { lines: [] }

await mockModule('@/features/docker/hooks/use-container-logs', () => ({
  useContainerLogs: () => ({
    entries: logsState.entries,
    connected: true,
    reconnecting: false,
    ended: null,
  }),
}))
await mockModule('@/features/docker/hooks/use-operation-stream', () => ({
  useOperationStream: () => ({
    operation: null,
    lines: operationState.lines,
    connected: true,
    ended: false,
  }),
}))

const { Code, Markdown } = await import('@/shared/components')
const { nodeText } = await import('@/shared/lib/node-text')
const { ContainerLogs } = await import('../src/features/docker/components/container-logs')
const { OperationConsole } = await import('../src/features/docker/components/operation-console')
const { EditorStartLog } = await import('../src/features/editor/components/editor-start-log')

const testI18n = i18next.createInstance()
await testI18n.init({ lng: 'cimode', fallbackLng: 'cimode' })

let root: Root | undefined
let host: HTMLElement | undefined

async function mount(ui: ReactNode) {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    root?.render(<I18nextProvider i18n={testI18n}>{ui}</I18nextProvider>)
  })
  return host
}

const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')

afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  host?.remove()
  host = undefined
  logsState.entries = []
  operationState.lines = []
  if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor)
  else delete (navigator as { clipboard?: unknown }).clipboard
})

/** Records every write instead of touching the real clipboard. */
function mockWriteText() {
  const writes: string[] = []
  Object.defineProperty(navigator, 'clipboard', {
    value: {
      writeText: (value: string) => {
        writes.push(value)
        return Promise.resolve()
      },
    },
    configurable: true,
    writable: true,
  })
  return writes
}

const copyIcons = (el: Element) =>
  [...el.querySelectorAll('button')].filter(
    (b) => b.getAttribute('aria-label') === 'common.copyCode',
  ) as HTMLButtonElement[]

function only<T>(items: T[], what: string): T {
  if (items.length !== 1) throw new Error(`expected exactly one ${what}, found ${items.length}`)
  return items[0] as T
}

async function click(button: HTMLElement) {
  await act(async () => {
    button.click()
    // writeText's promise, then the state update.
    await Promise.resolve()
    await Promise.resolve()
  })
}

// --- nodeText ------------------------------------------------------------------

test('nodeText flattens strings, numbers, arrays and nested elements, and drops the rest', () => {
  expect(nodeText('a')).toBe('a')
  expect(nodeText(42)).toBe('42')
  expect(nodeText(null)).toBe('')
  expect(nodeText(undefined)).toBe('')
  expect(nodeText(false)).toBe('')
  expect(nodeText(['a', 1, null, ['b', <span key="c">c</span>]])).toBe('a1bc')
  expect(
    nodeText(
      <code>
        x<b>y</b>z
      </code>,
    ),
  ).toBe('xyz')
})

// --- Code, inline ----------------------------------------------------------------

test('inline Code copies its own text, and the icon is named so it is not mistaken for a message copy', async () => {
  const writes = mockWriteText()
  const el = await mount(<Code>agentoo/s-3f3dc361</Code>)
  const button = only(copyIcons(el), 'copy icon')
  expect(button.getAttribute('type')).toBe('button')
  expect(button.getAttribute('title')).toBe('common.copyCode')
  expect(button.textContent).toBe('')

  await click(button)
  expect(writes).toEqual(['agentoo/s-3f3dc361'])
  expect(button.getAttribute('aria-label')).toBe('common.copied')
  // The icon adds no text of its own to the token.
  expect(el.querySelector('code')?.textContent).toBe('agentoo/s-3f3dc361')
})

test('copyValue is what gets copied when it differs from what is shown', async () => {
  const writes = mockWriteText()
  const sha = 'ef8d52493be4a92b5308cd7cb82ed6368d1135a1'
  const el = await mount(<Code copyValue={sha}>{sha.slice(0, 7)}</Code>)
  expect(el.querySelector('code')?.textContent).toBe('ef8d524')
  await click(only(copyIcons(el), 'copy icon'))
  expect(writes).toEqual([sha])
})

test('no icon when copying is switched off, or when there is nothing to copy', async () => {
  const el = await mount(
    <>
      <Code copyable={false}>—</Code>
      <Code>{''}</Code>
      <Code block copyable={false}>
        ssh-ed25519 AAAA
      </Code>
    </>,
  )
  expect(el.querySelectorAll('button')).toHaveLength(0)
})

test('a Code whose children are filled in later by cloning (as Trans does) copies them', async () => {
  const writes = mockWriteText()
  const placeholder = <Code>{''}</Code>
  const el = await mount(cloneElement(placeholder, {}, '/new'))
  await click(only(copyIcons(el), 'copy icon'))
  expect(writes).toEqual(['/new'])
})

test("the inline icon shares a no-wrap box with the text's last character only", async () => {
  // A browser may break before any inline-block; without this the icon could
  // drop to the next line on its own, away from the token it copies.
  const el = await mount(<Code>echo</Code>)
  const button = only(copyIcons(el), 'copy icon')
  const glue = button.parentElement
  expect(glue?.tagName).toBe('SPAN')
  expect(glue?.classList.contains('whitespace-nowrap')).toBe(true)
  expect(glue?.textContent).toBe('o')
})

test('the last character is a whole code point, so an astral character is not split', async () => {
  const el = await mount(<Code>{'ship 🚀'}</Code>)
  const glue = only(copyIcons(el), 'copy icon').parentElement
  expect(glue?.textContent).toBe('🚀')
  expect(el.querySelector('code')?.textContent).toBe('ship 🚀')
})

// --- Code, block -----------------------------------------------------------------

test('block Code copies the whole block, and leaves room on the right for the icon', async () => {
  const writes = mockWriteText()
  const text = 'set -euo pipefail\n  echo "folders: $n"'
  const el = await mount(<Code block>{text}</Code>)
  const button = only(copyIcons(el), 'copy icon')
  expect(button.closest('pre')).toBeNull()
  expect(el.querySelector('pre')?.classList.contains('pr-10')).toBe(true)

  await click(button)
  expect(writes).toEqual([text])
})

test('a block Code inside a clickable parent does not trigger the parent', async () => {
  mockWriteText()
  const clicks: string[] = []
  const el = await mount(
    // A stand-in for a clickable table row.
    <div onClick={() => clicks.push('row')}>
      <Code block>x</Code>
    </div>,
  )
  await click(only(copyIcons(el), 'copy icon'))
  expect(clicks).toEqual([])
})

test('Enter and Space on the icon do not reach a parent that handles them itself', async () => {
  // The shape of an idea block's text: a `role="button"` whose keydown
  // handler cancels Enter/Space and opens the editor.
  const keys: string[] = []
  const el = await mount(
    <div
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        keys.push(e.key)
        e.preventDefault()
      }}
    >
      <Code>x</Code>
    </div>,
  )
  const button = only(copyIcons(el), 'copy icon')
  for (const key of ['Enter', ' ']) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    await act(async () => {
      button.dispatchEvent(event)
    })
    expect(event.defaultPrevented).toBe(false)
  }
  expect(keys).toEqual([])
})

// --- Markdown --------------------------------------------------------------------

test('inline code in markdown carries its own icon and copies its text', async () => {
  const writes = mockWriteText()
  const el = await mount(<Markdown>{'Run `docker volume rm "$v"`, then `echo`.'}</Markdown>)
  const icons = copyIcons(el)
  expect(icons).toHaveLength(2)
  for (const icon of icons) await click(icon)
  expect(writes).toEqual(['docker volume rm "$v"', 'echo'])
})

test('a fenced block has one icon, outside the pre, and copies without the trailing newline', async () => {
  const writes = mockWriteText()
  const el = await mount(<Markdown>{'```sh\nset -euo pipefail\nnow=$(date +%s)\n```'}</Markdown>)
  const pre = only([...el.querySelectorAll('pre')], 'pre')
  // The fence's own `code` is rendered by the same override as inline code;
  // it must not get an inline icon of its own.
  expect(copyIcons(pre)).toHaveLength(0)
  const button = only(copyIcons(el), 'copy icon')
  expect(button.parentElement).toBe(pre.parentElement)
  expect(pre.classList.contains('pr-10')).toBe(true)

  await click(button)
  // mdast-util-to-hast ends a fence's text with a newline of its own; pasted
  // into a terminal, that newline would run the last line.
  expect(pre.querySelector('code')?.textContent).toBe('set -euo pipefail\nnow=$(date +%s)\n')
  expect(writes).toEqual(['set -euo pipefail\nnow=$(date +%s)'])
})

test('an empty fence gets no icon', async () => {
  const el = await mount(<Markdown>{'```\n```'}</Markdown>)
  expect(el.querySelector('pre')).not.toBeNull()
  expect(copyIcons(el)).toHaveLength(0)
})

test('the icon on inline code inside a link copies instead of following the link', async () => {
  const writes = mockWriteText()
  const el = await mount(<Markdown>{'See [`api.ts`](https://example.com/api.ts).'}</Markdown>)
  const button = only(copyIcons(el), 'copy icon')
  expect(button.closest('a')).not.toBeNull()

  // A browser runs a link's activation after the event has finished
  // dispatching, so React's `preventDefault` at the root cancels it, and
  // `defaultPrevented` once dispatch is over is the observable that matters.
  // happy-dom instead opens the URL as the event bubbles *through* the `<a>`,
  // before React's root listener has run, and would fetch example.com for
  // real — so the rendered link loses its href before the click.
  button.closest('a')?.removeAttribute('href')
  const event = new MouseEvent('click', { bubbles: true, cancelable: true })
  await act(async () => {
    button.dispatchEvent(event)
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(event.defaultPrevented).toBe(true)
  expect(writes).toEqual(['api.ts'])
})

test("the fenced block's margin moves to its wrapper, so the root's last-child reset still reaches it", async () => {
  const el = await mount(<Markdown>{'text\n\n```\nx\n```'}</Markdown>)
  const pre = el.querySelector('pre')
  const wrapper = pre?.parentElement
  expect(wrapper?.classList.contains('mb-3')).toBe(true)
  expect(pre?.classList.contains('mb-3')).toBe(false)
  // The wrapper is the markdown root's direct child.
  expect(wrapper?.parentElement?.classList.contains('wrap-anywhere')).toBe(true)
})

// --- log panes -------------------------------------------------------------------

test('container logs: no icon while empty, then one that copies every line with gap markers', async () => {
  const writes = mockWriteText()
  let el = await mount(<ContainerLogs projectId="p" containerId="c" />)
  expect(copyIcons(el)).toHaveLength(0)
  act(() => root?.unmount())
  host?.remove()

  logsState.entries = [
    { kind: 'line', id: 1, stream: 'stdout', at: null, text: 'listening on :8000' },
    { kind: 'dropped', id: 2, lines: 3 },
    { kind: 'line', id: 3, stream: 'stderr', at: null, text: 'ERROR boom' },
  ]
  el = await mount(<ContainerLogs projectId="p" containerId="c" />)
  await click(only(copyIcons(el), 'copy icon'))
  expect(writes).toEqual(['listening on :8000\ndocker.logs.dropped\nERROR boom'])
})

test('operation console: copies every output line, in order', async () => {
  const writes = mockWriteText()
  operationState.lines = [
    { seq: 0, stream: 'stdout', text: '#1 building', at: '2026-12-08T00:00:00.000Z' },
    { seq: 1, stream: 'stderr', text: '#2 failed', at: '2026-12-08T00:00:01.000Z' },
  ]
  const el = await mount(<OperationConsole projectId="p" operationId="o" onDismiss={() => {}} />)
  await click(only(copyIcons(el), 'copy icon'))
  expect(writes).toEqual(['#1 building\n#2 failed'])
})

test('editor start log: no icon with no operation, and the full output once there is one', async () => {
  const writes = mockWriteText()
  let el = await mount(<EditorStartLog operation={null} />)
  expect(copyIcons(el)).toHaveLength(0)
  act(() => root?.unmount())
  host?.remove()

  const operation = {
    id: '00000000-0000-0000-0000-000000000000',
    status: 'succeeded',
    error: null,
    createdAt: '2026-12-08T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    output: [
      { stream: 'stdout', text: 'pulling image', at: '2026-12-08T00:00:00.000Z' },
      { stream: 'stdout', text: 'started', at: '2026-12-08T00:00:01.000Z' },
    ],
  } as Parameters<typeof EditorStartLog>[0]['operation']
  el = await mount(<EditorStartLog operation={operation} />)
  await click(only(copyIcons(el), 'copy icon'))
  expect(writes).toEqual(['pulling image\nstarted'])
})
