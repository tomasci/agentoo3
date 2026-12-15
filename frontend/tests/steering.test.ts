// Messages sent while a turn is running, in the model (no DOM): how a prompt
// that was handed to the running turn (`steeredIntoId`) is grouped into the
// feed, how one that was never read (`delivery: 'unread'`) stays out of every
// turn, how the two new fields cross the wire and the cache, and what the
// composer says before such a message is sent.
//
//   S1  the DTO's two fields reach the prompt node (and absent ones read as an
//       ordinary prompt);
//   S2  a steered prompt comes out with its host turn's group, after the block,
//       in `seq` order with the answer — and never makes a block, a turn or an
//       owner of its own;
//   S3  a prompt that was never read (Stop) is an ordinary prompt row with no
//       block under it, and cannot own a legacy message written after it;
//   S4  a streamed frame keeps both fields, and a later frame moves
//       `steering` on to `delivered` / `unread` instead of being dropped as a
//       replay;
//   S5  the running turn's mode, and which sentence the composer shows.

import { expect, test } from 'bun:test'
import type { SessionMessage } from '../src/features/sessions/hooks/use-sessions'
import { mergeSessionMessages } from '../src/features/sessions/lib/message-cache'
import { parseStreamedMessage } from '../src/features/sessions/lib/streamed-message'
import { busyNote, runningTurnMode } from '../src/features/sessions/lib/steering'
import { buildTranscript, type TranscriptNode } from '../src/features/sessions/lib/transcript'
import { buildFeed, type FeedItem } from '../src/features/sessions/lib/turns'
import type { SessionTurn } from '../src/shared/api/generated/types/SessionTurn'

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
    delivery: null,
    steeredIntoId: null,
    payload: {},
    files: [],
    createdAt: at(n),
    ...o,
  }) as SessionMessage

const prompt = (id: string, text: string, o: Partial<SessionMessage> = {}) =>
  msg({ id, type: 'prompt', payload: { text }, ...o })

/** A prompt handed to the running turn `host`. */
const steered = (
  id: string,
  host: string,
  delivery: 'steering' | 'delivered' | 'unread',
  o: Partial<SessionMessage> = {},
) => prompt(id, `text of ${id}`, { delivery, steeredIntoId: host, ...o })

const toolCall = (turnId: string, o: Partial<SessionMessage> = {}) =>
  msg({
    type: 'assistant',
    title: 'orchestrator: working',
    turnId,
    payload: {
      message: {
        model: 'claude-test',
        content: [{ type: 'tool_use', id: `t${n}`, name: 'Read', input: { file_path: '/work/a.ts' } }],
      },
    },
    ...o,
  })

const said = (turnId: string, text: string, o: Partial<SessionMessage> = {}) =>
  msg({
    type: 'assistant',
    title: 'orchestrator: said',
    turnId,
    payload: { message: { model: 'claude-test', content: [{ type: 'text', text }] } },
    ...o,
  })

/** What closes a turn: the reply before it is promoted to the turn's answer. */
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

const feedOf = (
  messages: SessionMessage[],
  turns: SessionTurn[],
  sessionStatus: string | null = 'running',
): FeedItem[] =>
  buildFeed({
    messages,
    nodes: buildTranscript(messages),
    turns,
    sessionStatus,
    workingDir: '/work',
  })

/** The feed as short labels, so a failure prints its shape. */
const shape = (feed: FeedItem[]) =>
  feed.map((item) => {
    if (item.kind === 'block') return `block:${item.block.id}`
    if (item.kind === 'alert') return `${item.tone}:${item.text}`
    if (item.kind === 'jira') return `jira:${item.turnId}`
    return `${item.node.kind}:${item.node.id}`
  })

const promptNode = (nodes: TranscriptNode[], id: string) => {
  const node = nodes.find((x) => x.id === id)
  if (node?.kind !== 'prompt') throw new Error(`no prompt node ${id}`)
  return node
}

// --- S1: the fields reach the node ----------------------------------------------

test('a prompt node carries delivery and steeredIntoId from the message', () => {
  n = 0
  const nodes = buildTranscript([
    prompt('p1', 'go'),
    steered('p2', 'p1', 'steering'),
    steered('p3', 'p1', 'delivered'),
    steered('p4', 'p1', 'unread'),
  ])
  expect(promptNode(nodes, 'p2')).toMatchObject({ delivery: 'steering', steeredIntoId: 'p1' })
  expect(promptNode(nodes, 'p3')).toMatchObject({ delivery: 'delivered', steeredIntoId: 'p1' })
  expect(promptNode(nodes, 'p4')).toMatchObject({ delivery: 'unread', steeredIntoId: 'p1' })
})

test('a message with neither field — an older backend, or an ordinary prompt — is an ordinary prompt', () => {
  n = 0
  const bare = prompt('p1', 'go')
  // The wire shape of a backend from before steering: the keys are absent.
  delete (bare as Partial<SessionMessage>).delivery
  delete (bare as Partial<SessionMessage>).steeredIntoId
  const node = promptNode(buildTranscript([bare]), 'p1')
  expect(node.delivery).toBeNull()
  expect(node.steeredIntoId).toBeNull()
})

// --- S2: grouped with the host turn ---------------------------------------------

test('a steered prompt comes out after its host turn’s block and before the answer that follows it', () => {
  n = 0
  const messages = [
    prompt('p1', 'refactor the router'),
    toolCall('p1'),
    steered('p2', 'p1', 'delivered'),
    toolCall('p1'),
    said('p1', 'Done, and the tests too.', { id: 'answer' }),
    result('p1'),
  ]
  const feed = feedOf(messages, [turn('p1', { endedAt: at(30), outcome: 'completed' })], 'completed')
  expect(shape(feed)).toEqual(['prompt:p1', 'block:p1', 'prompt:p2', 'answer:answer'])
})

test('several steered prompts keep the order they were written in', () => {
  n = 0
  const messages = [
    prompt('p1', 'go'),
    toolCall('p1'),
    steered('p2', 'p1', 'delivered'),
    steered('p3', 'p1', 'steering'),
  ]
  const feed = feedOf(messages, [turn('p1')])
  expect(shape(feed)).toEqual(['prompt:p1', 'block:p1', 'prompt:p2', 'prompt:p3'])
})

test('a steered prompt makes no block, no turn and no group of its own', () => {
  n = 0
  const messages = [prompt('p1', 'go'), steered('p2', 'p1', 'steering')]
  // The host has started (a block "Working"); the steered prompt has no turn.
  const feed = feedOf(messages, [turn('p1')])
  expect(feed.filter((item) => item.kind === 'block').map((item) => item.key)).toEqual(['block:p1'])
  expect(feed.at(-1)?.kind).toBe('node')
})

test('a Talk host with no steps and a steered prompt still shows the prompt', () => {
  n = 0
  const messages = [
    prompt('p1', 'what does this do?', { payload: { text: 'what does this do?', mode: 'qa' } }),
    steered('p2', 'p1', 'delivered'),
    said('p1', 'It routes.', { id: 'answer' }),
    result('p1'),
  ]
  const feed = feedOf(messages, [turn('p1', { endedAt: at(5), outcome: 'completed' })], 'completed')
  expect(shape(feed)).toEqual(['prompt:p1', 'prompt:p2', 'answer:answer'])
})

test('the host being above the loaded window still shows the steered prompt, once', () => {
  n = 0
  // Only the tail of p1's turn and the message steered into it are loaded.
  const messages = [
    toolCall('p1'),
    steered('p2', 'p1', 'delivered'),
    said('p1', 'ok', { id: 'answer' }),
    result('p1'),
  ]
  const feed = feedOf(messages, [turn('p1', { endedAt: at(9), outcome: 'completed' })], 'completed')
  expect(shape(feed).filter((label) => label === 'prompt:p2')).toHaveLength(1)
  expect(shape(feed)).toContain('answer:answer')
})

test('a steered prompt does not break "running": the host block is the running one', () => {
  n = 0
  const messages = [prompt('p1', 'go'), toolCall('p1'), steered('p2', 'p1', 'steering')]
  const feed = feedOf(messages, [turn('p1')], 'running')
  const block = feed.find((item) => item.kind === 'block')
  expect(block?.kind === 'block' && block.block.state).toBe('running')
})

// --- S3: never read ------------------------------------------------------------

test('a stopped turn’s unread steered prompt stays in history, after the host block', () => {
  n = 0
  const messages = [prompt('p1', 'go'), toolCall('p1'), steered('p2', 'p1', 'unread')]
  const feed = feedOf(
    messages,
    [turn('p1', { endedAt: at(9), outcome: 'interrupted' })],
    'idle',
  )
  expect(shape(feed)).toEqual(['prompt:p1', 'block:p1', 'prompt:p2'])
})

test('a different-mode message that was waiting when Stop was pressed is an ordinary prompt row with no block', () => {
  n = 0
  const messages = [
    prompt('p1', 'go'),
    toolCall('p1'),
    // pending=false, delivery='unread', steeredIntoId=null: never ran, never will.
    prompt('p2', 'a question', { delivery: 'unread', payload: { text: 'a question', mode: 'qa' } }),
  ]
  const feed = feedOf(messages, [turn('p1', { endedAt: at(9), outcome: 'interrupted' })], 'idle')
  expect(shape(feed)).toEqual(['prompt:p1', 'block:p1', 'prompt:p2'])
  const row = feed.find((item) => item.kind === 'node' && item.node.id === 'p2')
  expect(row?.kind === 'node' && row.node.kind === 'prompt' && row.node.delivery).toBe('unread')
})

test('an unread prompt owns nothing: a legacy message after it still belongs to the turn that ran', () => {
  n = 0
  // Rows from before `turnId` carry none, and fall back to "the newest prompt
  // that had started" — which must not be a prompt that never did.
  const messages = [
    prompt('p1', 'go'),
    prompt('p2', 'never read', { delivery: 'unread' }),
    toolCall('legacy-owner', { turnId: null }),
  ]
  const feed = feedOf(messages, [turn('p1')], 'running')
  const blocks = feed.filter((item) => item.kind === 'block').map((item) => item.key)
  expect(blocks).toEqual(['block:p1'])
})

// --- S4: the wire and the cache -------------------------------------------------

const frame = (message: Record<string, unknown>) =>
  JSON.stringify({
    message: {
      id: 'p2',
      sessionId: 's',
      seq: 7,
      type: 'prompt',
      parentToolUseId: null,
      title: null,
      pending: false,
      payload: { text: 'also check the docs' },
      createdAt: at(7),
      ...message,
    },
  })

test('a streamed frame keeps delivery and steeredIntoId', () => {
  const message = parseStreamedMessage(frame({ delivery: 'steering', steeredIntoId: 'p1' }))
  expect(message?.delivery).toBe('steering')
  expect(message?.steeredIntoId).toBe('p1')
})

test('a frame from an instance without the fields, or with null ones, is still accepted', () => {
  expect(parseStreamedMessage(frame({}))?.id).toBe('p2')
  const nulls = parseStreamedMessage(frame({ delivery: null, steeredIntoId: null }))
  expect(nulls?.delivery ?? null).toBeNull()
  expect(nulls?.steeredIntoId ?? null).toBeNull()
})

test('a delivery state a newer backend adds does not cost the whole frame', () => {
  const message = parseStreamedMessage(frame({ delivery: 'something-new', steeredIntoId: 'p1' }))
  expect(message?.id).toBe('p2')
  expect(message?.delivery ?? null).toBeNull()
})

test('a later frame moves a steered prompt from steering to delivered, and to unread', () => {
  n = 0
  const sent = steered('p2', 'p1', 'steering', { seq: 7 })
  const first = mergeSessionMessages([prompt('p1', 'go', { seq: 0 }), sent], [])
  // Same `seq`, same `pending`, same everything else — only `delivery` moved.
  const read = mergeSessionMessages(first, [{ ...sent, delivery: 'delivered' }])
  expect(read.find((m) => m.id === 'p2')?.delivery).toBe('delivered')
  const stopped = mergeSessionMessages(read, [{ ...sent, delivery: 'unread' }])
  expect(stopped.find((m) => m.id === 'p2')?.delivery).toBe('unread')
})

test('a replayed frame that changed nothing still merges to the same array', () => {
  n = 0
  const sent = steered('p2', 'p1', 'steering', { seq: 7 })
  const list = mergeSessionMessages([], [sent])
  expect(mergeSessionMessages(list, [{ ...sent }])).toBe(list)
})

test('a prompt that stops being steered (the turn ended first, so it got its own) merges in', () => {
  n = 0
  const sent = steered('p2', 'p1', 'steering', { seq: 7 })
  const list = mergeSessionMessages([], [sent])
  const own = mergeSessionMessages(list, [{ ...sent, delivery: null, steeredIntoId: null }])
  expect(own.find((m) => m.id === 'p2')?.steeredIntoId).toBeNull()
})

// --- S5: what the composer says -------------------------------------------------

const modePrompt = (id: string, mode?: string, extra: Record<string, unknown> = {}) =>
  prompt(id, `text of ${id}`, { payload: { text: `text of ${id}`, ...(mode && { mode }), ...extra } })

test('the running turn’s mode is read off its prompt: Code by default, Talk for qa, a decided Auto as resolved', () => {
  n = 0
  const run = [turn('p1')]
  expect(runningTurnMode([modePrompt('p1')], run, 'running')).toBe('code')
  expect(runningTurnMode([modePrompt('p1', 'qa')], run, 'running')).toBe('qa')
  expect(
    runningTurnMode(
      [modePrompt('p1', 'qa', { modeDecision: { verdict: 'read_only', reason: 'asked a question' } })],
      run,
      'running',
    ),
  ).toBe('qa')
})

test('an undecided Auto, a turn not in the window, or a session that is not running have no known mode', () => {
  n = 0
  const run = [turn('p1')]
  expect(runningTurnMode([modePrompt('p1', 'auto')], run, 'running')).toBeNull()
  expect(runningTurnMode([modePrompt('other')], run, 'running')).toBeNull()
  expect(runningTurnMode([modePrompt('p1')], run, 'queued')).toBeNull()
  expect(runningTurnMode([modePrompt('p1')], run, 'idle')).toBeNull()
  expect(runningTurnMode([modePrompt('p1')], [], 'running')).toBeNull()
})

test('only a turn that has started and not ended is running, and the newest of those', () => {
  n = 0
  const turns = [
    turn('p1', { startedAt: at(0), endedAt: at(5), outcome: 'completed' }),
    turn('p2', { startedAt: at(6) }),
    turn('p3', { startedAt: null }),
  ]
  expect(runningTurnMode([modePrompt('p1'), modePrompt('p2', 'qa'), modePrompt('p3')], turns, 'running')).toBe('qa')
})

test('a prompt that is not the running turn’s own row is never mistaken for it', () => {
  n = 0
  // Same id, but an assistant message: only a prompt names a turn.
  const notAPrompt = msg({ id: 'p1', type: 'assistant', payload: { mode: 'qa' } })
  expect(runningTurnMode([notAPrompt], [turn('p1')], 'running')).toBeNull()
})

test('the note: the same mode goes in, a different one runs after, Auto promises only "if it picks the same"', () => {
  expect(busyNote('code', 'code')).toBe('into')
  expect(busyNote('qa', 'qa')).toBe('into')
  expect(busyNote('qa', 'code')).toBe('after')
  expect(busyNote('code', 'qa')).toBe('after')
  expect(busyNote('auto', 'code')).toBe('intoIfAuto')
  expect(busyNote('auto', null)).toBe('intoIfAuto')
})

test('with no known running mode a fixed choice promises only "if its mode matches"', () => {
  expect(busyNote('code', null)).toBe('intoIfSame')
  expect(busyNote('qa', null)).toBe('intoIfSame')
})
