// The work-block model (lib/turns.ts, lib/steps.ts): which turn every
// transcript node belongs to, what stays outside its block, and what each
// block reports — pure functions, so every rule is pinned here without a DOM.
// The rendered block has its own file (work-block-render.test.tsx).

import { expect, test } from 'bun:test'
import type { SessionTurn } from '../src/shared/api/generated/types/SessionTurn'
import type { SessionMessage } from '../src/features/sessions/hooks/use-sessions'
import { mergeTurns, preferTurn } from '../src/features/sessions/lib/message-cache'
import { displayPath, isTestCommand, type Step } from '../src/features/sessions/lib/steps'
import { parseStreamedTurns } from '../src/features/sessions/lib/streamed-message'
import { buildTranscript } from '../src/features/sessions/lib/transcript'
import { buildFeed, type FeedItem, type WorkBlock } from '../src/features/sessions/lib/turns'

let n = 0
const T0 = Date.parse('2026-12-09T10:00:00Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

const msg = (o: Partial<SessionMessage> & { type: string }): SessionMessage =>
  ({
    id: `m${n}`,
    sessionId: 's',
    seq: n++,
    parentToolUseId: null,
    title: null,
    turnId: null,
    pending: false,
    payload: {},
    files: [],
    createdAt: at(n),
    ...o,
  }) as SessionMessage

const prompt = (id: string, text: string, o: Partial<SessionMessage> = {}) =>
  msg({ id, type: 'prompt', payload: { text }, ...o })

const assistant = (content: unknown[], o: Partial<SessionMessage> = {}) =>
  msg({
    type: 'assistant',
    title: 'orchestrator: working',
    payload: { message: { model: 'claude-test', content } },
    ...o,
  })

const toolUse = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input })

const toolResult = (
  id: string,
  content: string,
  o: { isError?: boolean; structured?: unknown; turnId?: string | null; parent?: string | null } = {},
) =>
  msg({
    type: 'user',
    turnId: o.turnId ?? null,
    parentToolUseId: o.parent ?? null,
    payload: {
      message: {
        content: [{ type: 'tool_result', tool_use_id: id, content, is_error: o.isError === true }],
      },
      ...(o.structured !== undefined && { tool_use_result: o.structured }),
    },
  })

const said = (text: string, o: Partial<SessionMessage> = {}) =>
  assistant([{ type: 'text', text }], o)

const result = (o: Partial<SessionMessage> = {}, payload: Record<string, unknown> = {}) =>
  msg({ type: 'result', title: 'Turn complete', payload: { subtype: 'success', ...payload }, ...o })

const turn = (id: string, o: Partial<SessionTurn> = {}): SessionTurn => ({
  id,
  promptSeq: 0,
  startedAt: at(0),
  endedAt: null,
  outcome: null,
  detail: null,
  ...o,
})

function feedOf(
  messages: SessionMessage[],
  turns: SessionTurn[] = [],
  sessionStatus: string | null = 'completed',
  workingDir: string | null = '/work',
): FeedItem[] {
  return buildFeed({
    messages,
    nodes: buildTranscript(messages),
    turns,
    sessionStatus,
    workingDir,
  })
}

/** The feed as a list of short labels, so a failure prints the shape. */
const shape = (feed: FeedItem[]) =>
  feed.map((item) => {
    if (item.kind === 'block') return `block:${item.block.id}`
    if (item.kind === 'alert') return `${item.tone}:${item.text}`
    return `${item.node.kind}:${item.node.id}`
  })

const blocks = (feed: FeedItem[]): WorkBlock[] =>
  feed.flatMap((item) => (item.kind === 'block' ? [item.block] : []))

const only = (feed: FeedItem[]): WorkBlock => {
  const all = blocks(feed)
  if (all.length !== 1) throw new Error(`expected one block, got ${all.length}`)
  return all[0] as WorkBlock
}

const labels = (steps: Step[]) => steps.map((s) => `${s.kind}:${s.label.key}:${s.label.target}`)

// --- one block per turn ---------------------------------------------------------

test('a turn is its prompt, one block holding every step, and the answer below it', () => {
  n = 0
  const messages = [
    prompt('p1', 'add rate limiting'),
    assistant([toolUse('t1', 'Read', { file_path: '/work/src/router.ts' })], { turnId: 'p1' }),
    toolResult('t1', 'a\nb\nc', { turnId: 'p1' }),
    assistant([toolUse('t2', 'Bash', { command: 'npm test -- auth' })], { turnId: 'p1' }),
    toolResult('t2', 'ok', { turnId: 'p1' }),
    said('Rate limiting added.', { id: 'answer', turnId: 'p1' }),
    result({ turnId: 'p1' }),
  ]
  const feed = feedOf(messages, [turn('p1', { endedAt: at(30), outcome: 'completed' })])
  expect(shape(feed)).toEqual(['prompt:p1', 'block:p1', 'answer:answer'])
  const block = only(feed)
  expect(block.state).toBe('finished')
  expect(labels(block.steps)).toEqual(['read:read:src/router.ts', 'test:command:npm test -- auth'])
})

test('a message with several tool calls becomes one row per call', () => {
  n = 0
  const messages = [
    prompt('p1', 'go'),
    assistant(
      [
        toolUse('a', 'Read', { file_path: '/work/a.ts' }),
        toolUse('b', 'Read', { file_path: '/work/b.ts' }),
        toolUse('c', 'Grep', { pattern: 'app.use', path: '/work/src' }),
      ],
      { turnId: 'p1' },
    ),
  ]
  const block = only(feedOf(messages, [turn('p1')], 'running'))
  expect(block.steps.map((s) => s.id)).toEqual(['a', 'b', 'c'])
  expect(labels(block.steps)).toEqual([
    'read:read:a.ts',
    'read:read:b.ts',
    'search:grep:"app.use" src',
  ])
})

test('the CLI summary of calls already listed, and the result bookkeeping, add no rows', () => {
  n = 0
  const messages = [
    prompt('p1', 'go'),
    assistant([toolUse('a', 'Read', { file_path: '/work/a.ts' })], { turnId: 'p1' }),
    msg({ type: 'tool_use_summary', title: 'orchestrator: Read a file', turnId: 'p1', payload: { summary: 'Read a file' } }),
    result({ turnId: 'p1' }),
  ]
  const block = only(feedOf(messages, [turn('p1', { endedAt: at(9), outcome: 'completed' })]))
  expect(block.steps.map((s) => s.id)).toEqual(['a'])
})

test('a delegation is one row holding its own steps, and its spawning call is not listed twice', () => {
  n = 0
  const messages = [
    prompt('p1', 'design it'),
    assistant(
      [toolUse('tu1', 'Agent', { subagent_type: 'agentoo:architect', description: 'design' })],
      { turnId: 'p1' },
    ),
    msg({
      type: 'system',
      title: 'architect: design',
      turnId: 'p1',
      payload: {
        subtype: 'task_started',
        task_id: 'task1',
        tool_use_id: 'tu1',
        subagent_type: 'agentoo:architect',
        description: 'design',
        prompt: 'Design the limiter.',
      },
    }),
    assistant([toolUse('r1', 'Read', { file_path: '/work/x.ts' })], { turnId: 'p1', parentToolUseId: 'tu1' }),
    toolResult('r1', 'x', { turnId: 'p1', parent: 'tu1' }),
    msg({
      type: 'system',
      turnId: 'p1',
      payload: { subtype: 'task_notification', task_id: 'task1', tool_use_id: 'tu1', status: 'completed' },
    }),
  ]
  const block = only(feedOf(messages, [turn('p1', { endedAt: at(20), outcome: 'completed' })]))
  expect(labels(block.steps)).toEqual(['agent:agent:design'])
  const [agent] = block.steps
  if (agent?.body.kind !== 'task') throw new Error('expected a task step')
  expect(agent.status).toBe('ok')
  expect(agent.meta).toEqual({ kind: 'agent', name: 'architect' })
  expect(labels(agent.body.steps)).toEqual(['read:read:x.ts'])
  // Counted once at the top, but its work still counts toward what changed.
  expect(block.stats.steps).toBe(1)
})

// --- what stays outside the block ------------------------------------------------

test('a fatal error and a runner notice render in the feed under the block, in order', () => {
  n = 0
  const messages = [
    prompt('p1', 'go'),
    assistant([toolUse('a', 'Bash', { command: 'make' })], { turnId: 'p1' }),
    toolResult('a', 'Exit code 2\nboom', { isError: true, turnId: 'p1' }),
    msg({ type: 'notice', title: 'n', turnId: 'p1', payload: { type: 'notice', message: 'Re-running it (1 of 3).' } }),
    msg({ type: 'error', title: 'Turn failed: x', turnId: 'p1', payload: { type: 'error', message: 'CLI died' } }),
  ]
  const feed = feedOf(messages, [
    turn('p1', { endedAt: at(9), outcome: 'failed', detail: 'CLI died' }),
  ])
  expect(shape(feed)).toEqual([
    'prompt:p1',
    'block:p1',
    'notice:Re-running it (1 of 3).',
    'error:CLI died',
  ])
  const block = only(feed)
  expect(block.state).toBe('failed')
  expect(block.detail).toBe('CLI died')
  expect(block.steps[0]?.status).toBe('error')
  expect(block.steps[0]?.meta).toEqual({ kind: 'exit', code: 2 })
  expect(block.stats.errors).toBe(1)
})

test('only the last reply of a turn is its answer; an earlier one stays a step', () => {
  n = 0
  const messages = [
    prompt('p1', 'go'),
    said('first pass done', { turnId: 'p1', id: 'early' }),
    result({ turnId: 'p1' }),
    said('all done', { turnId: 'p1', id: 'final' }),
    result({ turnId: 'p1' }),
  ]
  const feed = feedOf(messages, [turn('p1', { endedAt: at(9), outcome: 'completed' })])
  expect(shape(feed)).toEqual(['prompt:p1', 'block:p1', 'answer:final'])
  expect(labels(only(feed).steps)).toEqual(['text:said:first pass done'])
})

test('a finished turn with nothing to list (a quick Talk reply) gets no block at all', () => {
  n = 0
  const messages = [prompt('p1', 'what is 2+2?'), said('4', { turnId: 'p1', id: 'a' }), result({ turnId: 'p1' })]
  const feed = feedOf(messages, [turn('p1', { endedAt: at(3), outcome: 'completed' })])
  expect(shape(feed)).toEqual(['prompt:p1', 'answer:a'])
})

test('a turn that just started shows a running block before its first step', () => {
  n = 0
  const feed = feedOf([prompt('p1', 'go')], [turn('p1')], 'running')
  expect(shape(feed)).toEqual(['prompt:p1', 'block:p1'])
  expect(only(feed).state).toBe('running')
  expect(only(feed).current).toBeNull()
})

test('a stopped turn with no steps still gets its block, which is where the reason is', () => {
  n = 0
  const feed = feedOf([prompt('p1', 'go')], [turn('p1', { endedAt: at(2), outcome: 'interrupted' })])
  expect(shape(feed)).toEqual(['prompt:p1', 'block:p1'])
  expect(only(feed).state).toBe('stopped')
})

// --- turn state ------------------------------------------------------------------

test('outcomes map to finished, stopped and failed', () => {
  const stateFor = (outcome: SessionTurn['outcome']) => {
    n = 0
    const messages = [prompt('p1', 'go'), assistant([toolUse('a', 'Read', { file_path: '/work/a' })], { turnId: 'p1' })]
    return only(feedOf(messages, [turn('p1', { endedAt: at(5), outcome })])).state
  }
  expect(stateFor('completed')).toBe('finished')
  expect(stateFor('continuing')).toBe('finished')
  expect(stateFor('drained')).toBe('finished')
  expect(stateFor('unknown')).toBe('finished')
  expect(stateFor('interrupted')).toBe('stopped')
  expect(stateFor('stopped_turn_limit')).toBe('stopped')
  expect(stateFor('stopped_over_budget')).toBe('stopped')
  expect(stateFor('failed')).toBe('failed')
  expect(stateFor('stalled')).toBe('failed')
  expect(stateFor('stranded')).toBe('failed')
  expect(stateFor('stopped_api_error')).toBe('failed')
  // An outcome this build does not know (a newer backend) is no failure.
  expect(stateFor('something_new' as SessionTurn['outcome'])).toBe('finished')
})

test('a turn with no recorded end is running only while the session says something is', () => {
  n = 0
  const messages = [prompt('p1', 'go'), assistant([toolUse('a', 'Bash', { command: 'sleep 5' })], { turnId: 'p1' })]
  const running = only(feedOf(messages, [turn('p1')], 'running'))
  expect(running.state).toBe('running')
  expect(running.steps[0]?.status).toBe('running')
  // The end was missed (a dropped stream), but the session has settled.
  const settled = only(feedOf(messages, [turn('p1')], 'completed'))
  expect(settled.state).toBe('finished')
  expect(settled.steps[0]?.status).toBe('unknown')
})

test('only the newest started turn can be running', () => {
  n = 0
  const messages = [
    prompt('p1', 'one'),
    assistant([toolUse('a', 'Read', { file_path: '/work/a' })], { turnId: 'p1' }),
    prompt('p2', 'two'),
    assistant([toolUse('b', 'Read', { file_path: '/work/b' })], { turnId: 'p2' }),
  ]
  const feed = feedOf(
    messages,
    [turn('p1', { startedAt: at(1) }), turn('p2', { startedAt: at(5), promptSeq: 2 })],
    'running',
  )
  expect(blocks(feed).map((b) => [b.id, b.state])).toEqual([
    ['p1', 'finished'],
    ['p2', 'running'],
  ])
})

test('duration comes from the recorded start and end, not from the messages', () => {
  n = 0
  const messages = [prompt('p1', 'go'), assistant([toolUse('a', 'Read', { file_path: '/work/a' })], { turnId: 'p1' })]
  const block = only(
    feedOf(messages, [turn('p1', { startedAt: at(100), endedAt: at(234), outcome: 'completed' })]),
  )
  expect(block.startedAt).toBe(at(100))
  expect(block.endedAt).toBe(at(234))
})

// --- which turn a node belongs to ---------------------------------------------------

test('a message sent mid-turn does not split that turn: its events stay in their block', () => {
  n = 0
  const messages = [
    prompt('p1', 'first'),
    assistant([toolUse('a', 'Read', { file_path: '/work/a' })], { turnId: 'p1' }),
    // Sent while p1 ran: a prompt row in the middle of p1's events.
    prompt('p2', 'and also this', { pending: true }),
    assistant([toolUse('b', 'Edit', { file_path: '/work/a', old_string: 'x', new_string: 'y' })], {
      turnId: 'p1',
    }),
    said('first done', { turnId: 'p1', id: 'ans1' }),
    result({ turnId: 'p1' }),
  ]
  const feed = feedOf(messages, [turn('p1')], 'running')
  expect(shape(feed)).toEqual(['prompt:p1', 'block:p1', 'answer:ans1', 'prompt:p2'])
  expect(only(feed).steps.map((s) => s.id)).toEqual(['a', 'b'])
})

test('a background task reporting after its turn closed still lands in that turn', () => {
  n = 0
  const messages = [
    prompt('p1', 'one'),
    assistant([toolUse('a', 'Read', { file_path: '/work/a' })], { turnId: 'p1' }),
    prompt('p2', 'two'),
    assistant([toolUse('b', 'Read', { file_path: '/work/b' })], { turnId: 'p2' }),
    // Late, from p1's own work.
    said('late note from turn one', { turnId: 'p1' }),
  ]
  const feed = feedOf(messages, [
    turn('p1', { endedAt: at(3), outcome: 'completed' }),
    turn('p2', { promptSeq: 2, startedAt: at(3), endedAt: at(9), outcome: 'completed' }),
  ])
  const [one, two] = blocks(feed)
  expect(one?.steps.map((s) => s.label.target)).toEqual(['a', 'late note from turn one'])
  expect(two?.steps.map((s) => s.label.target)).toEqual(['b'])
})

test('rows from before turnId existed fall back to the newest prompt that had started by then', () => {
  n = 0
  // No turnId anywhere: an old session. p2 was sent while p1 ran (its seq sits
  // inside p1's events) but only started after p1's last event.
  const messages = [
    prompt('p1', 'one'),
    assistant([toolUse('a', 'Read', { file_path: '/work/a' })]), // seq 1, t=2
    prompt('p2', 'two'), // seq 2, t=3
    assistant([toolUse('b', 'Read', { file_path: '/work/b' })]), // seq 3, t=4 — still p1's
    assistant([toolUse('c', 'Read', { file_path: '/work/c' })], { createdAt: at(20) }), // p2's
  ]
  const feed = feedOf(messages, [
    turn('p1', { startedAt: at(1), endedAt: at(10), outcome: 'completed' }),
    turn('p2', { promptSeq: 2, startedAt: at(10), endedAt: at(30), outcome: 'completed' }),
  ])
  expect(shape(feed)).toEqual(['prompt:p1', 'block:p1', 'prompt:p2', 'block:p2'])
  const [one, two] = blocks(feed)
  expect(one?.steps.map((s) => s.id)).toEqual(['a', 'b'])
  expect(two?.steps.map((s) => s.id)).toEqual(['c'])
})

test('with nothing recorded at all, old rows go to the prompt before them', () => {
  n = 0
  const messages = [
    prompt('p1', 'one'),
    assistant([toolUse('a', 'Read', { file_path: '/work/a' })]),
    said('done', { id: 'ans' }),
    result({ payload: { subtype: 'success' } }),
  ]
  const feed = feedOf(messages, [], 'idle')
  expect(shape(feed)).toEqual(['prompt:p1', 'block:p1', 'answer:ans'])
  expect(only(feed).state).toBe('finished')
})

test('with nothing recorded, a failed result marks the block failed', () => {
  n = 0
  const messages = [
    prompt('p1', 'one'),
    assistant([toolUse('a', 'Read', { file_path: '/work/a' })]),
    msg({ type: 'result', title: 'Turn failed', payload: { subtype: 'error_max_turns', is_error: true } }),
  ]
  expect(only(feedOf(messages, [], 'completed')).state).toBe('failed')
})

// --- a turn that started above the loaded window -------------------------------------

test('a turn whose prompt is not loaded is one block at the top, marked incomplete, keyed by its turn', () => {
  n = 10
  const messages = [
    assistant([toolUse('x', 'Read', { file_path: '/work/x' })], { turnId: 'p0' }),
    said('finished the old one', { turnId: 'p0', id: 'ans0' }),
    result({ turnId: 'p0' }),
    prompt('p1', 'next'),
    assistant([toolUse('y', 'Read', { file_path: '/work/y' })], { turnId: 'p1' }),
  ]
  const feed = feedOf(
    messages,
    [turn('p0', { promptSeq: 2, startedAt: at(0), endedAt: at(13), outcome: 'completed' }), turn('p1', { promptSeq: 13, startedAt: at(14) })],
    'running',
  )
  expect(shape(feed)).toEqual(['block:p0', 'answer:ans0', 'prompt:p1', 'block:p1'])
  const [head, current] = blocks(feed)
  expect(head?.complete).toBe(false)
  // Timing still comes through: the page envelope lists the turn without its prompt.
  expect(head?.startedAt).toBe(at(0))
  expect(head?.state).toBe('finished')
  expect(current?.complete).toBe(true)
  expect(current?.state).toBe('running')
})

test('once the older page brings the prompt in, the block keeps the same id', () => {
  n = 3
  const tail = [assistant([toolUse('x', 'Read', { file_path: '/work/x' })], { turnId: 'p0' })]
  const before = blocks(feedOf(tail, [turn('p0', { promptSeq: 0 })], 'running'))[0]
  n = 0
  const full = [prompt('p0', 'old'), ...tail]
  const after = blocks(feedOf(full, [turn('p0', { promptSeq: 0 })], 'running'))[0]
  expect(before?.id).toBe('p0')
  expect(after?.id).toBe('p0')
  expect(before?.complete).toBe(false)
  expect(after?.complete).toBe(true)
})

test('old rows above the first loaded prompt are grouped too, under one head block', () => {
  n = 5
  const messages = [
    assistant([toolUse('x', 'Read', { file_path: '/work/x' })]),
    said('the old answer', { id: 'ans0' }),
    result(),
    prompt('p1', 'next'),
  ]
  const feed = feedOf(messages, [], 'idle')
  expect(shape(feed)).toEqual(['block:head', 'answer:ans0', 'prompt:p1'])
  expect(only(feed).complete).toBe(false)
})

// --- what a row and a block report -----------------------------------------------------

test('edits carry their exact patch counts, and the block totals them over distinct files', () => {
  n = 0
  const patch = (lines: string[]) => ({ structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines }] })
  const messages = [
    prompt('p1', 'go'),
    assistant(
      [
        toolUse('w', 'Write', { file_path: '/work/src/rateLimit.ts', content: 'a\nb\nc\n' }),
        toolUse('e1', 'Edit', { file_path: '/work/src/router.ts', old_string: 'x', new_string: 'y\nz' }),
        toolUse('e2', 'Edit', { file_path: '/work/src/router.ts', old_string: 'q', new_string: 'r' }),
      ],
      { turnId: 'p1' },
    ),
    toolResult('w', 'created', { turnId: 'p1', structured: { type: 'create', structuredPatch: [] } }),
    toolResult('e1', 'ok', { turnId: 'p1', structured: patch([' ctx', '-x', '+y', '+z']) }),
    // No structured result: counted off the call's own arguments.
    toolResult('e2', 'ok', { turnId: 'p1' }),
  ]
  const block = only(feedOf(messages, [turn('p1', { endedAt: at(9), outcome: 'completed' })]))
  expect(block.steps.map((s) => [s.label.key, s.meta])).toEqual([
    ['create', { kind: 'diff', added: 3, removed: 0 }],
    ['edit', { kind: 'diff', added: 2, removed: 1 }],
    ['edit', { kind: 'diff', added: 1, removed: 1 }],
  ])
  expect(block.stats).toMatchObject({ files: 2, added: 6, removed: 2, hasDiff: true })
})

test('a failed edit changes no file', () => {
  n = 0
  const messages = [
    prompt('p1', 'go'),
    assistant([toolUse('e', 'Edit', { file_path: '/work/a.ts', old_string: 'x', new_string: 'y' })], { turnId: 'p1' }),
    toolResult('e', 'String not found', { isError: true, turnId: 'p1' }),
  ]
  const block = only(feedOf(messages, [turn('p1', { endedAt: at(9), outcome: 'completed' })]))
  expect(block.steps[0]?.file).toBeNull()
  expect(block.stats.files).toBe(0)
})

test('read, search and glob rows carry the counts their structured results report', () => {
  n = 0
  const messages = [
    prompt('p1', 'go'),
    assistant(
      [
        toolUse('r', 'Read', { file_path: '/work/src/router.ts' }),
        toolUse('g1', 'Grep', { pattern: 'app.use', path: '/work/src', output_mode: 'content' }),
        toolUse('g2', 'Grep', { pattern: 'TODO' }),
        toolUse('g3', 'Grep', { pattern: 'x', output_mode: 'count' }),
        toolUse('f', 'Glob', { pattern: '**/*.ts' }),
      ],
      { turnId: 'p1' },
    ),
    toolResult('r', '…', { turnId: 'p1', structured: { type: 'text', file: { numLines: 142 } } }),
    toolResult('g1', '…', { turnId: 'p1', structured: { mode: 'content', numLines: 4, numFiles: 1 } }),
    toolResult('g2', '…', { turnId: 'p1', structured: { mode: 'files_with_matches', numFiles: 7 } }),
    toolResult('g3', '…', { turnId: 'p1', structured: { mode: 'count', numMatches: 12, numFiles: 3 } }),
    toolResult('f', '…', { turnId: 'p1', structured: { numFiles: 31, filenames: [] } }),
  ]
  const block = only(feedOf(messages, [turn('p1', { endedAt: at(9), outcome: 'completed' })]))
  expect(block.steps.map((s) => s.meta)).toEqual([
    { kind: 'lines', count: 142 },
    { kind: 'lines', count: 4 },
    { kind: 'files', count: 7 },
    { kind: 'matches', count: 12 },
    { kind: 'files', count: 31 },
  ])
})

test('a read with no structured result counts the lines that came back', () => {
  n = 0
  const messages = [
    prompt('p1', 'go'),
    assistant([toolUse('r', 'Read', { file_path: '/work/a' })], { turnId: 'p1' }),
    toolResult('r', '1\tone\n2\ttwo\n3\tthree\n', { turnId: 'p1' }),
  ]
  const block = only(feedOf(messages, [turn('p1', { endedAt: at(9), outcome: 'completed' })]))
  expect(block.steps[0]?.meta).toEqual({ kind: 'lines', count: 3 })
})

test('the last test run decides "tests passing", wherever it ran', () => {
  n = 0
  const messages = [
    prompt('p1', 'go'),
    assistant([toolUse('t1', 'Bash', { command: 'npm test -- auth' })], { turnId: 'p1' }),
    toolResult('t1', 'Exit code 1\n2 failed', { isError: true, turnId: 'p1' }),
    assistant([toolUse('t2', 'Bash', { command: 'cd frontend && bun test tests/' })], { turnId: 'p1' }),
    toolResult('t2', 'all good', { turnId: 'p1' }),
    assistant([toolUse('l', 'Bash', { command: 'npm run lint' })], { turnId: 'p1' }),
    toolResult('l', 'clean', { turnId: 'p1' }),
  ]
  const block = only(feedOf(messages, [turn('p1', { endedAt: at(30), outcome: 'completed' })]))
  expect(block.steps.map((s) => [s.kind, s.meta])).toEqual([
    ['test', { kind: 'tests', passed: false }],
    ['test', { kind: 'tests', passed: true }],
    ['command', null],
  ])
  expect(block.stats.tests).toBe('passed')
})

test('only commands that name a test runner count as tests', () => {
  for (const yes of ['npm test', 'bun test tests/', 'pytest -x', 'go test ./...', 'cargo test', 'npx vitest run', 'pnpm run test', 'make test']) {
    expect({ yes, is: isTestCommand(yes) }).toEqual({ yes, is: true })
  }
  for (const no of ['npm run lint', 'git commit -m "add test"', 'cat tests/a.ts', 'echo testing', 'ls test/']) {
    expect({ no, is: isTestCommand(no) }).toEqual({ no, is: false })
  }
})

test('a thought is timed from the previous message on its own thread', () => {
  n = 0
  const messages = [
    prompt('p1', 'go', { createdAt: at(0) }),
    assistant([toolUse('a', 'Read', { file_path: '/work/a' })], { turnId: 'p1', createdAt: at(2) }),
    toolResult('a', 'x', { turnId: 'p1' }),
    assistant([{ type: 'thinking', thinking: 'hmm, the router' }], { turnId: 'p1', createdAt: at(10) }),
  ]
  // The tool result landed at t=4 (its seq-based default); the thought at t=10.
  messages[2] = { ...(messages[2] as SessionMessage), createdAt: at(4) }
  const block = only(feedOf(messages, [turn('p1', { startedAt: at(1), endedAt: at(11), outcome: 'completed' })]))
  const thought = block.steps.find((s) => s.kind === 'thinking')
  expect(thought?.meta).toEqual({ kind: 'duration', ms: 6000 })
})

test('the agent plan: a TodoWrite list, and tasks created then updated', () => {
  n = 0
  const messages = [
    prompt('p1', 'go'),
    assistant(
      [
        toolUse('todo', 'TodoWrite', {
          todos: [
            { content: 'Explore', status: 'completed', activeForm: 'Exploring' },
            { content: 'Implement', status: 'in_progress', activeForm: 'Implementing' },
            { content: 'Test', status: 'pending', activeForm: 'Testing' },
          ],
        }),
      ],
      { turnId: 'p1' },
    ),
    toolResult('todo', 'ok', { turnId: 'p1' }),
  ]
  const block = only(feedOf(messages, [turn('p1')], 'running'))
  expect(block.plan).toEqual({ done: 1, total: 3, active: 'Implementing' })
  expect(block.steps[0]?.meta).toEqual({ kind: 'plan', done: 1, total: 3 })

  n = 0
  const tasks = [
    prompt('p1', 'go'),
    assistant([toolUse('c1', 'TaskCreate', { subject: 'Write the limiter', activeForm: 'Writing the limiter' })], { turnId: 'p1' }),
    toolResult('c1', 'ok', { turnId: 'p1', structured: { task: { id: '1', subject: 'Write the limiter' } } }),
    assistant([toolUse('c2', 'TaskCreate', { subject: 'Test it' })], { turnId: 'p1' }),
    toolResult('c2', 'ok', { turnId: 'p1', structured: { task: { id: '2', subject: 'Test it' } } }),
    assistant([toolUse('u1', 'TaskUpdate', { taskId: '1', status: 'completed' })], { turnId: 'p1' }),
    toolResult('u1', 'ok', { turnId: 'p1' }),
    assistant([toolUse('u2', 'TaskUpdate', { taskId: '2', status: 'in_progress' })], { turnId: 'p1' }),
    toolResult('u2', 'ok', { turnId: 'p1' }),
  ]
  expect(only(feedOf(tasks, [turn('p1')], 'running')).plan).toEqual({ done: 1, total: 2, active: 'Test it' })
})

test('a block only shows a plan its own turn worked on', () => {
  n = 0
  const messages = [
    prompt('p1', 'go'),
    assistant([toolUse('todo', 'TodoWrite', { todos: [{ content: 'A', status: 'pending', activeForm: 'A-ing' }] })], { turnId: 'p1' }),
    prompt('p2', 'more'),
    assistant([toolUse('r', 'Read', { file_path: '/work/a' })], { turnId: 'p2' }),
  ]
  const [one, two] = blocks(
    feedOf(messages, [turn('p1', { endedAt: at(2), outcome: 'completed' }), turn('p2', { promptSeq: 2, startedAt: at(3) })], 'running'),
  )
  expect(one?.plan).toEqual({ done: 0, total: 1, active: null })
  expect(two?.plan).toBeNull()
})

test('the current step is the newest one, delegated work included', () => {
  n = 0
  const messages = [
    prompt('p1', 'go'),
    assistant([toolUse('tu1', 'Agent', { subagent_type: 'scout', description: 'look' })], { turnId: 'p1', createdAt: at(1) }),
    msg({ type: 'system', title: 'scout: look', turnId: 'p1', createdAt: at(2), payload: { subtype: 'task_started', task_id: 't', tool_use_id: 'tu1', subagent_type: 'scout', description: 'look' } }),
    assistant([toolUse('deep', 'Grep', { pattern: 'needle' })], { turnId: 'p1', parentToolUseId: 'tu1', createdAt: at(5) }),
  ]
  const block = only(feedOf(messages, [turn('p1')], 'running'))
  expect(block.current?.id).toBe('deep')
})

test('paths are shown relative to the working directory, and only under it', () => {
  expect(displayPath('/work/src/a.ts', '/work')).toBe('src/a.ts')
  expect(displayPath('/work/src/a.ts', '/work/')).toBe('src/a.ts')
  expect(displayPath('/workshop/a.ts', '/work')).toBe('/workshop/a.ts')
  expect(displayPath('/etc/hosts', null)).toBe('/etc/hosts')
})

test('the same messages always build the same feed — a reload shows what the live view did', () => {
  n = 0
  const messages = [
    prompt('p1', 'go'),
    assistant([toolUse('a', 'Read', { file_path: '/work/a' })], { turnId: 'p1' }),
    toolResult('a', 'x', { turnId: 'p1' }),
    said('done', { turnId: 'p1', id: 'ans' }),
    result({ turnId: 'p1' }),
  ]
  const turns = [turn('p1', { endedAt: at(9), outcome: 'completed' })]
  const strip = (feed: FeedItem[]) => JSON.parse(JSON.stringify(feed))
  expect(strip(feedOf(messages, turns))).toEqual(strip(feedOf([...messages], [...turns])))
})

test('a row signature changes when its result arrives, and not otherwise', () => {
  n = 0
  const base = [prompt('p1', 'go'), assistant([toolUse('a', 'Bash', { command: 'ls' })], { turnId: 'p1' })]
  const pending = only(feedOf(base, [turn('p1')], 'running')).steps[0]
  const again = only(feedOf([...base], [turn('p1')], 'running')).steps[0]
  const done = only(
    feedOf([...base, toolResult('a', 'ok', { turnId: 'p1' })], [turn('p1')], 'running'),
  ).steps[0]
  expect(pending?.signature).toBe(again?.signature)
  expect(done?.signature).not.toBe(pending?.signature)
})

// --- turn reports: merging, and the stream frame --------------------------------------

test('preferTurn keeps the end of a turn over an older report of it still running', () => {
  const running = turn('p1', { startedAt: at(1) })
  const ended = turn('p1', { startedAt: at(1), endedAt: at(9), outcome: 'completed' })
  expect(preferTurn(running, ended)).toBe(ended)
  expect(preferTurn(ended, running)).toBe(ended)
})

test('preferTurn takes a restart (a later start) over an earlier ending', () => {
  const ended = turn('p1', { startedAt: at(1), endedAt: at(2), outcome: 'abandoned' })
  const restarted = turn('p1', { startedAt: at(50) })
  expect(preferTurn(ended, restarted)).toBe(restarted)
})

test('mergeTurns reads every page and sorts by the prompt', () => {
  const merged = mergeTurns([
    { turns: [turn('p2', { promptSeq: 9, startedAt: at(5) })] },
    { turns: [turn('p1', { promptSeq: 1 }), turn('p2', { promptSeq: 9, startedAt: at(5), endedAt: at(8), outcome: 'completed' })] },
    {},
  ])
  expect(merged.map((t) => [t.id, t.endedAt])).toEqual([
    ['p1', null],
    ['p2', at(8)],
  ])
})

test('a turns frame is validated, and an unknown outcome does not cost the frame', () => {
  const frame = (turns: unknown) => JSON.stringify({ kind: 'turns', sessionId: 's', turns })
  expect(parseStreamedTurns(frame([turn('p1', { outcome: 'brand_new' as SessionTurn['outcome'] })]))?.[0]?.outcome).toBe('brand_new')
  const { logger } = require('../src/shared/lib/logger') as typeof import('../src/shared/lib/logger')
  const warn = logger.warn
  logger.warn = () => {}
  try {
    expect(parseStreamedTurns('not json')).toBeUndefined()
    expect(parseStreamedTurns(frame([{ id: 'p1' }]))).toBeUndefined()
  } finally {
    logger.warn = warn
  }
})

// --- found in review --------------------------------------------------------------

test("a turn stopped before its result keeps its last words; the next turn's result does not take them", () => {
  n = 0
  const messages = [
    prompt('p1', 'one'),
    assistant([toolUse('a', 'Read', { file_path: '/work/a' })], { turnId: 'p1' }),
    said('half done', { turnId: 'p1', id: 'half' }),
    // Interrupted: no result for p1.
    prompt('p2', 'two'),
    assistant([toolUse('b', 'Read', { file_path: '/work/b' })], { turnId: 'p2' }),
    result({ turnId: 'p2' }),
  ]
  const feed = feedOf(messages, [
    turn('p1', { endedAt: at(3), outcome: 'interrupted' }),
    turn('p2', { promptSeq: 3, startedAt: at(4), endedAt: at(9), outcome: 'completed' }),
  ])
  expect(shape(feed)).toEqual(['prompt:p1', 'block:p1', 'prompt:p2', 'block:p2'])
  expect(blocks(feed)[0]?.steps.map((s) => s.label.target)).toEqual(['a', 'half done'])
})

test('a prompt that never ran shows no made-up duration', () => {
  n = 0
  // The reconciler gave up on a prompt while it waited: an end, no start.
  const feed = feedOf(
    [prompt('p1', 'waiting', { createdAt: at(0) })],
    [turn('p1', { startedAt: null, endedAt: at(300), outcome: 'abandoned', detail: 'Abandoned' })],
  )
  const block = only(feed)
  expect(block.state).toBe('failed')
  expect(block.startedAt).toBeNull()
})
