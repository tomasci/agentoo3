// Session -> Telegram (outbound.ts, deliver.ts, sender.ts) and the allowlist
// watcher, driven through createOutbound.handleEvent / createAllowlistWatcher
// with a fake Bot API, in-memory services and a virtual clock.

import { describe, expect, test } from 'bun:test'
import './setup-env'
import { createAllowlistWatcher } from '../src/features/telegram/allowlist'
import { t } from '../src/features/telegram/i18n'
import { CURRENT_MODE_MARK } from '../src/features/telegram/keyboards'
import { createOutbound } from '../src/features/telegram/outbound'
import { createBot } from '../src/features/telegram/poller'
import {
  ALICE,
  BASE_URL,
  BORIS,
  buttonsOf,
  callbackDataOf,
  createContext,
  createFakeClock,
  createFakeTelegram,
  createWorld,
  ended,
  messageDto,
  PROJECT_ID,
  projectDto,
  recordingLog,
  SESSION_ID,
  SESSION2_ID,
  seededRandom,
  sessionDto,
  statusEvent,
  T0,
  type TgCall,
  toolUseEvent,
  topicRow,
  turnEvent,
  userRow,
} from './telegram-bot-harness'

const A_THREAD = 42
const B_THREAD = 7

function setup(p: { random?: () => number; twoChats?: boolean } = {}) {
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
  const a = topicRow({ chatId: ALICE.id, messageThreadId: A_THREAD, lastRelayedSeq: 4 })
  world.topics.set(a.id, a)
  const b = topicRow({ chatId: BORIS.id, messageThreadId: B_THREAD, lastRelayedSeq: 4 })
  if (p.twoChats) world.topics.set(b.id, b)
  const ctx = createContext(world, tg, clock, p.random ? { random: p.random } : {})
  const outbound = createOutbound(ctx)
  const settle = async () => {
    await outbound.idle()
    await ctx.sender.idle()
  }
  const event = async (e: Parameters<typeof outbound.handleEvent>[1]) => {
    await outbound.handleEvent(e.sessionId, e)
    await settle()
  }
  return { clock, tg, world, ctx, outbound, a, b, event, settle }
}

const inThread = (calls: TgCall[], thread: number) =>
  calls.filter((c) => c.params.message_thread_id === thread)

// --- the status message ----------------------------------------------------------------------
// What replaced the "Thinking…" draft: one silent message per bound topic,
// edited as the turn goes (see also telegram-bot-status.test.ts).

/** The relayed turn of prompt 4 (cursor 4) with its tool call (5) and result
 * (6), then, if given, the next turn's prompt. */
const earlierTurnThenPrompt = (next: number | null) => [
  messageDto(SESSION_ID, 4, 'prompt', { text: 'earlier' }),
  messageDto(SESSION_ID, 5, 'assistant', {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'tu_5', name: 'Glob', input: { pattern: '*.ts' } }] },
  }),
  messageDto(SESSION_ID, 6, 'result', { type: 'result', subtype: 'success' }),
  ...(next === null ? [] : [messageDto(SESSION_ID, next, 'prompt', { text: 'now' })]),
]

/** The status messages sent (silent), as opposed to answers. */
const statusSends = (calls: TgCall[]) =>
  calls.filter((c) => c.method === 'sendMessage' && c.params.disable_notification === true)

describe('status message', () => {
  for (const status of ['running', 'queued']) {
    test(`status ${status}: typing + one silent status message with Stop and Open in app in every bound topic`, async () => {
      const s = setup({ twoChats: true })
      // The cursor (4) is the last prompt relayed; 5 and 6 are still that turn's
      // tool call and result, and this turn's prompt is 7.
      s.world.transcripts.set(SESSION_ID, earlierTurnThenPrompt(7))
      await s.event(statusEvent(SESSION_ID, status))
      for (const [chat, thread, topic, locale] of [
        [ALICE.id, A_THREAD, s.a, 'en'],
        [BORIS.id, B_THREAD, s.b, 'ru'],
      ] as const) {
        const typing = s.tg.of('sendChatAction').filter((c) => c.params.chat_id === chat)
        expect(typing.map((c) => c.params)).toEqual([
          { chat_id: chat, message_thread_id: thread, action: 'typing' },
        ])
        const sent = statusSends(s.tg.calls).filter((c) => c.params.chat_id === chat)
        expect(sent).toHaveLength(1)
        const params = sent[0]?.params ?? {}
        expect(params.message_thread_id).toBe(thread)
        expect(params.parse_mode).toBe('HTML')
        expect(String(params.text).startsWith(`⏳ <b>${t(locale, 'progress.working')}</b> · 0:00`)).toBe(true)
        expect(params.reply_markup).toEqual({
          inline_keyboard: [
            [
              { text: t(locale, 'btn.stop'), callback_data: `st:${topic.id}` },
              {
                text: t(locale, 'btn.openInApp'),
                web_app: { url: `${BASE_URL}/projects/${PROJECT_ID}/sessions/${SESSION_ID}` },
              },
            ],
          ],
        })
      }
      // Each id is stored with its topic and the turn's prompt seq. The database
      // names no open prompt here, so it is the first prompt after the cursor
      // (7), not the cursor + 1 (5, a message of the turn already relayed).
      // The fake answers sendMessage with ids from 1000 up, in send order.
      expect(s.world.callsOf('bindings.setStatusMessage').map((c) => c.args)).toEqual(
        statusSends(s.tg.calls).map((c, i) => [
          c.params.chat_id === ALICE.id ? s.a.id : s.b.id,
          1000 + i,
          7,
        ]),
      )
      expect(s.world.topics.get(s.a.id)?.statusMessageId).toBeNumber()
      expect(s.tg.of('sendMessageDraft')).toEqual([])
    })
  }

  test('no open prompt and no prompt after the cursor: the status is stored with a null prompt seq, never cursor + 1', async () => {
    const s = setup()
    // Only the relayed turn's own messages follow the cursor.
    s.world.transcripts.set(SESSION_ID, earlierTurnThenPrompt(null))
    await s.event(statusEvent(SESSION_ID, 'running'))
    expect(s.world.callsOf('bindings.firstPromptAfter').map((c) => c.args)).toEqual([[SESSION_ID, 4]])
    expect(s.world.callsOf('bindings.setStatusMessage').map((c) => c.args)).toEqual([[s.a.id, 1000, null]])
    expect(s.world.topics.get(s.a.id)?.statusPromptSeq).toBeNull()
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1000)
  })

  test('the fallback lookup failing stores null too, with a warning; the status is still shown', async () => {
    const s = setup()
    s.world.transcripts.set(SESSION_ID, earlierTurnThenPrompt(7))
    s.world.failNext('bindings.firstPromptAfter', new Error('db down'))
    await s.event(statusEvent(SESSION_ID, 'running'))
    expect(statusSends(s.tg.calls)).toHaveLength(1)
    expect(s.world.callsOf('bindings.setStatusMessage').map((c) => c.args)).toEqual([[s.a.id, 1000, null]])
    expect(s.ctx.log.lines.some((l) => l.level === 'warn' && l.message.includes('db down'))).toBe(true)
  })

  test('an open prompt the database names wins: the fallback is not asked', async () => {
    const s = setup()
    s.world.transcripts.set(SESSION_ID, earlierTurnThenPrompt(7))
    s.world.openPrompts.set(SESSION_ID, 9)
    await s.event(statusEvent(SESSION_ID, 'running'))
    expect(s.world.callsOf('bindings.firstPromptAfter')).toEqual([])
    expect(s.world.callsOf('bindings.setStatusMessage').map((c) => c.args)).toEqual([[s.a.id, 1000, 9]])
  })

  test('without a public URL the keyboard is Stop alone', async () => {
    const s = setup()
    const ctx = createContext(s.world, s.tg, s.clock, { publicBaseUrl: null })
    const outbound = createOutbound(ctx)
    await outbound.handleEvent(SESSION_ID, statusEvent(SESSION_ID, 'running'))
    await outbound.idle()
    expect(statusSends(s.tg.calls).map((c) => c.params.reply_markup)).toEqual([
      { inline_keyboard: [[{ text: t('en', 'btn.stop'), callback_data: `st:${s.a.id}` }]] },
    ])
  })

  test('a second running/queued status does not open a second status message', async () => {
    const s = setup()
    await s.event(statusEvent(SESSION_ID, 'queued'))
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(statusEvent(SESSION_ID, 'running'))
    expect(statusSends(s.tg.calls)).toHaveLength(1)
    expect(s.world.callsOf('bindings.setStatusMessage')).toHaveLength(1)
  })

  test('tool calls edit that same message at most once per 4 s, never once per event', async () => {
    const s = setup()
    await s.event(statusEvent(SESSION_ID, 'running'))
    const opened = statusSends(s.tg.calls)[0] as TgCall
    const messageId = 1000
    for (let i = 0; i < 40; i += 1) {
      await s.event(toolUseEvent(SESSION_ID, 10 + i, 'Bash', { command: `step ${i}` }))
      await s.clock.advance(250)
    }
    await s.clock.advance(5_000)
    await s.settle()
    const edits = s.tg.of('editMessageText')
    expect(edits.length).toBeGreaterThan(0)
    expect(edits.every((e) => e.params.message_id === messageId)).toBe(true)
    expect((edits[0] as TgCall).at - opened.at).toBeGreaterThanOrEqual(4_000)
    for (let i = 1; i < edits.length; i += 1) {
      expect((edits[i] as TgCall).at - (edits[i - 1] as TgCall).at).toBeGreaterThanOrEqual(4_000)
    }
    // 15 s of activity: at most ceil(15_000 / 4_000) edits, against 40 events.
    expect(edits.length).toBeLessThanOrEqual(4)
    const latest = edits[edits.length - 1]?.params
    expect(latest?.parse_mode).toBe('HTML')
    expect(String(latest?.text)).toContain('⚡ Bash step 39')
    expect(String(latest?.text)).toContain(t('en', 'progress.stepsCount', { n: 40 }))
    // The keyboard stays on every live edit.
    expect(callbackDataOf(latest ?? {})).toEqual([`st:${s.a.id}`])
    expect(statusSends(s.tg.calls)).toHaveLength(1)
  }, 30_000)

  test('two sessions in one chat: a status message each, each throttled on its own', async () => {
    const s = setup()
    s.world.sessions.set(
      SESSION2_ID,
      sessionDto({ id: SESSION2_ID, projectId: PROJECT_ID, status: 'running' }),
    )
    const other = topicRow({ chatId: ALICE.id, messageThreadId: 43, sessionId: SESSION2_ID })
    s.world.topics.set(other.id, other)
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(statusEvent(SESSION2_ID, 'running'))
    const opened = statusSends(s.tg.calls)
    expect(opened.map((c) => c.params.message_thread_id)).toEqual([A_THREAD, 43])
    for (let i = 0; i < 40; i += 1) {
      const session = i % 2 === 0 ? SESSION_ID : SESSION2_ID
      await s.event(toolUseEvent(session, 10 + i, 'Grep', { pattern: `p${i}` }))
      await s.clock.advance(200)
    }
    await s.clock.advance(5_000)
    await s.settle()
    for (const [index, messageId] of [1000, 1001].entries()) {
      const edits = s.tg.of('editMessageText').filter((e) => e.params.message_id === messageId)
      expect(edits.length).toBeGreaterThan(0)
      const times = [(opened[index] as TgCall).at, ...edits.map((e) => e.at)]
      for (let i = 1; i < times.length; i += 1) {
        expect((times[i] as number) - (times[i - 1] as number)).toBeGreaterThanOrEqual(4_000)
      }
    }
    // Each message shows its own session's steps only.
    const last = (id: number) =>
      String(s.tg.of('editMessageText').filter((e) => e.params.message_id === id).pop()?.params.text)
    expect(last(1000)).toContain('p38')
    expect(last(1000)).not.toContain('p39')
    expect(last(1001)).toContain('p39')
  }, 30_000)

  test('a quiet running status is refreshed within ~20 s, so its clock moves', async () => {
    const s = setup()
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.clock.advance(19_000)
    await s.outbound.tick()
    await s.settle()
    expect(s.tg.of('editMessageText')).toHaveLength(0)
    await s.clock.advance(1_000)
    await s.outbound.tick()
    await s.settle()
    const edits = s.tg.of('editMessageText')
    expect(edits).toHaveLength(1)
    expect(edits[0]?.params.message_id).toBe(1000)
    expect(String(edits[0]?.params.text)).toContain('· 0:20')
    expect(statusSends(s.tg.calls)).toHaveLength(1)
  })
})

// --- finals --------------------------------------------------------------------------------

describe('turn finals', () => {
  test('completed: the status becomes the summary, then the final as HTML with Open in app + mode keyboard; cursor advanced after the send', async () => {
    const s = setup()
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: '**Fixed** it: `a < b`' })])
    let cursorAtSend: number | undefined
    s.tg.handle('sendMessage', (params) => {
      if (params.disable_notification !== true) {
        cursorAtSend = s.world.topics.get(s.a.id)?.lastRelayedSeq
      }
      return { message_id: params.disable_notification === true ? 77 : 1 }
    })
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(turnEvent(SESSION_ID, 5, 'completed'))
    const sent = s.tg.of('sendMessage')
    expect(sent).toHaveLength(2)
    expect(sent[0]?.params.disable_notification).toBe(true)
    const answer = sent[1]
    expect(answer?.params.disable_notification).toBeUndefined()
    expect(answer?.params.parse_mode).toBe('HTML')
    expect(answer?.params.message_thread_id).toBe(A_THREAD)
    expect(answer?.params.text).toBe('<b>Fixed</b> it: <code>a &lt; b</code>')
    const buttons = buttonsOf(answer?.params ?? {})
    expect(buttons.find((b) => b.web_app)?.web_app?.url).toBe(
      `${BASE_URL}/projects/${PROJECT_ID}/sessions/${SESSION_ID}`,
    )
    // Auto · Code · Talk, one row, the topic's own mode (the default, Auto) marked.
    expect(buttonsOf(answer?.params ?? {}).flatMap((b) => (b.callback_data ? [b.text] : []))).toEqual([
      `${CURRENT_MODE_MARK}Auto`,
      'Code',
      'Talk',
    ])
    expect(callbackDataOf(answer?.params ?? {})).toEqual([
      `m:${s.a.id}:a`,
      `m:${s.a.id}:c`,
      `m:${s.a.id}:q`,
    ])
    expect(cursorAtSend).toBe(4)
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(5)
    // The summary edit came before the answer and took the buttons away.
    const methods = s.tg.calls.map((c) => c.method)
    const summaryAt = methods.indexOf('editMessageText')
    expect(summaryAt).toBeGreaterThan(-1)
    expect(summaryAt).toBeLessThan(s.tg.calls.indexOf(answer as TgCall))
    const summary = s.tg.calls[summaryAt]?.params ?? {}
    expect(summary.message_id).toBe(77)
    expect(summary.reply_markup).toEqual({ inline_keyboard: [] })
    expect(String(summary.text).startsWith(t('en', 'summary.done', { time: '0:00' }))).toBe(true)
    // Nothing touches the chat after the answer, and the stored id is gone.
    expect(s.tg.calls[s.tg.calls.length - 1]).toBe(answer as TgCall)
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBeNull()
  })

  test('a failed send does not advance the cursor, and a later tick retries it', async () => {
    const s = setup()
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'the answer' })])
    s.tg.fail('sendMessage', { code: 500, description: 'Internal Server Error' })
    await s.event(turnEvent(SESSION_ID, 5, 'completed'))
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(4)
    expect(s.world.callsOf('bindings.advanceCursor')).toEqual([])
    await s.clock.advance(5_000)
    await s.outbound.tick()
    await s.settle()
    expect(s.tg.of('sendMessage').map((c) => c.params.text)).toEqual(['the answer', 'the answer'])
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(5)
    await s.outbound.tick()
    await s.settle()
    expect(s.tg.of('sendMessage')).toHaveLength(2)
  })

  test('continuing: nothing relayed, the same status message carries on', async () => {
    const s = setup()
    s.world.turns.set(SESSION_ID, [ended(5, { outcome: 'continuing', finalText: 'half way' })])
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(turnEvent(SESSION_ID, 5, 'continuing'))
    await s.clock.advance(2_000)
    await s.event(toolUseEvent(SESSION_ID, 20, 'Read', { file_path: 'a.ts' }))
    await s.clock.advance(3_000)
    await s.settle()
    // The one status message, and no answer.
    expect(s.tg.of('sendMessage')).toHaveLength(1)
    expect(statusSends(s.tg.calls)).toHaveLength(1)
    const edits = s.tg.of('editMessageText')
    expect(edits.length).toBeGreaterThanOrEqual(1)
    expect(edits.every((e) => e.params.message_id === 1000)).toBe(true)
    // Still live: it shows the new step and keeps its Stop button.
    expect(String(edits[edits.length - 1]?.params.text)).toContain('📖 Read a.ts')
    expect(callbackDataOf(edits[edits.length - 1]?.params ?? {})).toEqual([`st:${s.a.id}`])
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(4)
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1000)
  })

  test('drained: the summary, that answer at once, then one fresh status for the next turn', async () => {
    const s = setup()
    s.world.turns.set(SESSION_ID, [ended(5, { outcome: 'drained', finalText: 'first answer' })])
    await s.event(statusEvent(SESSION_ID, 'running'))
    s.world.openPrompts.set(SESSION_ID, 6)
    await s.event(turnEvent(SESSION_ID, 5, 'drained'))
    // Opened by the drained turn itself, before any status event for the next one.
    expect(statusSends(s.tg.calls)).toHaveLength(2)
    await s.event(statusEvent(SESSION_ID, 'queued'))
    await s.event(statusEvent(SESSION_ID, 'running'))
    const answers = s.tg.of('sendMessage').filter((c) => c.params.disable_notification !== true)
    expect(answers.map((c) => c.params.text)).toEqual(['first answer'])
    const answerAt = s.tg.calls.indexOf(answers[0] as TgCall)
    const summaryAt = s.tg.calls.findIndex(
      (c) => c.method === 'editMessageText' && c.params.message_id === 1000,
    )
    expect(summaryAt).toBeGreaterThan(-1)
    expect(summaryAt).toBeLessThan(answerAt)
    const fresh = statusSends(s.tg.calls.slice(answerAt))
    expect(fresh).toHaveLength(1)
    expect(String(fresh[0]?.params.text)).toContain(t('en', 'progress.working'))
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(5)
    // The new message is the one stored now, for the next turn's prompt.
    expect(s.world.topics.get(s.a.id)?.statusMessageId).toBe(1002)
    expect(s.world.topics.get(s.a.id)?.statusPromptSeq).toBe(6)
  })

  test('drained arriving after the next turn already said running: still one fresh status', async () => {
    const s = setup()
    s.world.turns.set(SESSION_ID, [ended(5, { outcome: 'drained', finalText: 'first answer' })])
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(turnEvent(SESSION_ID, 5, 'drained'))
    const answerAt = s.tg.calls.findIndex(
      (c) => c.method === 'sendMessage' && c.params.disable_notification !== true,
    )
    expect(answerAt).toBeGreaterThan(0)
    expect(statusSends(s.tg.calls.slice(answerAt))).toHaveLength(1)
    expect(statusSends(s.tg.calls)).toHaveLength(2)
  })

  test('non-completed outcomes lead with a localized outcome line', async () => {
    const s = setup({ twoChats: true })
    s.world.turns.set(SESSION_ID, [
      ended(5, { outcome: 'failed', detail: 'API said no', finalText: 'partial work' }),
    ])
    await s.event(turnEvent(SESSION_ID, 5, 'failed'))
    const toAlice = inThread(s.tg.of('sendMessage'), A_THREAD)
    const toBoris = inThread(s.tg.of('sendMessage'), B_THREAD)
    expect(toAlice.map((c) => c.params.text)).toEqual([
      `${t('en', 'outcome.failed')}: API said no\n\npartial work`,
    ])
    expect(toBoris.map((c) => c.params.text)).toEqual([
      `${t('ru', 'outcome.failed')}: API said no\n\npartial work`,
    ])
  })

  test('outcomes with no text: the outcome line alone; a completed turn with no text says "done, no text"', async () => {
    const s = setup()
    s.world.turns.set(SESSION_ID, [
      ended(5, { outcome: 'stopped_turn_limit', finalText: null }),
      ended(6, { outcome: 'interrupted', finalText: null }),
      ended(7, { outcome: 'completed', finalText: '   ' }),
    ])
    await s.event(turnEvent(SESSION_ID, 7, 'completed'))
    expect(s.tg.of('sendMessage').map((c) => c.params.text)).toEqual([
      t('en', 'outcome.limit'),
      t('en', 'outcome.interrupted'),
      t('en', 'final.noText'),
    ])
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(7)
  })
})

// --- renames ---------------------------------------------------------------------------------

describe('session renamed', () => {
  test('editForumTopic with "<project> · <title>" in every chat', async () => {
    const s = setup({ twoChats: true })
    await s.event({ kind: 'session', sessionId: SESSION_ID, title: 'Speed up login' })
    expect(s.tg.of('editForumTopic').map((c) => c.params)).toEqual([
      { chat_id: ALICE.id, message_thread_id: A_THREAD, name: 'Web · Speed up login' },
      { chat_id: BORIS.id, message_thread_id: B_THREAD, name: 'Web · Speed up login' },
    ])
  })

  test('"message is not modified" is ignored: no binding change, no warning', async () => {
    const s = setup()
    s.tg.fail('editForumTopic', { code: 400, description: 'Bad Request: message is not modified' })
    await s.event({ kind: 'session', sessionId: SESSION_ID, title: 'Fix login' })
    expect(s.world.callsOf('bindings.dropBinding')).toEqual([])
    expect(s.world.callsOf('bindings.markUnreachable')).toEqual([])
    expect(s.ctx.log.lines.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([])
  })
})

// --- send errors -----------------------------------------------------------------------------

describe('send errors', () => {
  test('thread not found: dropBinding only; the session is left alone; other chats still get it', async () => {
    const s = setup({ twoChats: true })
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'answer' })])
    s.tg.fail(
      'sendMessage',
      { code: 400, description: 'Bad Request: message thread not found' },
      1,
      (p) => p.chat_id === ALICE.id,
    )
    await s.event(turnEvent(SESSION_ID, 5, 'completed'))
    expect(s.world.callsOf('bindings.dropBinding').map((c) => c.args)).toEqual([[s.a.id]])
    for (const fn of [
      'sessions.interruptSession',
      'sessions.updateSession',
      'sessions.sendMessage',
      'sessions.createSession',
    ]) {
      expect(s.world.callsOf(fn)).toEqual([])
    }
    expect(s.world.callsOf('bindings.markUnreachable')).toEqual([])
    expect(s.tg.of('deleteForumTopic')).toEqual([])
    expect(inThread(s.tg.of('sendMessage'), B_THREAD)).toHaveLength(1)
    expect(s.world.topics.get(s.b.id)?.lastRelayedSeq).toBe(5)
  })

  test('403 (blocked): markUnreachable, binding kept, cursor kept for later', async () => {
    const s = setup()
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'answer' })])
    s.tg.fail('sendMessage', { code: 403, description: 'Forbidden: bot was blocked by the user' })
    await s.event(turnEvent(SESSION_ID, 5, 'completed'))
    expect(s.world.callsOf('bindings.markUnreachable').map((c) => c.args)).toEqual([[ALICE.id]])
    expect(s.world.callsOf('bindings.dropBinding')).toEqual([])
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(4)
  })

  test('429 retry_after: waits (virtual clock), then succeeds, keeping per-chat order', async () => {
    const s = setup()
    s.world.sessions.set(SESSION2_ID, sessionDto({ id: SESSION2_ID, projectId: PROJECT_ID }))
    const other = topicRow({
      chatId: ALICE.id,
      messageThreadId: 43,
      sessionId: SESSION2_ID,
      lastRelayedSeq: 0,
    })
    s.world.topics.set(other.id, other)
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'one' }), ended(6, { finalText: 'two' })])
    s.world.turns.set(SESSION2_ID, [ended(1, { finalText: 'three' })])
    s.tg.fail('sendMessage', {
      code: 429,
      description: 'Too Many Requests: retry after 3',
      parameters: { retry_after: 3 },
    })
    const first = s.outbound.handleEvent(SESSION_ID, turnEvent(SESSION_ID, 6, 'completed'))
    await s.clock.advance(100)
    const second = s.outbound.handleEvent(SESSION2_ID, turnEvent(SESSION2_ID, 1, 'completed'))
    await s.clock.advance(100)
    // Still waiting out the 3 s: only the rejected attempt went out.
    expect(s.tg.of('sendMessage')).toHaveLength(1)
    await s.clock.advance(3_000)
    await Promise.all([first, second])
    await s.settle()
    const sent = s.tg.of('sendMessage')
    const texts = sent.map((c) => c.params.text)
    // Per chat, FIFO by the time a send was queued: "three" was queued while
    // "one" waited out the 429, so it goes after "one" and not before it.
    // "two" is only queued once "one" is through (a topic's turns go one at a
    // time), so it may follow "three"; within topic 42, "one" precedes "two".
    expect(texts).toHaveLength(4)
    expect(texts.slice(0, 2)).toEqual(['one', 'one'])
    expect(texts.indexOf('two')).toBeGreaterThan(1)
    expect(texts.indexOf('three')).toBeGreaterThan(1)
    expect((sent[1] as TgCall).at - (sent[0] as TgCall).at).toBeGreaterThanOrEqual(3_000)
    for (const call of sent.slice(1)) expect(call.at).toBeGreaterThanOrEqual(T0 + 3_000)
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(6)
    expect(s.world.topics.get(other.id)?.lastRelayedSeq).toBe(1)
  })

  test('a 400 "can\'t parse entities" chunk is re-sent as plain text', async () => {
    const s = setup()
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: '**bold** & <stuff>' })])
    s.tg.fail('sendMessage', {
      code: 400,
      description: "Bad Request: can't parse entities: unsupported start tag",
    })
    await s.event(turnEvent(SESSION_ID, 5, 'completed'))
    const sent = s.tg.of('sendMessage')
    expect(sent).toHaveLength(2)
    expect(sent[1]?.params.parse_mode).toBeUndefined()
    expect(sent[1]?.params.text).toBe('bold & <stuff>')
    expect(sent[1]?.params.reply_markup).toEqual(sent[0]?.params.reply_markup)
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(5)
  })

  test('a reply of more than 8 chunks goes as a .md document plus a short preview', async () => {
    const s = setup()
    const markdown = Array.from(
      { length: 2_500 },
      (_, i) => `Line ${i}: some **words** & more`,
    ).join('\n')
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: markdown })])
    await s.event(turnEvent(SESSION_ID, 5, 'completed'))
    const sent = s.tg.of('sendMessage')
    expect(sent).toHaveLength(1)
    expect(String(sent[0]?.params.text).length).toBeLessThanOrEqual(4096)
    expect(String(sent[0]?.params.text)).toContain(t('en', 'final.attached'))
    expect(sent[0]?.params.message_thread_id).toBe(A_THREAD)
    const docs = s.tg.of('sendDocument')
    expect(docs).toHaveLength(1)
    expect(docs[0]?.params.message_thread_id).toBe(String(A_THREAD))
    expect(docs[0]?.params.document).toEqual({ filename: 'reply.md', text: markdown })
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(5)
  })
})

// --- tombstones and catch-up -------------------------------------------------------------------

describe('tombstones and catch-up', () => {
  test('a tombstone: notice in that topic, then dropBinding, never deleteForumTopic', async () => {
    const s = setup()
    const tomb = topicRow({ chatId: BORIS.id, messageThreadId: 99, sessionId: null })
    s.world.topics.set(tomb.id, tomb)
    await s.outbound.sweepTombstones()
    await s.settle()
    const sent = s.tg.of('sendMessage')
    expect(sent.map((c) => [c.params.chat_id, c.params.message_thread_id, c.params.text])).toEqual([
      [BORIS.id, 99, t('ru', 'tombstone.notice')],
    ])
    expect(s.world.callsOf('bindings.dropBinding').map((c) => c.args)).toEqual([[tomb.id]])
    expect(s.tg.of('deleteForumTopic')).toEqual([])
    expect(s.tg.of('editForumTopic')).toEqual([])
  })

  test('catch-up: at most the last 3 ended turns, marked offline, cursor past all of them', async () => {
    const s = setup()
    s.world.topics.set(s.a.id, { ...s.a, lastRelayedSeq: -1 })
    s.world.turns.set(
      SESSION_ID,
      [1, 2, 3, 4, 5].map((seq) => ended(seq)),
    )
    await s.outbound.catchUp()
    await s.settle()
    expect(s.tg.of('sendMessage').map((c) => c.params.text)).toEqual(
      [3, 4, 5].map((n) => `${t('en', 'final.offline')}\n\nAnswer ${n}`),
    )
    expect(s.world.topics.get(s.a.id)?.lastRelayedSeq).toBe(5)
  })

  test('catch-up runs when the bot (re)configures', async () => {
    const clock = createFakeClock()
    const tg = createFakeTelegram(clock)
    const world = createWorld()
    world.users.set(ALICE.id, userRow(ALICE.id))
    world.projects.push(projectDto({ id: PROJECT_ID, name: 'Web' }))
    world.sessions.set(SESSION_ID, sessionDto({ id: SESSION_ID, projectId: PROJECT_ID }))
    const topic = topicRow({ chatId: ALICE.id, messageThreadId: 42, lastRelayedSeq: 0 })
    world.topics.set(topic.id, topic)
    world.turns.set(
      SESSION_ID,
      [1, 2, 3, 4, 5, 6].map((seq) => ended(seq)),
    )
    const bot = createBot({
      services: world.services,
      createClient: (token) => tg.client(token),
      clock,
      log: recordingLog(),
      random: seededRandom(),
    })
    await bot.tick()
    await bot.idle()
    expect(tg.of('sendMessage').map((c) => c.params.text)).toEqual(
      [4, 5, 6].map((n) => `${t('en', 'final.offline')}\n\nAnswer ${n}`),
    )
    expect(world.topics.get(topic.id)?.lastRelayedSeq).toBe(6)
    // A reconfigure finds nothing new to send.
    world.patchSettings({ updatedAt: new Date(T0 + 1).toISOString() })
    await bot.tick()
    await bot.idle()
    expect(tg.of('sendMessage')).toHaveLength(3)
  })
})

// --- allowlist watcher ---------------------------------------------------------------------------

describe('allowlist watcher', () => {
  const CAROL = 7003

  function watcherSetup(snapshot: number[] | null, ids: number[]) {
    const clock = createFakeClock()
    const tg = createFakeTelegram(clock)
    const world = createWorld()
    for (const id of ids)
      world.users.set(id, userRow(id, { languageCode: id === BORIS.id ? 'ru' : 'en' }))
    if (snapshot) {
      world.poller = {
        botId: null,
        lastUpdateId: null,
        state: 'running',
        detail: null,
        heartbeatAt: null,
        allowlistSnapshot: snapshot,
      }
    }
    const ctx = createContext(world, tg, clock)
    return { tg, world, ctx, watcher: createAllowlistWatcher(ctx) }
  }

  test('the first run stores the snapshot and says nothing', async () => {
    const s = watcherSetup(null, [ALICE.id, BORIS.id])
    await s.watcher.check()
    expect(s.tg.sends()).toEqual([])
    expect(s.world.poller?.allowlistSnapshot).toEqual([ALICE.id, BORIS.id])
    await s.watcher.check()
    expect(s.tg.sends()).toEqual([])
  })

  test('an addition is told to those on both lists, not to the newcomer', async () => {
    const s = watcherSetup([ALICE.id, BORIS.id], [ALICE.id, BORIS.id, CAROL])
    s.world.users.set(CAROL, userRow(CAROL, { label: 'laptop' }))
    await s.watcher.check()
    const sent = s.tg.of('sendMessage')
    expect(sent.map((c) => c.params.chat_id).sort()).toEqual([ALICE.id, BORIS.id].sort())
    for (const call of sent) expect(String(call.params.text)).toContain(`${CAROL} (laptop)`)
    expect(String(sent.find((c) => c.params.chat_id === BORIS.id)?.params.text)).toContain(
      t('ru', 'allowlist.changed'),
    )
    expect(s.world.poller?.allowlistSnapshot).toEqual([ALICE.id, BORIS.id, CAROL])
    await s.watcher.check()
    expect(s.tg.of('sendMessage')).toHaveLength(2)
  })

  test('a removal is told to those still on the list, not to the removed user', async () => {
    const s = watcherSetup([ALICE.id, BORIS.id, CAROL], [ALICE.id, BORIS.id])
    await s.watcher.check()
    const sent = s.tg.of('sendMessage')
    expect(sent.map((c) => c.params.chat_id).sort()).toEqual([ALICE.id, BORIS.id].sort())
    for (const call of sent) expect(String(call.params.text)).toContain(String(CAROL))
  })

  test('a 403 on one notice marks that user unreachable and the others are still told', async () => {
    const s = watcherSetup([ALICE.id, BORIS.id], [ALICE.id, BORIS.id, CAROL])
    s.tg.fail(
      'sendMessage',
      { code: 403, description: 'Forbidden: bot was blocked by the user' },
      1,
      (p) => p.chat_id === ALICE.id,
    )
    await s.watcher.check()
    expect(s.world.callsOf('bindings.markUnreachable').map((c) => c.args)).toEqual([[ALICE.id]])
    const delivered = s.tg.of('sendMessage').filter((c) => c.params.chat_id === BORIS.id)
    expect(delivered).toHaveLength(1)
    expect(s.world.poller?.allowlistSnapshot).toEqual([ALICE.id, BORIS.id, CAROL])
  })
})
