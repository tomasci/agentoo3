// A prompt's Auto / Code / Talk mode, from the stored payload to the transcript
// row.
//
// `payload` is `unknown` on the wire. The backend writes `{ text }` for Code
// chosen by hand, `{ text, mode: 'qa' }` for Talk chosen by hand (`qa` is still
// the stored value; only the label is Talk now), `{ text, mode: 'auto' }` for a
// message sent as Auto and not decided yet, and `{ text, mode, modeDecision }`
// once Auto has decided — and a continuation may add `auto: true`, an older and
// unrelated feature (the agent continuing itself) that must never be read as
// Auto mode. So the model reads `mode` and `modeDecision` the way it reads
// `text`: key by key, and anything it does not recognise — a missing key,
// another string, a number, a payload that is not even an object — is a Code row
// that renders exactly as every prompt did before the field existed.
//
// The badge is asserted by its shadcn `data-slot="badge"` and by counting,
// not by snapshot: "a Code row is unchanged" is a claim about the absence of
// markup. `@/shared/i18n` is imported and pinned to English for the reason
// tests/transcript-model-render.test.tsx spells out.

import { afterEach, expect, test } from 'bun:test'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { i18n } from '@/shared/i18n'
import { Transcript } from '../src/features/sessions/components/transcript'
import { promptModeOf } from '../src/features/sessions/lib/prompt-mode'
import { buildTranscript, runAsCodeCandidate } from '../src/features/sessions/lib/transcript'

await i18n.changeLanguage('en')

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
    createdAt: '2026-09-06T11:40:23.812Z',
    ...o,
  }) as M

const prompt = (payload: unknown) => msg({ type: 'prompt', payload })
const turnEnd = () => msg({ type: 'result', title: 'Turn complete', payload: { subtype: 'success' } })

const decided = (
  mode: 'code' | 'qa',
  verdict: 'make_changes' | 'read_only' | 'unclear' | 'failed',
  reason: string,
  text = 'a message',
) => prompt({ text, mode, modeDecision: { verdict, reason } })

const promptNode = (payload: unknown) => {
  n = 0
  const [node] = buildTranscript([prompt(payload)])
  if (node?.kind !== 'prompt') throw new Error('expected a prompt node')
  return node
}
const modeOf = (payload: unknown) => promptNode(payload).mode

// --- the model ------------------------------------------------------------------

test('a Talk payload gives a prompt node with mode "qa", and the text is the payload text, untouched', () => {
  const node = promptNode({ text: '  why?  \n', mode: 'qa' })
  expect(node.mode).toBe('qa')
  expect(node.modeDecision).toBeNull()
  expect(node.text).toBe('  why?  \n')
})

test('a Code payload, with or without the key, is mode "code" and carries no decision', () => {
  expect(modeOf({ text: 'do it' })).toBe('code')
  expect(modeOf({ text: 'do it', mode: 'code' })).toBe('code')
  expect(promptNode({ text: 'do it' }).modeDecision).toBeNull()
})

test('a prompt sent as Auto and not decided yet is mode "auto" with no decision', () => {
  const node = promptNode({ text: 'hello', mode: 'auto' })
  expect(node.mode).toBe('auto')
  expect(node.modeDecision).toBeNull()
})

test('a decided prompt carries the mode it ran in and the verdict and reason Auto gave', () => {
  const code = promptNode({
    text: 'add a button',
    mode: 'code',
    modeDecision: { verdict: 'make_changes', reason: 'asks for a new button' },
  })
  expect(code.mode).toBe('code')
  expect(code.modeDecision).toEqual({ verdict: 'make_changes', reason: 'asks for a new button' })

  const talk = promptNode({
    text: 'why?',
    mode: 'qa',
    modeDecision: { verdict: 'read_only', reason: 'a question' },
  })
  expect(talk.mode).toBe('qa')
  expect(talk.modeDecision).toEqual({ verdict: 'read_only', reason: 'a question' })
})

test('all four verdicts are read, including "unclear" and "failed", which both ran as Talk', () => {
  for (const verdict of ['make_changes', 'read_only', 'unclear', 'failed'] as const) {
    const node = promptNode({ text: 'x', mode: 'qa', modeDecision: { verdict, reason: 'r' } })
    expect(node.modeDecision?.verdict).toBe(verdict)
  }
})

test('an `auto: true` continuation is not Auto mode: it is Code, or Talk if it says so, with no decision', () => {
  for (const payload of [
    { text: 'go on', auto: true },
    { text: 'go on', auto: true, mode: 'qa' },
  ]) {
    const node = promptNode(payload)
    expect(node.mode).toBe(payload.mode === 'qa' ? 'qa' : 'code')
    expect(node.mode).not.toBe('auto')
    expect(node.modeDecision).toBeNull()
    expect(node.continuation).toBe(true)
  }
})

test('only prompts the agent wrote for itself are continuations', () => {
  expect(promptNode({ text: 'hi' }).continuation).toBe(false)
  expect(promptNode({ text: 'hi', mode: 'auto' }).continuation).toBe(false)
  expect(promptNode({ text: 'hi', auto: 'yes' }).continuation).toBe(false)
  expect(promptNode({ text: 'hi', auto: false }).continuation).toBe(false)
})

test('a continuation whose mode was decided by Auto is still read as decided, and still a continuation', () => {
  const node = promptNode({
    text: 'go on',
    auto: true,
    mode: 'qa',
    modeDecision: { verdict: 'unclear', reason: 'r' },
  })
  expect(node.modeDecision?.verdict).toBe('unclear')
  expect(node.continuation).toBe(true)
})

test('anything unrecognised reads as Code with no decision, and nothing throws', () => {
  for (const payload of [
    { text: 'x', mode: 'QA' },
    { text: 'x', mode: 'AUTO' },
    { text: 'x', mode: 'question' },
    { text: 'x', mode: '' },
    { text: 'x', mode: 1 },
    { text: 'x', mode: true },
    { text: 'x', mode: null },
    { text: 'x', mode: ['qa'] },
    { text: 'x', mode: { qa: true } },
    { text: 'x', modeDecision: 'make_changes' },
    { text: 'x', modeDecision: null },
    { text: 'x', modeDecision: ['read_only'] },
    { text: 'x', modeDecision: { verdict: 'maybe', reason: 'r' } },
    { text: 'x', modeDecision: { verdict: 3, reason: 'r' } },
    { text: 'x', modeDecision: { reason: 'no verdict' } },
    {},
    null,
    undefined,
  ]) {
    expect(modeOf(payload)).toBe('code')
    expect(promptNode(payload).modeDecision).toBeNull()
  }
})

test('a decision with a missing or non-string reason is kept, with an empty reason', () => {
  expect(promptModeOf({ mode: 'qa', modeDecision: { verdict: 'unclear' } }).decision).toEqual({
    verdict: 'unclear',
    reason: '',
  })
  expect(promptModeOf({ mode: 'qa', modeDecision: { verdict: 'unclear', reason: 7 } }).decision?.reason).toBe('')
  expect(promptModeOf({ mode: 'qa', modeDecision: { verdict: 'unclear', reason: '  padded  ' } }).decision?.reason).toBe(
    'padded',
  )
})

test('a still-"auto" mode beside a decision reads as undecided', () => {
  expect(promptModeOf({ mode: 'auto', modeDecision: { verdict: 'read_only', reason: 'r' } })).toEqual({
    mode: 'auto',
    decision: null,
  })
})

test('every prompt node carries a mode, and only prompt nodes do', () => {
  n = 0
  const nodes = buildTranscript([
    prompt({ text: 'a question', mode: 'qa' }),
    msg({ type: 'assistant', title: 'orchestrator: hi', payload: { mode: 'qa' } }),
    prompt({ text: 'a task' }),
    prompt({ text: 'either', mode: 'auto' }),
  ])
  const prompts = nodes.filter((nd) => nd.kind === 'prompt')
  expect(prompts.map((p) => (p.kind === 'prompt' ? p.mode : null))).toEqual(['qa', 'code', 'auto'])
  for (const nd of nodes) {
    if (nd.kind !== 'prompt') {
      expect('mode' in nd).toBe(false)
      expect('modeDecision' in nd).toBe(false)
    }
  }
})

// --- which prompt offers "Run as Code" ---------------------------------------------

const candidateOf = (messages: M[]) => {
  const nodes = buildTranscript(messages)
  const id = runAsCodeCandidate(nodes)
  return id === null ? null : nodes.find((nd) => nd.id === id && nd.kind === 'prompt')
}

test('the latest prompt is the candidate when Auto decided it as Talk', () => {
  n = 0
  const found = candidateOf([prompt({ text: 'first' }), turnEnd(), decided('qa', 'read_only', 'r', 'second'), turnEnd()])
  expect(found?.kind === 'prompt' && found.text).toBe('second')
})

test('an earlier Auto-as-Talk prompt is not a candidate once a later prompt exists', () => {
  n = 0
  expect(
    candidateOf([decided('qa', 'read_only', 'r', 'old'), turnEnd(), prompt({ text: 'newer, by hand' }), turnEnd()]),
  ).toBeNull()
  n = 0
  expect(
    candidateOf([decided('qa', 'read_only', 'r', 'old'), turnEnd(), decided('code', 'make_changes', 'r', 'newer')]),
  ).toBeNull()
})

test('only the later of two Auto-as-Talk prompts is a candidate', () => {
  n = 0
  const found = candidateOf([decided('qa', 'unclear', 'r', 'one'), turnEnd(), decided('qa', 'failed', 'r', 'two')])
  expect(found?.kind === 'prompt' && found.text).toBe('two')
})

test('Talk by hand, Code by hand, Code by Auto and a pending Auto prompt are never candidates', () => {
  for (const payload of [
    { text: 'x', mode: 'qa' },
    { text: 'x' },
    { text: 'x', mode: 'code', modeDecision: { verdict: 'make_changes', reason: 'r' } },
    { text: 'x', mode: 'auto' },
  ]) {
    n = 0
    expect(candidateOf([prompt(payload), turnEnd()])).toBeNull()
  }
})

test('the agent continuing itself is not the operator moving on: the candidate is found past it', () => {
  n = 0
  const found = candidateOf([
    decided('qa', 'read_only', 'r', 'the question'),
    turnEnd(),
    prompt({ text: 'go on', auto: true, mode: 'qa' }),
    turnEnd(),
  ])
  expect(found?.kind === 'prompt' && found.text).toBe('the question')
})

test('a transcript with no prompt at all has no candidate', () => {
  n = 0
  expect(candidateOf([turnEnd()])).toBeNull()
  expect(candidateOf([])).toBeNull()
})

// --- the row ---------------------------------------------------------------------

let root: Root | undefined
let container: HTMLDivElement | undefined

async function render(messages: M[], extra: Partial<Parameters<typeof Transcript>[0]> = {}) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(<Transcript messages={messages} sessionId="s" {...extra} />)
  })
  return container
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

const badges = (el: Element) => [...el.querySelectorAll('[data-slot="badge"]')]
const openTooltips = () =>
  [...document.querySelectorAll('[data-slot="tooltip-content"]')].map((el) => el.textContent ?? '')

async function focus(el: HTMLElement) {
  await act(async () => {
    el.focus()
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

/** The element a badge's tooltip hangs off: its focusable trigger. */
const triggerOf = (badge: Element) => {
  const trigger = badge.parentElement
  if (!trigger || trigger.getAttribute('tabindex') !== '0') throw new Error('badge has no focusable trigger')
  return trigger
}

/** The description a screen reader gets for a badge, read through
 * `aria-describedby` rather than assumed to sit next to it. */
const describedBy = (badge: Element) => {
  const id = triggerOf(badge).getAttribute('aria-describedby')
  return id ? (document.getElementById(id)?.textContent ?? null) : null
}

test('a Talk prompt row shows one "Talk" badge, next to the label, and still shows the text as typed', async () => {
  n = 0
  const el = await render([prompt({ text: 'why is the build slow?', mode: 'qa' })])
  const found = badges(el)
  expect(found.map((b) => b.textContent)).toEqual(['Talk'])
  expect(el.textContent).toContain('why is the build slow?')
  // The text is not prefixed, wrapped or otherwise reworded by the badge.
  expect(el.querySelector('p')?.textContent).toBe('why is the build slow?')
  // Beside the "You" label, in the row's own header — not inside the message.
  const badge = found[0]
  expect(badge?.closest('p')).toBeNull()
  expect(badge?.closest('span')?.parentElement?.textContent).toContain('You')
})

test('a Talk badge chosen by hand has nothing to explain: no tooltip trigger, no description', async () => {
  n = 0
  const el = await render([prompt({ text: 'a question', mode: 'qa' })])
  const [badge] = badges(el)
  expect(badge?.closest('[tabindex]')).toBeNull()
  expect(el.querySelector('[aria-describedby]')).toBeNull()
})

test('a Code prompt row has no badge at all', async () => {
  n = 0
  const el = await render([prompt({ text: 'fix it' }), prompt({ text: 'and this', mode: 'code' })])
  expect(badges(el)).toEqual([])
  expect(el.textContent).not.toContain('Talk')
  expect(el.textContent).not.toContain('Q&A')
})

test('a prompt sent as Auto and not decided yet shows "Auto…", and its tooltip says when it is decided', async () => {
  n = 0
  const el = await render([prompt({ text: 'hello', mode: 'auto' })])
  const [badge] = badges(el)
  expect(badges(el).map((b) => b.textContent)).toEqual(['Auto…'])
  expect(badge?.getAttribute('data-variant')).toBe('secondary')
  const tip = "Code or Talk is chosen when this message's turn starts"
  expect(describedBy(badge as Element)).toBe(tip)
  await focus(triggerOf(badge as Element))
  expect(openTooltips()).toEqual([tip])
})

test('Auto choosing Code shows "Code · auto" and "Auto chose Code: <reason>"', async () => {
  n = 0
  const el = await render([decided('code', 'make_changes', 'asks for a new button')])
  const [badge] = badges(el)
  expect(badges(el).map((b) => b.textContent)).toEqual(['Code · auto'])
  const tip = 'Auto chose Code: asks for a new button'
  expect(describedBy(badge as Element)).toBe(tip)
  await focus(triggerOf(badge as Element))
  expect(openTooltips()).toEqual([tip])
})

test('Auto choosing Talk shows "Talk · auto" and "Auto chose Talk: <reason>"', async () => {
  n = 0
  const el = await render([decided('qa', 'read_only', 'just a question')])
  const [badge] = badges(el)
  expect(badges(el).map((b) => b.textContent)).toEqual(['Talk · auto'])
  const tip = 'Auto chose Talk: just a question'
  expect(describedBy(badge as Element)).toBe(tip)
  await focus(triggerOf(badge as Element))
  expect(openTooltips()).toEqual([tip])
})

test('an unclear verdict ran as Talk and reads like any other Auto choice of Talk', async () => {
  n = 0
  const el = await render([decided('qa', 'unclear', 'could be either')])
  const [badge] = badges(el)
  expect(badges(el).map((b) => b.textContent)).toEqual(['Talk · auto'])
  expect(describedBy(badge as Element)).toBe('Auto chose Talk: could be either')
})

test('a failed decision shows "Talk · auto" and says Auto could not decide, with the reason', async () => {
  n = 0
  const el = await render([decided('qa', 'failed', 'Call timed out')])
  const [badge] = badges(el)
  expect(badges(el).map((b) => b.textContent)).toEqual(['Talk · auto'])
  const tip = "Auto couldn't decide, so this ran as Talk: Call timed out"
  expect(describedBy(badge as Element)).toBe(tip)
  await focus(triggerOf(badge as Element))
  expect(openTooltips()).toEqual([tip])
})

test('a decision with no reason still reads as a whole sentence', async () => {
  n = 0
  const el = await render([decided('code', 'make_changes', '  ')])
  const [badge] = badges(el)
  expect(describedBy(badge as Element)).toBe('Auto chose Code: no reason given')
})

test('a reason with markup or ampersands is shown as typed, not escaped or rendered', async () => {
  n = 0
  const el = await render([decided('qa', 'read_only', 'Q&A about <b>tests</b>')])
  const [badge] = badges(el)
  expect(describedBy(badge as Element)).toBe('Auto chose Talk: Q&A about <b>tests</b>')
  expect(el.querySelector('b')).toBeNull()
})

test('the badge is reachable by keyboard: its trigger is in the tab order', async () => {
  n = 0
  const el = await render([decided('qa', 'read_only', 'r')])
  const [badge] = badges(el)
  expect(triggerOf(badge as Element).tabIndex).toBe(0)
})

test('an `auto: true` continuation shows no Auto badge, whatever its own mode', async () => {
  n = 0
  const el = await render([
    prompt({ text: 'go on', auto: true }),
    prompt({ text: 'go on, talking', auto: true, mode: 'qa' }),
  ])
  // Only the continuation's own Talk, labelled as such — never "Auto…" or "· auto".
  expect(badges(el).map((b) => b.textContent)).toEqual(['Talk'])
  expect(el.textContent).not.toContain('Auto')
  expect(el.textContent).not.toContain('auto')
})

test('in a mixed transcript each row carries only its own badge', async () => {
  n = 0
  const el = await render([
    prompt({ text: 'task one' }),
    turnEnd(),
    prompt({ text: 'a question', mode: 'qa' }),
    turnEnd(),
    prompt({ text: 'task two' }),
    turnEnd(),
    prompt({ text: 'waiting', mode: 'auto' }),
  ])
  const rows = [...el.querySelectorAll('[data-transcript-row]')].filter((r) => r.querySelector('[data-slot="badge"]'))
  expect(rows.map((r) => badges(r).map((b) => b.textContent))).toEqual([['Talk'], ['Auto…']])
  expect(rows[0]?.textContent).toContain('a question')
  expect(rows[1]?.textContent).toContain('waiting')
})

test('the badges read Russian under the Russian locale', async () => {
  await i18n.changeLanguage('ru')
  try {
    n = 0
    const el = await render([
      prompt({ text: 'вопрос', mode: 'qa' }),
      prompt({ text: 'ждёт', mode: 'auto' }),
      decided('code', 'make_changes', 'нужны правки'),
      decided('qa', 'failed', 'таймаут'),
    ])
    expect(badges(el).map((b) => b.textContent)).toEqual(['Разговор', 'Авто…', 'Код · авто', 'Разговор · авто'])
    const described = badges(el).map((b) => (b.parentElement?.hasAttribute('aria-describedby') ? describedBy(b) : null))
    expect(described).toEqual([
      null,
      'Код или Разговор выбирается, когда начинается ход этого сообщения',
      'Авто выбрал Код: нужны правки',
      'Авто не смог решить, поэтому выполнено как Разговор: таймаут',
    ])
  } finally {
    // Inside act(): the mounted rows re-render on the language change.
    await act(async () => {
      await i18n.changeLanguage('en')
    })
  }
})

// --- "Run as Code" --------------------------------------------------------------------

const runButtons = (el: Element) =>
  [...el.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent === 'Run as Code')

test('without onRunAsCode there is no button anywhere, even under an Auto-as-Talk prompt', async () => {
  n = 0
  const el = await render([decided('qa', 'read_only', 'r'), turnEnd()])
  expect(runButtons(el)).toEqual([])
})

test('with onRunAsCode, the button sits under the latest prompt when Auto decided it as Talk, and sends its text', async () => {
  n = 0
  const sent: string[] = []
  const el = await render(
    [prompt({ text: 'an older one' }), turnEnd(), decided('qa', 'read_only', 'r', 'please fix the build'), turnEnd()],
    { onRunAsCode: (text) => sent.push(text) },
  )
  const buttons = runButtons(el)
  expect(buttons).toHaveLength(1)
  const button = buttons[0] as HTMLButtonElement
  expect(button.closest('[data-transcript-row]')?.textContent).toContain('please fix the build')
  expect(button.disabled).toBe(false)
  expect(button.getAttribute('type')).toBe('button')
  await act(async () => {
    button.click()
  })
  expect(sent).toEqual(['please fix the build'])
})

test('the text handed back is the message exactly as it was written, whitespace and all', async () => {
  n = 0
  const sent: string[] = []
  const el = await render([decided('qa', 'read_only', 'r', '  line one\n\nline two  ')], {
    onRunAsCode: (text) => sent.push(text),
  })
  await act(async () => {
    runButtons(el)[0]?.click()
  })
  expect(sent).toEqual(['  line one\n\nline two  '])
})

test('only the latest Auto-as-Talk prompt has one: earlier ones and later hand-picked ones do not', async () => {
  n = 0
  const el = await render(
    [decided('qa', 'unclear', 'r', 'first'), turnEnd(), decided('qa', 'failed', 'r', 'second'), turnEnd()],
    { onRunAsCode: () => {} },
  )
  const buttons = runButtons(el)
  expect(buttons).toHaveLength(1)
  expect(buttons[0]?.closest('[data-transcript-row]')?.textContent).toContain('second')
  await act(async () => {
    root?.unmount()
  })
  container?.remove()

  n = 0
  const after = await render(
    [decided('qa', 'read_only', 'r', 'asked as Auto'), turnEnd(), prompt({ text: 'then Code by hand' }), turnEnd()],
    { onRunAsCode: () => {} },
  )
  expect(runButtons(after)).toEqual([])
})

test('Code chosen by Auto, Talk by hand and a pending Auto prompt never get the button', async () => {
  for (const payload of [
    { text: 'x', mode: 'code', modeDecision: { verdict: 'make_changes', reason: 'r' } },
    { text: 'x', mode: 'qa' },
    { text: 'x', mode: 'auto' },
  ]) {
    n = 0
    const el = await render([prompt(payload), turnEnd()], { onRunAsCode: () => {} })
    expect(runButtons(el)).toEqual([])
    await act(async () => {
      root?.unmount()
    })
    container?.remove()
  }
})

test('with runAsCodeDisabled the button is disabled, and a click sends nothing', async () => {
  n = 0
  const sent: string[] = []
  const el = await render([decided('qa', 'read_only', 'r', 'again')], {
    onRunAsCode: (text) => sent.push(text),
    runAsCodeDisabled: true,
  })
  const button = runButtons(el)[0]
  expect(button?.disabled).toBe(true)
  await act(async () => {
    button?.click()
  })
  expect(sent).toEqual([])
})

test('the button explains itself in a tooltip on focus, and again while disabled', async () => {
  const tip = 'Send this message again in Code mode, so the agent can make changes'
  for (const disabled of [false, true]) {
    n = 0
    const el = await render([decided('qa', 'read_only', 'r', 'again')], {
      onRunAsCode: () => {},
      runAsCodeDisabled: disabled,
    })
    const button = runButtons(el)[0] as HTMLButtonElement
    // Enabled, the button itself takes focus; disabled, it cannot, so the
    // wrapper around it does.
    await focus((disabled ? button.parentElement : button) as HTMLElement)
    expect(openTooltips()).toEqual([tip])
    await act(async () => {
      root?.unmount()
    })
    container?.remove()
    document.body.replaceChildren()
  }
})

test('the button reads Russian under the Russian locale', async () => {
  await i18n.changeLanguage('ru')
  try {
    n = 0
    const el = await render([decided('qa', 'read_only', 'r', 'ещё раз')], { onRunAsCode: () => {} })
    const button = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Запустить как'),
    )
    expect(button?.textContent).toBe('Запустить как Код')
  } finally {
    await act(async () => {
      await i18n.changeLanguage('en')
    })
  }
})
