// Jira tasks from Telegram: the confirmation the bot posts when the task picker
// has attached files (telegram_attached), its "Send now" button, the /task command
// that opens the picker, and the picker's button next to "Open in app".
// Driven through createOutbound.handleEvent and through createBot end to end,
// with a fake Bot API, in-memory services and a virtual clock.

import { describe, expect, test } from 'bun:test'
import './setup-env'
import { decodeCallback, encodeCallback, MAX_CALLBACK_BYTES } from '../src/features/telegram/callbacks'
import { t, tHtml } from '../src/features/telegram/i18n'
import { createOutbound } from '../src/features/telegram/outbound'
import { createBot } from '../src/features/telegram/poller'
import type { TelegramSettings } from '../src/features/telegram/settings'
import { MAX_WAITING_LINES } from '../src/features/telegram/waiting'
import { AppError } from '../src/lib/errors'
import type { SessionEvent } from '../src/lib/events'
import {
  ALICE,
  BASE_URL,
  BORIS,
  BOT_USERNAME,
  buttonsOf,
  callback,
  callbackDataOf,
  createContext,
  createFakeClock,
  createFakeTelegram,
  createWorld,
  ended,
  fileDto,
  htmlProblem,
  jiraFileDto,
  MALLORY,
  message,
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
  topicRow,
  turnEvent,
  update,
  userRow,
} from './telegram-bot-harness'

const A_THREAD = 42
const B_THREAD = 7
const TASK_URL = `${BASE_URL}/projects/${PROJECT_ID}/sessions/${SESSION_ID}/jira`
const APP_URL = `${BASE_URL}/projects/${PROJECT_ID}/sessions/${SESSION_ID}`

const attached = (ids: string[] = []): SessionEvent => ({
  kind: 'telegram_attached',
  sessionId: SESSION_ID,
  fileIds: ids,
})

/** A file created `minutes` after T0, so the order the bot lists them in is the one the test means. */
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString()

const last = (calls: TgCall[]): TgCall => {
  const call = calls[calls.length - 1]
  if (!call) throw new Error('no such call')
  return call
}

// --- the confirmation, straight through outbound -------------------------------------------

function outboundSetup(p: { twoChats?: boolean } = {}) {
  const clock = createFakeClock()
  const tg = createFakeTelegram(clock)
  const world = createWorld()
  world.users.set(ALICE.id, userRow(ALICE.id, { languageCode: 'en' }))
  world.users.set(BORIS.id, userRow(BORIS.id, { languageCode: 'ru' }))
  world.projects.push(projectDto({ id: PROJECT_ID, name: 'Web' }))
  world.sessions.set(
    SESSION_ID,
    sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, title: 'Fix login' }),
  )
  const a = topicRow({ chatId: ALICE.id, messageThreadId: A_THREAD })
  world.topics.set(a.id, a)
  const b = topicRow({ chatId: BORIS.id, messageThreadId: B_THREAD })
  if (p.twoChats) world.topics.set(b.id, b)
  const ctx = createContext(world, tg, clock)
  const outbound = createOutbound(ctx)
  const event = async (e: SessionEvent) => {
    await outbound.handleEvent(e.sessionId, e)
    await outbound.idle()
    await ctx.sender.idle()
  }
  return { clock, tg, world, ctx, outbound, a, b, event }
}

describe('telegram_attached', () => {
  test('one message per bound topic, in that chat’s language, listing what is waiting', async () => {
    const s = outboundSetup({ twoChats: true })
    s.world.files.set(SESSION_ID, [
      jiraFileDto({
        sessionId: SESSION_ID,
        key: 'AB-1234',
        summary: 'Login fails with a plus sign',
        status: 'In Progress',
        createdAt: at(1),
      }),
      fileDto({ sessionId: SESSION_ID, originalFilename: 'error.log', createdAt: at(2) }),
    ])

    await s.event(attached())

    const sent = s.tg.of('sendMessage')
    expect(sent).toHaveLength(2)
    const alice = sent.find((c) => c.params.chat_id === ALICE.id) as TgCall
    const boris = sent.find((c) => c.params.chat_id === BORIS.id) as TgCall
    expect(alice.params.message_thread_id).toBe(A_THREAD)
    expect(boris.params.message_thread_id).toBe(B_THREAD)
    expect(alice.params.parse_mode).toBe('HTML')
    expect(alice.params.text).toBe(
      '📎 Waiting to go with your next message:\n' +
        '<b>AB-1234</b> · Login fails with a plus sign (In Progress)\n' +
        'error.log',
    )
    expect(boris.params.text).toBe(
      '📎 Ждёт отправки вместе со следующим сообщением:\n' +
        '<b>AB-1234</b> · Login fails with a plus sign (In Progress)\n' +
        'error.log',
    )
    expect(htmlProblem(String(alice.params.text))).toBeNull()
    // Each message carries its own topic's button.
    expect(buttonsOf(alice.params)).toEqual([
      { text: '▶ Send now', callback_data: `sn:${s.a.id}` },
    ])
    expect(buttonsOf(boris.params)).toEqual([
      { text: '▶ Отправить сейчас', callback_data: `sn:${s.b.id}` },
    ])
  })

  test('what is listed is read fresh: the files waiting now, not the ids in the event', async () => {
    const s = outboundSetup()
    const first = jiraFileDto({ sessionId: SESSION_ID, key: 'AB-1', summary: 'First', createdAt: at(1) })
    const second = jiraFileDto({ sessionId: SESSION_ID, key: 'AB-2', summary: 'Second', createdAt: at(2) })
    const sentAlready = jiraFileDto({
      sessionId: SESSION_ID,
      key: 'AB-3',
      summary: 'Third',
      createdAt: at(3),
      waiting: false,
    })
    s.world.files.set(SESSION_ID, [sentAlready, second, first])

    // The page only named the newest; the next message will carry both waiting ones.
    await s.event(attached([second.id, sentAlready.id]))

    const text = String(last(s.tg.of('sendMessage')).params.text)
    expect(text).toContain('<b>AB-1</b> · First (In Progress)')
    expect(text).toContain('<b>AB-2</b> · Second (In Progress)')
    expect(text).not.toContain('AB-3')
    // Oldest first: the order the agent is told about them in.
    expect(text.indexOf('AB-1')).toBeLessThan(text.indexOf('AB-2'))
    expect(s.world.callsOf('attachments.listFiles').map((c) => c.args)).toEqual([[SESSION_ID]])
  })

  test('nothing waiting any more (the user already sent): nothing is posted', async () => {
    const s = outboundSetup({ twoChats: true })
    s.world.files.set(SESSION_ID, [
      jiraFileDto({ sessionId: SESSION_ID, key: 'AB-1', summary: 'Sent', waiting: false }),
    ])

    await s.event(attached())

    expect(s.tg.sends()).toEqual([])
  })

  test('a session with no topic is not posted to', async () => {
    const s = outboundSetup()
    s.world.topics.clear()
    s.world.files.set(SESSION_ID, [jiraFileDto({ sessionId: SESSION_ID, key: 'AB-1', summary: 'X' })])

    await s.event(attached())

    expect(s.tg.sends()).toEqual([])
  })

  test('text is escaped, one line per file, and a task without a status has no parentheses', async () => {
    const s = outboundSetup()
    s.world.files.set(SESSION_ID, [
      jiraFileDto({
        sessionId: SESSION_ID,
        key: 'AB-7',
        summary: 'Fix <b>bold</b> & "quotes"\nsecond line',
        status: null,
        createdAt: at(1),
      }),
      fileDto({ sessionId: SESSION_ID, originalFilename: 'a<b>&c.txt', createdAt: at(2) }),
    ])

    await s.event(attached())

    const text = String(last(s.tg.of('sendMessage')).params.text)
    expect(text.split('\n')).toEqual([
      '📎 Waiting to go with your next message:',
      '<b>AB-7</b> · Fix &lt;b&gt;bold&lt;/b&gt; &amp; "quotes" second line',
      'a&lt;b&gt;&amp;c.txt',
    ])
    expect(htmlProblem(text)).toBeNull()
  })

  test('a long list is capped, with how many more', async () => {
    const s = outboundSetup()
    const total = MAX_WAITING_LINES + 3
    s.world.files.set(
      SESSION_ID,
      Array.from({ length: total }, (_, i) =>
        jiraFileDto({
          sessionId: SESSION_ID,
          key: `AB-${i + 1}`,
          summary: 'x'.repeat(500),
          createdAt: at(i),
        }),
      ),
    )

    await s.event(attached())

    const text = String(last(s.tg.of('sendMessage')).params.text)
    const lines = text.split('\n')
    // The header, the capped lines, and the count of the rest.
    expect(lines).toHaveLength(1 + MAX_WAITING_LINES + 1)
    expect(lines.at(-1)).toBe('+3 more')
    expect(lines[1]).toContain('<b>AB-1</b>')
    expect(text).not.toContain(`AB-${MAX_WAITING_LINES + 1}<`)
    // Summaries are cut, so the message is far from Telegram's cap.
    expect(text.length).toBeLessThan(3000)
    expect(lines[1]?.length).toBeLessThan(200)
  })

  test('the Send now button fits in callback_data', async () => {
    const s = outboundSetup()
    s.world.files.set(SESSION_ID, [jiraFileDto({ sessionId: SESSION_ID, key: 'AB-1', summary: 'X' })])

    await s.event(attached())

    const data = buttonsOf(last(s.tg.of('sendMessage')).params)[0]?.callback_data as string
    expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(MAX_CALLBACK_BYTES)
    expect(decodeCallback(data)).toEqual({ kind: 'sendNow', topicId: s.a.id })
  })

  test('one topic that cannot be written to does not cost the others their message', async () => {
    const s = outboundSetup({ twoChats: true })
    s.world.files.set(SESSION_ID, [jiraFileDto({ sessionId: SESSION_ID, key: 'AB-1', summary: 'X' })])
    // Alice deleted her topic in Telegram.
    s.tg.fail(
      'sendMessage',
      { code: 400, description: 'Bad Request: message thread not found' },
      1,
      (params) => params.chat_id === ALICE.id,
    )

    await s.event(attached())

    expect(s.world.callsOf('bindings.dropBinding').map((c) => c.args)).toEqual([[s.a.id]])
    const delivered = s.tg.of('sendMessage').filter((c) => c.params.chat_id === BORIS.id)
    expect(delivered).toHaveLength(1)
  })

  test('a failed read of the files is logged and not thrown', async () => {
    const s = outboundSetup()
    s.world.failNext('attachments.listFiles', new Error('database is down'))

    await s.event(attached())

    expect(s.tg.sends()).toEqual([])
    expect(
      s.ctx.log.lines.some((l) => l.level === 'warn' && l.message.includes('database is down')),
    ).toBe(true)
  })

  test('a failed send is logged and not thrown', async () => {
    const s = outboundSetup()
    s.world.files.set(SESSION_ID, [jiraFileDto({ sessionId: SESSION_ID, key: 'AB-1', summary: 'X' })])
    s.tg.fail('sendMessage', { code: 500, description: 'Internal Server Error' })

    await s.event(attached())

    expect(
      s.ctx.log.lines.some((l) => l.level === 'warn' && l.message.includes('Could not confirm')),
    ).toBe(true)
  })

  test('a files event is ignored: the bot has no list of its own to refresh', async () => {
    const s = outboundSetup()
    s.world.files.set(SESSION_ID, [jiraFileDto({ sessionId: SESSION_ID, key: 'AB-1', summary: 'X' })])

    await s.event({ kind: 'files', sessionId: SESSION_ID })

    expect(s.tg.calls).toEqual([])
    expect(s.world.calls).toEqual([])
  })
})

// --- end to end ------------------------------------------------------------------------------------

const THREAD = 42
const boundTopic = (p: Partial<Parameters<typeof topicRow>[0]> = {}) =>
  topicRow({ chatId: ALICE.id, messageThreadId: THREAD, sessionId: SESSION_ID, ...p })

async function running(
  opts: {
    topics?: ReturnType<typeof topicRow>[]
    settings?: Partial<TelegramSettings>
    jira?: boolean
  } = {},
) {
  const clock = createFakeClock()
  const tg = createFakeTelegram(clock)
  const world = createWorld({ settings: opts.settings })
  world.users.set(ALICE.id, userRow(ALICE.id, { languageCode: 'en' }))
  world.users.set(BORIS.id, userRow(BORIS.id, { languageCode: 'ru' }))
  world.projects.push(projectDto({ id: PROJECT_ID, name: 'Web' }))
  if (opts.jira) world.jiraProjects.add(PROJECT_ID)
  world.sessions.set(
    SESSION_ID,
    sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, title: 'Fix login' }),
  )
  for (const topic of opts.topics ?? []) world.topics.set(topic.id, topic)
  const log = recordingLog()
  const bot = createBot({
    services: world.services,
    createClient: (token) => tg.client(token),
    clock,
    log,
    random: seededRandom(),
  })
  await bot.tick()
  expect(world.poller?.state).toBe('running')
  tg.clear()
  world.calls.length = 0
  let nextId = 1
  const deliver = async (...bodies: Record<string, unknown>[]) => {
    tg.queueUpdates(...bodies.map((body) => update(nextId++, body)))
    await bot.pollOnce()
    await bot.idle()
  }
  return { clock, tg, world, log, bot, deliver }
}

describe('Send now', () => {
  /** The picker attached AB-1234; returns the confirmation the bot posted. */
  async function confirmed(s: Awaited<ReturnType<typeof running>>) {
    s.world.files.set(SESSION_ID, [
      jiraFileDto({ sessionId: SESSION_ID, key: 'AB-1234', summary: 'Login fails' }),
    ])
    expect(s.world.emit(SESSION_ID, attached())).toBe(true)
    await s.bot.idle()
    const post = last(s.tg.of('sendMessage'))
    const data = buttonsOf(post.params)[0]?.callback_data as string
    s.tg.clear()
    s.world.calls.length = 0
    return { data, messageId: 1000 }
  }

  test('through the running bot, an attach is confirmed in the topic', async () => {
    const topic = boundTopic()
    const s = await running({ topics: [topic] })
    s.world.files.set(SESSION_ID, [
      jiraFileDto({ sessionId: SESSION_ID, key: 'AB-1234', summary: 'Login fails' }),
    ])

    expect(s.world.emit(SESSION_ID, attached())).toBe(true)
    await s.bot.idle()

    const post = last(s.tg.of('sendMessage'))
    expect(post.params.chat_id).toBe(ALICE.id)
    expect(post.params.message_thread_id).toBe(THREAD)
    expect(String(post.params.text)).toContain('<b>AB-1234</b> · Login fails (In Progress)')
  })

  test('sends an empty message in the topic’s mode, answers with a toast, removes the button', async () => {
    const topic = boundTopic({ mode: 'qa' })
    const s = await running({ topics: [topic] })
    const { data, messageId } = await confirmed(s)

    await s.deliver(callback(ALICE, data, { messageId, thread: THREAD }))

    expect(s.world.callsOf('sessions.sendMessage').map((c) => c.args)).toEqual([
      [SESSION_ID, '', 'qa'],
    ])
    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual(['Sent'])
    const edits = s.tg.of('editMessageReplyMarkup')
    expect(edits).toHaveLength(1)
    expect(edits[0]?.params).toEqual({
      chat_id: ALICE.id,
      message_id: messageId,
      reply_markup: { inline_keyboard: [] },
    })
    // The toast comes first: the edit can wait on the chat's rate limit.
    const order = s.tg.calls.map((c) => c.method)
    expect(order.indexOf('answerCallbackQuery')).toBeLessThan(order.indexOf('editMessageReplyMarkup'))
    // Nothing is said in the topic: the status message of the turn is the answer.
    expect(s.tg.of('sendMessage')).toEqual([])
    // And what was waiting went with it.
    expect(s.world.files.get(SESSION_ID)?.every((f) => !f.waiting)).toBe(true)
  })

  test('the toast is in the presser’s language', async () => {
    const topic = boundTopic({ chatId: BORIS.id })
    const s = await running({ topics: [topic] })
    const { data } = await confirmed(s)

    await s.deliver(callback(BORIS, data, { thread: THREAD }))

    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual(['Отправлено'])
  })

  test('pressed again, or after the user sent from the app: "Nothing is waiting", button removed', async () => {
    const topic = boundTopic()
    const s = await running({ topics: [topic] })
    const { data, messageId } = await confirmed(s)

    await s.deliver(callback(ALICE, data, { messageId, thread: THREAD }))
    await s.deliver(callback(ALICE, data, { messageId, thread: THREAD }))

    expect(s.world.callsOf('sessions.sendMessage')).toHaveLength(2)
    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual([
      'Sent',
      'Nothing is waiting to be sent',
    ])
    // Removed both times: a stale button has nothing left to offer.
    expect(s.tg.of('editMessageReplyMarkup')).toHaveLength(2)
  })

  test('nothing waiting, in Russian', async () => {
    const topic = boundTopic({ chatId: BORIS.id })
    const s = await running({ topics: [topic] })
    const { data } = await confirmed(s)
    s.world.files.set(SESSION_ID, [])

    await s.deliver(callback(BORIS, data, { thread: THREAD }))

    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual(['Нечего отправлять'])
  })

  test('any other failure is the generic toast, and the button stays', async () => {
    const topic = boundTopic()
    const s = await running({ topics: [topic] })
    const { data, messageId } = await confirmed(s)
    s.world.failNext('sessions.sendMessage', new Error('database is down'))

    await s.deliver(callback(ALICE, data, { messageId, thread: THREAD }))

    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual([t('en', 'toast.failed')])
    expect(s.tg.of('editMessageReplyMarkup')).toEqual([])
  })

  test('a conflict (409, the project is not ready) is a failure too, not "nothing is waiting"', async () => {
    const topic = boundTopic()
    const s = await running({ topics: [topic] })
    const { data } = await confirmed(s)
    s.world.failNext('sessions.sendMessage', new AppError('Project is "cloning"', 409))

    await s.deliver(callback(ALICE, data, { thread: THREAD }))

    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual([t('en', 'toast.failed')])
  })

  test('a button whose message cannot be edited still counts as sent', async () => {
    const topic = boundTopic()
    const s = await running({ topics: [topic] })
    const { data } = await confirmed(s)
    s.tg.fail('editMessageReplyMarkup', {
      code: 400,
      description: "Bad Request: message can't be edited",
    })

    await s.deliver(callback(ALICE, data, { thread: THREAD }))

    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual(['Sent'])
    expect(s.world.callsOf('sessions.sendMessage')).toHaveLength(1)
  })

  test("another chat's topic, an unknown topic and a deleted session send nothing", async () => {
    const theirs = topicRow({ chatId: BORIS.id, messageThreadId: 8, sessionId: SESSION_ID })
    const tomb = topicRow({ chatId: ALICE.id, messageThreadId: 9, sessionId: null })
    const s = await running({ topics: [theirs, tomb] })

    // Alice presses (or forges) a button that names Boris's topic, a tombstone, and a topic that is not there.
    await s.deliver(callback(ALICE, `sn:${theirs.id}`))
    await s.deliver(callback(ALICE, `sn:${tomb.id}`))
    await s.deliver(callback(ALICE, 'sn:11111111-2222-4333-8444-555555555555'))

    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual([
      t('en', 'toast.failed'),
      t('en', 'toast.failed'),
      t('en', 'toast.failed'),
    ])
    expect(s.tg.of('editMessageReplyMarkup')).toEqual([])
  })

  test('a stranger gets no answer and sends nothing', async () => {
    const topic = boundTopic()
    const s = await running({ topics: [topic] })

    await s.deliver(callback(MALLORY, `sn:${topic.id}`))

    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
    expect(s.tg.sends()).toEqual([])
  })

  test('data that is not a topic id is not ours: answered without text, nothing sent', async () => {
    const topic = boundTopic()
    const s = await running({ topics: [topic] })

    for (const data of ['sn:', 'sn:nope', `sn:${topic.id}:x`, `sn:${topic.id.slice(1)}`]) {
      await s.deliver(callback(ALICE, data, { thread: THREAD }))
    }

    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ])
  })
})

describe('callback data', () => {
  const ID = '0b6f4d5e-1c2a-4f3b-8d9e-aabbccddeeff'

  test('round-trips, and stays well inside the 64 bytes', () => {
    const data = encodeCallback({ kind: 'sendNow', topicId: ID })
    expect(data).toBe(`sn:${ID}`)
    expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(MAX_CALLBACK_BYTES)
    expect(decodeCallback(data)).toEqual({ kind: 'sendNow', topicId: ID })
  })

  test('the id is lowercased, like the other topic buttons', () => {
    expect(decodeCallback(`sn:${ID.toUpperCase()}`)).toEqual({ kind: 'sendNow', topicId: ID })
  })

  test('anything but exactly sn:<uuid> is not a callback of ours', () => {
    for (const data of [`sn:${ID}:x`, 'sn:', 'sn', 'sn:nope', `sn:${ID}0`, `sn: ${ID}`]) {
      expect(decodeCallback(data)).toBeNull()
    }
  })
})

describe('/task', () => {
  /** Alice writing in her topic, or in the main chat when `thread` is null. */
  const fromAlice = (text: string, thread: number | null = THREAD) =>
    ({ message: message(ALICE, { text, thread: thread ?? undefined }) }) as Record<string, unknown>

  test('Jira set up and the address known: one web_app button to the session’s picker', async () => {
    const s = await running({ topics: [boundTopic()], jira: true })

    await s.deliver(fromAlice('/task'))

    const replies = s.tg.of('sendMessage')
    expect(replies).toHaveLength(1)
    const reply = replies[0] as TgCall
    expect(reply.params.chat_id).toBe(ALICE.id)
    expect(reply.params.message_thread_id).toBe(THREAD)
    expect(reply.params.text).toBe('Pick Jira tasks to attach to your next message.')
    expect(buttonsOf(reply.params)).toEqual([
      { text: '📎 Choose Jira tasks', web_app: { url: TASK_URL } },
    ])
    // A command, not a prompt: nothing reaches the agent.
    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
    expect(s.world.callsOf('jira.getProjectJira').map((c) => c.args)).toEqual([[PROJECT_ID]])
  })

  test('with the @bot suffix a command menu adds, and in Russian', async () => {
    const topic = boundTopic({ chatId: BORIS.id })
    const s = await running({ topics: [topic], jira: true })

    await s.deliver({ message: message(BORIS, { text: `/task@${BOT_USERNAME}`, thread: THREAD }) })

    const reply = last(s.tg.of('sendMessage'))
    expect(reply.params.text).toBe(tHtml('ru', 'task.pick'))
    expect(buttonsOf(reply.params)).toEqual([
      { text: '📎 Выбрать задачи Jira', web_app: { url: TASK_URL } },
    ])
  })

  test('files already waiting are listed under it, the way the confirmation lists them', async () => {
    const s = await running({ topics: [boundTopic()], jira: true })
    s.world.files.set(SESSION_ID, [
      jiraFileDto({ sessionId: SESSION_ID, key: 'AB-1', summary: 'First', createdAt: at(1) }),
      jiraFileDto({
        sessionId: SESSION_ID,
        key: 'AB-2',
        summary: 'Already sent',
        createdAt: at(2),
        waiting: false,
      }),
      fileDto({ sessionId: SESSION_ID, originalFilename: 'notes.md', createdAt: at(3) }),
    ])

    await s.deliver(fromAlice('/task'))

    const reply = last(s.tg.of('sendMessage'))
    expect(reply.params.text).toBe(
      'Pick Jira tasks to attach to your next message.\n\n' +
        '📎 Waiting to go with your next message:\n' +
        '<b>AB-1</b> · First (In Progress)\n' +
        'notes.md',
    )
    expect(htmlProblem(String(reply.params.text))).toBeNull()
    expect(buttonsOf(reply.params)).toHaveLength(1)
  })

  test('a failed read of the waiting files costs only the list', async () => {
    const s = await running({ topics: [boundTopic()], jira: true })
    s.world.failNext('attachments.listFiles', new Error('database is down'))

    await s.deliver(fromAlice('/task'))

    const reply = last(s.tg.of('sendMessage'))
    expect(reply.params.text).toBe('Pick Jira tasks to attach to your next message.')
    expect(buttonsOf(reply.params)).toHaveLength(1)
  })

  test('a project with no Jira: how to set it up, and the open-app button', async () => {
    const s = await running({ topics: [boundTopic()], jira: false })

    await s.deliver(fromAlice('/task'))

    const reply = last(s.tg.of('sendMessage'))
    expect(reply.params.text).toBe(
      'This project has no Jira connection. Set it up in agentoo: project Settings → Jira.',
    )
    expect(buttonsOf(reply.params)).toEqual([{ text: 'Open in app', web_app: { url: APP_URL } }])
  })

  test('a project with no Jira, in Russian, and no address: the explanation alone', async () => {
    const topic = boundTopic({ chatId: BORIS.id })
    const s = await running({ topics: [topic], settings: { publicBaseUrl: null } })

    await s.deliver({ message: message(BORIS, { text: '/task', thread: THREAD }) })

    const reply = last(s.tg.of('sendMessage'))
    expect(reply.params.text).toBe(tHtml('ru', 'task.noJira'))
    expect(reply.params.reply_markup).toBeUndefined()
  })

  test('Jira set up but no public address: says where to set it, no button', async () => {
    const s = await running({
      topics: [boundTopic()],
      jira: true,
      settings: { publicBaseUrl: null },
    })

    await s.deliver(fromAlice('/task'))

    const reply = last(s.tg.of('sendMessage'))
    expect(reply.params.text).toBe(tHtml('en', 'task.noLink'))
    expect(String(reply.params.text)).toContain('System → Telegram')
    expect(reply.params.reply_markup).toBeUndefined()
  })

  test('in the lobby: told it works in a topic, like the other topic-only commands', async () => {
    const s = await running({ topics: [boundTopic()], jira: true })

    await s.deliver(fromAlice('/task', null))

    const reply = last(s.tg.of('sendMessage'))
    expect(reply.params.message_thread_id).toBeUndefined()
    expect(reply.params.text).toBe(tHtml('en', 'lobby.topicOnly', { command: '/task' }))
    expect(reply.params.reply_markup).toBeUndefined()
    expect(s.world.callsOf('jira.getProjectJira')).toEqual([])
    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
  })

  test('in an unbound topic, and for a session that is gone: the usual replies', async () => {
    const gone = '44444444-4444-4444-8444-444444444444'
    const s = await running({
      topics: [boundTopic({ messageThreadId: 43, sessionId: gone })],
      jira: true,
    })

    await s.deliver(fromAlice('/task', 999))
    await s.deliver(fromAlice('/task', 43))

    expect(s.tg.of('sendMessage').map((c) => c.params.text)).toEqual([
      t('en', 'topic.unbound'),
      t('en', 'topic.deleted'),
    ])
    expect(s.world.callsOf('jira.getProjectJira')).toEqual([])
  })

  test('if the Jira setup cannot be read: it says so rather than guess', async () => {
    const s = await running({ topics: [boundTopic()], jira: true })
    s.world.failNext('jira.getProjectJira', new Error('database is down'))

    await s.deliver(fromAlice('/task'))

    const reply = last(s.tg.of('sendMessage'))
    expect(reply.params.text).toBe(tHtml('en', 'task.failed'))
    expect(reply.params.reply_markup).toBeUndefined()
  })

  test('/help says what it does, in both languages', async () => {
    const s = await running()

    await s.deliver({ message: message(ALICE, { text: '/help' }) })
    await s.deliver({ message: message(BORIS, { text: '/help' }) })
    const [en, ru] = s.tg.of('sendMessage')
    expect(String(en?.params.text)).toContain('/task')
    expect(String(ru?.params.text)).toContain('/task')
    expect(en?.params.text).toBe(tHtml('en', 'help.text'))
    expect(ru?.params.text).toBe(tHtml('ru', 'help.text'))
  })
})

describe('the command menu', () => {
  test('does not list /task: it only works in a topic, and the menu is the lobby’s', async () => {
    const clock = createFakeClock()
    const tg = createFakeTelegram(clock)
    const world = createWorld()
    const bot = createBot({
      services: world.services,
      createClient: (token) => tg.client(token),
      clock,
      log: recordingLog(),
      random: seededRandom(),
    })
    await bot.tick()

    const menus = tg.of('setMyCommands')
    expect(menus.length).toBeGreaterThanOrEqual(2)
    for (const menu of menus) {
      const commands = (menu.params.commands as { command: string }[]).map((c) => c.command)
      expect(commands).not.toContain('task')
    }
  })
})

describe('/app in a topic, with Jira', () => {
  test('a second button opens the same picker', async () => {
    const s = await running({ topics: [boundTopic()], jira: true })

    await s.deliver({ message: message(ALICE, { text: '/app', thread: THREAD }) })

    const reply = last(s.tg.of('sendMessage'))
    expect(reply.params.text).toBe(tHtml('en', 'app.session'))
    expect(buttonsOf(reply.params)).toEqual([
      { text: 'Open in app', web_app: { url: APP_URL } },
      { text: '📎 Jira tasks', web_app: { url: TASK_URL } },
    ])
  })

  test('in Russian', async () => {
    const topic = boundTopic({ chatId: BORIS.id })
    const s = await running({ topics: [topic], jira: true })

    await s.deliver({ message: message(BORIS, { text: '/app', thread: THREAD }) })

    expect(buttonsOf(last(s.tg.of('sendMessage')).params).map((b) => b.text)).toEqual([
      'Открыть в приложении',
      '📎 Задачи Jira',
    ])
  })

  test('without Jira: the one button it always had', async () => {
    const s = await running({ topics: [boundTopic()], jira: false })

    await s.deliver({ message: message(ALICE, { text: '/app', thread: THREAD }) })

    expect(buttonsOf(last(s.tg.of('sendMessage')).params)).toEqual([
      { text: 'Open in app', web_app: { url: APP_URL } },
    ])
  })

  test('if the Jira setup cannot be read, /app still opens the app', async () => {
    const s = await running({ topics: [boundTopic()], jira: true })
    s.world.failNext('jira.getProjectJira', new Error('database is down'))

    await s.deliver({ message: message(ALICE, { text: '/app', thread: THREAD }) })

    expect(buttonsOf(last(s.tg.of('sendMessage')).params)).toEqual([
      { text: 'Open in app', web_app: { url: APP_URL } },
    ])
  })

  test('in the lobby it is unchanged: the app’s front page, one button', async () => {
    const s = await running({ topics: [boundTopic()], jira: true })

    await s.deliver({ message: message(ALICE, { text: '/app' }) })

    expect(buttonsOf(last(s.tg.of('sendMessage')).params)).toEqual([
      { text: 'Open agentoo', web_app: { url: BASE_URL } },
    ])
    expect(s.world.callsOf('jira.getProjectJira')).toEqual([])
  })

  test('another session in the same chat: the picker names that session', async () => {
    const second = boundTopic({ messageThreadId: 43, sessionId: SESSION2_ID })
    const s = await running({ topics: [boundTopic(), second], jira: true })
    s.world.sessions.set(SESSION2_ID, sessionDto({ id: SESSION2_ID, projectId: PROJECT_ID }))

    await s.deliver({ message: message(ALICE, { text: '/app', thread: 43 }) })

    expect(buttonsOf(last(s.tg.of('sendMessage')).params)[1]?.web_app?.url).toBe(
      `${BASE_URL}/projects/${PROJECT_ID}/sessions/${SESSION2_ID}/jira`,
    )
  })
})

// The bot's own send path for a user who typed something is untouched by this feature.
describe('the picker beside "Open in app" under a topic’s messages', () => {
  const OPEN = { text: 'Open in app', web_app: { url: APP_URL } }
  const PICKER = { text: '📎 Jira tasks', web_app: { url: TASK_URL } }
  /** The keyboard's first row: where "Open in app" is. */
  const firstRow = (params: Record<string, unknown>) =>
    (params.reply_markup as { inline_keyboard: unknown[][] }).inline_keyboard[0]
  const answerOf = (calls: TgCall[]) =>
    last(calls.filter((c) => c.method === 'sendMessage' && c.params.disable_notification !== true))
  const statusOf = (calls: TgCall[]) =>
    last(calls.filter((c) => c.method === 'sendMessage' && c.params.disable_notification === true))

  test('an answer in a Jira project: the picker on the same row as Open in app, modes below', async () => {
    const s = outboundSetup()
    s.world.jiraProjects.add(PROJECT_ID)
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'done' })])

    await s.event(turnEvent(SESSION_ID, 5, 'completed'))

    const answer = answerOf(s.tg.calls).params
    expect(firstRow(answer)).toEqual([OPEN, PICKER])
    expect(callbackDataOf(answer)).toEqual([`m:${s.a.id}:a`, `m:${s.a.id}:c`, `m:${s.a.id}:q`])
  })

  test('an answer in a project without Jira: Open in app alone, as before', async () => {
    const s = outboundSetup()
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'done' })])

    await s.event(turnEvent(SESSION_ID, 5, 'completed'))

    expect(firstRow(answerOf(s.tg.calls).params)).toEqual([OPEN])
  })

  test('a Jira setup that cannot be read costs only the picker button, not the answer', async () => {
    const s = outboundSetup()
    s.world.jiraProjects.add(PROJECT_ID)
    s.world.failNext('jira.getProjectJira', new Error('database is down'))
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'done' })])

    await s.event(turnEvent(SESSION_ID, 5, 'completed'))

    expect(answerOf(s.tg.calls).params.text).toBe('done')
    expect(firstRow(answerOf(s.tg.calls).params)).toEqual([OPEN])
  })

  test('the status message while the agent works: Stop, Open in app and the picker, one row', async () => {
    const s = outboundSetup()
    s.world.jiraProjects.add(PROJECT_ID)

    await s.event(statusEvent(SESSION_ID, 'running'))

    expect(statusOf(s.tg.calls).params.reply_markup).toEqual({
      inline_keyboard: [
        [{ text: t('en', 'btn.stop'), callback_data: `st:${s.a.id}` }, OPEN, PICKER],
      ],
    })
  })

  test('the status asks once per turn whether there is Jira, not on every edit', async () => {
    const s = outboundSetup()
    s.world.jiraProjects.add(PROJECT_ID)

    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.event(statusEvent(SESSION_ID, 'running'))
    await s.clock.advance(60_000)
    await s.outbound.tick()
    await s.ctx.sender.idle()

    expect(s.world.callsOf('jira.getProjectJira')).toHaveLength(1)
  })

  test('the status in a project without Jira: Stop and Open in app, as before', async () => {
    const s = outboundSetup()

    await s.event(statusEvent(SESSION_ID, 'running'))

    expect(statusOf(s.tg.calls).params.reply_markup).toEqual({
      inline_keyboard: [[{ text: t('en', 'btn.stop'), callback_data: `st:${s.a.id}` }, OPEN]],
    })
  })

  test('the keyboard redrawn after a mode switch keeps the picker beside Open in app', async () => {
    const topic = boundTopic({ mode: 'auto' })
    const s = await running({ topics: [topic], jira: true })

    await s.deliver(callback(ALICE, `m:${topic.id}:c`, { thread: THREAD }))

    expect(firstRow(last(s.tg.of('editMessageReplyMarkup')).params)).toEqual([OPEN, PICKER])
  })

  test('no public address: neither button, whatever the Jira setup', async () => {
    const s = outboundSetup()
    s.world.jiraProjects.add(PROJECT_ID)
    s.ctx.publicBaseUrl = null
    s.world.turns.set(SESSION_ID, [ended(5, { finalText: 'done' })])

    await s.event(turnEvent(SESSION_ID, 5, 'completed'))

    expect(buttonsOf(answerOf(s.tg.calls).params).filter((b) => b.web_app)).toEqual([])
  })
})

describe('a typed message in a topic', () => {
  test('still goes through sendMessage with its text, and takes what was waiting', async () => {
    const s = await running({ topics: [boundTopic()], jira: true })
    s.world.files.set(SESSION_ID, [jiraFileDto({ sessionId: SESSION_ID, key: 'AB-1', summary: 'X' })])

    await s.deliver({ message: message(ALICE, { text: 'look at the task', thread: THREAD }) })

    expect(s.world.callsOf('sessions.sendMessage').map((c) => c.args)).toEqual([
      [SESSION_ID, 'look at the task', 'auto'],
    ])
    expect(s.world.files.get(SESSION_ID)?.[0]?.waiting).toBe(false)
  })
})
