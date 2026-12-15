// A message sent while a turn was running, as the transcript draws it
// (components/transcript.tsx's `DeliveryNote` and the prompt bubble, fed by
// lib/turns.ts):
//
//   - handed to the running turn (`steeredIntoId`): a compact user bubble inside
//     that turn's group — after its work block, before the answer — with one
//     small line that says whether the agent has read it: "Sending to the
//     running turn…" while it has not, "Added during the turn" once it has,
//     "Not read — the run was stopped" if the run ended first;
//   - never read and never handed to a turn (a different-mode message that was
//     waiting when Stop was pressed): an ordinary prompt row, same last line,
//     and no work block under it;
//   - the line moves on when the same message arrives again with a new state.
//
// English, through the app's own i18n, pinned for the reason
// tests/transcript-turn-mode.test.tsx spells out — the copy is part of what is
// asserted. The model underneath (which group a prompt joins, what it can and
// cannot own) is tests/steering.test.ts.

import { afterEach, expect, test } from 'bun:test'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { i18n } from '@/shared/i18n'
import { Transcript } from '../src/features/sessions/components/transcript'
import type { SessionTurn } from '../src/shared/api/generated/types/SessionTurn'

await i18n.changeLanguage('en')

type M = Parameters<typeof Transcript>[0]['messages'][number]

let n = 0
const T0 = Date.parse('2026-12-09T10:00:00Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

const msg = (o: Partial<M> & { type: string }): M =>
  ({
    id: `m${n}`,
    sessionId: 's',
    seq: n++,
    parentToolUseId: null,
    title: null,
    turnId: null,
    pending: false,
    delivery: null,
    steeredIntoId: null,
    payload: {},
    files: [],
    createdAt: at(n),
    ...o,
  }) as M

const prompt = (id: string, text: string, o: Partial<M> = {}) =>
  msg({ id, type: 'prompt', payload: { text }, ...o })

const steered = (id: string, delivery: 'steering' | 'delivered' | 'unread', text = `steered ${id}`) =>
  prompt(id, text, { delivery, steeredIntoId: 'p1' })

const work = (turnId: string) =>
  msg({
    type: 'assistant',
    title: 'orchestrator: reading',
    turnId,
    payload: {
      message: {
        model: 'claude-test',
        content: [{ type: 'tool_use', id: `t${n}`, name: 'Read', input: { file_path: '/work/a.ts' } }],
      },
    },
  })

const reply = (turnId: string, text: string) =>
  msg({
    id: 'answer',
    type: 'assistant',
    title: 'orchestrator: said',
    turnId,
    payload: { message: { model: 'claude-test', content: [{ type: 'text', text }] } },
  })

const result = (turnId: string) =>
  msg({ type: 'result', title: 'Turn complete', turnId, payload: { subtype: 'success' } })

const turn = (id: string, o: Partial<SessionTurn> = {}): SessionTurn => ({
  id,
  promptSeq: 0,
  startedAt: at(0),
  endedAt: null,
  outcome: null,
  detail: null,
  ...o,
})

let root: Root | undefined
let container: HTMLDivElement | undefined

async function render(
  messages: M[],
  turns: SessionTurn[],
  sessionStatus: string | null = 'running',
) {
  if (!root) {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  }
  await act(async () => {
    root?.render(
      <Transcript messages={messages} turns={turns} sessionStatus={sessionStatus} sessionId="s" />,
    )
  })
  return container as HTMLDivElement
}

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = undefined
  container?.remove()
  container = undefined
  document.body.replaceChildren()
})

const rows = (el: Element) => [...el.querySelectorAll<HTMLElement>('[data-transcript-row]')]
const notes = (el: Element) => [...el.querySelectorAll<HTMLElement>('[data-delivery]')]
const textOfRow = (row: Element | undefined) => row?.textContent ?? ''

test('a message handed to the running turn says it is on its way, in a bubble inside the turn', async () => {
  n = 0
  const el = await render([prompt('p1', 'refactor'), work('p1'), steered('p2', 'steering', 'also the docs')], [turn('p1')])

  const found = notes(el)
  expect(found).toHaveLength(1)
  expect(found[0]?.textContent).toBe('Sending to the running turn…')
  expect(found[0]?.getAttribute('data-delivery')).toBe('steering')
  // In transit: a spinner, not a check.
  expect(found[0]?.querySelector('[data-slot="spinner"]')).not.toBeNull()
  // It is the user's own bubble, saying who wrote it and what.
  const bubble = found[0]?.closest('[data-transcript-row]')
  expect(textOfRow(bubble ?? undefined)).toContain('You')
  expect(textOfRow(bubble ?? undefined)).toContain('also the docs')
})

test('it sits after the host turn’s work block and before the answer, not at the top level of the history', async () => {
  n = 0
  const messages = [
    prompt('p1', 'refactor'),
    work('p1'),
    steered('p2', 'delivered', 'also the docs'),
    reply('p1', 'All done.'),
    result('p1'),
  ]
  const el = await render(messages, [turn('p1', { endedAt: at(20), outcome: 'completed' })], 'completed')

  const order = rows(el).map((row) => {
    const text = textOfRow(row)
    if (text.includes('also the docs')) return 'steered'
    if (text.includes('All done.')) return 'answer'
    if (text.includes('refactor')) return 'host'
    return 'block'
  })
  expect(order).toEqual(['host', 'block', 'steered', 'answer'])
})

test('a message the agent has read says it was added during the turn, with no spinner', async () => {
  n = 0
  const el = await render([prompt('p1', 'go'), work('p1'), steered('p2', 'delivered')], [turn('p1')])
  const [note] = notes(el)
  expect(note?.textContent).toBe('Added during the turn')
  expect(note?.getAttribute('data-delivery')).toBe('delivered')
  expect(note?.querySelector('[data-slot="spinner"]')).toBeNull()
})

test('a message the run stopped before it read is kept, and says it was not read', async () => {
  n = 0
  const el = await render(
    [prompt('p1', 'go'), work('p1'), steered('p2', 'unread', 'never seen')],
    [turn('p1', { endedAt: at(9), outcome: 'interrupted' })],
    'idle',
  )
  const [note] = notes(el)
  expect(note?.textContent).toBe('Not read — the run was stopped')
  expect(note?.getAttribute('data-delivery')).toBe('unread')
  expect(el.textContent).toContain('never seen')
})

test('a message that was waiting behind the turn when Stop was pressed is an ordinary prompt row, not read, with no block under it', async () => {
  n = 0
  const el = await render(
    [
      prompt('p1', 'go'),
      work('p1'),
      // Written after the turn began, never read: no turn, no host.
      prompt('p2', 'a question', { delivery: 'unread', payload: { text: 'a question', mode: 'qa' } }),
    ],
    [turn('p1', { endedAt: at(9), outcome: 'interrupted' })],
    'idle',
  )

  const all = rows(el)
  const last = all.at(-1)
  expect(textOfRow(last)).toContain('a question')
  expect(textOfRow(last)).toContain('Not read — the run was stopped')
  // A prompt row of its own: the mode badge it was sent with is still there.
  expect(textOfRow(last)).toContain('Talk')
  // The only work block is the host's, above it.
  expect(all.filter((row) => row.querySelector('[data-slot="collapsible-trigger"]')).length).toBe(1)
  expect(all.indexOf(last as HTMLElement)).toBe(all.length - 1)
})

test('a steered message has no mode badge of its own — it went into its host’s', async () => {
  n = 0
  const el = await render(
    [prompt('p1', 'go'), work('p1'), steered('p2', 'steering', 'question?')],
    [turn('p1')],
  )
  const bubble = notes(el)[0]?.closest('[data-transcript-row]')
  expect(bubble?.querySelector('[data-slot="badge"]')).toBeNull()
})

test('the same message arriving again moves its line on: steering, then delivered', async () => {
  n = 0
  const host = prompt('p1', 'go')
  const w = work('p1')
  const sent = steered('p2', 'steering')
  let el = await render([host, w, sent], [turn('p1')])
  expect(notes(el).map((x) => x.textContent)).toEqual(['Sending to the running turn…'])

  el = await render([host, w, { ...sent, delivery: 'delivered' } as M], [turn('p1')])
  expect(notes(el).map((x) => x.textContent)).toEqual(['Added during the turn'])
  // One bubble throughout, not a second one beside the first.
  expect(notes(el)).toHaveLength(1)
})

test('an ordinary prompt has no delivery line at all', async () => {
  n = 0
  const el = await render([prompt('p1', 'go'), work('p1')], [turn('p1')])
  expect(notes(el)).toEqual([])
})

test('a message that got its own turn after all (the turn ended as it arrived) is an ordinary prompt with its own block', async () => {
  n = 0
  // delivery null, steeredIntoId null, normal turn columns: nothing special.
  const messages = [
    prompt('p1', 'first'),
    work('p1'),
    reply('p1', 'ok'),
    result('p1'),
    prompt('p2', 'arrived as it ended'),
    msg({ ...work('p2'), turnId: 'p2' }),
  ]
  const el = await render(
    messages,
    [turn('p1', { endedAt: at(5), outcome: 'completed' }), turn('p2', { startedAt: at(6) })],
    'running',
  )
  expect(notes(el)).toEqual([])
  expect(rows(el).filter((row) => row.querySelector('[data-slot="collapsible-trigger"]')).length).toBeGreaterThanOrEqual(1)
  expect(el.textContent).toContain('arrived as it ended')
})
