// The live status message's lifecycle (outbound.ts): when it is sent, edited,
// re-posted and finished, what Telegram's errors do to it, and how a restart
// takes over the messages a previous run left. Driven through createOutbound
// (and createBot where startup order matters) with the fake Bot API, the
// in-memory services and the virtual clock.

import { describe, expect, test } from 'bun:test'
import './setup-env'
import { t } from '../src/features/telegram/i18n'
import {
  createOutbound,
  STATUS_MIN_INTERVAL_MS,
  STATUS_REFRESH_MS,
  TYPING_INTERVAL_MS,
} from '../src/features/telegram/outbound'
import { createBot } from '../src/features/telegram/poller'
import {
  ALICE,
  BORIS,
  callbackDataOf,
  createContext,
  createFakeClock,
  createFakeTelegram,
  createWorld,
  ended,
  flush,
  messageDto,
  PROJECT_ID,
  projectDto,
  recordingLog,
  SESSION_ID,
  seededRandom,
  sessionDto,
  statusEvent,
  T0,
  type TgCall,
  toolUseEvent,
  topicRow,
  turnEvent,
  userRow,
  WRITE_FNS,
} from './telegram-bot-harness'

const A_THREAD = 42
const B_THREAD = 7

function setup(p: { twoChats?: boolean; showThoughts?: boolean } = {}) {
  const clock = createFakeClock()
  const tg = createFakeTelegram(clock)
  const world = createWorld()
  world.users.set(ALICE.id, userRow(ALICE.id, { languageCode: 'en' }))
  world.users.set(BORIS.id, userRow(BORIS.id, { languageCode: 'ru' }))
  world.projects.push(projectDto({ id: PROJECT_ID, name: 'Web' }))
  world.sessions.set(
    SESSION_ID,
    sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, title: 'Fix login', status: 'running' }),
  )
  world.openPrompts.set(SESSION_ID, 5)
  const a = topicRow({ chatId: ALICE.id, messageThreadId: A_THREAD, lastRelayedSeq: 4 })
  world.topics.set(a.id, a)
  const b = topicRow({ chatId: BORIS.id, messageThreadId: B_THREAD, lastRelayedSeq: 4 })
  if (p.twoChats) world.topics.set(b.id, b)
  const ctx = createContext(
    world,
    tg,
    clock,
    p.showThoughts === undefined ? {} : { showThoughts: p.showThoughts },
  )
  const outbound = createOutbound(ctx)
  const settle = async () => {
    await outbound.idle()
    await ctx.sender.idle()
  }
  const event = async (e: Parameters<typeof outbound.handleEvent>[1]) => {
    await outbound.handleEvent(e.sessionId, e)
    await settle()
  }
  /** `ms` of virtual time, ticking every second like the supervisor would. */
  const run = async (ms: number, step = 1_000) => {
    for (let at = 0; at < ms; at += step) {
      await clock.advance(step)
      await outbound.tick()
      await settle()
    }
  }
  return { clock, tg, world, ctx, outbound, a, b, event, settle, run }
}

type S = ReturnType<typeof setup>

const statusSends = (calls: TgCall[]) =>
  calls.filter((c) => c.method === 'sendMessage' && c.params.disable_notification === true)
const answers = (calls: TgCall[]) =>
  calls.filter((c) => c.method === 'sendMessage' && c.params.disable_notification !== true)
const warnings = (s: S) =>
  s.ctx.log.lines.filter((l) => l.level === 'warn' || l.level === 'error')

const messageEvent = (seq: number, type: string, payload: unknown, parent: string | null = null) => ({
  kind: 'message' as const,
  sessionId: SESSION_ID,
  seq,
  message: messageDto(SESSION_ID, seq, type, payload, {
    parentToolUseId: parent,
    createdAt: new Date(T0).toISOString(),
  }),
})

const thinkingEvent = (seq: number, text: string) =>
  messageEvent(seq, 'assistant', {
    type: 'assistant',
    message: { content: [{ type: 'thinking', thinking: text, signature: 's' }] },
  })

const toolResultEvent = (seq: number, toolUseId: string) =>
  messageEvent(seq, 'user', {
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] },
  })

// --- throttle, refresh, typing ------------------------------------------------------------

describe('edits and typing', () => {
  test('the constants are the documented ones', () => {
    expect(STATUS_MIN_INTERVAL_MS).toBe(4_000)
    expect(STATUS_REFRESH_MS).toBe(20_000)
    expect(TYPING_INTERVAL_MS).toBe(4_500)
  })

  test('a step right after the send waits out the 4 s; a burst is one edit', async () => {
    const s = setup()
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(toolUseEvent(SESSION_ID, 10, 'Read', { file_path: 'a.ts' }))
    await s.event(toolUseEvent(SESSION_ID, 11, 'Read', { file_path: 'b.ts' }))
    await s.clock.advance(3_999)
    await s.settle()
    expect(s.tg.of('editMessageText')).toHaveLength(0)
    await s.clock.advance(1)
    await s.settle()
    const edits = s.tg.of('editMessageText')
    expect(edits).toHaveLength(1)
    expect(edits[0]?.at).toBe(T0 + 4_000)
    expect(String(edits[0]?.params.text)).toContain('📖 Read b.ts')
  })

  test('after a quiet spell a step is shown at once', async () => {
    const s = setup()
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.clock.advance(10_000)
    await s.event(toolUseEvent(SESSION_ID, 10, 'Grep', { pattern: 'x' }))
    const edits = s.tg.of('editMessageText')
    expect(edits.map((e) => e.at)).toEqual([T0 + 10_000])
  })

  test('messages that change nothing shown cause no edit; the 20 s refresh still comes', async () => {
    const s = setup()
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(toolUseEvent(SESSION_ID, 10, 'Read', { file_path: 'a.ts' }))
    await s.run(5_000)
    expect(s.tg.of('editMessageText')).toHaveLength(1)
    const firstEdit = s.tg.of('editMessageText')[0] as TgCall
    // A tool result, an init and a ping: nothing the message shows.
    for (let i = 0; i < 10; i += 1) {
      await s.event(toolResultEvent(20 + i, 'tu_10'))
      await s.event(messageEvent(40 + i, 'system', { type: 'system', subtype: 'init' }))
      await s.clock.advance(1_000)
      await s.outbound.tick()
      await s.settle()
    }
    // Now at +15 s; the edit was at +4 s. Still just the one at +23 s...
    expect(s.tg.of('editMessageText')).toHaveLength(1)
    await s.run(8_000)
    expect(s.clock.now()).toBe(T0 + 23_000)
    expect(s.tg.of('editMessageText')).toHaveLength(1)
    // ...and the refresh at +24 s, 20 s after it.
    await s.run(1_000)
    const edits = s.tg.of('editMessageText')
    expect(edits).toHaveLength(2)
    expect((edits[1] as TgCall).at - firstEdit.at).toBe(STATUS_REFRESH_MS)
  })

  test('typing is re-sent about every 4.5 s while the turn runs, and stops when it ends', async () => {
    const s = setup()
    s.world.turns.set(SESSION_ID, [ended(5)])
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.run(30_000)
    const typing = s.tg.of('sendChatAction')
    expect(typing.length).toBeGreaterThanOrEqual(6)
    expect(typing.every((c) => c.params.action === 'typing' && c.params.message_thread_id === A_THREAD)).toBe(true)
    for (let i = 1; i < typing.length; i += 1) {
      const gap = (typing[i] as TgCall).at - (typing[i - 1] as TgCall).at
      // Literals, not the constant: the cadence is the spec, whatever the code calls it.
      expect(gap).toBeGreaterThanOrEqual(4_500)
      expect(gap).toBeLessThanOrEqual(5_000)
    }
    await s.event(turnEvent(SESSION_ID, 5, 'completed'))
    const before = s.tg.of('sendChatAction').length
    await s.run(20_000)
    expect(s.tg.of('sendChatAction')).toHaveLength(before)
    expect(s.tg.of('editMessageText').filter((e) => e.at > T0 + 31_000)).toHaveLength(0)
  })

  test('showThoughts false: no 💭 line in any edit; true: the thought is shown', async () => {
    for (const showThoughts of [true, false]) {
      const s = setup({ showThoughts })
      await s.event(statusEvent(SESSION_ID, 'running'))
      await s.event(thinkingEvent(10, 'Weighing the two designs'))
      await s.event(toolUseEvent(SESSION_ID, 11, 'Read', { file_path: 'a.ts' }))
      await s.run(5_000)
      const texts = s.tg.of('editMessageText').map((e) => String(e.params.text))
      expect(texts.length).toBeGreaterThan(0)
      expect(texts.at(-1)).toContain('📖 Read a.ts')
      if (showThoughts) expect(texts.at(-1)).toContain('💭 <i>Weighing the two designs</i>')
      else expect(texts.some((x) => x.includes('💭') || x.includes('Weighing'))).toBe(false)
    }
  })
})

// --- Telegram's answers to an edit ---------------------------------------------------------

describe('edit errors', () => {
  async function editing(fail: { code: number; description: string }, opts: { twoChats?: boolean } = {}) {
    const s = setup(opts)
    await s.event(statusEvent(SESSION_ID, 'running'))
    s.tg.fail('editMessageText', fail, 1, (p) => p.chat_id === ALICE.id)
    await s.event(toolUseEvent(SESSION_ID, 10, 'Read', { file_path: 'a.ts' }))
    await s.run(5_000)
    return s
  }

  test('"message is not modified" is ignored: no warning, no new message, not retried at once', async () => {
    const s = await editing({ code: 400, description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same' })
    expect(s.tg.of('editMessageText')).toHaveLength(1)
    expect(statusSends(s.tg.calls)).toHaveLength(1)
    expect(warnings(s)).toEqual([])
    await s.run(10_000)
    expect(s.tg.of('editMessageText')).toHaveLength(1)
    expect(s.world.callsOf('bindings.dropBinding')).toEqual([])
  })

  test('"message to edit not found" (the user deleted it): a new status, its id stored, edits go there', async () => {
    const s = await editing({ code: 400, description: 'Bad Request: message to edit not found' })
    const sent = statusSends(s.tg.calls)
    expect(sent.map((c) => c.params.message_thread_id)).toEqual([A_THREAD, A_THREAD])
    expect(String(sent[1]?.params.text)).toContain('📖 Read a.ts')
    expect(callbackDataOf(sent[1]?.params ?? {})).toEqual([`st:${s.a.id}`])
    expect(s.world.callsOf('bindings.setStatusMessage').map((c) => c.args)).toEqual([
      [s.a.id, 1000, 5],
      [s.a.id, 1001, 5],
    ])
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1001)
    await s.event(toolUseEvent(SESSION_ID, 11, 'Grep', { pattern: 'z' }))
    await s.run(5_000)
    expect(s.tg.of('editMessageText').at(-1)?.params.message_id).toBe(1001)
    expect(s.tg.of('deleteMessage')).toEqual([])
  })

  test('thread not found on an edit: the binding is dropped and nothing more is sent there; the other chat carries on', async () => {
    const s = await editing({ code: 400, description: 'Bad Request: message thread not found' }, { twoChats: true })
    expect(s.world.callsOf('bindings.dropBinding').map((c) => c.args)).toEqual([[s.a.id]])
    expect(s.world.callsOf('sessions.interruptSession')).toEqual([])
    const aliceCalls = () => s.tg.sends().filter((c) => c.params.chat_id === ALICE.id).length
    const before = aliceCalls()
    await s.event(toolUseEvent(SESSION_ID, 11, 'Grep', { pattern: 'z' }))
    await s.run(25_000)
    expect(aliceCalls()).toBe(before)
    expect(s.tg.of('editMessageText').filter((e) => e.params.chat_id === BORIS.id).length).toBeGreaterThan(1)
  })

  test('403 on an edit: the user is marked unreachable, the binding kept, no more edits or typing', async () => {
    const s = await editing({ code: 403, description: 'Forbidden: bot was blocked by the user' })
    expect(s.world.callsOf('bindings.markUnreachable').map((c) => c.args)).toEqual([[ALICE.id]])
    expect(s.world.callsOf('bindings.dropBinding')).toEqual([])
    const before = s.tg.sends().length
    await s.event(toolUseEvent(SESSION_ID, 11, 'Grep', { pattern: 'z' }))
    await s.run(25_000)
    expect(s.tg.sends()).toHaveLength(before)
  })
})

describe('more send paths', () => {
  test('thread not found on the very first status send: the binding is dropped, nothing retried', async () => {
    const s = setup()
    s.tg.fail('sendMessage', { code: 400, description: 'Bad Request: message thread not found' })
    await s.event(statusEvent(SESSION_ID, 'running'))
    expect(s.world.callsOf('bindings.dropBinding').map((c) => c.args)).toEqual([[s.a.id]])
    expect(s.world.callsOf('bindings.setStatusMessage')).toEqual([])
    await s.run(25_000)
    expect(s.tg.of('sendMessage')).toHaveLength(1)
  })

  test('an edit Telegram cannot parse is re-sent as plain text, keyboard kept', async () => {
    const s = setup()
    await s.event(statusEvent(SESSION_ID, 'running'))
    s.tg.fail('editMessageText', { code: 400, description: "Bad Request: can't parse entities: unexpected end tag" })
    await s.event(toolUseEvent(SESSION_ID, 10, 'Read', { file_path: 'a<b>.ts' }))
    await s.run(5_000)
    const edits = s.tg.of('editMessageText')
    expect(edits).toHaveLength(2)
    expect(edits[1]?.params.parse_mode).toBeUndefined()
    expect(String(edits[1]?.params.text)).toContain('📖 Read a<b>.ts')
    expect(String(edits[1]?.params.text)).not.toContain('<b>Working</b>')
    expect(edits[1]?.params.reply_markup).toEqual(edits[0]?.params.reply_markup)
  })

  test('a topic bound mid-turn (resume) shows what the turn already did, and does not count it twice', async () => {
    const s = setup()
    const at = (sec: number) => new Date(T0 - 30_000 + sec * 1000).toISOString()
    s.world.transcripts.set(SESSION_ID, [
      messageDto(SESSION_ID, 5, 'prompt', { text: 'go' }, { createdAt: at(0) }),
      messageDto(SESSION_ID, 6, 'assistant', { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x6', name: 'Read', input: { file_path: 'old.ts' } }] } }, { createdAt: at(1) }),
    ])
    s.outbound.noteBound(SESSION_ID)
    await s.outbound.resume(SESSION_ID)
    await s.settle()
    const sent = statusSends(s.tg.calls)
    expect(sent).toHaveLength(1)
    expect(String(sent[0]?.params.text)).toContain('📖 Read old.ts')
    expect(String(sent[0]?.params.text)).toContain(`· 0:30 · ${t('en', 'progress.stepsCount', { n: 1 })}`)
    // The same message arriving live is a duplicate; a new one is a step.
    await s.event(toolUseEvent(SESSION_ID, 6, 'Read', { file_path: 'old.ts' }))
    await s.event(toolUseEvent(SESSION_ID, 7, 'Read', { file_path: 'new.ts' }))
    await s.run(5_000)
    expect(String(s.tg.of('editMessageText').at(-1)?.params.text)).toContain(t('en', 'progress.stepsCount', { n: 2 }))
  })

  test('resume on a session that is not running sends nothing', async () => {
    const s = setup()
    s.world.sessions.set(SESSION_ID, sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'idle' }))
    await s.outbound.resume(SESSION_ID)
    await s.settle()
    expect(s.tg.sends()).toEqual([])
  })
})

// --- the user writes mid-turn ----------------------------------------------------------

describe('repost', () => {
  test('a prompt received after the status was sent: delete it, send a new one below, store the new id', async () => {
    const s = setup()
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(toolUseEvent(SESSION_ID, 10, 'Read', { file_path: 'a.ts' }))
    await s.clock.advance(10_000)
    await s.outbound.repost(s.a.id, T0 + 10_000)
    await s.settle()
    const del = s.tg.of('deleteMessage')
    expect(del.map((c) => c.params)).toEqual([{ chat_id: ALICE.id, message_id: 1000 }])
    const sent = statusSends(s.tg.calls)
    expect(sent).toHaveLength(2)
    expect(s.tg.calls.indexOf(del[0] as TgCall)).toBeLessThan(s.tg.calls.indexOf(sent[1] as TgCall))
    expect(String(sent[1]?.params.text)).toContain('📖 Read a.ts')
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1001)
    // Later edits go to the new message.
    await s.event(toolUseEvent(SESSION_ID, 11, 'Grep', { pattern: 'q' }))
    await s.run(5_000)
    expect(s.tg.of('editMessageText').at(-1)?.params.message_id).toBe(1001)
  })

  test('a prompt received before the status was sent (the turn’s own first prompt) moves nothing', async () => {
    const s = setup()
    await s.clock.advance(1_000)
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.outbound.repost(s.a.id, T0 + 500)
    await s.settle()
    expect(s.tg.of('deleteMessage')).toEqual([])
    expect(statusSends(s.tg.calls)).toHaveLength(1)
  })

  test('no running turn in the topic: nothing to move', async () => {
    const s = setup()
    await s.outbound.repost(s.a.id, T0)
    await s.settle()
    expect(s.tg.sends()).toEqual([])
  })
})

// --- a prompt published again under its own seq ------------------------------------------------
// The worker does it twice in a turn's first moments: the attachments refresh
// and Auto's decision each re-publish the prompt row, same seq, with its payload
// changed ({ text, mode: 'auto' } becoming { text, mode, modeDecision }). The
// bot must treat it as the turn it already follows: what is relayed comes from
// the cursor and the database, never from how many times an event arrived.

describe('a prompt published again under its own seq', () => {
  const PROMPT_SEQ = 5
  const promptEvent = (payload: unknown, pending = false) => ({
    kind: 'message' as const,
    sessionId: SESSION_ID,
    seq: PROMPT_SEQ,
    message: messageDto(SESSION_ID, PROMPT_SEQ, 'prompt', payload, { pending }),
  })
  const sentAsAuto = { text: 'fix the login bug', mode: 'auto' }
  const decided = {
    text: 'fix the login bug',
    mode: 'code',
    modeDecision: { mode: 'code', verdict: 'code', reason: 'asks for a change' },
  }
  const writes = (s: S) => s.world.calls.filter((c) => WRITE_FNS.has(c.fn)).map((c) => c.fn)

  test('mid-turn it sends, edits, deletes and writes nothing, however often it comes', async () => {
    const s = setup()
    await s.event(promptEvent(sentAsAuto, true)) // at send time, still pending
    await s.event(statusEvent(SESSION_ID, 'queued'))
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(promptEvent(sentAsAuto)) // claimed, with an attachment announced
    expect(statusSends(s.tg.calls)).toHaveLength(1)

    const telegramBefore = s.tg.calls.length
    const writesBefore = writes(s)
    await s.event(promptEvent(decided))
    await s.event(promptEvent(decided))
    await s.event(promptEvent({ ...decided, mode: 'qa' }))
    expect(s.tg.calls.length).toBe(telegramBefore)
    expect(writes(s)).toEqual(writesBefore)
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(4)
    expect(s.world.callsOf('bindings.advanceCursor')).toEqual([])
    expect(warnings(s)).toEqual([])
  })

  test('the turn then ends with one status, one summary and one answer, and the cursor on the prompt', async () => {
    const s = setup({ twoChats: true })
    s.world.turns.set(SESSION_ID, [ended(PROMPT_SEQ, { finalText: 'Fixed.' })])
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(promptEvent(sentAsAuto))
    await s.event(promptEvent(decided))
    await s.event(toolUseEvent(SESSION_ID, 10, 'Read', { file_path: 'login.ts' }))
    await s.event(promptEvent(decided))
    await s.event(turnEvent(SESSION_ID, PROMPT_SEQ, 'completed'))

    // One status, one summary and one answer per chat.
    expect(statusSends(s.tg.calls)).toHaveLength(2)
    expect(answers(s.tg.calls).map((c) => [c.params.chat_id, c.params.text])).toEqual([
      [ALICE.id, 'Fixed.'],
      [BORIS.id, 'Fixed.'],
    ])
    const summaries = s.tg
      .of('editMessageText')
      .filter((c) => (c.params.reply_markup as { inline_keyboard: unknown[] }).inline_keyboard.length === 0)
    expect(summaries).toHaveLength(2)
    expect(s.tg.of('deleteMessage')).toEqual([])
    expect(s.world.callsOf('bindings.advanceCursor').map((c) => c.args)).toEqual([
      [s.a.id, PROMPT_SEQ],
      [s.b.id, PROMPT_SEQ],
    ])
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(PROMPT_SEQ)
    expect(s.world.topics.get(s.b.id)?.lastRelayedSeq).toBe(PROMPT_SEQ)
  })

  test('it relays no answer by itself and opens no second status', async () => {
    const s = setup()
    // The 'running' event was lost (Redis is best-effort): the republished
    // prompt is the first sign of the turn, and the one status is opened for it
    // by the same path a claim would take. The copies after it open nothing.
    await s.event(promptEvent(sentAsAuto))
    await s.event(promptEvent(decided))
    await s.event(promptEvent(decided))
    expect(statusSends(s.tg.calls)).toHaveLength(1)
    expect(answers(s.tg.calls)).toEqual([])
    expect(s.world.callsOf('bindings.advanceCursor')).toEqual([])
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(4)
  })
})

// --- the end of a turn ------------------------------------------------------------------

describe('the end of a turn', () => {
  test('completed: the summary edit (no keyboard) goes out before the answer, then the cursor moves, and the id is cleared', async () => {
    const s = setup()
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'All fixed.' })])
    const atAnswer: { cursor?: number; summaryDone?: boolean } = {}
    s.tg.handle('sendMessage', (params) => {
      if (params.disable_notification !== true) {
        atAnswer.cursor = s.world.topics.get(s.a.id)?.lastRelayedSeq
        atAnswer.summaryDone = s.tg.of('editMessageText').some((e) => (e.params.reply_markup as { inline_keyboard: unknown[] }).inline_keyboard.length === 0)
      }
      return { message_id: params.disable_notification === true ? 500 : 501 }
    })
    await s.event(statusEvent(SESSION_ID, 'running'))
    for (let i = 0; i < 3; i += 1) await s.event(toolUseEvent(SESSION_ID, 10 + i, 'Bash', { command: `make ${i}` }))
    await s.clock.advance(65_000)
    await s.event(turnEvent(SESSION_ID, 5, 'completed'))

    const summary = s.tg.of('editMessageText').at(-1)?.params ?? {}
    expect(summary.message_id).toBe(500)
    expect(summary.reply_markup).toEqual({ inline_keyboard: [] })
    expect(String(summary.text).split('\n')[0]).toBe(
      `${t('en', 'summary.done', { time: '1:05' })} · ${t('en', 'progress.stepsCount', { n: 3 })}`,
    )
    expect(String(summary.text)).toContain('<blockquote expandable>⚡ Bash make 0\n⚡ Bash make 1\n⚡ Bash make 2</blockquote>')
    expect(atAnswer).toEqual({ cursor: 4, summaryDone: true })
    expect(answers(s.tg.calls).map((c) => c.params.text)).toEqual(['All fixed.'])
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(5)
    expect(s.world.callsOf('bindings.clearStatusMessage').map((c) => c.args)).toEqual([[s.a.id, 500]])
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBeNull()
    expect(s.world.topics.get(s.a.id)?.statusPromptSeq).toBeNull()
  })

  test('failed: the summary says Failed with the detail; in Russian for a Russian user', async () => {
    const s = setup({ twoChats: true })
    s.world.turns.set(SESSION_ID, [ended(5, { outcome: 'failed', detail: 'API said no', finalText: 'partial' })])
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.clock.advance(3_000)
    await s.event({ ...turnEvent(SESSION_ID, 5, 'failed'), detail: 'API said no' })
    const summaries = s.tg.of('editMessageText')
    const en = summaries.find((e) => e.params.chat_id === ALICE.id)
    const ru = summaries.find((e) => e.params.chat_id === BORIS.id)
    expect(String(en?.params.text)).toBe(`${t('en', 'summary.failed', { time: '0:03' })}\n<i>API said no</i>`)
    expect(String(ru?.params.text)).toBe(`${t('ru', 'summary.failed', { time: '0:03' })}\n<i>API said no</i>`)
  })

  test('a summary edit that fails for good still lets the answer through', async () => {
    const s = setup()
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'answer' })])
    await s.event(statusEvent(SESSION_ID, 'running'))
    s.tg.fail('editMessageText', { code: 400, description: 'Bad Request: message to edit not found' })
    await s.event(turnEvent(SESSION_ID, 5, 'completed'))
    expect(answers(s.tg.calls).map((c) => c.params.text)).toEqual(['answer'])
    // The message is gone, so there is nothing left to finish: the id is cleared.
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBeNull()
  })

  for (const [sessionStatus, key, detail] of [
    ['failed', 'summary.failed', 'No credential configured'],
    ['interrupted', 'summary.stopped', null],
    ['idle', 'summary.done', null],
    ['completed', 'summary.done', null],
  ] as const) {
    test(`settle: a session that went ${sessionStatus} with no turn event is finished as ${key} after the grace`, async () => {
      const s = setup()
      await s.event(statusEvent(SESSION_ID, 'running'))
      await s.clock.advance(2_000)
      await s.event({ ...statusEvent(SESSION_ID, sessionStatus), lastError: detail })
      await s.clock.advance(9_000)
      await s.settle()
      expect(s.tg.of('editMessageText')).toHaveLength(0)
      await s.clock.advance(1_000)
      await s.settle()
      const summary = s.tg.of('editMessageText').at(-1)?.params ?? {}
      expect(summary.reply_markup).toEqual({ inline_keyboard: [] })
      // Ended when the grace ran out: 2 s of work plus the 10 s wait.
      const head = t('en', key, { time: '0:12' })
      expect(String(summary.text)).toBe(sessionStatus === 'failed' ? `${head}\n<i>${detail}</i>` : head)
      expect(s.world.topics.get(s.a.id)?.statusMessageId).toBeNull()
      if (sessionStatus === 'failed') {
        expect(answers(s.tg.calls).map((c) => c.params.text)).toEqual([
          `${t('en', 'outcome.failed')}: ${detail}`,
        ])
      } else expect(answers(s.tg.calls)).toEqual([])
    })
  }

  test('settle: running again within the grace keeps the status live', async () => {
    const s = setup()
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(statusEvent(SESSION_ID, 'idle'))
    await s.clock.advance(5_000)
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.clock.advance(20_000)
    await s.settle()
    expect(s.tg.of('editMessageText').filter((e) => (e.params.reply_markup as { inline_keyboard: unknown[] }).inline_keyboard.length === 0)).toEqual([])
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1000)
  })

  test('a whole turn sends no sendMessageDraft at all', async () => {
    const s = setup({ twoChats: true })
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'done' })])
    await s.event(statusEvent(SESSION_ID, 'queued'))
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(thinkingEvent(9, 'hmm'))
    for (let i = 0; i < 10; i += 1) {
      await s.event(toolUseEvent(SESSION_ID, 10 + i, 'Read', { file_path: `f${i}` }))
      await s.run(1_000)
    }
    await s.outbound.repost(s.a.id, s.clock.now())
    await s.run(25_000)
    await s.event(turnEvent(SESSION_ID, 5, 'completed'))
    await s.event(statusEvent(SESSION_ID, 'idle'))
    await s.run(15_000)
    expect(s.tg.of('sendMessageDraft')).toEqual([])
    expect(s.tg.of('editMessageText').length).toBeGreaterThan(2)
    expect(answers(s.tg.calls)).toHaveLength(2)
  })
})

// --- taking over after a restart ---------------------------------------------------------

describe('adopt', () => {
  /** A transcript for the turn of prompt 5: the prompt, two steps, maybe a result. */
  function transcript(s: S, opts: { ended?: boolean } = {}) {
    const at = (sec: number) => new Date(T0 - 60_000 + sec * 1000).toISOString()
    const tool = (seq: number, sec: number, name: string, input: unknown) =>
      messageDto(SESSION_ID, seq, 'assistant', {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: `tu_${seq}`, name, input }] },
      }, { createdAt: at(sec) })
    const rows = [
      messageDto(SESSION_ID, 5, 'prompt', { text: 'go' }, { createdAt: at(0) }),
      tool(6, 5, 'Read', { file_path: 'src/app.ts' }),
      tool(7, 20, 'Bash', { command: 'bun test' }),
    ]
    if (opts.ended) rows.push(messageDto(SESSION_ID, 8, 'result', { type: 'result', subtype: 'success' }, { createdAt: at(30) }))
    s.world.transcripts.set(SESSION_ID, rows)
  }

  function leftOver(s: S) {
    s.world.topics.set(s.a.id, { ...s.a, statusMessageId: 777, statusPromptSeq: 5 })
  }

  test('a running turn: the same message is edited with the replayed steps; nothing is re-sent', async () => {
    const s = setup()
    transcript(s)
    leftOver(s)
    await s.outbound.adopt()
    await s.settle()
    expect(s.tg.of('sendMessage')).toEqual([])
    expect(s.tg.of('deleteMessage')).toEqual([])
    const edits = s.tg.of('editMessageText')
    expect(edits).toHaveLength(1)
    expect(edits[0]?.params.message_id).toBe(777)
    expect(String(edits[0]?.params.text)).toContain('📖 Read src/app.ts')
    expect(String(edits[0]?.params.text)).toContain('⚡ Bash bun test')
    expect(String(edits[0]?.params.text)).toContain(t('en', 'progress.stepsCount', { n: 2 }))
    // Elapsed since the prompt, a minute ago.
    expect(String(edits[0]?.params.text)).toContain('· 1:00')
    expect(callbackDataOf(edits[0]?.params ?? {})).toEqual([`st:${s.a.id}`])
    expect(s.world.callsOf('sessions.listMessages').map((c) => c.args)).toEqual([[SESSION_ID, 4]])

    // A live event for a message the replay already had is not counted twice;
    // a new one is shown in the same message; a running status opens nothing new.
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(toolUseEvent(SESSION_ID, 7, 'Bash', { command: 'bun test' }))
    await s.event(toolUseEvent(SESSION_ID, 9, 'Edit', { file_path: 'src/app.ts' }))
    await s.run(5_000)
    const last = s.tg.of('editMessageText').at(-1)?.params ?? {}
    expect(last.message_id).toBe(777)
    expect(String(last.text)).toContain(t('en', 'progress.stepsCount', { n: 3 }))
    expect(s.tg.of('sendMessage')).toEqual([])
  })

  test('a turn that ended while the bot was down (full startup): summary edited, then the answer sent exactly once', async () => {
    const clock = createFakeClock()
    const tg = createFakeTelegram(clock)
    const world = createWorld()
    world.users.set(ALICE.id, userRow(ALICE.id, { languageCode: 'en' }))
    world.projects.push(projectDto({ id: PROJECT_ID, name: 'Web' }))
    world.sessions.set(SESSION_ID, sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'idle' }))
    const topic = topicRow({ chatId: ALICE.id, messageThreadId: A_THREAD, lastRelayedSeq: 4, statusMessageId: 777, statusPromptSeq: 5 })
    world.topics.set(topic.id, topic)
    world.turns.set(SESSION_ID, [ended(5, { finalText: 'the answer' })])
    const fake = { world } as unknown as S
    transcript(fake, { ended: true })
    const bot = createBot({ services: world.services, createClient: (token) => tg.client(token), clock, log: recordingLog(), random: seededRandom() })
    await bot.tick()
    await bot.idle()

    const summary = tg.of('editMessageText')
    expect(summary).toHaveLength(1)
    expect(summary[0]?.params.message_id).toBe(777)
    expect(summary[0]?.params.reply_markup).toEqual({ inline_keyboard: [] })
    // It ran from the prompt (0 s) to the result (30 s).
    expect(String(summary[0]?.params.text).split('\n')[0]).toBe(
      `${t('en', 'summary.done', { time: '0:30' })} · ${t('en', 'progress.stepsCount', { n: 2 })}`,
    )
    const answer = tg.of('sendMessage').filter((c) => String(c.params.text).includes('the answer'))
    expect(answer.map((c) => c.params.text)).toEqual([`${t('en', 'final.offline')}\n\nthe answer`])
    expect(tg.calls.indexOf(summary[0] as TgCall)).toBeLessThan(tg.calls.indexOf(answer[0] as TgCall))
    expect(world.topics.get(topic.id)?.statusMessageId).toBeNull()
    expect(world.topics.get(topic.id)?.lastRelayedSeq).toBe(5)

    // A reconfigure finds nothing left to finish or send.
    world.patchSettings({ updatedAt: new Date(T0 + 1).toISOString() })
    await bot.tick()
    await bot.idle()
    expect(tg.of('sendMessage').filter((c) => String(c.params.text).includes('the answer'))).toHaveLength(1)
    expect(tg.of('editMessageText')).toHaveLength(1)
    await bot.stop()
  })

  test('adopt alone sends no answer (that is catch-up’s)', async () => {
    const s = setup()
    s.world.sessions.set(SESSION_ID, sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'idle' }))
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'the answer' })])
    transcript(s, { ended: true })
    leftOver(s)
    await s.outbound.adopt()
    await s.settle()
    expect(s.tg.of('sendMessage')).toEqual([])
    expect(s.tg.of('editMessageText')).toHaveLength(1)
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(4)
  })

  test('a stored message that can no longer be edited, turn running: a new status, its id stored', async () => {
    const s = setup()
    transcript(s)
    leftOver(s)
    s.tg.fail('editMessageText', { code: 400, description: "Bad Request: message can't be edited" })
    await s.outbound.adopt()
    await s.settle()
    const sent = statusSends(s.tg.calls)
    expect(sent).toHaveLength(1)
    expect(String(sent[0]?.params.text)).toContain('⚡ Bash bun test')
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1000)
    expect(s.world.topics.get(s.a.id)?.statusPromptSeq).toBe(5)
  })

  test('a stored message that can no longer be edited, turn ended: nothing new is sent, the id is cleared', async () => {
    const s = setup()
    s.world.sessions.set(SESSION_ID, sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'idle' }))
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'the answer' })])
    transcript(s, { ended: true })
    leftOver(s)
    s.tg.fail('editMessageText', { code: 400, description: 'Bad Request: message to edit not found' })
    await s.outbound.adopt()
    await s.settle()
    expect(s.tg.of('sendMessage')).toEqual([])
    expect(s.world.callsOf('bindings.clearStatusMessage').map((c) => c.args)).toEqual([[s.a.id, 777]])
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBeNull()
  })

  test('a continuing chain is one turn: the summary covers every run up to the verdict', async () => {
    const s = setup()
    s.world.sessions.set(SESSION_ID, sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'idle' }))
    const at = (sec: number) => new Date(T0 - 60_000 + sec * 1000).toISOString()
    const tool = (seq: number, sec: number) =>
      messageDto(SESSION_ID, seq, 'assistant', { type: 'assistant', message: { content: [{ type: 'tool_use', id: `t${seq}`, name: 'Glob', input: { pattern: `p${seq}` } }] } }, { createdAt: at(sec) })
    const res = (seq: number, sec: number) => messageDto(SESSION_ID, seq, 'result', { type: 'result' }, { createdAt: at(sec) })
    s.world.transcripts.set(SESSION_ID, [
      messageDto(SESSION_ID, 5, 'prompt', { text: 'go' }, { createdAt: at(0) }),
      tool(6, 1), res(7, 2),
      messageDto(SESSION_ID, 8, 'prompt', { text: 'continue' }, { createdAt: at(3) }),
      tool(9, 4), res(10, 5),
      // The next, unrelated turn: not part of this summary.
      messageDto(SESSION_ID, 11, 'prompt', { text: 'next' }, { createdAt: at(40) }),
      tool(12, 41), res(13, 42),
    ])
    s.world.turns.set(SESSION_ID, [
      ended(5, { outcome: 'continuing' }),
      ended(8, { outcome: 'completed' }),
      ended(11, { outcome: 'completed' }),
    ])
    leftOver(s)
    await s.outbound.adopt()
    await s.settle()
    const text = String(s.tg.of('editMessageText')[0]?.params.text)
    expect(text.split('\n')[0]).toBe(`${t('en', 'summary.done', { time: '0:05' })} · ${t('en', 'progress.stepsCount', { n: 2 })}`)
    expect(text).toContain('🔎 Glob p6')
    expect(text).toContain('🔎 Glob p9')
    expect(text).not.toContain('p12')
  })

  test('a turn event for a status nobody here tracks finishes it from the transcript, then relays once', async () => {
    const s = setup()
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'late answer' })])
    transcript(s, { ended: true })
    leftOver(s)
    await s.event(turnEvent(SESSION_ID, 5, 'completed'))
    const edit = s.tg.of('editMessageText')
    expect(edit.map((e) => e.params.message_id)).toEqual([777])
    expect(edit[0]?.params.reply_markup).toEqual({ inline_keyboard: [] })
    expect(answers(s.tg.calls).map((c) => c.params.text)).toEqual(['late answer'])
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBeNull()
  })

  test('a left-over id when a new turn starts: the old message is deleted before the new one is sent', async () => {
    const s = setup()
    s.world.topics.set(s.a.id, { ...s.a, statusMessageId: 333, statusPromptSeq: 1 })
    await s.event(statusEvent(SESSION_ID, 'running'))
    const del = s.tg.of('deleteMessage')
    expect(del.map((c) => c.params)).toEqual([{ chat_id: ALICE.id, message_id: 333 }])
    expect(s.tg.calls.indexOf(del[0] as TgCall)).toBeLessThan(s.tg.calls.indexOf(statusSends(s.tg.calls)[0] as TgCall))
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1000)
  })
})

// --- the setting, through the bot process ----------------------------------------------

describe('showThoughts through createBot', () => {
  for (const showThoughts of [true, false]) {
    test(`stored showThoughts ${showThoughts} reaches the status message`, async () => {
      const clock = createFakeClock()
      const tg = createFakeTelegram(clock)
      const world = createWorld({ settings: { showThoughts } })
      world.users.set(ALICE.id, userRow(ALICE.id, { languageCode: 'en' }))
      world.projects.push(projectDto({ id: PROJECT_ID, name: 'Web' }))
      world.sessions.set(SESSION_ID, sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'running' }))
      const topic = topicRow({ chatId: ALICE.id, messageThreadId: A_THREAD, lastRelayedSeq: 4 })
      world.topics.set(topic.id, topic)
      const bot = createBot({ services: world.services, createClient: (token) => tg.client(token), clock, log: recordingLog(), random: seededRandom() })
      await bot.tick()
      await bot.idle()
      expect(world.emit(SESSION_ID, statusEvent(SESSION_ID, 'running'))).toBe(true)
      world.emit(SESSION_ID, thinkingEvent(10, 'Secret reasoning'))
      world.emit(SESSION_ID, toolUseEvent(SESSION_ID, 11, 'Read', { file_path: 'a.ts' }))
      await bot.idle()
      await clock.advance(5_000)
      await bot.idle()
      const text = String(tg.of('editMessageText').at(-1)?.params.text)
      expect(text).toContain('📖 Read a.ts')
      expect(text.includes('💭 <i>Secret reasoning</i>')).toBe(showThoughts)
      await bot.stop()
    })
  }
})

// --- where a status's turn began, when the database cannot name it ----------------------
// openTurnPromptSeq null (past its one-day horizon, or failing): the stored seq is
// the first prompt after the topic's cursor, or null. Never the cursor + 1, which
// is a message of the turn already relayed.

/** A second run of the bot over the same world, Telegram and clock: what a
 * restart (or a reconfigure) looks like to the outbound half. */
function restarted(s: S) {
  s.outbound.stop()
  const ctx = createContext(s.world, s.tg, s.clock)
  const outbound = createOutbound(ctx)
  const settle = async () => {
    await outbound.idle()
    await ctx.sender.idle()
  }
  return { ctx, outbound, settle }
}

const at = (sec: number) => new Date(T0 + sec * 1000).toISOString()
const toolRow = (seq: number, sec: number, name: string, input: unknown) =>
  messageDto(SESSION_ID, seq, 'assistant', {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: `tu_${seq}`, name, input }] },
  }, { createdAt: at(sec) })
const promptRow = (seq: number, sec: number) => messageDto(SESSION_ID, seq, 'prompt', { text: `p${seq}` }, { createdAt: at(sec) })
const resultRow = (seq: number, sec: number) =>
  messageDto(SESSION_ID, seq, 'result', { type: 'result', subtype: 'success' }, { createdAt: at(sec) })

/** Summary edits: the ones that take the keyboard away. */
const summaryEdits = (s: { tg: S['tg'] }, messageId?: number) =>
  s.tg.of('editMessageText').filter(
    (e) =>
      (e.params.reply_markup as { inline_keyboard: unknown[] }).inline_keyboard.length === 0 &&
      (messageId === undefined || e.params.message_id === messageId),
  )

describe('prompt seq fallback', () => {
  test('the earlier repro: cursor 5, turn 8 ended while the bot was down — seq 8 stored, the summary has only turn 8’s Grep', async () => {
    const s = setup()
    s.world.openPrompts.delete(SESSION_ID)
    s.world.topics.set(s.a.id, { ...s.a, lastRelayedSeq: 5 })
    // Turn 5 (relayed): its prompt, a Glob, its result. Turn 8: its prompt.
    s.world.transcripts.set(SESSION_ID, [
      promptRow(5, -100), toolRow(6, -99, 'Glob', { pattern: '*.ts' }), resultRow(7, -98),
      promptRow(8, 0),
    ])
    s.world.turns.set(SESSION_ID, [ended(5)])
    await s.event(statusEvent(SESSION_ID, 'running'))
    expect(s.world.callsOf('bindings.setStatusMessage').map((c) => c.args)).toEqual([[s.a.id, 1000, 8]])
    expect(s.world.topics.get(s.a.id)?.statusPromptSeq).toBe(8)

    // The bot goes down; turn 8 does a Grep and completes.
    const next = restarted(s)
    s.world.transcripts.get(SESSION_ID)?.push(toolRow(9, 2, 'Grep', { pattern: 'login' }), resultRow(10, 12))
    s.world.turns.set(SESSION_ID, [ended(5), ended(8, { finalText: 'found it' })])
    s.world.sessions.set(SESSION_ID, sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'idle' }))
    await s.clock.advance(60_000)
    await next.outbound.adopt()
    await next.settle()

    const summary = summaryEdits(s, 1000)
    expect(summary).toHaveLength(1)
    const text = String(summary[0]?.params.text)
    // From prompt 8 (0 s) to its result (12 s), one step.
    expect(text.split('\n')[0]).toBe('✅ Done in 0:12 · steps: 1')
    expect(text).toContain('🔎 Grep “login”')
    expect(text).not.toContain('Glob')
    expect(s.world.callsOf('sessions.listMessages').map((c) => c.args)).toEqual([[SESSION_ID, 7]])
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBeNull()
  })

  test('both lookups null: null stored; a restart replays nothing and writes a plain, untimed header', async () => {
    const s = setup()
    s.world.openPrompts.delete(SESSION_ID)
    // Cursor 4: only the relayed turn's own tool call and result follow it.
    s.world.transcripts.set(SESSION_ID, [promptRow(4, -60), toolRow(5, -59, 'Glob', { pattern: '*.ts' }), resultRow(6, -58)])
    await s.event(statusEvent(SESSION_ID, 'running'))
    expect(s.world.callsOf('bindings.setStatusMessage').map((c) => c.args)).toEqual([[s.a.id, 1000, null]])

    const next = restarted(s)
    s.world.sessions.set(SESSION_ID, sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'idle' }))
    await s.clock.advance(30_000)
    const callsBefore = s.world.calls.length
    await next.outbound.adopt()
    await next.settle()
    const adoptCalls = s.world.calls.slice(callsBefore).map((c) => c.fn)
    // No replay, and no guess at which turns ended.
    expect(adoptCalls).not.toContain('sessions.listMessages')
    expect(adoptCalls).not.toContain('bindings.endedTurnsSince')
    const summary = summaryEdits(s, 1000)
    expect(summary.map((e) => e.params.text)).toEqual([t('en', 'outcome.unknown')])
    expect(String(summary[0]?.params.text)).not.toMatch(/\d:\d\d/)
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBeNull()
  })

  for (const [outcome, detail, en, ru] of [
    ['completed', null, '✅ Done', '✅ Готово'],
    ['failed', 'boom', '❌ Failed\n<i>boom</i>', '❌ Ошибка\n<i>boom</i>'],
    ['interrupted', null, '⏹ Stopped', '⏹ Остановлено'],
    ['stopped_turn_limit', null, '⚠️ Stopped: turn limit reached', '⚠️ Остановлено: достигнут лимит ходов'],
  ] as const) {
    test(`null seq, finished by a ${outcome} turn event after a restart: the event's outcome, untimed (en and ru), then the answer`, async () => {
      const s = setup({ twoChats: true })
      s.world.topics.set(s.a.id, { ...s.a, statusMessageId: 777, statusPromptSeq: null })
      s.world.topics.set(s.b.id, { ...s.b, statusMessageId: 888, statusPromptSeq: null })
      s.world.transcripts.set(SESSION_ID, [promptRow(4, -60), toolRow(5, -59, 'Glob', { pattern: '*.ts' }), resultRow(6, -58)])
      s.world.turns.set(SESSION_ID, [ended(7, { outcome, detail, finalText: 'the answer' })])
      await s.event({ ...turnEvent(SESSION_ID, 7, outcome), detail })
      expect(summaryEdits(s, 777).map((e) => e.params.text)).toEqual([en])
      expect(summaryEdits(s, 888).map((e) => e.params.text)).toEqual([ru])
      expect(s.world.callsOf('sessions.listMessages')).toEqual([])
      expect(answers(s.tg.calls).filter((c) => String(c.params.text).includes('the answer'))).toHaveLength(2)
      expect(s.world.topics.get(s.a.id)?.statusMessageId).toBeNull()
      expect(s.world.topics.get(s.b.id)?.statusMessageId).toBeNull()
    })
  }

  test('a running turn adopted with a null seq shows no elapsed time until its first live message stamps one', async () => {
    const s = setup()
    s.world.topics.set(s.a.id, { ...s.a, statusMessageId: 777, statusPromptSeq: null })
    await s.clock.advance(90_000)
    await s.outbound.adopt()
    await s.settle()
    expect(s.world.callsOf('sessions.listMessages')).toEqual([])
    const first = s.tg.of('editMessageText')
    expect(first.map((e) => e.params.message_id)).toEqual([777])
    // Not "· 1:30" (since the restart's clock) and not "· 0:00".
    expect(String(first[0]?.params.text)).toBe('⏳ <b>Working</b>')

    await s.clock.advance(10_000)
    await s.event(messageEvent(20, 'assistant', {
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu_20', name: 'Read', input: { file_path: 'a.ts' } }] },
    }))
    // messageEvent stamps T0; the clock is at T0 + 100 s.
    await s.run(1_000)
    const last = String(s.tg.of('editMessageText').at(-1)?.params.text)
    expect(last.split('\n')[0]).toBe('⏳ <b>Working</b> · 1:40 · steps: 1')
  })
})

// --- a summary that could not be written ---------------------------------------------------

describe('summary retry', () => {
  const SERVER_ERROR = { code: 500, description: 'Internal Server Error' }
  const isSummary = (p: Record<string, unknown>) =>
    (p.reply_markup as { inline_keyboard: unknown[] } | undefined)?.inline_keyboard.length === 0

  /** A turn of prompt 5 with one step, ended at T0 + 3 s with the summary edit failing `times` times. */
  async function failingSummary(times: number, fail: { code: number; description: string } = SERVER_ERROR) {
    const s = setup()
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'answer' })])
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(toolUseEvent(SESSION_ID, 10, 'Read', { file_path: 'a.ts' }))
    await s.clock.advance(3_000)
    s.tg.fail('editMessageText', fail, times, isSummary)
    await s.event(turnEvent(SESSION_ID, 5, 'completed'))
    return s
  }

  test('one 500, then success on the tick 5 s later: the same summary, the id kept until then and cleared after', async () => {
    const s = await failingSummary(1)
    const endedAt = T0 + 3_000
    expect(summaryEdits(s, 1000).map((e) => e.at)).toEqual([endedAt])
    // The answer is not held back by the summary.
    expect(answers(s.tg.calls).map((c) => c.params.text)).toEqual(['answer'])
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1000)
    expect(s.world.callsOf('bindings.clearStatusMessage')).toEqual([])
    await s.run(4_000)
    expect(summaryEdits(s, 1000)).toHaveLength(1)
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1000)
    await s.run(1_000)
    const edits = summaryEdits(s, 1000)
    expect(edits.map((e) => e.at)).toEqual([endedAt, endedAt + 5_000])
    // Rendered when the turn ended: "0:03", not the 0:08 it is by now.
    expect(edits[1]?.params.text).toBe(edits[0]?.params.text)
    expect(String(edits[1]?.params.text).split('\n')[0]).toBe('✅ Done in 0:03 · steps: 1')
    expect(s.world.callsOf('bindings.clearStatusMessage').map((c) => c.args)).toEqual([[s.a.id, 1000]])
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBeNull()
    await s.run(120_000, 5_000)
    expect(summaryEdits(s, 1000)).toHaveLength(2)
  })

  test('500 every time: exactly 5 tries, 5/10/20/40 s apart, then given up with the stored id kept', async () => {
    const s = await failingSummary(100)
    await s.run(200_000)
    const offsets = summaryEdits(s, 1000).map((e) => e.at - (T0 + 3_000))
    expect(offsets).toEqual([0, 5_000, 15_000, 35_000, 75_000])
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1000)
    expect(s.world.callsOf('bindings.clearStatusMessage')).toEqual([])
    expect(s.ctx.log.lines.filter((l) => l.level === 'error' && l.message.includes('Giving up writing the summary'))).toHaveLength(1)
    expect(s.tg.of('deleteMessage')).toEqual([])

    // Given up, it is not left "Working": the next turn's status replaces it.
    s.world.openPrompts.set(SESSION_ID, 9)
    await s.event(statusEvent(SESSION_ID, 'running'))
    expect(summaryEdits(s, 1000)).toHaveLength(5)
    expect(s.tg.of('deleteMessage').map((c) => c.params)).toEqual([{ chat_id: ALICE.id, message_id: 1000 }])
    // 1001 was the answer.
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1002)
  }, 30_000)

  for (const [name, fail, check] of [
    [
      '403: the user is marked unreachable and the summary dropped, the binding kept',
      { code: 403, description: 'Forbidden: bot was blocked by the user' },
      (s: S) => {
        expect(s.world.callsOf('bindings.markUnreachable').map((c) => c.args)).toEqual([[ALICE.id]])
        expect(s.world.callsOf('bindings.dropBinding')).toEqual([])
      },
    ],
    [
      'thread not found: the binding is dropped',
      { code: 400, description: 'Bad Request: message thread not found' },
      (s: S) => {
        expect(s.world.callsOf('bindings.dropBinding').map((c) => c.args)).toEqual([[s.a.id]])
      },
    ],
    [
      'not modified: settled, the id cleared',
      { code: 400, description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same' },
      (s: S) => {
        expect(s.world.callsOf('bindings.clearStatusMessage').map((c) => c.args)).toEqual([[s.a.id, 1000]])
      },
    ],
    [
      'message gone: settled, the id cleared',
      { code: 400, description: 'Bad Request: message to edit not found' },
      (s: S) => {
        expect(s.world.callsOf('bindings.clearStatusMessage').map((c) => c.args)).toEqual([[s.a.id, 1000]])
      },
    ],
  ] as const) {
    test(`a 500, then on the retry ${name}; no further tries`, async () => {
      const s = await failingSummary(1)
      s.tg.fail('editMessageText', fail, 1, isSummary)
      await s.run(5_000)
      expect(summaryEdits(s, 1000)).toHaveLength(2)
      check(s)
      await s.run(120_000, 5_000)
      expect(summaryEdits(s, 1000)).toHaveLength(2)
    }, 30_000)
  }

  test('the next turn starts while a summary is pending: its last try succeeds, nothing is deleted', async () => {
    const s = await failingSummary(1)
    await s.run(2_000)
    s.world.openPrompts.set(SESSION_ID, 9)
    await s.event(statusEvent(SESSION_ID, 'running'))
    const summary = summaryEdits(s, 1000)
    expect(summary).toHaveLength(2)
    // The last try, made before the new status was sent, not at the 5 s tick.
    expect(summary[1]?.at).toBe(T0 + 5_000)
    expect(s.tg.of('deleteMessage')).toEqual([])
    const sent = statusSends(s.tg.calls)
    expect(sent).toHaveLength(2)
    expect(s.tg.calls.indexOf(summary[1] as TgCall)).toBeLessThan(s.tg.calls.indexOf(sent[1] as TgCall))
    expect(s.world.callsOf('bindings.clearStatusMessage').map((c) => c.args)).toEqual([[s.a.id, 1000]])
    // 1001 was the answer.
    expect(s.world.callsOf('bindings.setStatusMessage').at(-1)?.args).toEqual([s.a.id, 1002, 9])
    await s.run(120_000, 5_000)
    expect(summaryEdits(s, 1000)).toHaveLength(2)
  }, 30_000)

  test('the next turn starts while a summary is pending: its last try fails, the old message is deleted with a warning, then the new status', async () => {
    const s = await failingSummary(2)
    await s.run(2_000)
    s.world.openPrompts.set(SESSION_ID, 9)
    await s.event(statusEvent(SESSION_ID, 'running'))
    expect(summaryEdits(s, 1000)).toHaveLength(2)
    const del = s.tg.of('deleteMessage')
    expect(del.map((c) => c.params)).toEqual([{ chat_id: ALICE.id, message_id: 1000 }])
    const sent = statusSends(s.tg.calls)
    expect(sent).toHaveLength(2)
    expect(s.tg.calls.indexOf(del[0] as TgCall)).toBeLessThan(s.tg.calls.indexOf(sent[1] as TgCall))
    expect(warnings(s).some((l) => l.message.includes('Deleting the status message'))).toBe(true)
    // 1001 was the answer.
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1002)
    await s.run(120_000, 5_000)
    expect(summaryEdits(s, 1000)).toHaveLength(2)
    expect(s.tg.of('deleteMessage')).toHaveLength(1)
  }, 30_000)
})

describe('repost at the same millisecond', () => {
  test('a message received in the very ms the status was sent moves nothing; one a ms later does', async () => {
    const s = setup()
    await s.event(statusEvent(SESSION_ID, 'running'))
    expect(statusSends(s.tg.calls).map((c) => c.at)).toEqual([T0])
    await s.outbound.repost(s.a.id, T0)
    await s.settle()
    expect(s.tg.of('deleteMessage')).toEqual([])
    expect(statusSends(s.tg.calls)).toHaveLength(1)
    await s.outbound.repost(s.a.id, T0 + 1)
    await s.settle()
    expect(s.tg.of('deleteMessage').map((c) => c.params)).toEqual([{ chat_id: ALICE.id, message_id: 1000 }])
    expect(statusSends(s.tg.calls)).toHaveLength(2)
  })
})

describe('summary retry racing the next turn', () => {
  // The tick's summary retry and the next turn's startStatus both deal with the
  // previous turn's message, under the topic's summary lock (outbound.ts,
  // settleLeftover). Whichever gets the lock first writes the summary; the
  // other must then see it settled and neither delete nor edit it again. The
  // left-over id is read inside the lock: one read before the retry finished
  // names the message that is by then the summary.
  const isSummary = (p: Record<string, unknown>) =>
    (p.reply_markup as { inline_keyboard: unknown[] } | undefined)?.inline_keyboard.length === 0

  /** Turn 5 with one step, ended at T0 + 3 s with one 500 on its summary: the
   * retry is due on the tick at T0 + 8 s. */
  async function pendingSummary() {
    const s = setup()
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'answer' })])
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(toolUseEvent(SESSION_ID, 10, 'Read', { file_path: 'a.ts' }))
    await s.clock.advance(3_000)
    s.tg.fail('editMessageText', { code: 500, description: 'Internal Server Error' }, 1, isSummary)
    await s.event(turnEvent(SESSION_ID, 5, 'completed'))
    expect(summaryEdits(s, 1000)).toHaveLength(1)
    return s
  }

  test('the tick’s retry succeeds while the next turn starts: the written summary is not deleted', async () => {
    const s = await pendingSummary()
    await s.clock.advance(5_000)
    // The tick's retry: its edit goes through, and it is held just before the
    // stored id is forgotten (a database round trip still in flight).
    const release = s.world.gate('bindings.clearStatusMessage')
    const tick = s.outbound.tick()
    await flush()
    expect(summaryEdits(s, 1000)).toHaveLength(2)
    // Meanwhile the next prompt starts its turn.
    s.world.openPrompts.set(SESSION_ID, 9)
    const next = s.outbound.handleEvent(SESSION_ID, statusEvent(SESSION_ID, 'running'))
    await flush()
    release()
    await tick
    await next
    await s.settle()
    // The summary was written: on success nothing is deleted.
    expect(s.tg.of('deleteMessage')).toEqual([])
    expect(statusSends(s.tg.calls)).toHaveLength(2)
    // startStatus's own last try found nothing pending: no third edit.
    expect(summaryEdits(s, 1000)).toHaveLength(2)
    expect(s.world.callsOf('bindings.clearStatusMessage').map((c) => c.args)).toEqual([[s.a.id, 1000]])
    // 1001 was the answer.
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1002)
  })

  test('startStatus’s last try holds the lock when the tick’s retry comes due: it writes the summary, the tick then does nothing', async () => {
    const s = await pendingSummary()
    // Due at T0 + 8 s, but no tick has run yet.
    await s.clock.advance(5_000)
    let tick: Promise<void> | null = null
    s.tg.handle('editMessageText', (params) => {
      // The tick fires while startStatus's last try is mid-flight: the summary
      // is still pending, and the lock is startStatus's.
      if (tick === null && isSummary(params)) tick = s.outbound.tick()
      return true
    })
    s.world.openPrompts.set(SESSION_ID, 9)
    await s.outbound.handleEvent(SESSION_ID, statusEvent(SESSION_ID, 'running'))
    await s.settle()
    expect(tick).not.toBeNull()
    await tick
    await s.settle()

    const summary = summaryEdits(s, 1000)
    // The first try at T0 + 3 s, and startStatus's last try; none from the tick.
    expect(summary.map((e) => e.at)).toEqual([T0 + 3_000, T0 + 8_000])
    expect(summary[1]?.params.text).toBe(summary[0]?.params.text)
    expect(s.tg.of('deleteMessage')).toEqual([])
    const sent = statusSends(s.tg.calls)
    expect(sent).toHaveLength(2)
    expect(s.tg.calls.indexOf(summary[1] as TgCall)).toBeLessThan(s.tg.calls.indexOf(sent[1] as TgCall))
    expect(s.world.callsOf('bindings.clearStatusMessage').map((c) => c.args)).toEqual([[s.a.id, 1000]])
    // 1001 was the answer; the new status's id is not cleared by the late tick.
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1002)

    // Nothing left pending: later ticks leave the old message alone.
    await s.run(120_000, 5_000)
    expect(summaryEdits(s, 1000)).toHaveLength(2)
    expect(s.tg.of('deleteMessage')).toEqual([])
  }, 30_000)
})
