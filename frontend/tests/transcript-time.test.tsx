import { expect, test } from 'bun:test'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { buildTranscript } from '../src/features/sessions/lib/transcript'
import { Transcript } from '../src/features/sessions/components/transcript'

/**
 * The timestamp on a transcript row, exercised through the rendered DOM rather
 * than through the formatter alone: "renders nothing for a bad createdAt" is a
 * claim about markup (no empty span, no stray separator), and the nested rows
 * inside a task group only exist once the group is opened.
 */

type M = Parameters<typeof Transcript>[0]['messages'][number]

let n = 0
const msg = (o: Partial<M> & { type: string }): M =>
  ({
    id: `m${n}`,
    sessionId: 's',
    seq: n++,
    parentToolUseId: null,
    title: null,
    pending: false,
    payload: {},
    createdAt: '',
    ...o,
  }) as M

const text = (t: string) => ({ message: { content: [{ type: 'text', text: t }] } })

/** A full turn: prompt, a delegation with one nested step, the reply, the result. */
const turn = (at: (i: number) => string) => {
  n = 0
  return [
    msg({ type: 'prompt', payload: { text: 'build it' }, createdAt: at(0) }),
    msg({
      type: 'system',
      title: 'architect: design the runner',
      createdAt: at(1),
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
      title: 'architect: reading schema',
      createdAt: at(2),
      payload: text('looking'),
    }),
    msg({ type: 'assistant', title: 'orchestrator: replying', createdAt: at(3), payload: text('done') }),
    msg({ type: 'result', title: 'Turn complete', createdAt: at(4), payload: { subtype: 'success' } }),
  ]
}

async function render(messages: M[]) {
  const container = document.createElement('div')
  document.body.append(container)
  await act(async () => {
    createRoot(container).render(<Transcript messages={messages} />)
  })
  return container
}

/** Every collapsible trigger: `ui/collapsible`'s own `data-slot`, set
 *  unconditionally by the shared component regardless of what a caller wraps
 *  it in. */
const triggers = (el: Element) =>
  [...el.querySelectorAll('button[data-slot="collapsible-trigger"]')] as HTMLElement[]

/** Open every disclosure, including ones that only appear once a parent opens. */
async function openAll(container: Element) {
  for (let pass = 0; pass < 5; pass++) {
    const shut = triggers(container).filter((b) => b.getAttribute('aria-expanded') === 'false')
    if (shut.length === 0) return
    for (const b of shut) await act(async () => b.click())
  }
  throw new Error('disclosures did not settle open')
}

/** Every rendered timestamp: `Timestamp` is the only thing here with a title. */
const stamps = (el: Element) => [...el.querySelectorAll('span[title]')] as HTMLElement[]
const times = (el: Element) => stamps(el).map((s) => s.textContent)

/** The transcript's top-level rows, in order.
 *
 * Each is now wrapped in its own row div — the `content-visibility`
 * containment boundary that keeps the composer's forced layout from scoping
 * over the whole transcript — so this unwraps one level to hand back what it
 * always did: the node's own root element (a Collapsible, the prompt bubble,
 * the answer block), not the wrapper around it. */
const rows = (container: Element) =>
  [...(container.firstElementChild?.children ?? [])].map((row) => row.firstElementChild as HTMLElement)

/** HH:MM in the local zone, computed without Intl so the expectation is not
 *  the implementation restated. */
const hhmm = (iso: string) => {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** Digits only, so a locale that separates hours with U+2236 still compares. */
const digits = (s: string | null) => s?.replace(/\D/g, '') ?? ''

const AT = (i: number) => `2026-09-04T1${i}:0${i}:00Z`

// --- 1. every row kind, including nested ones ---------------------------------
//
// A turn's steps are rows of its work block's trace. The one-line row carries
// no time — the trace is a list of what was done — so a step's time is the
// first thing its opened detail shows, delegated steps included.

/** A trace row (`<li>`) by its label, which the row's trigger carries whole
 *  as its title. */
const stepRow = (el: Element, label: string) => {
  const trigger = triggers(el).find((b) => b.closest('li') && b.getAttribute('title') === label)
  const row = trigger?.closest('li')
  if (!row) throw new Error(`no trace row labelled ${JSON.stringify(label)}`)
  return row as HTMLElement
}

test('every row kind renders a time: prompt, answer, and each trace row once opened, nested ones included', async () => {
  const container = await render(turn(AT))
  await openAll(container)

  const [prompt, block, answer] = rows(container)
  if (!prompt || !block || !answer) throw new Error('expected three top-level rows')

  // Shapes, so the rest of the assertions are about the row they claim to be.
  expect(prompt.textContent).toContain('build it')
  expect(block.hasAttribute('data-work-block')).toBe(true)
  expect(answer.textContent).toContain('done')

  expect(times(prompt)).toEqual([hhmm(AT(0))])
  expect(times(answer)).toEqual([hhmm(AT(3))])

  // The delegation's own time, then its nested step's — two stamps, in order.
  // The turn's result is no row, so its time is nowhere.
  expect(block.textContent).toContain('looking')
  expect(times(block)).toEqual([hhmm(AT(1)), hhmm(AT(2))])
  expect(times(container)).toEqual([hhmm(AT(0)), hhmm(AT(1)), hhmm(AT(2)), hhmm(AT(3))])
})

test('the nested row is genuinely inside the task group, not a sibling', async () => {
  const container = await render(turn(AT))
  await openAll(container)

  const task = stepRow(container, 'design the runner')
  const nested = stepRow(container, 'looking')
  expect(task.contains(nested)).toBe(true)
  expect(times(nested)).toEqual([hhmm(AT(2))])
})

test('the nested row is not in the DOM until the group is opened, then it is', async () => {
  // `ui/collapsible`'s own Panel (Base UI) unmounts entirely while closed
  // (`keepMounted` defaults to false) rather than staying in the tree with a
  // `hidden` attribute the way the old Ark-based collapsible did — so what
  // must change on click is presence, not visibility. Two levels of it here:
  // the work block, then the delegation's row inside it.
  const container = await render(turn(AT))
  const block = rows(container)[1]
  if (!block) throw new Error('no work block')

  expect(block.querySelector(':scope > [data-slot="collapsible-content"]')).toBeNull()
  expect(triggers(block)[0]?.getAttribute('aria-expanded')).toBe('false')

  await act(async () => triggers(block)[0]?.click())
  expect(block.querySelector(':scope > [data-slot="collapsible-content"]')).not.toBeNull()
  const task = stepRow(container, 'design the runner')
  const taskRoot = task.firstElementChild as HTMLElement
  expect(taskRoot.querySelector(':scope > [data-slot="collapsible-content"]')).toBeNull()
  expect(container.textContent).not.toContain('looking')

  await openAll(container)
  const content = taskRoot.querySelector(':scope > [data-slot="collapsible-content"]')
  expect(content).not.toBeNull()
  expect(content?.textContent).toContain('looking')
  expect(triggers(task)[0]?.getAttribute('aria-expanded')).toBe('true')
})

// --- 2. unparsable createdAt renders nothing ----------------------------------

/** What kind of trigger child an element is, without depending on any
 *  particular class name: the indicator is the icon (an `<svg>`), the badge
 *  is `ui/badge`'s own `data-slot="badge"`, and everything else is a text
 *  slot (title, note or meta). */
const childKind = (el: Element): string => {
  if (el.tagName.toLowerCase() === 'svg') return 'indicator'
  if (el.getAttribute('data-slot') === 'badge') return 'badge'
  return 'text'
}

for (const bad of ['', 'not-a-date', 'NaN', '2026-13-45T99:99:99Z', 'Invalid Date']) {
  test(`createdAt ${JSON.stringify(bad)} renders no time and no empty slot`, async () => {
    const container = await render(turn(() => bad))
    await openAll(container)

    expect(new Date(bad).getTime()).toBeNaN()
    expect(stamps(container)).toHaveLength(0)
    // `[title]` is no longer unique to a timestamp: every row with text now
    // carries a copy button, and its aria-label/title live on a `<button>`,
    // never a `<span>` — `stamps()` above is the real "no timestamp"
    // assertion. What stays provable here is that nothing *else* picks up a
    // stray title: no span, no leftover placeholder, from a bad createdAt.
    expect(container.querySelectorAll('[title]:not(button)')).toHaveLength(0)
    expect(container.textContent).not.toContain('Invalid Date')
    expect(container.textContent).not.toContain('NaN')
    expect(container.textContent).not.toContain('null')
    expect(container.textContent).not.toContain('undefined')

    const [prompt, block, answer] = rows(container)
    if (!prompt || !block || !answer) throw new Error('expected three top-level rows')

    // The prompt caption keeps its "you" label and, since this prompt has
    // text, a copy button next to where the timestamp would have gone — no
    // further, empty span beyond those two.
    const caption = prompt.firstElementChild
    expect(caption?.children).toHaveLength(2)

    // The answer always has text (markAnswers only ever promotes a message
    // that does), so its copy button's wrapper span is here even with no
    // timestamp and no model — plus the markdown body.
    expect(answer.children).toHaveLength(2)

    // No opened trace row grew a caption with nothing in it: with no time and
    // no model there is no caption at all.
    expect(block.querySelectorAll('li')).toHaveLength(2)
    expect(block.querySelectorAll('[data-step-caption]')).toHaveLength(0)
    // And the block header, which would have said how long the turn took,
    // falls back to saying only that it finished.
    expect(block.textContent).not.toMatch(/\d+[hms]\b/)
  })
}

test('one bad createdAt does not suppress the good ones around it', async () => {
  const container = await render(turn((i) => (i === 3 ? 'not-a-date' : AT(i))))
  await openAll(container)
  // The answer's is the one gone; the turn's result renders no row at all.
  expect(times(container)).toEqual([hhmm(AT(0)), hhmm(AT(1)), hhmm(AT(2))])
})

// --- 3. the title attribute ---------------------------------------------------

test('the title attribute is a fuller timestamp than the visible text', async () => {
  const container = await render(turn(AT))
  await openAll(container)

  for (const stamp of stamps(container)) {
    const visible = stamp.textContent ?? ''
    const title = stamp.getAttribute('title') ?? ''
    expect(visible).toMatch(/^\d{2}\D\d{2}$/)
    // Strictly more than HH:MM, and carrying the date the visible text drops.
    expect(title.length).toBeGreaterThan(visible.length)
    expect(title).toContain(String(new Date(AT(0)).getFullYear()))
    expect(title).toContain(String(new Date(AT(0)).getDate()))
    expect(title).not.toBe(visible)
  }
})

test('the title attribute names the same instant as the visible text', async () => {
  const container = await render(turn(AT))
  const prompt = rows(container)[0]
  if (!prompt) throw new Error('no prompt row')
  const stamp = stamps(prompt)[0]
  if (!stamp) throw new Error('no timestamp')

  const d = new Date(AT(0))
  // Minutes must match; the hour may be re-expressed in a 12-hour clock, so it
  // is checked against both readings rather than only the 24-hour one.
  expect(stamp.getAttribute('title')).toContain(String(d.getMinutes()).padStart(2, '0'))
  const h24 = d.getHours()
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12
  const title = stamp.getAttribute('title') ?? ''
  expect(new RegExp(`\\b(${h24}|${h12})\\b`).test(title)).toBe(true)
})

// --- 4. a long label must not push anything out -------------------------------

/** One unrecognised message with a long title: a raw row in a work block (no
 *  prompt in the window, so the block is the tail of an earlier turn). */
const longRow = async (long: string) => {
  n = 0
  const container = await render([
    msg({ type: 'assistant', title: long, createdAt: AT(1), payload: { tool: 1 } }),
  ])
  const block = rows(container)[0]
  if (!block) throw new Error('no work block')
  await act(async () => triggers(block)[0]?.click())
  const trigger = triggers(block).find((b) => b.closest('li'))
  if (!trigger) throw new Error('no trace row')
  return { container, trigger }
}

test('a very long row label stays on its one line, and the time is still there once opened', async () => {
  const long = `deploy ${'x'.repeat(600)} finished`
  const { container, trigger } = await longRow(long)

  const kids = [...trigger.children]
  // indicator, label, chevron — nothing dropped, and nothing else on the row.
  expect(kids).toHaveLength(3)
  expect(kids[0]?.tagName.toLowerCase()).toBe('svg')
  // Held to a bounded length by the model (lib/steps.ts) — a backend title is
  // never this long, and the row shows one line of it anyway.
  expect(kids[1]?.textContent?.startsWith('deploy xxx')).toBe(true)
  expect(kids[1]?.textContent?.endsWith('…')).toBe(true)
  expect(kids[2]?.tagName.toLowerCase()).toBe('svg')
  // The label whole on hover, since the row cuts it to what fits.
  expect(trigger.getAttribute('title')).toBe(kids[1]?.textContent ?? '')

  await openAll(container)
  expect(times(container)).toEqual([hhmm(AT(1))])
})

test('the label and meta row slots carry the classes their layout depends on', async () => {
  // Tailwind's own utility classes are literal strings in this DOM (unlike the
  // CSS-module classes the pre-shadcn design system resolved to nothing under
  // `bun test`), so the layout rule can be checked directly on the rendered
  // element instead of by reading a stylesheet.
  n = 0
  const long = `/srv/${'x'.repeat(600)}/finished.txt`
  const container = await render([
    msg({
      type: 'assistant',
      title: 'orchestrator: Read',
      createdAt: AT(1),
      payload: {
        message: { content: [{ type: 'tool_use', id: 'r', name: 'Read', input: { file_path: long } }] },
      },
    }),
    msg({
      type: 'user',
      createdAt: AT(1),
      payload: { message: { content: [{ type: 'tool_result', tool_use_id: 'r', content: 'a\nb\n' }] } },
    }),
  ])
  const block = rows(container)[0]
  if (!block) throw new Error('no work block')
  await act(async () => triggers(block)[0]?.click())
  const trigger = triggers(block).find((b) => b.closest('li'))
  if (!trigger) throw new Error('no trace row')
  const [, label, meta] = [...trigger.children] as HTMLElement[]
  if (!label || !meta) throw new Error('expected a label and a meta slot')

  expect(trigger.classList.contains('flex')).toBe(true)
  expect(label.classList.contains('truncate')).toBe(true)
  expect(label.classList.contains('min-w-0')).toBe(true)
  expect(label.classList.contains('flex-1')).toBe(true)
  expect(meta.classList.contains('shrink-0')).toBe(true)
  // Capped as well, so a long meta cannot squeeze the label to nothing.
  expect(meta.classList.contains('max-w-[40%]')).toBe(true)
  expect(meta.classList.contains('truncate')).toBe(true)
  // The meta is a sibling of the label, not inside it: an overflowing label
  // with `truncate` would clip anything nested in it.
  expect(label.contains(meta)).toBe(false)
})

// --- 5. buildTranscript carries createdAt onto every node kind ----------------

test('buildTranscript puts createdAt on prompt, event, task and answer nodes', () => {
  const nodes = buildTranscript(turn(AT))
  expect(nodes.map((x) => x.kind)).toEqual(['prompt', 'task', 'answer', 'event'])
  expect(nodes.map((x) => x.createdAt)).toEqual([AT(0), AT(1), AT(3), AT(4)])

  const task = nodes[1]
  if (task?.kind !== 'task') throw new Error('expected a task node')
  expect(task.children.map((c) => c.createdAt)).toEqual([AT(2)])
})

test('the answer keeps its own message createdAt through the markAnswers rebuild', () => {
  // The answer node is not built in the main loop: markAnswers replaces an
  // already-built `event` with it, so the original message's time has to
  // survive the rebuild rather than be dropped or picked up from the result.
  n = 0
  const nodes = buildTranscript([
    msg({ type: 'prompt', payload: { text: 'go' }, createdAt: '2026-01-01T08:00:00Z' }),
    msg({
      type: 'assistant',
      title: 'orchestrator: replying',
      createdAt: '2026-01-01T09:30:00Z',
      payload: text('the answer'),
    }),
    msg({ type: 'result', title: 'Turn complete', createdAt: '2026-01-01T23:59:00Z', payload: {} }),
  ])

  const answer = nodes[1]
  if (answer?.kind !== 'answer') throw new Error('expected an answer node')
  expect(answer.createdAt).toBe('2026-01-01T09:30:00Z')
  // Not the result's time, and not the prompt's.
  expect(answer.createdAt).not.toBe('2026-01-01T23:59:00Z')
  expect(answer.createdAt).not.toBe('2026-01-01T08:00:00Z')
})

test('an answer with an unparsable createdAt still becomes an answer node', () => {
  n = 0
  const nodes = buildTranscript([
    msg({ type: 'assistant', title: 'reply', createdAt: '', payload: text('body') }),
    msg({ type: 'result', title: 'Turn complete', createdAt: '', payload: {} }),
  ])
  expect(nodes[0]?.kind).toBe('answer')
  expect(nodes[0]?.createdAt).toBe('')
})

// --- 6. clock sanity ----------------------------------------------------------

test('midnight renders as 00:MM, never 24:MM', async () => {
  const { formatTime } = await import('../src/features/sessions/lib/format')
  const local = new Date()
  local.setHours(0, 5, 0, 0)
  const out = formatTime(local.toISOString())
  expect(digits(out)).toBe('0005')
  expect(out?.startsWith('24')).toBe(false)
})

test('a known instant renders the local hour, in any zone the host is set to', async () => {
  const { formatTime } = await import('../src/features/sessions/lib/format')
  const iso = '2026-09-04T14:32:00Z'
  // hhmm() reads the Date's own local getters — a different code path from
  // Intl, so this is a real cross-check rather than the formatter restated.
  expect(digits(formatTime(iso))).toBe(digits(hhmm(iso)))
})

test('the formatter holds up under explicit zones, including half-hour ones', () => {
  // A subprocess per zone: TZ has to be set before format.ts builds its
  // module-level Intl.DateTimeFormat, and mutating it in-process would leak
  // into every other test file in this run.
  const script = `
    const { formatTime } = await import('${process.cwd()}/src/features/sessions/lib/format.ts')
    const midnight = new Date(); midnight.setHours(0, 5, 0, 0)
    const known = new Date('2026-09-04T14:32:00Z')
    const pad = (n) => String(n).padStart(2, '0')
    console.log(JSON.stringify({
      midnight: formatTime(midnight.toISOString()),
      known: formatTime(known.toISOString()),
      expected: pad(known.getHours()) + ':' + pad(known.getMinutes()),
      bad: formatTime('not-a-date'),
    }))
  `
  for (const tz of ['UTC', 'Asia/Kolkata', 'Pacific/Chatham', 'America/New_York', 'Pacific/Kiritimati']) {
    const run = Bun.spawnSync(['bun', '-e', script], { env: { ...process.env, TZ: tz } })
    const stdout = run.stdout.toString().trim()
    if (!run.success) throw new Error(`${tz}: ${run.stderr.toString()}`)
    const got = JSON.parse(stdout) as Record<string, string | null>
    expect({ tz, ...got }).toEqual({
      tz,
      midnight: '00:05',
      known: got.expected as string,
      expected: got.expected as string,
      bad: null,
    })
    expect(got.known).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/)
  }
}, 30_000)

// --- boundary cases the type forbids but the wire can still produce ----------

test('a message that arrives with no createdAt at all renders, without a time', async () => {
  // `createdAt: string` is not optional in the generated type, but it arrives
  // as JSON from the backend and nothing parses it at the boundary, so a row
  // missing the field must degrade rather than throw.
  n = 0
  const withoutCreatedAt = { ...msg({ type: 'prompt', payload: { text: 'go' } }) } as Record<
    string,
    unknown
  >
  delete withoutCreatedAt.createdAt

  const container = await render([withoutCreatedAt as unknown as M])
  expect(container.textContent).toContain('go')
  expect(stamps(container)).toHaveLength(0)
  expect(container.textContent).not.toContain('Invalid Date')
})

test('a task nested inside a task carries a time at every depth', async () => {
  n = 0
  const started = (toolUseId: string, taskId: string, parent: string | null, at: string) =>
    msg({
      type: 'system',
      parentToolUseId: parent,
      title: `${taskId}: work`,
      createdAt: at,
      payload: {
        subtype: 'task_started',
        task_id: taskId,
        tool_use_id: toolUseId,
        subagent_type: 'architect',
        description: `${taskId} work`,
      },
    })

  const container = await render([
    started('tu1', 't1', null, AT(1)),
    started('tu2', 't2', 'tu1', AT(2)),
    msg({
      type: 'assistant',
      parentToolUseId: 'tu2',
      title: 'deep step',
      createdAt: AT(3),
      payload: text('deep'),
    }),
  ])
  await openAll(container)

  // No prompt in this window: the block is the tail of an earlier turn, and
  // the outer delegation is its one row.
  const outer = rows(container)[0]
  if (!outer) throw new Error('no work block')
  expect(outer.textContent).toContain('deep')
  expect(times(outer)).toEqual([hhmm(AT(1)), hhmm(AT(2)), hhmm(AT(3))])
})
