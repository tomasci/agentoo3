// Empty thinking rows on the session page. Rows stored before the backend
// stopped titling an empty thinking block still carry an "<agent>: thinking"
// title; with nothing readable in them they used to expand onto the raw-JSON
// fallback. `buildTranscript` now drops an assistant message whose content is
// a NON-EMPTY array made up only of `redacted_thinking` blocks and `thinking`
// blocks whose `thinking` is missing, not a string, or blank — and nothing
// else. `thinkingOf` drops blank blocks, so a mixed message shows only the
// readable text under a single "Thinking" header.
//
// The predicate is private, so it is exercised through `buildTranscript`
// (the data shape) and through the rendered `Transcript` (what a reader
// sees). The render half uses a private `cimode` i18next instance, as
// tests/transcript-copy-markdown.test.tsx does: the "Thinking" header is
// asserted as its raw key, `sessions.transcript.thinking`.

import { afterEach, expect, test } from 'bun:test'
import i18next from 'i18next'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { Transcript } from '../src/features/sessions/components/transcript'
import { buildTranscript, thinkingOf } from '../src/features/sessions/lib/transcript'

type M = Parameters<typeof Transcript>[0]['messages'][number]

let n = 0
const msg = (o: Partial<M> & { type: string }): M =>
  ({
    id: `m${n}`,
    sessionId: 's1',
    seq: n++,
    parentToolUseId: null,
    title: null,
    pending: false,
    payload: {},
    files: [],
    createdAt: '2026-12-06T10:00:00.000Z',
    ...o,
  }) as M

/** An assistant row titled the way the old backend titled a thinking step. */
const thinkingRow = (content: unknown, o: Partial<M> = {}) =>
  msg({
    type: 'assistant',
    title: 'orchestrator: thinking',
    payload: { message: { role: 'assistant', content } },
    ...o,
  })

const SIG = 'EqQBCkYIBxgCKkBsig'
const titles = (nodes: ReturnType<typeof buildTranscript>) =>
  nodes.map((x) => (x.kind === 'event' ? x.message.title : x.kind))

// --- 1. the predicate, through buildTranscript ---------------------------------

const HIDDEN: [name: string, content: unknown[]][] = [
  ['an empty-string thinking block (signature only)', [{ type: 'thinking', thinking: '', signature: SIG }]],
  ['a whitespace-only thinking block', [{ type: 'thinking', thinking: '  \n\t ', signature: SIG }]],
  ['a thinking block with no `thinking` field', [{ type: 'thinking', signature: SIG }]],
  ['a thinking block whose `thinking` is a number', [{ type: 'thinking', thinking: 42 }]],
  ['a thinking block whose `thinking` is null', [{ type: 'thinking', thinking: null }]],
  ['a thinking block whose `thinking` is an object', [{ type: 'thinking', thinking: { t: 'x' } }]],
  ['a redacted_thinking block', [{ type: 'redacted_thinking', data: 'opaque' }]],
  [
    'redacted_thinking plus blank thinking',
    [
      { type: 'redacted_thinking', data: 'opaque' },
      { type: 'thinking', thinking: '', signature: SIG },
    ],
  ],
  [
    'several blank thinking blocks',
    [
      { type: 'thinking', thinking: '' },
      { type: 'thinking', thinking: ' ' },
    ],
  ],
]

for (const [name, content] of HIDDEN) {
  test(`hidden: an assistant message holding only ${name}`, () => {
    n = 0
    const nodes = buildTranscript([
      msg({ type: 'assistant', title: 'orchestrator: before', payload: {} }),
      thinkingRow(content),
      msg({ type: 'assistant', title: 'orchestrator: after', payload: {} }),
    ])
    expect(titles(nodes)).toEqual(['orchestrator: before', 'orchestrator: after'])
  })
}

const KEPT: [name: string, content: unknown][] = [
  ['readable thinking', [{ type: 'thinking', thinking: 'Clean tree.', signature: SIG }]],
  [
    'blank thinking plus text',
    [
      { type: 'thinking', thinking: '', signature: SIG },
      { type: 'text', text: 'Done.' },
    ],
  ],
  [
    'blank thinking plus a tool_use',
    [
      { type: 'thinking', thinking: '', signature: SIG },
      { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'ls' } },
    ],
  ],
  [
    'redacted_thinking plus text',
    [
      { type: 'redacted_thinking', data: 'opaque' },
      { type: 'text', text: 'Done.' },
    ],
  ],
  ['an empty content array', []],
  ['content as a plain string', 'just words'],
  ['only an unrecognised block type', [{ type: 'image', source: {} }]],
  ['a null block', [null]],
]

for (const [name, content] of KEPT) {
  test(`kept: an assistant message with ${name}`, () => {
    n = 0
    const nodes = buildTranscript([thinkingRow(content)])
    expect(titles(nodes)).toEqual(['orchestrator: thinking'])
  })
}

test('kept: an assistant message with no content array at all (payload {})', () => {
  n = 0
  const nodes = buildTranscript([
    msg({ type: 'assistant', title: 'orchestrator: thinking', payload: {} }),
    msg({ type: 'assistant', title: 'orchestrator: no message', payload: { message: {} } }),
  ])
  expect(titles(nodes)).toEqual(['orchestrator: thinking', 'orchestrator: no message'])
})

test("a hidden subagent message whose group isn't in the window leaves no partial group", () => {
  n = 0
  const nodes = buildTranscript([
    msg({ type: 'prompt', payload: { text: 'go' } }),
    thinkingRow([{ type: 'thinking', thinking: '', signature: SIG }], {
      parentToolUseId: 'tu-gone',
      title: 'architect: thinking',
    }),
  ])
  expect(nodes.map((x) => x.kind)).toEqual(['prompt'])
  expect(nodes.some((x) => x.kind === 'task')).toBe(false)
})

test('a partial group still forms for a visible sibling, holding only that sibling', () => {
  n = 0
  const nodes = buildTranscript([
    thinkingRow([{ type: 'redacted_thinking', data: 'opaque' }], {
      parentToolUseId: 'tu-gone',
      title: 'architect: thinking',
    }),
    msg({
      type: 'assistant',
      parentToolUseId: 'tu-gone',
      title: 'architect: reading',
      payload: { message: { content: [{ type: 'text', text: 'reading' }] } },
    }),
  ])
  expect(nodes).toHaveLength(1)
  const [group] = nodes
  if (group?.kind !== 'task') throw new Error('expected a partial task group')
  expect(group.partial).toBe(true)
  expect(titles(group.children)).toEqual(['architect: reading'])
})

test('inside a real task group a hidden child is dropped and its siblings stay', () => {
  n = 0
  const nodes = buildTranscript([
    msg({
      type: 'system',
      title: 'architect: design',
      payload: {
        subtype: 'task_started',
        task_id: 't1',
        tool_use_id: 'tu1',
        subagent_type: 'architect',
        description: 'design',
      },
    }),
    thinkingRow([{ type: 'thinking', thinking: '' }], {
      parentToolUseId: 'tu1',
      title: 'architect: thinking',
    }),
    msg({ type: 'assistant', parentToolUseId: 'tu1', title: 'architect: writing' }),
  ])
  expect(nodes).toHaveLength(1)
  const [group] = nodes
  if (group?.kind !== 'task') throw new Error('expected a task group')
  expect(group.partial).toBe(false)
  expect(titles(group.children)).toEqual(['architect: writing'])
})

// --- 2. thinkingOf --------------------------------------------------------------

test('thinkingOf drops a blank block and keeps the readable one', () => {
  const m = thinkingRow([
    { type: 'thinking', thinking: '', signature: SIG },
    { type: 'thinking', thinking: 'Check the lockfile.' },
  ])
  expect(thinkingOf(m)).toBe('Check the lockfile.')
})

test('thinkingOf joins readable blocks around a whitespace-only one with a single blank line', () => {
  const m = thinkingRow([
    { type: 'thinking', thinking: 'first' },
    { type: 'thinking', thinking: '   ' },
    { type: 'thinking', thinking: 'second' },
  ])
  expect(thinkingOf(m)).toBe('first\n\nsecond')
})

test('thinkingOf is empty when every block is blank', () => {
  expect(thinkingOf(thinkingRow([{ type: 'thinking', thinking: ' \n ' }]))).toBe('')
})

// --- 3. through the rendered Transcript -----------------------------------------

const testI18n = i18next.createInstance()
await testI18n.init({ lng: 'cimode', fallbackLng: 'cimode' })

let root: Root | undefined
let host: HTMLElement | undefined

afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  host?.remove()
  host = undefined
})

async function render(messages: M[]) {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={testI18n}>
        <Transcript messages={messages} sessionId="s1" />
      </I18nextProvider>,
    )
  })
  // Open every disclosure so a row's body (thinking, or the JSON fallback) is in the DOM.
  for (let pass = 0; pass < 5; pass++) {
    const shut = [
      ...host.querySelectorAll('button[data-slot="collapsible-trigger"][aria-expanded="false"]'),
    ] as HTMLElement[]
    if (shut.length === 0) break
    for (const b of shut) await act(async () => b.click())
  }
  return host
}

const rows = (el: Element) => [...el.querySelectorAll('[data-transcript-row]')]
/** Thinking is a step of its own in a work block's trace, labelled "Thought"
 *  (or "Thought for Ns"); this counts those rows. Under cimode the label is
 *  its key, and the row's trigger carries it whole as its title. */
const headerCount = (el: Element) =>
  [...el.querySelectorAll('li button[data-slot="collapsible-trigger"]')].filter((b) =>
    (b.getAttribute('title') ?? '').startsWith('sessions.work.step.thought'),
  ).length

test('rendered: an empty-thinking message shows no row and no JSON dump', async () => {
  n = 0
  const el = await render([
    thinkingRow([{ type: 'thinking', thinking: '', signature: SIG }]),
    thinkingRow([{ type: 'redacted_thinking', data: 'opaque-redacted' }], {
      parentToolUseId: 'tu-gone',
      title: 'architect: thinking',
    }),
  ])
  expect(rows(el)).toHaveLength(0)
  expect(el.textContent ?? '').not.toContain('orchestrator: thinking')
  expect(el.textContent ?? '').not.toContain(SIG)
  expect(el.textContent ?? '').not.toContain('opaque-redacted')
  expect(el.textContent ?? '').not.toContain('"signature"')
})

test('rendered: readable thinking still shows its THINKING block with the text', async () => {
  n = 0
  const el = await render([thinkingRow([{ type: 'thinking', thinking: 'Clean tree.', signature: SIG }])])
  expect(rows(el)).toHaveLength(1)
  expect(headerCount(el)).toBe(1)
  expect(el.textContent ?? '').toContain('Clean tree.')
  expect(el.textContent ?? '').not.toContain('"signature"')
})

test('rendered: blank plus readable thinking shows one THINKING header over only the readable text', async () => {
  n = 0
  const el = await render([
    thinkingRow([
      { type: 'thinking', thinking: '', signature: SIG },
      { type: 'thinking', thinking: 'Only this.' },
    ]),
  ])
  expect(rows(el)).toHaveLength(1)
  expect(headerCount(el)).toBe(1)
  expect(el.textContent ?? '').toContain('Only this.')
})

test('rendered: blank thinking plus text shows the text and no THINKING header', async () => {
  n = 0
  const el = await render([
    thinkingRow([
      // Whitespace, not '': a non-empty blank string is what would slip a header through.
      { type: 'thinking', thinking: '  \n ', signature: SIG },
      { type: 'text', text: 'Visible words.' },
    ]),
  ])
  expect(rows(el)).toHaveLength(1)
  expect(headerCount(el)).toBe(0)
  expect(el.textContent ?? '').toContain('Visible words.')
  expect(el.textContent ?? '').not.toContain('"signature"')
})

test('rendered: a message with no content array still reaches the JSON fallback', async () => {
  n = 0
  const el = await render([
    msg({ type: 'assistant', title: 'orchestrator: odd', payload: { odd: 'shape-marker' } }),
  ])
  expect(rows(el)).toHaveLength(1)
  expect(el.textContent ?? '').toContain('"odd": "shape-marker"')
})
