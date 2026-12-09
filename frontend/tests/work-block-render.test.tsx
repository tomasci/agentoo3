// The work block as a reader meets it: collapsed under the prompt, opened
// while the turn is still running, rows opened on their own, new steps
// streaming in underneath — and the same block, in the same open state, once
// the turn ends. Rendered through `Transcript` with the props the session page
// passes, re-rendered the way the stream re-renders it (a longer message list,
// a newer turn report), so what is pinned is what survives a live update.

import { afterEach, expect, test } from 'bun:test'
import i18next from 'i18next'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import type { SessionTurn } from '../src/shared/api/generated/types/SessionTurn'
import { Transcript } from '../src/features/sessions/components/transcript'
import { forgetOpenState, TRACE_WINDOW } from '../src/features/sessions/components/work-block'
import type { SessionMessage } from '../src/features/sessions/hooks/use-sessions'

// Keys, not copy: every assertion below names the string it expects by key.
const cimode = i18next.createInstance()
await cimode.init({ lng: 'cimode', fallbackLng: 'cimode' })

let n = 0
const T0 = Date.parse('2026-12-09T10:00:00Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

const msg = (o: Partial<SessionMessage> & { type: string }): SessionMessage =>
  ({
    id: `m${n}`,
    sessionId: 'sess',
    seq: n++,
    parentToolUseId: null,
    title: null,
    turnId: 'p1',
    pending: false,
    payload: {},
    files: [],
    createdAt: at(n),
    ...o,
  }) as SessionMessage

const call = (id: string, name: string, input: unknown) =>
  msg({
    type: 'assistant',
    title: `orchestrator: ${name}`,
    payload: { message: { content: [{ type: 'tool_use', id, name, input }] } },
  })
const answerOf = (id: string, content: string, isError = false) =>
  msg({
    type: 'user',
    payload: {
      message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
    },
  })

const running: SessionTurn = {
  id: 'p1',
  promptSeq: 0,
  startedAt: at(0),
  endedAt: null,
  outcome: null,
  detail: null,
}

let root: Root | undefined
let host: HTMLElement | undefined

afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  host?.remove()
  host = undefined
  forgetOpenState()
})

async function mount(
  messages: SessionMessage[],
  turns: SessionTurn[],
  status: string,
  extra: { onLoadOlder?: () => void } = {},
) {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await rerender(messages, turns, status, extra)
  return host
}

async function rerender(
  messages: SessionMessage[],
  turns: SessionTurn[],
  status: string,
  extra: { onLoadOlder?: () => void } = {},
) {
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={cimode}>
        <Transcript
          messages={messages}
          turns={turns}
          sessionStatus={status}
          workingDir="/work"
          sessionId="sess"
          {...extra}
        />
      </I18nextProvider>,
    )
  })
}

const block = (el: Element) => {
  const found = el.querySelector('[data-work-block]')
  if (!found) throw new Error('no work block')
  return found as HTMLElement
}
const header = (el: Element) =>
  block(el).querySelector(':scope > button[data-slot="collapsible-trigger"]') as HTMLElement
/** A trace row's trigger, by its label (which the trigger carries as title). */
const rowTrigger = (el: Element, label: string) => {
  const found = [...el.querySelectorAll('li button[data-slot="collapsible-trigger"]')].find(
    (b) => b.getAttribute('title') === label,
  )
  if (!found) throw new Error(`no trace row labelled ${JSON.stringify(label)}`)
  return found as HTMLElement
}
const isOpen = (trigger: HTMLElement) => trigger.getAttribute('aria-expanded') === 'true'
const click = (el: HTMLElement) => act(async () => el.click())

const base = () => {
  n = 0
  return [
    msg({ id: 'p1', type: 'prompt', turnId: null, payload: { text: 'add rate limiting' } }),
    call('r1', 'Read', { file_path: '/work/src/router.ts' }),
    answerOf('r1', 'one\ntwo\n'),
  ]
}

// --- collapsed by default, and what the header says --------------------------------

test('the block starts collapsed under the prompt, saying it is working and on what', async () => {
  const messages = [...base(), call('b1', 'Bash', { command: 'npm test -- auth' })]
  const el = await mount(messages, [running], 'running')

  expect(isOpen(header(el))).toBe(false)
  expect(block(el).getAttribute('data-work-block')).toBe('running')
  // Nothing of the trace is mounted while closed.
  expect(block(el).querySelectorAll('li')).toHaveLength(0)
  const text = header(el).textContent ?? ''
  expect(text).toContain('sessions.work.working')
  // The current step, as the row would label it: a command is itself.
  expect(text).toContain('npm test -- auth')
  expect(text).toContain('sessions.work.steps')
})

test('a finished block says how long it worked and what it amounted to', async () => {
  const messages = [
    ...base(),
    call('e1', 'Edit', { file_path: '/work/src/router.ts', old_string: 'a', new_string: 'b\nc' }),
    answerOf('e1', 'ok'),
    msg({
      type: 'assistant',
      title: 'orchestrator: Done.',
      payload: { message: { content: [{ type: 'text', text: '## Done\n\n- limited' }] } },
    }),
    msg({ type: 'result', title: 'Turn complete', payload: { subtype: 'success' } }),
  ]
  const el = await mount(
    messages,
    [{ ...running, endedAt: at(134), outcome: 'completed' }],
    'completed',
  )
  expect(block(el).getAttribute('data-work-block')).toBe('finished')
  const text = header(el).textContent ?? ''
  expect(text).toContain('sessions.work.workedFor')
  expect(text).toContain('sessions.work.steps')
  expect(text).toContain('sessions.work.files')
  expect(text).toContain('+2 −1')

  // The answer is below the block, as markdown, outside it.
  const rows = [...el.querySelectorAll('[data-transcript-row]')]
  expect(rows).toHaveLength(3)
  const answer = rows[2] as HTMLElement
  expect(answer.querySelector('h2')?.textContent).toBe('Done')
  expect(block(el).contains(answer)).toBe(false)
})

// --- open while running, and steps keep arriving -----------------------------------

test('opened while running, new steps appear in place and nothing that was open closes', async () => {
  const first = [...base(), call('b1', 'Bash', { command: 'npm test' })]
  const el = await mount(first, [running], 'running')

  await click(header(el))
  expect(isOpen(header(el))).toBe(true)
  // The step still waiting on its result shows as in progress.
  const pending = rowTrigger(el, 'npm test')
  expect(pending.querySelector('[data-slot="spinner"]')).not.toBeNull()

  // Two rows open at once: opening the second does not close the first.
  await click(rowTrigger(el, 'sessions.work.step.read'))
  await click(rowTrigger(el, 'npm test'))
  expect(isOpen(rowTrigger(el, 'sessions.work.step.read'))).toBe(true)
  expect(isOpen(rowTrigger(el, 'npm test'))).toBe(true)
  const readRow = rowTrigger(el, 'sessions.work.step.read').closest('li') as HTMLElement

  // The stream delivers the result and a new step.
  const more = [
    ...first,
    answerOf('b1', 'Exit code 1\n2 failed', true),
    call('e1', 'Edit', { file_path: '/work/src/rateLimit.ts', old_string: 'x', new_string: 'y' }),
  ]
  await rerender(more, [running], 'running')

  expect(isOpen(header(el))).toBe(true)
  expect(isOpen(rowTrigger(el, 'sessions.work.step.read'))).toBe(true)
  expect(isOpen(rowTrigger(el, 'npm test'))).toBe(true)
  // The same element, not a new one rendered over it.
  expect(rowTrigger(el, 'sessions.work.step.read').closest('li')).toBe(readRow)
  // The test run settled as a failure; the new edit is the step in flight.
  const test = rowTrigger(el, 'npm test')
  expect(test.querySelector('[data-slot="spinner"]')).toBeNull()
  expect(test.textContent).toContain('sessions.work.meta.failed')
  expect(rowTrigger(el, 'sessions.work.step.edit').querySelector('[data-slot="spinner"]')).not.toBeNull()
  expect(block(el).querySelectorAll(':scope li')).toHaveLength(3)
})

test('when the turn ends, the same block switches state in place and stays open', async () => {
  const messages = [...base()]
  const el = await mount(messages, [running], 'running')
  await click(header(el))
  await click(rowTrigger(el, 'sessions.work.step.read'))
  const before = block(el)

  await rerender(
    [...messages, msg({ type: 'result', title: 'Turn complete', payload: { subtype: 'success' } })],
    [{ ...running, endedAt: at(20), outcome: 'completed' }],
    'completed',
  )
  expect(block(el)).toBe(before)
  expect(block(el).getAttribute('data-work-block')).toBe('finished')
  expect(isOpen(header(el))).toBe(true)
  expect(isOpen(rowTrigger(el, 'sessions.work.step.read'))).toBe(true)
  // And it can still be closed and opened again.
  await click(header(el))
  expect(isOpen(header(el))).toBe(false)
  await click(header(el))
  expect(isOpen(header(el))).toBe(true)
})

test('a block and its rows reopen as they were after the page remounts', async () => {
  const messages = base()
  const el = await mount(messages, [running], 'running')
  await click(header(el))
  await click(rowTrigger(el, 'sessions.work.step.read'))

  // Leaving the session (another tab) unmounts the page; coming back mounts it anew.
  act(() => root?.unmount())
  host?.remove()
  const again = await mount(messages, [running], 'running')
  expect(isOpen(header(again))).toBe(true)
  expect(isOpen(rowTrigger(again, 'sessions.work.step.read'))).toBe(true)
})

// --- what is never inside the block -----------------------------------------------

test('a fatal error and a runner notice are in the feed, readable without opening anything', async () => {
  const messages = [
    ...base(),
    msg({ type: 'notice', title: 'n', payload: { type: 'notice', message: 'Re-running it (1 of 3).' } }),
    msg({ type: 'error', title: 'Turn failed: x', payload: { type: 'error', message: 'The CLI died.' } }),
  ]
  const el = await mount(
    messages,
    [{ ...running, endedAt: at(9), outcome: 'failed', detail: 'The CLI died.' }],
    'failed',
  )
  expect(isOpen(header(el))).toBe(false)
  expect(block(el).getAttribute('data-work-block')).toBe('failed')
  expect(header(el).textContent).toContain('sessions.work.failedAfter')
  expect(header(el).textContent).toContain('The CLI died.')

  const alerts = [...el.querySelectorAll('[data-slot="alert"]')] as HTMLElement[]
  expect(alerts.map((a) => a.textContent)).toEqual(['Re-running it (1 of 3).', 'The CLI died.'])
  for (const alert of alerts) expect(block(el).contains(alert)).toBe(false)
})

// --- details ------------------------------------------------------------------------

test('an opened edit shows its patch; an opened command shows what it ran and returned', async () => {
  const messages = [
    ...base(),
    call('e1', 'Edit', { file_path: '/work/src/a.ts', old_string: 'x', new_string: 'y' }),
    msg({
      type: 'user',
      payload: {
        message: { content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }] },
        tool_use_result: {
          structuredPatch: [
            { oldStart: 3, oldLines: 2, newStart: 3, newLines: 2, lines: [' keep', '-x', '+y'] },
          ],
        },
      },
    }),
    call('b1', 'Bash', { command: 'git status' }),
    answerOf('b1', 'nothing to commit'),
  ]
  const el = await mount(messages, [{ ...running, endedAt: at(9), outcome: 'completed' }], 'completed')
  await click(header(el))
  await click(rowTrigger(el, 'sessions.work.step.edit'))
  await click(rowTrigger(el, 'git status'))

  const edit = rowTrigger(el, 'sessions.work.step.edit').closest('li') as HTMLElement
  expect(edit.textContent).toContain('@@ -3,2 +3,2 @@')
  const lines = [...edit.querySelectorAll('[data-fixed-tone] .bg-primary\\/10, [data-fixed-tone] .bg-destructive\\/10')]
  expect(lines.map((l) => l.textContent)).toEqual(['-x', '+y'])

  const bash = rowTrigger(el, 'git status').closest('li') as HTMLElement
  const pres = [...bash.querySelectorAll('pre')].map((p) => p.textContent)
  expect(pres).toEqual(['git status', 'nothing to commit'])
})

test('a long result is clamped behind "show more" until asked for', async () => {
  const long = 'line\n'.repeat(2000)
  const messages = [...base(), call('b1', 'Bash', { command: 'cat big.log' }), answerOf('b1', long)]
  const el = await mount(messages, [{ ...running, endedAt: at(9), outcome: 'completed' }], 'completed')
  await click(header(el))
  await click(rowTrigger(el, 'cat big.log'))
  const row = rowTrigger(el, 'cat big.log').closest('li') as HTMLElement
  const pre = () => [...row.querySelectorAll('pre')].at(-1)?.textContent ?? ''
  expect(pre().length).toBeLessThan(long.length)
  const more = [...row.querySelectorAll('button')].find((b) => b.textContent === 'sessions.transcript.showMore')
  if (!more) throw new Error('no show-more control')
  await click(more)
  expect(pre()).toBe(long)
})

// --- long traces -------------------------------------------------------------------

test('a trace longer than the window renders its newest rows, with the rest one click away', async () => {
  n = 0
  const messages: SessionMessage[] = [
    msg({ id: 'p1', type: 'prompt', turnId: null, payload: { text: 'go' } }),
  ]
  const total = TRACE_WINDOW + 25
  for (let i = 0; i < total; i++) {
    messages.push(call(`r${i}`, 'Read', { file_path: `/work/f${i}.ts` }))
    messages.push(answerOf(`r${i}`, 'x'))
  }
  const el = await mount(messages, [{ ...running, endedAt: at(9999), outcome: 'completed' }], 'completed')
  await click(header(el))
  expect(block(el).querySelectorAll('li')).toHaveLength(TRACE_WINDOW)
  const earlier = [...block(el).querySelectorAll('button')].find(
    (b) => b.textContent === 'sessions.work.showEarlier',
  )
  if (!earlier) throw new Error('no show-earlier control')
  await click(earlier)
  expect(block(el).querySelectorAll('li')).toHaveLength(total)
})

// --- a turn that started above the loaded window -----------------------------------

test('a block whose turn started above the window offers to load the rest', async () => {
  n = 40
  const messages = [call('r1', 'Read', { file_path: '/work/a.ts' }), answerOf('r1', 'x')]
  let asked = 0
  const el = await mount(messages, [{ ...running, promptSeq: 3 }], 'running', {
    onLoadOlder: () => {
      asked++
    },
  })
  expect(header(el).textContent).toContain('sessions.work.stepsAtLeast')
  await click(header(el))
  expect(block(el).textContent).toContain('sessions.work.earlierNotLoaded')
  const load = [...block(el).querySelectorAll('button')].find(
    (b) => b.textContent === 'sessions.work.loadEarlier',
  )
  if (!load) throw new Error('no load-earlier control')
  await click(load)
  expect(asked).toBe(1)
})
