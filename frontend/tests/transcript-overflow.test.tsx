// The horizontal-overflow fix, tested at the only two levels this environment
// can actually judge it at.
//
// happy-dom performs no layout — `getBoundingClientRect` is zeros, no
// stylesheet is ever applied — so "the transcript does not scroll sideways at
// 360px" is NOT provable here, and nothing below pretends otherwise. What is
// provable is:
//
//   1. The rendered markup: every code block the transcript emits is the
//      wrapping kind rather than the horizontally-scrolling kind. That is a
//      property of `transcript.tsx`, not of the layout engine, and it is the
//      one the fix depends on for the widest content a session produces (a
//      Bash result, a JSON tool input) — a `<Code block>` without `wrap` is a
//      `white-space: pre` box, and its own `overflow-x: auto` is then the only
//      thing between it and the page.
//   2. The `data-transcript-row` contract, which is a live selector in
//      session-page.tsx's scroll compensation: on every top-level row, in
//      document order, and on nothing nested.
//   3. Declarations, as invariants over the rendered tree rather than a
//      stylesheet. Restating a single rule would be worthless, so this is an
//      invariant over *every* `grid` class the fixture renders, whether or
//      not it existed when this was written — which is what makes it able to
//      catch the next grid somebody adds without the fix.
//
// Not covered here, and not coverable here: whether `minmax(0, 1fr)` is
// sufficient for a given item (a grid item keeps `min-width: auto`, so content
// with a large min-content size still overflows the track), whether a nested
// scroll container contributes zero to an ancestor's min-content size, and
// anything about Collapsible's `overflow: hidden` clipping rather than
// scrolling. Those need a real engine.

import { expect, test } from 'bun:test'
import i18next from 'i18next'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { buildTranscript } from '../src/features/sessions/lib/transcript'
import { buildFeed } from '../src/features/sessions/lib/turns'
import { Transcript } from '../src/features/sessions/components/transcript'
import en from '../src/shared/i18n/locales/en.json'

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
    createdAt: '2026-09-04T10:00:00.000Z',
    ...o,
  }) as M

const text = (t: string) => ({ message: { content: [{ type: 'text', text: t }] } })

/** A single unbroken token — the shape of content that has no wrap
 *  opportunity at all: a path, a hash, a base64 blob. */
const LONG_TOKEN = `/very/long/${'segment'.repeat(40)}/path.txt`

/**
 * One turn that reaches every branch of the transcript that can hold wide
 * content, because "no `<Code block>` without `wrap`" is only worth asserting
 * over a tree that actually renders all of them:
 *
 *   ToolInput      object -> DefinitionList(stacked) -> Code per value
 *   ToolInput      non-object -> Code
 *   ToolInput      {} -> the no-arguments note, no Code at all
 *   ToolResultView plain -> Code
 *   ToolResultView is_error -> Alert wrapping the same Code
 *   MessageBody    unrecognised payload -> Code dump
 *   task           local_bash -> the command block -> Code
 *   answer         markdown -> react-markdown's own <pre>, which is a
 *                  different box with different rules (see the last test)
 */
const turn = (): M[] => {
  n = 0
  return [
    msg({ type: 'prompt', payload: { text: `look at ${LONG_TOKEN}` } }),
    msg({
      type: 'assistant',
      title: 'orchestrator: running tools',
      payload: {
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'tu-obj',
              // The MCP naming scheme: one unbroken token, up to 128 chars.
              name: 'mcp__some_server__do_a_thing_with_a_really_long_name',
              input: { command: `cat ${LONG_TOKEN}`, timeout: 120 },
            },
            { type: 'tool_use', id: 'tu-arr', name: 'ArrayInput', input: ['a', LONG_TOKEN] },
            { type: 'tool_use', id: 'tu-err', name: 'Bash', input: { command: 'false' } },
            { type: 'tool_use', id: 'tu-none', name: 'ListAgents', input: {} },
          ],
        },
      },
    }),
    msg({
      type: 'user',
      payload: {
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tu-obj', content: `ok ${LONG_TOKEN}` },
            { type: 'tool_result', tool_use_id: 'tu-err', content: LONG_TOKEN, is_error: true },
          ],
        },
      },
    }),
    msg({
      type: 'system',
      title: 'shell',
      payload: {
        subtype: 'task_started',
        task_id: 't-bash',
        tool_use_id: 'tu-bash',
        task_type: 'local_bash',
        description: `sleep 60 && cat ${LONG_TOKEN}`,
      },
    }),
    msg({
      type: 'system',
      title: 'architect: design the runner',
      payload: {
        subtype: 'task_started',
        task_id: 't1',
        tool_use_id: 'tu1',
        subagent_type: 'architect',
        description: 'design the runner',
        prompt: 'Design it.',
      },
    }),
    msg({
      type: 'assistant',
      parentToolUseId: 'tu1',
      title: 'nested step',
      payload: text('inner'),
    }),
    msg({
      type: 'system',
      parentToolUseId: 'tu1',
      title: 'scout: look around',
      payload: {
        subtype: 'task_started',
        task_id: 't2',
        tool_use_id: 'tu2',
        subagent_type: 'scout',
        description: 'look around',
        prompt: 'Look.',
      },
    }),
    // Nothing MessageBody recognises: the JSON dump branch.
    msg({ type: 'assistant', title: 'mystery', payload: { unrecognised: LONG_TOKEN } }),
    msg({
      type: 'assistant',
      title: 'orchestrator: replying',
      payload: text(
        [
          'done — see the table and the fence below.',
          '',
          '| column | value |',
          '| --- | --- |',
          `| path | ${LONG_TOKEN} |`,
          '',
          '```sh',
          `cat ${LONG_TOKEN}`,
          '```',
        ].join('\n'),
      ),
    }),
    msg({ type: 'result', title: 'Turn complete', payload: { subtype: 'success' } }),
  ]
}

async function render(messages: M[]) {
  const container = document.createElement('div')
  document.body.append(container)
  await act(async () => {
    createRoot(container).render(<Transcript messages={messages} sessionId="s1" />)
  })
  return container
}

const triggers = (el: Element) =>
  [...el.querySelectorAll('button[data-slot="collapsible-trigger"]')] as HTMLElement[]

/** Collapsible unmounts its body on exit, so nothing inside a task or event row
 *  exists in the DOM until it is opened — and a nested group only appears once
 *  its parent is open, hence the passes. */
async function openAll(container: Element) {
  for (let pass = 0; pass < 5; pass++) {
    const shut = triggers(container).filter((b) => b.getAttribute('aria-expanded') === 'false')
    if (shut.length === 0) return
    for (const b of shut) await act(async () => b.click())
  }
  throw new Error('disclosures did not settle open')
}

const grid = (container: Element) => {
  const el = container.firstElementChild
  if (!el) throw new Error('nothing rendered')
  return el
}

// --- 1. every code block the transcript emits is the wrapping kind ------------

/**
 * `ui/shared` Tailwind classes are literal strings in this DOM (unlike the
 * CSS-module classes the pre-shadcn design system resolved to nothing under
 * `bun test`), so the wrapping vs. scrolling `<pre>` kinds can be told apart
 * by their own rendered classes rather than a module-scoped one.
 * `Code`'s own `<pre>` never sits in a box carrying `mb-3`; react-markdown's
 * fenced-code override always does (`markdown.tsx`'s own `pre` component
 * moved that margin onto the wrapper that also holds its copy icon) — the
 * one class neither ever needs to share.
 */
const isMarkdownPre = (pre: Element) => pre.parentElement?.classList.contains('mb-3') === true
const codeBlocks = (container: Element) =>
  [...container.querySelectorAll('pre')].filter((pre) => !isMarkdownPre(pre))
const markdownPres = (container: Element) => [...container.querySelectorAll('pre')].filter(isMarkdownPre)

test('the fixture reaches every Code site the transcript has', async () => {
  // Guards the two tests below: they assert a property of a set, and a set that
  // silently stopped being populated would pass them without testing anything.
  // Eight `Code` blocks, every one inside the turn's work block: two
  // tool-input object values (the MCP call's command and timeout), the
  // failing Bash call's command, one array input, two results (plain and
  // is_error), the shell command, and the `mystery` message's payload dump.
  // The turn's `result` used to add a ninth (a dump of its payload); it is
  // bookkeeping, not a step, and no longer renders at all.
  const container = await render(turn())
  await openAll(container)
  const blocks = codeBlocks(container)
  expect(blocks.length).toBe(8)
  expect(blocks.every((pre) => pre.closest('[data-work-block]'))).toBe(true)
  // And the no-arguments branch rendered its note instead of an eighth.
  expect(container.textContent ?? '').toMatch(/noArguments|no arguments/i)
})

test('no code block in the transcript is left to scroll horizontally', async () => {
  const container = await render(turn())
  await openAll(container)

  // `whitespace-pre-wrap` (`Code`'s own `wrap` prop) is what turns
  // `white-space: pre` into wrapping text. Without it a block keeps its own
  // `overflow-x-auto`, which is a second horizontal scroller inside a
  // vertical one — the thing the change deliberately refuses to add.
  const unwrapped = codeBlocks(container)
    .filter((pre) => !pre.classList.contains('whitespace-pre-wrap'))
    // Named by their content, so a failure says which call site regressed.
    .map((pre) => (pre.textContent ?? '').slice(0, 40))
  expect(unwrapped).toEqual([])
})

test("the model's own fenced code is NOT the wrapping kind, and relies on markdown's box", async () => {
  // react-markdown renders its own `<pre>`, which `Code` never touches: a
  // fence in a reply keeps its line breaks and scrolls inside itself. This is
  // the one horizontally-scrolling box the transcript still contains, so the
  // rule that makes it scroll *inside itself* is pinned below rather than
  // assumed.
  const container = await render(turn())
  const markdownPre = markdownPres(container)
  expect(markdownPre.length).toBe(1)
  expect(markdownPre[0]?.textContent ?? '').toContain('cat /very/long/')
  expect(markdownPre[0]?.classList.contains('overflow-x-auto')).toBe(true)
  expect(markdownPre[0]?.classList.contains('whitespace-pre-wrap')).toBe(false)
})

test('a wide markdown table is wrapped in its own scroll box, not left bare', async () => {
  const container = await render(turn())
  const table = container.querySelector('table')
  if (!table) throw new Error('no table rendered')
  // `Markdown`'s own `table` override wraps every GFM table in
  // `overflow-x-auto` (see markdown.tsx) — a real class here, not a
  // module-scoped one, so it is asserted directly rather than only
  // structurally.
  expect(table.parentElement?.tagName).toBe('DIV')
  expect(table.parentElement?.children.length).toBe(1)
  expect(table.parentElement?.classList.contains('overflow-x-auto')).toBe(true)
})

// --- 2. the data-transcript-row contract --------------------------------------

test('every top-level row carries data-transcript-row, in document order', async () => {
  const messages = turn()
  // The top-level rows are the feed's, not the tree's: the prompt, the one
  // block every step of the turn went into, and the answer under it.
  const nodes = buildFeed({
    messages,
    nodes: buildTranscript(messages),
    turns: [],
    sessionStatus: null,
    workingDir: null,
  })
  expect(nodes.map((item) => (item.kind === 'node' ? item.node.kind : item.kind))).toEqual([
    'prompt',
    'block',
    'answer',
  ])

  const container = await render(messages)
  const g = grid(container)
  const marked = [...container.querySelectorAll('[data-transcript-row]')]

  expect(marked.length).toBe(nodes.length)
  // Exactly the grid's children, in order — `querySelectorAll` returns document
  // order, so comparing index by index proves both the set and the sequence.
  expect(marked.map((row, i) => row === g.children[i])).toEqual(nodes.map(() => true))
  // Valueless, not "true"/"1": `[data-transcript-row]` is the selector, and a
  // value would be a second thing to keep in step.
  expect(marked.map((row) => row.getAttribute('data-transcript-row'))).toEqual(nodes.map(() => ''))
})

test('no nested row carries it, even with every task group open', async () => {
  const container = await render(turn())
  const before = container.querySelectorAll('[data-transcript-row]').length
  await openAll(container)

  // Opening mounts the nested step (labelled with what it said) and the
  // nested scout group; neither is a top-level row, and neither may acquire
  // the attribute.
  expect(container.textContent ?? '').toContain('inner')
  expect(container.textContent ?? '').toContain('look around')
  expect(container.querySelectorAll('[data-transcript-row]').length).toBe(before)

  // Stated the other way round as well: nothing marked contains anything else
  // marked, so a consumer counting rows inside the scroll container can never
  // double-count an open group.
  const nestedInside = [...container.querySelectorAll('[data-transcript-row]')].map(
    (row) => row.querySelectorAll('[data-transcript-row]').length,
  )
  expect(nestedInside).toEqual(nestedInside.map(() => 0))
})

// --- 3. declarations, as invariants over the rendered tree ---------------------
//
// The pre-shadcn version of this file scanned `transcript.module.scss` (and
// two other stylesheets) for every `display: grid` rule and asserted a
// `minmax(0, ...)` column template on each — a defence a hand-written SCSS
// grid needs and can silently lose. That file no longer exists: every grid in
// the new `transcript.tsx` is Tailwind's own `grid-cols-1` utility, which
// compiles to `grid-template-columns: repeat(1, minmax(0, 1fr))` by
// construction — the exact fix the old rule enforced by hand is now inherent
// to the utility class itself, not something a future edit here could get
// wrong one call site at a time. What is still worth scanning for is that
// every grid this fixture renders actually reaches for that utility, over the
// *rendered* tree rather than a stylesheet that no longer exists.

test('every css grid in the rendered transcript pins its column to a zero minimum', async () => {
  const container = await render(turn())
  await openAll(container)
  // Scoped to elements with no `data-slot` of their own: every shared
  // `@/shared/ui` composition (`Alert`, `Badge`, ...) tags its root with one,
  // and a shared component's own internal grid (`Alert`'s `has-[>svg]:grid-
  // cols-[auto_1fr]`, say) is not this track's stylesheet to police — only the
  // grids `transcript.tsx` itself declares are.
  const grids = [...container.querySelectorAll('*')].filter(
    (el) => el.classList.contains('grid') && !el.hasAttribute('data-slot'),
  )
  // Not a fixed list: the point of scanning is that a grid added later is
  // covered too. Six today — the transcript root, `.children`, the tool
  // block, the result block, the answer block, and every disclosure body.
  expect(grids.length).toBeGreaterThanOrEqual(5)
  const offenders = grids
    .filter((el) => !el.classList.contains('grid-cols-1'))
    .map((el) => el.className)
  // An implicit column is an `auto` track, whose base size is its widest item's
  // min-content contribution — that is the size that can exceed the viewport
  // and take every sibling row with it, because a stretched item is sized to
  // the track, not to the container.
  expect(offenders).toEqual([])
})

test('every disclosure root refuses to be widened by its own title', async () => {
  const container = await render(turn())
  const roots = [...container.querySelectorAll('[data-slot="collapsible"]')]
  expect(roots.length).toBeGreaterThan(0)
  for (const root of roots) expect(root.classList.contains('min-w-0')).toBe(true)
})

test("a tool call's row label is cut to one line, so not even an MCP name can widen the row", async () => {
  // A trace row names its tool call in one line — the tool and the argument
  // that says what it did — and an MCP tool name (`mcp__server__tool`, a
  // single unbroken token up to 128 characters) is part of that line. It
  // cannot push the row wide because the label is `truncate` (overflow
  // hidden, clipped with an ellipsis) inside a `min-w-0` flex item: its
  // min-content contribution is zero, whatever it holds. The whole label is
  // on the trigger's title for hover.
  const container = await render(turn())
  await openAll(container)
  const labels = [...container.querySelectorAll('li button[data-slot="collapsible-trigger"]')].map(
    (trigger) => trigger.children[1] as HTMLElement,
  )
  const mcp = labels.find((label) => label.textContent?.includes('do_a_thing_with_a_really_long_name'))
  if (!mcp) throw new Error('the MCP call has no row')
  expect(labels.length).toBeGreaterThanOrEqual(4)
  for (const label of labels) {
    expect(label.classList.contains('truncate')).toBe(true)
    expect(label.classList.contains('min-w-0')).toBe(true)
    expect(label.classList.contains('flex-1')).toBe(true)
  }
})

// No replacement for the old "DefinitionList's description can shrink" test
// in this file: `DefinitionList` is now `@/shared/components/definition-list.tsx`,
// a shared composition outside a transcript-only track's ownership to fix from
// here. The regression this note used to describe — the inline layout's grid
// template had no `minmax(0, ...)` guard, so a long unbroken token in `dd`
// could push the column wider than the row — is fixed at the source, in that
// file's own `sm:grid-cols-[max-content_minmax(0,1fr)]` plus `min-w-0
// wrap-anywhere` on `dd`, not worked around here.

// --- 4. text that is not code: the wrap rule everything else inherits ----------
//
// The reported case was not a code block at all: an agent's final reply
// ending in a bare GitHub "open a pull request" URL, rendered as a link, stuck
// out past the answer card on a phone and let the whole transcript pan
// sideways. Prose has no `Code wrap` to lean on; what lets an unbroken run
// shrink inside a grid/flex item is `overflow-wrap: anywhere`, which inherits.
// So these assert the overflow-wrap each element *inherits* — the nearest
// ancestor declaring one wins — over a fixture carrying every non-code site
// that can hold such a run: an answer's prose, an answer's model id, the error
// and notice frames, and a raw JSON key in a tool input.

const OPERATOR_REPLY =
  "I didn't open a pull request. GitHub's link for one is https://github.com/tomasci/agentoo3/pull/new/agentoo/s-f3e4bf18."
const PR_URL = 'https://github.com/tomasci/agentoo3/pull/new/agentoo/s-f3e4bf18'
const LONG_MODEL = `claude-${'experimental-preview-'.repeat(6)}20261003`
const LONG_KEY = `k${'_very_long_json_key'.repeat(5)}`

const OVERFLOW_WRAP: Record<string, string> = {
  'wrap-anywhere': 'anywhere',
  'wrap-break-word': 'break-word',
  'wrap-normal': 'normal',
  'break-words': 'break-word',
  'break-normal': 'normal',
}

function inheritedWrap(el: Element | null): string {
  for (let node = el; node; node = node.parentElement) {
    for (const cls of node.classList) {
      const value = OVERFLOW_WRAP[cls]
      if (value) return value
    }
  }
  return 'normal'
}

const withModel = (t: string, model: string) => ({
  message: { model, content: [{ type: 'text', text: t }] },
})

/** Two turns, so two answers: the operator's reply exactly as reported, under
 *  a model id with no break of its own, and a second one carrying the other
 *  wide markdown shapes (inline path, table, fence). */
const phoneTurns = (): M[] => {
  n = 0
  return [
    msg({ type: 'prompt', payload: { text: 'did you open a PR?' } }),
    msg({
      type: 'assistant',
      title: 'orchestrator: running tools',
      payload: {
        message: {
          content: [{ type: 'tool_use', id: 'tu-key', name: 'Write', input: { [LONG_KEY]: 'v' } }],
        },
      },
    }),
    msg({ type: 'error', title: 'runner error', payload: { message: `failed: ${LONG_TOKEN}` } }),
    msg({ type: 'notice', title: 'runner notice', payload: { message: `resumed: ${LONG_TOKEN}` } }),
    msg({
      type: 'assistant',
      title: 'orchestrator: replying',
      payload: withModel(`${OPERATOR_REPLY}\n\n- pushed \`04b7ef0\``, LONG_MODEL),
    }),
    msg({ type: 'result', title: 'Turn complete', payload: { subtype: 'success' } }),
    msg({ type: 'prompt', payload: { text: 'and the rest?' } }),
    msg({
      type: 'assistant',
      title: 'orchestrator: replying',
      payload: withModel(
        [
          `Edited \`${LONG_TOKEN}\`.`,
          '',
          '| column | value |',
          '| --- | --- |',
          `| path | ${PR_URL} |`,
        ].join('\n'),
        'short-model',
      ),
    }),
    msg({ type: 'result', title: 'Turn complete', payload: { subtype: 'success' } }),
  ]
}

/** The answer cards, picked out by the feed's own item kinds rather than by
 *  a class, since rows render in feed order. */
const answerRows = (container: Element, messages: M[]) => {
  const kinds = buildFeed({
    messages,
    nodes: buildTranscript(messages),
    turns: [],
    sessionStatus: null,
    workingDir: null,
  }).map((item) => (item.kind === 'node' ? item.node.kind : item.kind))
  return [...grid(container).children]
    .filter((_, i) => kinds[i] === 'answer')
    .map((row) => {
      // Inside the `data-transcript-row` wrapper, the card itself.
      if (!row.firstElementChild) throw new Error('empty answer row')
      return row.firstElementChild
    })
}

test('the phone fixture renders both answers with their prose, model and table', async () => {
  // Guards the tests below against an empty set: each one scans these rows.
  const messages = phoneTurns()
  const container = await render(messages)
  const answers = answerRows(container, messages)
  expect(answers.length).toBe(2)
  expect(answers[0]?.textContent).toContain("GitHub's link for one is")
  expect(answers[0]?.textContent).toContain(LONG_MODEL)
  expect(answers[1]?.querySelector('table')).not.toBeNull()
})

test("the operator's URL, and every other run of prose in an answer, inherits wrap-anywhere", async () => {
  const messages = phoneTurns()
  const container = await render(messages)
  const answers = answerRows(container, messages)

  const link = answers[0]?.querySelector(`a[href="${PR_URL}"]`) ?? null
  expect(link?.textContent).toBe(PR_URL)
  expect(inheritedWrap(link)).toBe('anywhere')

  // Every element of the reply's body holding text of its own — the card's
  // last child, after the time/model/copy meta row — outside the two boxes
  // that scroll themselves (a fence, and the table, covered next).
  const bodies = answers.map((answer) => answer.lastElementChild)
  expect(bodies.map((body) => body?.textContent?.includes("GitHub's link"))).toEqual([true, false])
  const offenders = bodies
    .flatMap((body) => [...(body?.querySelectorAll('*') ?? [])])
    .filter((el) => !el.closest('pre, table'))
    .filter((el) =>
      [...el.childNodes].some((c) => c.nodeType === 3 && (c.textContent ?? '').trim() !== ''),
    )
    .filter((el) => inheritedWrap(el) !== 'anywhere')
    .map((el) => `${el.tagName}: ${(el.textContent ?? '').slice(0, 40)}`)
  expect(offenders).toEqual([])
})

test("an answer's table cells wrap at word boundaries, not anywhere", async () => {
  const messages = phoneTurns()
  const container = await render(messages)
  const cells = [...(answerRows(container, messages)[1]?.querySelectorAll('th, td') ?? [])]
  expect(cells.length).toBe(4)
  expect(cells.map(inheritedWrap)).toEqual(cells.map(() => 'break-word'))
})

test("an answer's model id breaks anywhere", async () => {
  const messages = phoneTurns()
  const container = await render(messages)
  const model = [...(answerRows(container, messages)[0]?.querySelectorAll('span') ?? [])].find(
    (el) => el.textContent === LONG_MODEL,
  )
  if (!model) throw new Error('model id not rendered')
  expect(model.classList.contains('wrap-anywhere')).toBe(true)
})

test('the error and notice frames wrap their own message anywhere', async () => {
  const container = await render(phoneTurns())
  await openAll(container)
  const descriptions = [...container.querySelectorAll('[data-slot="alert-description"]')]
  const error = descriptions.find((d) => d.textContent === `failed: ${LONG_TOKEN}`)
  const notice = descriptions.find((d) => d.textContent === `resumed: ${LONG_TOKEN}`)
  if (!error || !notice) throw new Error('error/notice frame not rendered')
  expect(inheritedWrap(error)).toBe('anywhere')
  expect(inheritedWrap(notice)).toBe('anywhere')
})

test("a tool input's raw JSON key breaks anywhere", async () => {
  const container = await render(phoneTurns())
  await openAll(container)
  const term = [...container.querySelectorAll('dt')].find((dt) => dt.textContent === LONG_KEY)
  if (!term) throw new Error('tool input key not rendered')
  expect(inheritedWrap(term)).toBe('anywhere')
})

test("a trace row's model id stays off the one-line row, and breaks anywhere where it does show", async () => {
  // `phoneTurns()` carries LONG_MODEL on its answers only; this is a trace
  // row's. Laid out on the row itself (as the old per-message rows did, in
  // their meta slot), Chromium at 390px made it 600px wide and squeezed the
  // title to 0px. A trace row keeps it off the one line entirely and shows it
  // in the row's opened detail, where it wraps like any other unbroken run,
  // with the full id in its tooltip.
  // A private `en` instance (never react-i18next's process-wide default — see
  // tests/transcript-attachments.test.tsx): the tooltip is an interpolated
  // string, and an uninitialised `t()` returns the bare key without the id.
  const english = i18next.createInstance()
  await english.init({
    lng: 'en',
    fallbackLng: 'en',
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
  })
  n = 0
  const messages = [
    msg({ type: 'prompt', payload: { text: 'go' } }),
    msg({
      type: 'assistant',
      title: 'orchestrator: running tools',
      payload: {
        message: {
          model: LONG_MODEL,
          content: [{ type: 'tool_use', id: 'tu-m', name: 'Write', input: { path: 'a' } }],
        },
      },
    }),
  ]
  const container = document.createElement('div')
  document.body.append(container)
  await act(async () => {
    createRoot(container).render(
      <I18nextProvider i18n={english}>
        <Transcript messages={messages} sessionId="s1" />
      </I18nextProvider>,
    )
  })
  await openAll(container)
  const row = container.querySelector('li')
  if (!row) throw new Error('trace row not rendered')
  const trigger = triggers(row)[0]
  expect(trigger?.textContent ?? '').not.toContain(LONG_MODEL)
  const model = [...row.querySelectorAll('span')].find((el) => el.textContent === LONG_MODEL)
  if (!model) throw new Error('model id not rendered in the opened row')
  expect(model.classList.contains('wrap-anywhere')).toBe(true)
  expect(model.getAttribute('title')).toBe(`Model: ${LONG_MODEL}`)
})
