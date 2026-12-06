// progress.ts, the pure half of the status message: folding SDK-shaped
// transcript messages into a ProgressState and rendering it as Telegram HTML.
// The message shapes follow @anthropic-ai/claude-agent-sdk's SDKAssistantMessage,
// SDKUserMessage (with its `tool_use_result` twin), SDKTaskStarted/Progress/
// NotificationMessage and SDKResultMessage, as the worker stores them in
// `messages.payload`.

import { describe, expect, test } from 'bun:test'
import './setup-env'
import { t } from '../src/features/telegram/i18n'
import {
  applyMessage,
  createProgress,
  formatElapsed,
  type ProgressMessage,
  type ProgressState,
  renderStatus,
  renderSummary,
  replayProgress,
  STATUS_BUDGET,
  SUMMARY_BUDGET,
} from '../src/features/telegram/progress'
import { htmlProblem, T0 } from './telegram-bot-harness'

// --- SDK-shaped builders ------------------------------------------------------------

const SDK_SESSION = 'sdk-session-1'
let nextSeq = 1
const iso = (s: number) => new Date(T0 + s * 1000).toISOString()

type Opts = { parent?: string | null; s?: number }

function msg(type: string, payload: Record<string, unknown>, o: Opts = {}): ProgressMessage {
  return {
    seq: nextSeq++,
    type,
    parentToolUseId: o.parent ?? null,
    payload: { type, uuid: crypto.randomUUID(), session_id: SDK_SESSION, ...payload },
    createdAt: iso(o.s ?? 0),
  }
}

const assistant = (content: unknown[], o: Opts = {}) =>
  msg(
    'assistant',
    {
      parent_tool_use_id: o.parent ?? null,
      message: { id: `msg_${nextSeq}`, role: 'assistant', model: 'claude', content },
    },
    o,
  )

const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
  type: 'tool_use',
  id,
  name,
  input,
})

const thinking = (text: string, signature = 'sig-abc') => ({ type: 'thinking', thinking: text, signature })

const toolResult = (
  toolUseId: string,
  o: Opts & { content?: unknown; isError?: boolean; structured?: unknown } = {},
) =>
  msg(
    'user',
    {
      parent_tool_use_id: o.parent ?? null,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: toolUseId,
            content: o.content ?? 'ok',
            ...(o.isError && { is_error: true }),
          },
        ],
      },
      ...(o.structured !== undefined && { tool_use_result: o.structured }),
    },
    o,
  )

const system = (subtype: string, fields: Record<string, unknown>, o: Opts = {}) =>
  msg('system', { subtype, ...fields }, o)

const taskStarted = (f: Record<string, unknown>, o: Opts = {}) =>
  system('task_started', { task_type: 'local_agent', ...f }, o)

const taskProgress = (f: Record<string, unknown>, o: Opts = {}) =>
  system(
    'task_progress',
    { usage: { total_tokens: 10, tool_uses: 1, duration_ms: 1000 }, ...f },
    o,
  )

const taskNotification = (f: Record<string, unknown>, o: Opts = {}) =>
  system('task_notification', { output_file: '/tmp/out', summary: '', ...f }, o)

const result = (o: Opts = {}) =>
  msg('result', { subtype: 'success', is_error: false, num_turns: 3, result: 'done' }, o)

const fold = (messages: ProgressMessage[], state = createProgress(T0)): ProgressState =>
  messages.reduce((s, m) => applyMessage(s, m), state)

const EN = { locale: 'en' as const, now: T0 + 65_000, showThoughts: true }

const lines = (html: string) => html.split('\n')

// --- subagents ---------------------------------------------------------------------

describe('helper agents', () => {
  /** A turn that plans, delegates to two subagents in parallel, and then edits. */
  function twoAgentTurn(): ProgressMessage[] {
    return [
      assistant([
        { type: 'text', text: 'I will split this in two.' },
        toolUse('tu_todo', 'TodoWrite', {
          todos: [
            { content: 'Design', status: 'in_progress', activeForm: 'Designing' },
            { content: 'Test', status: 'pending', activeForm: 'Testing' },
          ],
        }),
      ]),
      toolResult('tu_todo', { s: 1 }),
      assistant(
        [
          toolUse('tu_arch', 'Agent', {
            description: 'design the runner',
            prompt: 'Design it',
            subagent_type: 'agentoo:architect',
            run_in_background: false,
          }),
          toolUse('tu_test', 'Agent', {
            description: 'write the tests',
            prompt: 'Test it',
            subagent_type: 'tester',
            run_in_background: false,
          }),
        ],
        { s: 2 },
      ),
      taskStarted(
        {
          task_id: 'task_a',
          tool_use_id: 'tu_arch',
          description: 'design the runner',
          subagent_type: 'agentoo:architect',
          is_backgrounded: false,
        },
        { s: 2 },
      ),
      taskStarted(
        {
          task_id: 'task_b',
          tool_use_id: 'tu_test',
          description: 'write the tests',
          subagent_type: 'tester',
          is_backgrounded: false,
        },
        { s: 2 },
      ),
      assistant([toolUse('sa_1', 'Read', { file_path: '/repo/src/runner.ts' })], {
        parent: 'tu_arch',
        s: 3,
      }),
      assistant([toolUse('sb_1', 'Bash', { command: 'bun test tests/runner.test.ts' })], {
        parent: 'tu_test',
        s: 4,
      }),
      toolResult('sa_1', { parent: 'tu_arch', s: 5 }),
      toolResult('sb_1', { parent: 'tu_test', s: 5 }),
      toolResult('tu_arch', {
        s: 20,
        content: [{ type: 'text', text: 'Design done' }],
        structured: { status: 'completed', prompt: 'Design it', content: [] },
      }),
      toolResult('tu_test', {
        s: 30,
        content: [{ type: 'text', text: 'Tests done' }],
        structured: { status: 'completed', prompt: 'Test it', content: [] },
      }),
      assistant([toolUse('tu_edit', 'Edit', { file_path: '/repo/src/runner.ts' })], { s: 40 }),
    ]
  }

  test('a two-subagent turn: both agents named, subagent steps counted and tagged', () => {
    const state = fold(twoAgentTurn())
    // 2 spawns + 1 Read + 1 Bash (inside the agents) + 1 Edit; TodoWrite is the plan, not a step.
    expect(state.stepCount).toBe(5)
    expect(state.steps.map((s) => s.agentId)).toEqual([null, null, 'tu_arch', 'tu_test', null])
    expect(state.agentOrder).toEqual(['tu_arch', 'tu_test'])
    expect(state.agents.tu_arch).toMatchObject({ name: 'architect', status: 'completed' })
    expect(state.agents.tu_test).toMatchObject({ name: 'tester', status: 'completed' })

    const html = renderStatus(state, { ...EN, now: T0 + 45_000 })
    expect(html).toContain('📖 Read /repo/src/runner.ts (architect)')
    expect(html).toContain('⚡ Bash bun test tests/runner.test.ts (tester)')
    expect(html).toContain(`🤖 Agents: ${t('en', 'progress.done', { n: 2 })}`)
    // The architect ran from 2 s to 20 s; the tester from 2 s to 30 s.
    expect(html).toContain('✓ architect · design the runner · 0:18')
    expect(html).toContain('✓ tester · write the tests · 0:28')
    // The main thread's step carries no tag.
    expect(lines(html)).toContain('✏️ Edit /repo/src/runner.ts')
    expect(htmlProblem(html)).toBeNull()
  })

  test('while they run, each shows its latest progress line', () => {
    const turn = twoAgentTurn().slice(0, 7)
    const state = fold([
      ...turn,
      taskProgress({ task_id: 'task_a', tool_use_id: 'tu_arch', description: 'x', summary: 'reading the runner' }, { s: 6 }),
      // Found by task_id alone, as some CLIs send it.
      taskProgress({ task_id: 'task_b', description: 'x', last_tool_name: 'Bash' }, { s: 6 }),
    ])
    expect(state.agents.tu_arch?.status).toBe('running')
    const html = renderStatus(state, { ...EN, now: T0 + 10_000 })
    expect(html).toContain(`🤖 Agents: ${t('en', 'progress.running', { n: 2 })}`)
    expect(html).toContain('• architect · design the runner — reading the runner · 0:08')
    expect(html).toContain('• tester · write the tests — Bash · 0:08')
  })

  test('a foreground agent: task_started → running, its tool_result → completed', () => {
    let state = fold([
      assistant([toolUse('tu_1', 'Agent', { description: 'scan', prompt: 'scan', subagent_type: 'scout' })]),
      taskStarted({ task_id: 't1', tool_use_id: 'tu_1', description: 'scan', subagent_type: 'scout', is_backgrounded: false }, { s: 1 }),
    ])
    expect(state.agents.tu_1?.status).toBe('running')
    state = applyMessage(state, toolResult('tu_1', { s: 9, structured: { status: 'completed', content: [] } }))
    expect(state.agents.tu_1?.status).toBe('completed')
    expect(state.agents.tu_1?.endedAt).toBe(T0 + 9_000)
  })

  test('a background launch receipt (async_launched) does not complete the agent; task_notification does', () => {
    // run_in_background is absent from the input (background is the SDK's
    // default) and task_started has not arrived: the receipt alone must say it.
    let state = fold([
      assistant([toolUse('tu_bg', 'Agent', { description: 'long audit', prompt: 'audit', subagent_type: 'auditor' })]),
      toolResult('tu_bg', {
        s: 1,
        content: [{ type: 'text', text: 'Async agent launched successfully.' }],
        structured: { status: 'async_launched', agentId: 'a1', description: 'long audit', prompt: 'audit' },
      }),
    ])
    expect(state.agents.tu_bg?.status).toBe('running')
    expect(state.agents.tu_bg?.endedAt).toBeNull()

    state = fold(
      [
        taskStarted({ task_id: 'task_bg', tool_use_id: 'tu_bg', description: 'long audit', subagent_type: 'auditor', is_backgrounded: true }, { s: 2 }),
        taskNotification({ task_id: 'task_bg', tool_use_id: 'tu_bg', status: 'completed', summary: 'found 3 issues' }, { s: 50 }),
      ],
      state,
    )
    expect(state.agents.tu_bg).toMatchObject({ status: 'completed', summary: 'found 3 issues', endedAt: T0 + 50_000 })
  })

  test('is_backgrounded on task_started, or run_in_background on the call, also makes the result a receipt', () => {
    const viaStarted = fold([
      assistant([toolUse('tu_a', 'Agent', { description: 'a', prompt: 'a' })]),
      taskStarted({ task_id: 'ta', tool_use_id: 'tu_a', description: 'a', is_backgrounded: true }),
      toolResult('tu_a', { s: 1 }),
    ])
    expect(viaStarted.agents.tu_a?.status).toBe('running')

    const viaInput = fold([
      assistant([toolUse('tu_b', 'Task', { description: 'b', prompt: 'b', run_in_background: true })]),
      toolResult('tu_b', { s: 1 }),
    ])
    expect(viaInput.agents.tu_b?.status).toBe('running')
    // Ended only by its notification, matched by task id.
    const ended = fold(
      [
        taskStarted({ task_id: 'tb', tool_use_id: 'tu_b', description: 'b' }, { s: 2 }),
        taskNotification({ task_id: 'tb', status: 'stopped' }, { s: 3 }),
      ],
      viaInput,
    )
    expect(ended.agents.tu_b?.status).toBe('stopped')
  })

  test('an is_error tool_result fails the agent; a failed notification fails a background one', () => {
    const failed = fold([
      assistant([toolUse('tu_x', 'Agent', { description: 'x', prompt: 'x', subagent_type: 'x' })]),
      toolResult('tu_x', { s: 1, isError: true, content: 'boom' }),
    ])
    expect(failed.agents.tu_x?.status).toBe('failed')

    const bg = fold([
      assistant([toolUse('tu_y', 'Agent', { description: 'y', prompt: 'y', run_in_background: true })]),
      taskStarted({ task_id: 'ty', tool_use_id: 'tu_y', description: 'y', is_backgrounded: true }),
      toolResult('tu_y', { s: 1, structured: { status: 'async_launched', agentId: 'y', description: 'y', prompt: 'y' } }),
      taskNotification({ task_id: 'ty', tool_use_id: 'tu_y', status: 'failed', summary: 'crashed' }, { s: 2 }),
    ])
    expect(bg.agents.tu_y?.status).toBe('failed')
    const html = renderStatus(bg, EN)
    expect(html).toContain(`🤖 Agents: ${t('en', 'progress.failed', { n: 1 })}`)
    expect(html).toContain('✗ ')
  })

  test('housekeeping tasks (ambient / skip_transcript) are not listed', () => {
    const state = fold([
      taskStarted({ task_id: 'h1', tool_use_id: 'tu_h1', description: 'watch', ambient: true }),
      taskStarted({ task_id: 'h2', tool_use_id: 'tu_h2', description: 'cache', skip_transcript: true }),
    ])
    expect(state.agentOrder).toEqual([])
    expect(renderStatus(state, EN)).not.toContain('🤖')
  })

  test('a background shell command is a background task, not an agent', () => {
    let state = fold([
      assistant([toolUse('tu_sh', 'Bash', { command: 'npm run dev', run_in_background: true })]),
      // As the SDK sends it: no subagent_type, and the description is the command.
      taskStarted({ task_id: 'sh1', tool_use_id: 'tu_sh', task_type: 'local_bash', description: 'npm run dev', is_backgrounded: true }, { s: 1 }),
      // The shape some producers use: an explicit `command`.
      system('task_started', { task_id: 'sh2', command: 'tail -f log.txt' }, { s: 2 }),
    ])
    expect(state.agentOrder).toEqual([])
    expect(state.backgroundOrder).toEqual(['sh1', 'sh2'])
    let html = renderStatus(state, { ...EN, now: T0 + 11_000 })
    expect(html).toContain(`🖥 Background: ${t('en', 'progress.running', { n: 2 })}`)
    expect(html).toContain('• npm run dev · 0:10')
    expect(html).toContain('• tail -f log.txt · 0:09')

    state = applyMessage(state, taskNotification({ task_id: 'sh1', status: 'completed' }, { s: 12 }))
    expect(state.background.sh1?.status).toBe('completed')
    html = renderStatus(state, { ...EN, now: T0 + 13_000 })
    expect(html).toContain(
      `🖥 Background: ${t('en', 'progress.running', { n: 1 })} · ${t('en', 'progress.done', { n: 1 })}`,
    )
    expect(html).not.toContain('• npm run dev')
  })
})

// --- the plan --------------------------------------------------------------------------

describe('the plan', () => {
  const todo = (content: string, status: string, activeForm = `${content}ing`) => ({
    content,
    status,
    activeForm,
  })

  test('TodoWrite: done/total, the percentage of the list, and what is in progress', () => {
    let state = fold([
      assistant([
        toolUse('w1', 'TodoWrite', {
          todos: [todo('Read', 'completed'), todo('Fix', 'in_progress', 'Fixing the bug'), todo('Test', 'pending')],
        }),
      ]),
    ])
    expect(state.stepCount).toBe(0)
    expect(renderStatus(state, EN)).toContain('📋 Plan 1/3 (33%) · Fixing the bug')

    // The latest call is the whole list.
    state = applyMessage(
      state,
      assistant([
        toolUse('w2', 'TodoWrite', {
          todos: [todo('Read', 'completed'), todo('Fix', 'completed'), todo('Test', 'in_progress', 'Running the tests')],
        }),
      ]),
    )
    expect(renderStatus(state, EN)).toContain('📋 Plan 2/3 (67%) · Running the tests')
    expect(state.stepCount).toBe(0)
  })

  test('no plan, no percentage: steps alone never show a % or a 📋 line', () => {
    const state = fold([
      assistant([toolUse('r1', 'Read', { file_path: 'a.ts' }), toolUse('r2', 'Grep', { pattern: 'x' })]),
    ])
    const html = renderStatus(state, EN)
    expect(state.plan).toBeNull()
    expect(html).not.toContain('%')
    expect(html).not.toContain('📋')
    // An emptied list is no plan either.
    const emptied = applyMessage(
      fold([assistant([toolUse('w', 'TodoWrite', { todos: [todo('A', 'pending')] })])]),
      assistant([toolUse('w2', 'TodoWrite', { todos: [] })]),
    )
    expect(emptied.plan).toBeNull()
    expect(renderStatus(emptied, EN)).not.toContain('%')
  })

  test('a subagent’s own TodoWrite does not replace the main thread’s plan', () => {
    const state = fold([
      assistant([toolUse('w1', 'TodoWrite', { todos: [todo('Main', 'pending'), todo('Other', 'pending')] })]),
      assistant([toolUse('sw', 'TodoWrite', { todos: [todo('Sub', 'completed')] })], { parent: 'tu_agent' }),
    ])
    expect(state.plan?.map((p) => p.label)).toEqual(['Main', 'Other'])
    expect(renderStatus(state, EN)).toContain('📋 Plan 0/2 (0%)')
  })

  test('TaskCreate / TaskUpdate (best effort): the id comes from the result, updates find it', () => {
    const state = fold([
      assistant([toolUse('c1', 'TaskCreate', { subject: 'Write migration', activeForm: 'Writing the migration' })]),
      toolResult('c1', { content: 'Task #1 created successfully: Write migration' }),
      assistant([toolUse('c2', 'TaskCreate', { subject: 'Run tests' })]),
      toolResult('c2', { structured: { task: { id: '2', subject: 'Run tests' } } }),
      assistant([toolUse('u1', 'TaskUpdate', { taskId: '1', status: 'completed' })]),
      assistant([toolUse('u2', 'TaskUpdate', { taskId: '2', status: 'in_progress' })]),
    ])
    expect(state.plan?.map((p) => [p.id, p.status])).toEqual([
      ['1', 'completed'],
      ['2', 'in_progress'],
    ])
    expect(state.stepCount).toBe(0)
    expect(renderStatus(state, EN)).toContain('📋 Plan 1/2 (50%) · Run tests')
  })
})

// --- thoughts --------------------------------------------------------------------------

describe('thoughts', () => {
  test('a thinking block with words is the thought', () => {
    const state = fold([assistant([thinking('Considering the schema first')])])
    expect(state.thought).toEqual({ text: 'Considering the schema first', agentId: null })
    expect(renderStatus(state, EN)).toContain('💭 <i>Considering the schema first</i>')
  })

  test('empty, whitespace-only and signature-only thinking, and redacted_thinking, are ignored', () => {
    const base = createProgress(T0)
    for (const block of [
      thinking(''),
      thinking('   \n\t '),
      { type: 'thinking', signature: 'only-a-signature' },
      { type: 'thinking', thinking: 42, signature: 's' },
      { type: 'redacted_thinking', data: 'EuYBCkQYAiJA…opaque' },
    ]) {
      const next = applyMessage(base, assistant([block]))
      expect(next.thought).toBeNull()
      // Nothing visible changed, so a caller has no edit to make.
      expect(next.revision).toBe(base.revision)
    }
  })

  test('an empty thinking block after a real one keeps the real one', () => {
    const state = fold([
      assistant([thinking('Planning the refactor')]),
      assistant([thinking(''), { type: 'redacted_thinking', data: 'xx' }]),
    ])
    expect(state.thought?.text).toBe('Planning the refactor')
  })

  test('intermediate assistant text is a thought too; a subagent’s is tagged', () => {
    const state = fold([
      assistant([toolUse('tu_s', 'Agent', { description: 'look', prompt: 'look', subagent_type: 'scout' })]),
      assistant([{ type: 'text', text: 'Now checking the router.' }], { parent: 'tu_s' }),
    ])
    expect(state.thought).toEqual({ text: 'Now checking the router.', agentId: 'tu_s' })
    expect(renderStatus(state, EN)).toContain('💭 <i>Now checking the router.</i> (scout)')
  })

  test('showThoughts false drops exactly the 💭 line and nothing else', () => {
    const state = fold([
      assistant([toolUse('w', 'TodoWrite', { todos: [{ content: 'A', status: 'in_progress', activeForm: 'Doing A' }] })]),
      assistant([toolUse('tu_s', 'Agent', { description: 'look', prompt: 'look', subagent_type: 'scout' })]),
      taskStarted({ task_id: 's', tool_use_id: 'tu_s', description: 'look' }),
      assistant([thinking('A private thought'), toolUse('r', 'Read', { file_path: 'x.ts' })]),
    ])
    const on = renderStatus(state, EN)
    const off = renderStatus(state, { ...EN, showThoughts: false })
    expect(on).toContain('💭')
    expect(off).not.toContain('💭')
    expect(off).not.toContain('A private thought')
    expect(lines(off)).toEqual(lines(on).filter((line) => !line.startsWith('💭')))
  })
})

// --- budgets and well-formed HTML ---------------------------------------------------------

describe('budgets', () => {
  // Markup, entities, and astral characters (a cut between surrogate halves would be invalid).
  const NASTY = '<b>&amp;</b> <script>&&&</script> > < & "q" 😀𝕏'

  function hugeState(steps: number): ProgressState {
    const messages: ProgressMessage[] = [
      assistant([
        toolUse('plan', 'TodoWrite', {
          todos: Array.from({ length: 50 }, (_, i) => ({
            content: `${NASTY} item ${i} ${'x'.repeat(200)}`,
            status: i % 3 === 0 ? 'completed' : i === 1 ? 'in_progress' : 'pending',
            activeForm: `${NASTY} doing ${i} ${'y'.repeat(300)}`,
          })),
        }),
      ]),
    ]
    for (let a = 0; a < 30; a += 1) {
      messages.push(
        assistant([
          toolUse(`ag${a}`, 'Agent', {
            description: `${NASTY} agent ${a} ${'d'.repeat(300)}`,
            prompt: 'p',
            subagent_type: `<agent&${a}>${'n'.repeat(100)}`,
          }),
        ]),
        taskProgress({ tool_use_id: `ag${a}`, task_id: `ta${a}`, description: 'x', summary: `${NASTY}${'s'.repeat(500)}` }),
      )
    }
    for (let b = 0; b < 20; b += 1) {
      messages.push(system('task_started', { task_id: `bash${b}`, command: `${NASTY} cmd ${b} ${'c'.repeat(400)}` }))
    }
    for (let i = 0; i < steps; i += 1) {
      messages.push(
        assistant(
          [toolUse(`s${i}`, 'Bash', { command: `${NASTY} step ${i} ${'z'.repeat(150)}` })],
          i % 2 === 0 ? {} : { parent: `ag${i % 30}` },
        ),
      )
    }
    // An agent whose name alone is longer than the whole budget, with steps and a thought.
    messages.push(
      assistant([toolUse('giant', 'Agent', { description: 'g', prompt: 'g', subagent_type: `${NASTY}${'N'.repeat(5_000)}` })]),
      assistant([toolUse('gs', 'Read', { file_path: 'g.ts' })], { parent: 'giant' }),
    )
    messages.push(assistant([thinking(`${NASTY.repeat(500)}`)]))
    return fold(messages)
  }

  for (const steps of [0, 1, 5, 120, 500]) {
    test(`${steps} steps, 30 agents, 20 shells, a 50-item plan, a huge thought, <>& everywhere: status ≤ ${STATUS_BUDGET} and well-formed`, () => {
      const state = hugeState(steps)
      expect(state.stepCount).toBe(steps + 32)
      for (const locale of ['en', 'ru'] as const) {
        for (const showThoughts of [true, false]) {
          const html = renderStatus(state, { locale, now: T0 + 7_200_000, showThoughts })
          expect(html.length).toBeLessThanOrEqual(STATUS_BUDGET)
          expect(htmlProblem(html)).toBeNull()
          // The header always survives.
          expect(html.startsWith(`⏳ <b>${t(locale, 'progress.working')}</b>`)).toBe(true)
        }
      }
    })

    test(`${steps} steps: the summary of every outcome is ≤ ${SUMMARY_BUDGET} (< 4096) and well-formed`, () => {
      const state = hugeState(steps)
      for (const outcome of ['completed', 'failed', 'interrupted', 'stopped_turn_limit', 'stalled', null]) {
        for (const locale of ['en', 'ru'] as const) {
          const html = renderSummary(state, {
            locale,
            now: T0 + 7_200_000,
            outcome,
            detail: `${NASTY.repeat(200)}`,
          })
          expect(html.length).toBeLessThanOrEqual(SUMMARY_BUDGET)
          expect(html.length).toBeLessThan(4096)
          expect(htmlProblem(html)).toBeNull()
        }
      }
    })
  }
})

// --- the summary -------------------------------------------------------------------------

describe('the summary', () => {
  const bashSteps = (n: number, s = 0) =>
    Array.from({ length: n }, (_, i) =>
      assistant([toolUse(`b${i}`, 'Bash', { command: `echo step-${i}-${'w'.repeat(40)}` })], { s }),
    )

  test('a short turn: header, then every step in an expandable quote, no "earlier" line', () => {
    const state = fold([
      ...bashSteps(3),
      assistant([toolUse('tu_s', 'Agent', { description: 'help', prompt: 'help', subagent_type: 'scout' })]),
      toolResult('tu_s', { s: 5 }),
    ])
    const html = renderSummary(state, { locale: 'en', now: T0 + 65_000, outcome: 'completed' })
    const [head, ...rest] = lines(html)
    expect(head).toBe(
      `${t('en', 'summary.done', { time: '1:05' })} · ${t('en', 'summary.agents', { n: 1 })} · ${t('en', 'progress.stepsCount', { n: 4 })}`,
    )
    expect(rest[0]?.startsWith('<blockquote expandable>⚡ Bash echo step-0')).toBe(true)
    expect(html.endsWith('</blockquote>')).toBe(true)
    expect(html).not.toContain(t('en', 'progress.earlier', { n: 1 }).slice(0, 5))
    expect(html).not.toContain('💭')
  })

  test('a long turn: the oldest steps go, one line counts them, the newest are kept in order', () => {
    const state = fold(bashSteps(400))
    expect(state.stepCount).toBe(400)
    const html = renderSummary(state, { locale: 'en', now: T0 + 1000, outcome: 'completed' })
    expect(html.length).toBeLessThanOrEqual(SUMMARY_BUDGET)
    const quote = /<blockquote expandable>([\s\S]*)<\/blockquote>$/.exec(html)?.[1] ?? ''
    const [first, ...kept] = quote.split('\n')
    const hidden = Number(/(\d+)$/.exec(first ?? '')?.[1])
    expect(first).toBe(t('en', 'progress.earlier', { n: hidden }))
    expect(hidden + kept.length).toBe(400)
    expect(kept.length).toBeGreaterThan(10)
    // The newest step is the last line, and the kept lines are a contiguous tail.
    expect(kept[kept.length - 1]).toContain('step-399-')
    kept.forEach((line, i) => expect(line).toContain(`step-${400 - kept.length + i}-`))
  })

  test('more steps than are kept in memory: the count still says how many there were', () => {
    // 301 short steps fit in the message, but only 300 are held.
    const state = fold(Array.from({ length: 301 }, (_, i) => assistant([toolUse(`g${i}`, 'Glob', { pattern: `${i}` })])))
    expect(state.stepCount).toBe(301)
    expect(state.steps).toHaveLength(300)
    const html = renderSummary(state, { locale: 'en', now: T0, outcome: 'completed' })
    expect(html).toContain(`<blockquote expandable>${t('en', 'progress.earlier', { n: 1 })}\n🔎 Glob 1\n`)
  })

  test('failed, stopped and turn-limit headers; the detail on its own line', () => {
    const state = fold(bashSteps(2))
    const opts = { locale: 'en' as const, now: T0 + 125_000 }
    expect(lines(renderSummary(state, { ...opts, outcome: 'failed', detail: 'API  said\nno <x>' })).slice(0, 2)).toEqual([
      `${t('en', 'summary.failed', { time: '2:05' })} · ${t('en', 'progress.stepsCount', { n: 2 })}`,
      '<i>API said no &lt;x&gt;</i>',
    ])
    expect(lines(renderSummary(state, { ...opts, outcome: 'interrupted' }))[0]).toBe(
      `${t('en', 'summary.stopped', { time: '2:05' })} · ${t('en', 'progress.stepsCount', { n: 2 })}`,
    )
    expect(lines(renderSummary(state, { ...opts, outcome: 'stopped_turn_limit' }))[0]).toBe(
      `${t('en', 'outcome.limit')} · 2:05 · ${t('en', 'progress.stepsCount', { n: 2 })}`,
    )
    // Done never carries the detail.
    expect(renderSummary(state, { ...opts, outcome: 'completed', detail: 'ignored' })).not.toContain('ignored')
  })

  test('a turn with no steps is the header alone', () => {
    expect(renderSummary(createProgress(T0), { locale: 'en', now: T0 + 3_000, outcome: 'completed' })).toBe(
      t('en', 'summary.done', { time: '0:03' }),
    )
  })
})

// --- languages ------------------------------------------------------------------------------

describe('en and ru', () => {
  const state = () =>
    fold([
      assistant([toolUse('w', 'TodoWrite', { todos: [{ content: 'A', status: 'completed', activeForm: 'A' }, { content: 'B', status: 'pending', activeForm: 'B' }] })]),
      assistant([toolUse('tu_s', 'Agent', { description: 'scan', prompt: 'scan' })]),
      taskStarted({ task_id: 's', tool_use_id: 'tu_s', description: 'scan' }),
      assistant([toolUse('r', 'Read', { file_path: 'x.ts' })], { parent: 'tu_s' }),
      assistant([toolUse('g', 'Grep', { pattern: 'y' })]),
    ])

  test('the status message in English and in Russian', () => {
    const en = renderStatus(state(), { locale: 'en', now: T0 + 5_000, showThoughts: true })
    const ru = renderStatus(state(), { locale: 'ru', now: T0 + 5_000, showThoughts: true })
    expect(lines(en)[0]).toBe('⏳ <b>Working</b> · 0:05 · steps: 3')
    expect(lines(ru)[0]).toBe('⏳ <b>Работаю</b> · 0:05 · шагов: 3')
    expect(en).toContain('📋 Plan 1/2 (50%)')
    expect(ru).toContain('📋 План 1/2 (50%)')
    expect(en).toContain('🤖 Agents: 1 running')
    expect(ru).toContain('🤖 Агенты: работают: 1')
    // An unnamed agent's steps are tagged with the localized word.
    expect(en).toContain('📖 Read x.ts (agent)')
    expect(ru).toContain('📖 Read x.ts (агент)')
    expect(en).toContain('<b>Recent</b>')
    expect(ru).toContain('<b>Недавнее</b>')
  })

  test('the summary in English and in Russian', () => {
    const en = renderSummary(state(), { locale: 'en', now: T0 + 65_000, outcome: 'completed' })
    const ru = renderSummary(state(), { locale: 'ru', now: T0 + 65_000, outcome: 'completed' })
    expect(lines(en)[0]).toBe('✅ Done in 1:05 · agents: 1 · steps: 3')
    expect(lines(ru)[0]).toBe('✅ Готово за 1:05 · агентов: 1 · шагов: 3')
  })
})

// --- a turn whose start is not known --------------------------------------------------------
// A restart that could not tell which prompt a status was for replays nothing, so
// it has no start: no duration is given rather than a made-up one. Literal
// strings, not t(): these pin the exact bytes a user sees.

describe('untimed headers (start unknown)', () => {
  const twoSteps = () =>
    fold([
      assistant([toolUse('b1', 'Bash', { command: 'make' })]),
      assistant([toolUse('g1', 'Grep', { pattern: 'x' })]),
    ])
  const untimed = (state: ProgressState): ProgressState => ({ ...state, startedAt: null })
  const at = { now: T0 + 125_000 }

  for (const [locale, rows] of [
    [
      'en',
      [
        ['completed', null, '✅ Done'],
        ['drained', null, '✅ Done'],
        ['failed', 'API  said\nno', '❌ Failed\n<i>API said no</i>'],
        ['interrupted', null, '⏹ Stopped'],
        ['stopped_turn_limit', null, '⚠️ Stopped: turn limit reached'],
        ['stopped_api_error', 'overloaded', '⚠️ Stopped: API error\n<i>overloaded</i>'],
        ['unknown', null, '⚠️ The turn ended without a clear result'],
        [null, null, '⚠️ The turn ended without a clear result'],
      ],
    ],
    [
      'ru',
      [
        ['completed', null, '✅ Готово'],
        ['failed', 'boom', '❌ Ошибка\n<i>boom</i>'],
        ['interrupted', null, '⏹ Остановлено'],
        ['stopped_turn_limit', null, '⚠️ Остановлено: достигнут лимит ходов'],
        [null, null, '⚠️ Ход завершился без внятного результата'],
      ],
    ],
  ] as const) {
    for (const [outcome, detail, want] of rows) {
      test(`${locale}, ${outcome}: no steps is the bare untimed header, no "· time"`, () => {
        const html = renderSummary(createProgress(null), { locale, ...at, outcome, detail })
        expect(html).toBe(want)
        expect(html).not.toMatch(/\d:\d\d/)
      })
    }
  }

  test('the Untimed keys are the bare headers in both languages', () => {
    expect([t('en', 'summary.doneUntimed'), t('en', 'summary.failedUntimed'), t('en', 'summary.stoppedUntimed')]).toEqual([
      '✅ Done',
      '❌ Failed',
      '⏹ Stopped',
    ])
    expect([t('ru', 'summary.doneUntimed'), t('ru', 'summary.failedUntimed'), t('ru', 'summary.stoppedUntimed')]).toEqual([
      '✅ Готово',
      '❌ Ошибка',
      '⏹ Остановлено',
    ])
  })

  test('with steps: the counts follow the untimed header, the step log is unchanged', () => {
    const timed = renderSummary(twoSteps(), { locale: 'en', ...at, outcome: 'completed' })
    const html = renderSummary(untimed(twoSteps()), { locale: 'en', ...at, outcome: 'completed' })
    expect(lines(html)[0]).toBe('✅ Done · steps: 2')
    expect(lines(html).slice(1)).toEqual(lines(timed).slice(1))
    expect(lines(renderSummary(untimed(twoSteps()), { locale: 'ru', ...at, outcome: 'stopped_turn_limit' }))[0]).toBe(
      '⚠️ Остановлено: достигнут лимит ходов · шагов: 2',
    )
  })

  test('renderStatus leaves the time out: header alone, or header and step count', () => {
    expect(renderStatus(createProgress(null), { locale: 'en', now: T0 + 90_000, showThoughts: true })).toBe('⏳ <b>Working</b>')
    expect(renderStatus(createProgress(null), { locale: 'ru', now: T0 + 90_000, showThoughts: true })).toBe('⏳ <b>Работаю</b>')
    // Replayed messages with no time of their own and no `at`: nothing to start from.
    const replayed = replayProgress([
      { seq: 1, type: 'assistant', parentToolUseId: null, payload: { type: 'assistant', message: { content: [toolUse('r1', 'Read', { file_path: 'a.ts' })] } } },
    ])
    expect(replayed.startedAt).toBeNull()
    expect(lines(renderStatus(replayed, { locale: 'en', now: T0 + 90_000, showThoughts: true }))[0]).toBe('⏳ <b>Working</b> · steps: 1')
  })

  test('a known start is unchanged, byte for byte, in both languages', () => {
    const state = twoSteps()
    const head = (locale: 'en' | 'ru', outcome: string | null, detail: string | null = null) =>
      lines(renderSummary(state, { locale, ...at, outcome, detail })).slice(0, detail ? 2 : 1)
    expect(head('en', 'completed')).toEqual(['✅ Done in 2:05 · steps: 2'])
    expect(head('en', 'failed', 'boom')).toEqual(['❌ Failed after 2:05 · steps: 2', '<i>boom</i>'])
    expect(head('en', 'interrupted')).toEqual(['⏹ Stopped after 2:05 · steps: 2'])
    expect(head('en', 'stopped_turn_limit')).toEqual(['⚠️ Stopped: turn limit reached · 2:05 · steps: 2'])
    expect(head('en', null)).toEqual(['⚠️ The turn ended without a clear result · 2:05 · steps: 2'])
    expect(head('ru', 'completed')).toEqual(['✅ Готово за 2:05 · шагов: 2'])
    expect(head('ru', 'failed', 'boom')).toEqual(['❌ Ошибка через 2:05 · шагов: 2', '<i>boom</i>'])
    expect(head('ru', 'interrupted')).toEqual(['⏹ Остановлено через 2:05 · шагов: 2'])
    expect(head('ru', 'stopped_turn_limit')).toEqual(['⚠️ Остановлено: достигнут лимит ходов · 2:05 · шагов: 2'])
    // A start at the very end is 0:00, still timed: only an unknown start drops it.
    expect(renderSummary(createProgress(T0), { locale: 'en', now: T0, outcome: 'completed' })).toBe('✅ Done in 0:00')
    expect(lines(renderStatus(state, { locale: 'en', ...at, showThoughts: true }))[0]).toBe('⏳ <b>Working</b> · 2:05 · steps: 2')
    expect(lines(renderStatus(state, { locale: 'ru', ...at, showThoughts: true }))[0]).toBe('⏳ <b>Работаю</b> · 2:05 · шагов: 2')
  })
})

// --- replay ----------------------------------------------------------------------------------

describe('replayProgress', () => {
  function threeRuns(): ProgressMessage[] {
    return [
      msg('prompt', { text: 'go' }, { s: 0 }),
      assistant([toolUse('a1', 'Read', { file_path: 'a' })], { s: 1 }),
      assistant([toolUse('a2', 'Read', { file_path: 'b' })], { s: 2 }),
      // A subagent's own result: not the end of a run.
      msg('result', { subtype: 'success', result: 'sub' }, { parent: 'a2', s: 3 }),
      result({ s: 4 }),
      assistant([toolUse('b1', 'Grep', { pattern: 'c' })], { s: 5 }),
      assistant([toolUse('b2', 'Grep', { pattern: 'd' })], { s: 6 }),
      assistant([toolUse('b3', 'Grep', { pattern: 'e' })], { s: 7 }),
      result({ s: 8 }),
      assistant([toolUse('c1', 'Edit', { file_path: 'f' })], { s: 9 }),
    ]
  }

  test('stopAfterResults cuts at that many top-level results, and lastAt is where it cut', () => {
    const one = replayProgress(threeRuns(), { stopAfterResults: 1 })
    expect(one.stepCount).toBe(2)
    expect(one.results).toBe(1)
    expect(one.lastAt).toBe(T0 + 4_000)
    expect(one.startedAt).toBe(T0)

    const two = replayProgress(threeRuns(), { stopAfterResults: 2 })
    expect(two.stepCount).toBe(5)
    expect(two.lastAt).toBe(T0 + 8_000)

    const all = replayProgress(threeRuns())
    expect(all.stepCount).toBe(6)
    expect(all.results).toBe(2)
    expect(all.lastAt).toBe(T0 + 9_000)
  })

  test('a replay equals folding the same messages one by one', () => {
    const messages = threeRuns()
    expect(replayProgress(messages)).toEqual(fold(messages, createProgress(null)))
  })
})

// --- the reducer's contract ------------------------------------------------------------------

describe('applyMessage', () => {
  test('never changes the state it is given', () => {
    const before = fold([
      assistant([toolUse('w', 'TodoWrite', { todos: [{ content: 'A', status: 'pending', activeForm: 'A' }] })]),
      assistant([toolUse('tu_s', 'Agent', { description: 's', prompt: 's' })]),
      taskStarted({ task_id: 's', tool_use_id: 'tu_s', description: 's' }),
      system('task_started', { task_id: 'sh', command: 'sleep 9' }),
    ])
    const snapshot = structuredClone(before)
    for (const m of [
      toolResult('tu_s', { s: 3 }),
      taskNotification({ task_id: 'sh', status: 'completed' }),
      taskProgress({ task_id: 's', description: 's', summary: 'busy' }),
      assistant([toolUse('w2', 'TodoWrite', { todos: [{ content: 'A', status: 'completed', activeForm: 'A' }] })]),
      assistant([thinking('hmm'), toolUse('r', 'Read', { file_path: 'q' })]),
    ]) {
      applyMessage(before, m)
    }
    expect(before).toEqual(snapshot)
  })

  test('a message that changes nothing shown leaves the revision alone', () => {
    const state = fold([assistant([toolUse('r', 'Read', { file_path: 'a' })])])
    const after = fold([toolResult('r', { s: 1 }), system('init', {}), msg('rate_limit_event', {})], state)
    expect(after.revision).toBe(state.revision)
    expect(renderStatus(after, EN)).toBe(renderStatus(state, EN))
  })

  test('malformed payloads are "nothing to show", never a throw', () => {
    const state = createProgress(T0)
    for (const payload of [null, 42, 'x', [], { message: null }, { message: { content: 'str' } }, { message: { content: [null, 1, { type: 'tool_use' }] } }]) {
      for (const type of ['assistant', 'user', 'system', 'tool_use_summary', 'result']) {
        expect(() => applyMessage(state, { seq: 1, type, parentToolUseId: null, payload })).not.toThrow()
      }
    }
  })
})

describe('formatElapsed', () => {
  test('m:ss, h:mm:ss from an hour, never negative', () => {
    expect(formatElapsed(0)).toBe('0:00')
    expect(formatElapsed(65_999)).toBe('1:05')
    expect(formatElapsed(3_599_000)).toBe('59:59')
    expect(formatElapsed(3_600_000)).toBe('1:00:00')
    expect(formatElapsed(3_725_000)).toBe('1:02:05')
    expect(formatElapsed(-5_000)).toBe('0:00')
  })
})
