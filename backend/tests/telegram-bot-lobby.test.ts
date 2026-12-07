// What an allowlisted user can do: the lobby menus (/new, /sessions), and
// talking to a session in its topic (prompts, commands, files, albums, Stop).
// Driven through createBot end to end, with a fake Bot API and in-memory
// services; the clock is virtual, so the album debounce is stepped, not waited.

import { describe, expect, test } from 'bun:test'
import './setup-env'
import { t, tHtml } from '../src/features/telegram/i18n'
import { CURRENT_MODE_MARK } from '../src/features/telegram/keyboards'
import { createBot } from '../src/features/telegram/poller'
import type { TelegramSettings } from '../src/features/telegram/settings'
import {
  ALICE,
  BASE_URL,
  BORIS,
  BOT_USERNAME,
  buttonsOf,
  callback,
  callbackDataOf,
  createFakeClock,
  createFakeTelegram,
  createWorld,
  MALLORY,
  message,
  PROJECT_ID,
  PROJECT2_ID,
  projectDto,
  recordingLog,
  SESSION_ID,
  SESSION2_ID,
  seededRandom,
  sessionDto,
  statusEvent,
  type TgCall,
  topicRow,
  update,
  userRow,
} from './telegram-bot-harness'

const BROKEN_ID = '33333333-3333-4333-8333-333333333333'

async function running(
  opts: { topics?: ReturnType<typeof topicRow>[]; settings?: Partial<TelegramSettings> } = {},
) {
  const clock = createFakeClock()
  const tg = createFakeTelegram(clock)
  const world = createWorld({ settings: opts.settings })
  world.users.set(ALICE.id, userRow(ALICE.id, { languageCode: 'en' }))
  world.users.set(BORIS.id, userRow(BORIS.id, { languageCode: 'ru' }))
  world.projects.push(
    projectDto({ id: PROJECT_ID, name: 'Web' }),
    projectDto({ id: PROJECT2_ID, name: 'Api' }),
    projectDto({ id: BROKEN_ID, name: 'Broken', status: 'cloning' }),
  )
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
  /** Delivers updates through getUpdates and waits for everything they caused. */
  const deliver = async (...bodies: Record<string, unknown>[]) => {
    tg.queueUpdates(...bodies.map((body) => update(nextId++, body)))
    await bot.pollOnce()
    await bot.idle()
  }
  return { clock, tg, world, log, bot, deliver }
}

const last = (calls: TgCall[]): TgCall => {
  const call = calls[calls.length - 1]
  if (!call) throw new Error('no such call')
  return call
}
const dataFor = (call: TgCall, label: string): string => {
  const button = buttonsOf(call.params).find((b) => b.text.includes(label))
  if (!button?.callback_data)
    throw new Error(`no button "${label}" in ${JSON.stringify(call.params)}`)
  return button.callback_data
}

// --- /new ------------------------------------------------------------------------------

describe('/new', () => {
  test('project picker (ready only) → agent picker → session, topic, binding, welcome', async () => {
    const s = await running()
    s.world.agents.push({ name: 'planner', description: 'Plans' })
    s.world.users.set(ALICE.id, userRow(ALICE.id, { defaultMode: 'qa', languageCode: 'en' }))

    await s.deliver({ message: message(ALICE, { text: '/new Fix login' }) })
    const picker = last(s.tg.of('sendMessage'))
    const labels = buttonsOf(picker.params).map((b) => b.text)
    expect(labels).toContain('Web')
    expect(labels).toContain('Api')
    expect(labels).not.toContain('Broken')
    expect(picker.params.message_thread_id).toBeUndefined()

    await s.deliver(callback(ALICE, dataFor(picker, 'Web'), { messageId: 1000 }))
    const agentMenu = last(s.tg.of('editMessageText'))
    expect(buttonsOf(agentMenu.params).map((b) => b.text)).toEqual([
      'orchestrator',
      'planner',
      'Cancel',
    ])
    expect(s.world.callsOf('sessions.createSession')).toEqual([])

    await s.deliver(callback(ALICE, dataFor(agentMenu, 'planner'), { messageId: 1000 }))
    const created = s.world.callsOf('sessions.createSession')
    expect(created.map((c) => c.args)).toEqual([
      [PROJECT_ID, { title: 'Fix login', orchestrator: 'planner' }],
    ])
    const session = [...s.world.sessions.values()].find((x) => x.orchestrator === 'planner')
    if (!session) throw new Error('no session made')

    const topic = s.tg.of('createForumTopic')
    expect(topic).toHaveLength(1)
    expect(topic[0]?.params).toEqual({ chat_id: ALICE.id, name: 'Web · Fix login' })
    const thread = 500 // the fake's first thread id
    expect(s.world.callsOf('bindings.bindTopic').map((c) => c.args)).toEqual([
      [ALICE.id, thread, session.id, 'qa'],
    ])

    const welcome = s.tg.of('sendMessage').find((c) => c.params.message_thread_id === thread)
    if (!welcome) throw new Error('no welcome in the topic')
    const open = buttonsOf(welcome.params).find((b) => b.web_app)
    expect(open?.text).toBe('Open in app')
    expect(open?.web_app?.url).toBe(`${BASE_URL}/projects/${PROJECT_ID}/sessions/${session.id}`)
    expect(callbackDataOf(welcome.params).some((d) => d.startsWith('m:') && d.endsWith(':c'))).toBe(
      true,
    )

    const done = last(s.tg.of('editMessageText'))
    expect(String(done.params.text)).toContain(`https://t.me/${BOT_USERNAME}/${thread}`)
    expect(s.tg.of('answerCallbackQuery')).toHaveLength(2)
  })

  test('the agent picker is skipped when there is only one agent', async () => {
    const s = await running()
    await s.deliver({ message: message(ALICE, { text: '/new' }) })
    await s.deliver(
      callback(ALICE, dataFor(last(s.tg.of('sendMessage')), 'Api'), { messageId: 1000 }),
    )
    expect(s.world.callsOf('sessions.createSession').map((c) => c.args)).toEqual([
      [PROJECT2_ID, { orchestrator: 'orchestrator' }],
    ])
    expect(s.tg.of('createForumTopic')[0]?.params.name).toBe(`Api · ${t('en', 'session.untitled')}`)
    expect(s.world.callsOf('bindings.bindTopic')[0]?.args[3]).toBe('auto')
  })

  test('a topic name over 128 characters is cut to 128', async () => {
    const s = await running()
    s.world.projects.length = 0
    s.world.projects.push(projectDto({ id: PROJECT_ID, name: 'P'.repeat(100) }))
    await s.deliver({ message: message(ALICE, { text: `/new ${'Title '.repeat(40)}` }) })
    await s.deliver(
      callback(ALICE, callbackDataOf(last(s.tg.of('sendMessage')).params)[0] as string),
    )
    const name = String(s.tg.of('createForumTopic')[0]?.params.name)
    expect(name.length).toBeLessThanOrEqual(128)
    expect(name.startsWith(`${'P'.repeat(100)} · Title`)).toBe(true)
  })

  test('a second press of the same button after creation is harmless (one session)', async () => {
    const s = await running()
    await s.deliver({ message: message(ALICE, { text: '/new Once' }) })
    const data = dataFor(last(s.tg.of('sendMessage')), 'Web')
    await s.deliver(callback(ALICE, data))
    await s.deliver(callback(ALICE, data))
    expect(s.world.callsOf('sessions.createSession')).toHaveLength(1)
    expect(s.tg.of('createForumTopic')).toHaveLength(1)
    expect(last(s.tg.of('answerCallbackQuery')).params.text).toBe(t('en', 'toast.expired'))
  })
})

describe('user-controlled text is never markup', () => {
  test('project names and titles with < & > are escaped in every HTML message, raw in the topic name', async () => {
    const s = await running()
    s.world.projects.length = 0
    s.world.projects.push(projectDto({ id: PROJECT_ID, name: 'A&B <i>x</i>' }))
    await s.deliver({ message: message(ALICE, { text: '/new <b>hi</b> & </pre>' }) })
    const picker = last(s.tg.of('sendMessage'))
    expect(String(picker.params.text)).toContain('&lt;b&gt;hi&lt;/b&gt; &amp; &lt;/pre&gt;')
    expect(buttonsOf(picker.params)[0]?.text).toBe('A&B <i>x</i>') // a label is plain text
    await s.deliver(callback(ALICE, callbackDataOf(picker.params)[0] as string))
    expect(s.tg.of('createForumTopic')[0]?.params.name).toBe('A&B <i>x</i> · <b>hi</b> & </pre>')
    for (const call of [...s.tg.of('sendMessage'), ...s.tg.of('editMessageText')]) {
      const text = String(call.params.text)
      expect(text).not.toContain('<i>x</i>')
      expect(text).not.toContain('<b>hi')
      expect(text).not.toContain('</pre>')
    }
  })
})

// --- /sessions ---------------------------------------------------------------------------

describe('/sessions', () => {
  test('project → sessions → open here: a topic and a binding, with the last answer', async () => {
    const s = await running()
    s.world.lastFinal.set(SESSION_ID, {
      promptSeq: 3,
      promptMessageId: 'x',
      outcome: 'completed',
      detail: null,
      finalText: 'It was the **cookie**.',
    })
    await s.deliver({ message: message(ALICE, { text: '/sessions' }) })
    const picker = last(s.tg.of('sendMessage'))
    expect(buttonsOf(picker.params).map((b) => b.text)).toContain('Broken') // every project, not just ready
    await s.deliver(callback(ALICE, dataFor(picker, 'Web')))
    const list = last(s.tg.of('editMessageText'))
    await s.deliver(callback(ALICE, dataFor(list, 'Fix login')))

    expect(s.tg.of('createForumTopic').map((c) => c.params.name)).toEqual(['Web · Fix login'])
    expect(s.world.callsOf('bindings.bindTopic').map((c) => c.args)).toEqual([
      [ALICE.id, 500, SESSION_ID, 'auto'],
    ])
    const inTopic = s.tg.of('sendMessage').filter((c) => c.params.message_thread_id === 500)
    expect(inTopic).toHaveLength(1)
    expect(String(inTopic[0]?.params.text)).toContain('<b>cookie</b>')
    expect(String(last(s.tg.of('editMessageText')).params.text)).toContain(
      `https://t.me/${BOT_USERNAME}/500`,
    )
  })

  test('a session already bound in this chat: the t.me link, and no second topic', async () => {
    const bound = topicRow({ chatId: ALICE.id, messageThreadId: 777, sessionId: SESSION_ID })
    const s = await running({ topics: [bound] })
    await s.deliver({ message: message(ALICE, { text: '/sessions' }) })
    await s.deliver(callback(ALICE, dataFor(last(s.tg.of('sendMessage')), 'Web')))
    await s.deliver(callback(ALICE, dataFor(last(s.tg.of('editMessageText')), 'Fix login')))
    expect(s.tg.of('createForumTopic')).toEqual([])
    expect(s.world.callsOf('bindings.bindTopic')).toEqual([])
    expect(String(last(s.tg.of('editMessageText')).params.text)).toContain(
      `https://t.me/${BOT_USERNAME}/777`,
    )
  })
})

// --- forged and expired callbacks ------------------------------------------------------------

describe('forged and expired callbacks', () => {
  const nothingDone = (s: Awaited<ReturnType<typeof running>>) => {
    for (const fn of [
      'sessions.createSession',
      'bindings.bindTopic',
      'bindings.setTopicMode',
      'sessions.listSessions',
      'sessions.sendMessage',
    ]) {
      expect(s.world.callsOf(fn)).toEqual([])
    }
    expect(s.tg.of('createForumTopic')).toEqual([])
  }

  test('an unknown flow token gets an "expired" toast and nothing else happens', async () => {
    const s = await running()
    await s.deliver(callback(ALICE, 'np:zzzzzzzz:0'))
    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual([
      t('en', 'toast.expired'),
    ])
    nothingDone(s)
  })

  test('garbage callback data is answered (no spinner left) and does nothing', async () => {
    const s = await running()
    await s.deliver(callback(ALICE, 'np:../../etc:0'))
    await s.deliver(callback(ALICE, 'm:not-a-uuid:q'))
    expect(s.tg.of('answerCallbackQuery')).toHaveLength(2)
    expect(s.world.callsOf('bindings.findTopicById')).toEqual([])
    nothingDone(s)
  })

  test('a menu expires after 30 minutes', async () => {
    const s = await running()
    await s.deliver({ message: message(ALICE, { text: '/new' }) })
    const data = dataFor(last(s.tg.of('sendMessage')), 'Web')
    await s.clock.advance(31 * 60_000)
    await s.deliver(callback(ALICE, data))
    expect(last(s.tg.of('answerCallbackQuery')).params.text).toBe(t('en', 'toast.expired'))
    nothingDone(s)
  })

  test("another allowlisted user cannot press Alice's menu", async () => {
    const s = await running()
    await s.deliver({ message: message(ALICE, { text: '/new' }) })
    const data = dataFor(last(s.tg.of('sendMessage')), 'Web')
    await s.deliver(callback(BORIS, data))
    expect(last(s.tg.of('answerCallbackQuery')).params.text).toBe(t('ru', 'toast.expired'))
    nothingDone(s)
  })

  test('an index the menu never offered is refused', async () => {
    const s = await running()
    await s.deliver({ message: message(ALICE, { text: '/new' }) })
    const data = dataFor(last(s.tg.of('sendMessage')), 'Web').replace(/:\d+$/, ':7')
    await s.deliver(callback(ALICE, data))
    expect(last(s.tg.of('answerCallbackQuery')).params.text).toBe(t('en', 'toast.failed'))
    nothingDone(s)
  })

  test("a mode button naming another chat's topic is refused", async () => {
    const theirs = topicRow({ chatId: BORIS.id, messageThreadId: 5 })
    const s = await running({ topics: [theirs] })
    await s.deliver(callback(ALICE, `m:${theirs.id}:q`))
    expect(last(s.tg.of('answerCallbackQuery')).params.text).toBe(t('en', 'toast.failed'))
    expect(s.world.topics.get(theirs.id)?.mode).toBe('auto')
    nothingDone(s)
  })
})

// --- topics ---------------------------------------------------------------------------------

describe('in a topic', () => {
  const THREAD = 42
  const boundTopic = (p: Partial<ReturnType<typeof topicRow>> = {}) =>
    topicRow({ chatId: ALICE.id, messageThreadId: THREAD, sessionId: SESSION_ID, ...p })

  test('text goes to sendMessage(sessionId, text, topic.mode)', async () => {
    const topic = boundTopic({ mode: 'qa' })
    const s = await running({ topics: [topic] })
    await s.deliver({ message: message(ALICE, { text: 'why is login slow?', thread: THREAD }) })
    expect(s.world.callsOf('sessions.sendMessage').map((c) => c.args)).toEqual([
      [SESSION_ID, 'why is login slow?', 'qa'],
    ])
    expect(s.tg.of('sendMessage')).toEqual([])
  })

  test('the first prompt of an untitled session names it (one line, ≤ 60)', async () => {
    const s = await running({ topics: [boundTopic()] })
    s.world.sessions.set(
      SESSION_ID,
      sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, title: null }),
    )
    const text = `Please look at\nthe login page, ${'it is slow '.repeat(20)}`
    await s.deliver({ message: message(ALICE, { text, thread: THREAD }) })
    const updates = s.world.callsOf('sessions.updateSession')
    expect(updates).toHaveLength(1)
    const title = String((updates[0]?.args[1] as { title?: string } | undefined)?.title)
    expect(title.length).toBeLessThanOrEqual(60)
    expect(title).not.toContain('\n')
    expect(title.startsWith('Please look at the login page')).toBe(true)
    // A titled session keeps its name.
    await s.deliver({ message: message(ALICE, { text: 'and another thing', thread: THREAD }) })
    expect(s.world.callsOf('sessions.updateSession')).toHaveLength(1)
  })

  test('an unbound topic gets a hint and nothing is sent to any session', async () => {
    const s = await running()
    await s.deliver({ message: message(ALICE, { text: 'hello?', thread: 999 }) })
    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
    const reply = last(s.tg.of('sendMessage'))
    expect(reply.params.message_thread_id).toBe(999)
    expect(reply.params.text).toBe(t('en', 'topic.unbound'))
  })

  test('text goes to the session in the topic’s mode, Auto included', async () => {
    const s = await running({ topics: [boundTopic({ mode: 'auto' })] })
    await s.deliver({ message: message(ALICE, { text: 'fix the typo in the README', thread: THREAD }) })
    expect(s.world.callsOf('sessions.sendMessage').map((c) => c.args)).toEqual([
      [SESSION_ID, 'fix the typo in the README', 'auto'],
    ])
  })

  test('/auto, /code, /talk and /qa set the mode; /qa is /talk under its old name', async () => {
    const topic = boundTopic()
    const s = await running({ topics: [topic] })
    for (const [command, mode] of [
      ['/qa', 'qa'],
      ['/code', 'code'],
      ['/talk', 'qa'],
      ['/auto', 'auto'],
      ['/Talk', 'qa'],
      ['/talk@agentoo_test_bot', 'qa'],
    ] as const) {
      await s.deliver({ message: message(ALICE, { text: command, thread: THREAD }) })
      expect(s.world.topics.get(topic.id)?.mode).toBe(mode)
    }
    expect(s.world.callsOf('bindings.setTopicMode').map((c) => c.args)).toEqual([
      [topic.id, 'qa'],
      [topic.id, 'code'],
      [topic.id, 'qa'],
      [topic.id, 'auto'],
      [topic.id, 'qa'],
      [topic.id, 'qa'],
    ])
    // A mode command is the bot's, never a prompt for the agent.
    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
  })

  test('/mode <word> sets the mode; no word, or one that is no mode, only says which it is in', async () => {
    const topic = boundTopic({ mode: 'code' })
    const s = await running({ topics: [topic] })
    for (const [word, mode] of [
      ['auto', 'auto'],
      ['code', 'code'],
      ['talk', 'qa'],
      ['qa', 'qa'],
      ['AUTO', 'auto'],
      [' Talk ', 'qa'],
    ] as const) {
      await s.deliver({ message: message(ALICE, { text: `/mode ${word}`, thread: THREAD }) })
      expect(s.world.topics.get(topic.id)?.mode).toBe(mode)
    }
    const writes = s.world.callsOf('bindings.setTopicMode').length
    expect(writes).toBe(6)

    // Q&A as one word is not a name anyone was told; neither is plan.
    for (const text of ['/mode', '/mode plan', '/mode q&a', '/mode auto code', '/mode constructor']) {
      await s.deliver({ message: message(ALICE, { text, thread: THREAD }) })
      const reply = last(s.tg.of('sendMessage'))
      expect(reply.params.text).toBe(tHtml('en', 'mode.current', { mode: t('en', 'mode.name.qa') }))
    }
    expect(s.world.callsOf('bindings.setTopicMode')).toHaveLength(writes)
    expect(s.world.topics.get(topic.id)?.mode).toBe('qa')
  })

  test('each mode is confirmed in the user’s language, with the three buttons marking it', async () => {
    const mine = boundTopic({ chatId: ALICE.id })
    const theirs = boundTopic({ chatId: BORIS.id })
    const s = await running({ topics: [mine, theirs] })
    for (const [who, locale, id] of [
      [ALICE, 'en', mine.id],
      [BORIS, 'ru', theirs.id],
    ] as const) {
      for (const [command, mode, marked] of [
        ['/auto', 'auto', 0],
        ['/code', 'code', 1],
        ['/talk', 'qa', 2],
      ] as const) {
        s.tg.clear()
        await s.deliver({ message: message(who, { text: command, thread: THREAD }) })
        const reply = last(s.tg.of('sendMessage'))
        expect(reply.params.text).toBe(tHtml(locale, `mode.${mode}`))
        const modeButtons = buttonsOf(reply.params).filter((b) => b.callback_data?.startsWith('m:'))
        expect(modeButtons.map((b) => b.text)).toEqual(
          ['auto', 'code', 'qa'].map(
            (name, i) =>
              `${i === marked ? CURRENT_MODE_MARK : ''}${t(locale, `mode.name.${name as 'auto'}`)}`,
          ),
        )
        expect(callbackDataOf(reply.params).filter((d) => d.startsWith('m:'))).toEqual([
          `m:${id}:a`,
          `m:${id}:c`,
          `m:${id}:q`,
        ])
      }
    }
  })

  test('the buttons set the mode they name and say so; pressing the marked one changes nothing and is not an error', async () => {
    const topic = boundTopic({ mode: 'auto' })
    const s = await running({ topics: [topic] })
    const press = (token: 'a' | 'c' | 'q') =>
      s.deliver(callback(ALICE, `m:${topic.id}:${token}`, { thread: THREAD }))
    const toast = () => last(s.tg.of('answerCallbackQuery')).params.text
    const markedAfter = () =>
      buttonsOf(last(s.tg.of('editMessageReplyMarkup')).params)
        .filter((b) => b.text.startsWith(CURRENT_MODE_MARK))
        .map((b) => b.text)

    await press('q')
    expect(s.world.topics.get(topic.id)?.mode).toBe('qa')
    expect(toast()).toBe(t('en', 'toast.modeQa'))
    expect(markedAfter()).toEqual([`${CURRENT_MODE_MARK}Talk`])

    await press('c')
    expect(s.world.topics.get(topic.id)?.mode).toBe('code')
    expect(toast()).toBe(t('en', 'toast.modeCode'))
    expect(markedAfter()).toEqual([`${CURRENT_MODE_MARK}Code`])

    await press('a')
    expect(s.world.topics.get(topic.id)?.mode).toBe('auto')
    expect(toast()).toBe(t('en', 'toast.modeAuto'))
    expect(markedAfter()).toEqual([`${CURRENT_MODE_MARK}Auto`])

    // The one already marked, and Telegram says the markup did not change.
    s.tg.fail('editMessageReplyMarkup', {
      code: 400,
      description:
        'Bad Request: message is not modified: specified new message content and reply markup are exactly the same',
    })
    s.log.lines.length = 0
    await press('a')
    expect(s.world.topics.get(topic.id)?.mode).toBe('auto')
    expect(toast()).toBe(t('en', 'toast.modeAuto'))
    expect(s.log.lines.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([])
    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).not.toContain(
      t('en', 'toast.failed'),
    )
    // Four presses, four edits, no message sent, and nothing went to the agent.
    expect(s.tg.of('editMessageReplyMarkup')).toHaveLength(4)
    expect(s.tg.of('sendMessage')).toEqual([])
    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
  })

  test('a button on a stale keyboard does what its label said, not what the mode is now', async () => {
    // The keyboard under an old answer still marks Auto; the topic has moved to Talk since.
    const topic = boundTopic({ mode: 'qa' })
    const s = await running({ topics: [topic] })
    await s.deliver(callback(ALICE, `m:${topic.id}:a`, { thread: THREAD }))
    expect(s.world.topics.get(topic.id)?.mode).toBe('auto')
    expect(last(s.tg.of('answerCallbackQuery')).params.text).toBe(t('en', 'toast.modeAuto'))
  })

  test('the mode toasts are in Russian for a Russian user', async () => {
    const topic = boundTopic({ chatId: BORIS.id })
    const s = await running({ topics: [topic] })
    for (const [token, key] of [
      ['q', 'toast.modeQa'],
      ['a', 'toast.modeAuto'],
      ['c', 'toast.modeCode'],
    ] as const) {
      await s.deliver(callback(BORIS, `m:${topic.id}:${token}`, { thread: THREAD }))
      expect(last(s.tg.of('answerCallbackQuery')).params.text).toBe(t('ru', key))
    }
    expect(t('ru', 'toast.modeQa')).toBe('Режим: Разговор (только чтение)')
    expect(t('ru', 'toast.modeAuto')).toBe('Режим: Авто')
  })

  test('/auto, /code, /talk, /qa and /mode in the main chat are for topics: told so, nothing changed', async () => {
    const topic = boundTopic()
    const s = await running({ topics: [topic] })
    for (const command of ['/auto', '/code', '/talk', '/qa', '/mode auto']) {
      await s.deliver({ message: message(ALICE, { text: command }) })
      expect(last(s.tg.of('sendMessage')).params.text).toBe(
        tHtml('en', 'lobby.topicOnly', { command: `/${command.slice(1).split(' ')[0]}` }),
      )
    }
    expect(s.world.callsOf('bindings.setTopicMode')).toEqual([])
    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
  })

  test('/stop interrupts the session; when nothing runs it says so', async () => {
    const s = await running({ topics: [boundTopic()] })
    s.world.sessions.set(
      SESSION_ID,
      sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'running' }),
    )
    await s.deliver({ message: message(ALICE, { text: '/stop', thread: THREAD }) })
    expect(s.world.callsOf('sessions.interruptSession').map((c) => c.args)).toEqual([[SESSION_ID]])
    expect(last(s.tg.of('sendMessage')).params.text).toBe(t('en', 'stop.requested'))
    s.world.sessions.set(
      SESSION_ID,
      sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'idle' }),
    )
    await s.deliver({ message: message(ALICE, { text: '/stop', thread: THREAD }) })
    expect(last(s.tg.of('sendMessage')).params.text).toBe(t('en', 'stop.idle'))
  })

  test('an unknown /foo is passed to the agent as a prompt', async () => {
    const s = await running({ topics: [boundTopic()] })
    await s.deliver({ message: message(ALICE, { text: '/review src/app.ts', thread: THREAD }) })
    expect(s.world.callsOf('sessions.sendMessage').map((c) => c.args)).toEqual([
      [SESSION_ID, '/review src/app.ts', 'auto'],
    ])
  })

  test('a document over 20 MB: localized error, no download, no upload, no prompt', async () => {
    const s = await running({ topics: [boundTopic({ chatId: BORIS.id })] })
    const document = { file_id: 'big', file_name: 'dump.sql', file_size: 20 * 1024 * 1024 + 1 }
    await s.deliver({ message: message(BORIS, { thread: THREAD, document }) })
    expect(s.tg.of('getFile')).toEqual([])
    expect(s.tg.of('downloadFile')).toEqual([])
    expect(s.world.uploads).toEqual([])
    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
    expect(last(s.tg.of('sendMessage')).params.text).toBe(t('ru', 'file.tooBig'))
  })

  test('a document whose size only getFile reveals as over 20 MB is not downloaded', async () => {
    const s = await running({ topics: [boundTopic()] })
    s.tg.handle('getFile', () => ({ file_path: 'documents/big.bin', file_size: 25 * 1024 * 1024 }))
    await s.deliver({ message: message(ALICE, { thread: THREAD, document: { file_id: 'big' } }) })
    expect(s.tg.of('downloadFile')).toEqual([])
    expect(s.world.uploads).toEqual([])
    expect(last(s.tg.of('sendMessage')).params.text).toBe(t('en', 'file.tooBig'))
  })

  test('a photo is uploaded, then the caption is the prompt', async () => {
    const s = await running({ topics: [boundTopic()] })
    s.tg.files.set('ph_big', new Uint8Array(3000))
    const photo = [
      { file_id: 'ph_small', width: 90, height: 90, file_size: 100 },
      { file_id: 'ph_big', width: 1280, height: 960, file_size: 3000 },
    ]
    await s.deliver({
      message: message(ALICE, { thread: THREAD, photo, caption: 'what is this error?' }),
    })
    expect(s.tg.of('getFile').map((c) => c.params.file_id)).toEqual(['ph_big'])
    expect(s.world.uploads).toHaveLength(1)
    expect(s.world.uploads[0]).toMatchObject({
      sessionId: SESSION_ID,
      bytes: 3000,
      mime: 'image/jpeg',
    })
    expect(s.world.callsOf('sessions.sendMessage').map((c) => c.args)).toEqual([
      [SESSION_ID, 'what is this error?', 'auto'],
    ])
    const upload = s.world.calls.findIndex((c) => c.fn === 'attachments.uploadFile')
    const prompt = s.world.calls.findIndex((c) => c.fn === 'sessions.sendMessage')
    expect(upload).toBeLessThan(prompt)
  })

  test('a document without a caption gets the localized default prompt', async () => {
    const s = await running({ topics: [boundTopic({ chatId: BORIS.id })] })
    s.tg.files.set('doc1', new TextEncoder().encode('hello'))
    await s.deliver({
      message: message(BORIS, {
        thread: THREAD,
        document: { file_id: 'doc1', file_name: 'notes.txt', mime_type: 'text/plain' },
      }),
    })
    expect(s.world.uploads.map((u) => u.name)).toEqual(['notes.txt'])
    expect(s.world.callsOf('sessions.sendMessage').map((c) => c.args)).toEqual([
      [SESSION_ID, t('ru', 'file.see'), 'auto'],
    ])
  })

  test('an album (one media_group_id) is one prompt, after every file is attached', async () => {
    const s = await running({ topics: [boundTopic()] })
    for (const id of ['a1', 'a2', 'a3']) s.tg.files.set(id, new Uint8Array(10))
    const item = (id: string, caption?: string) => ({
      message: message(ALICE, {
        thread: THREAD,
        media_group_id: 'album-1',
        photo: [{ file_id: id, width: 10, height: 10 }],
        ...(caption && { caption }),
      }),
    })
    await s.deliver(item('a1', 'compare these'), item('a2'), item('a3'))
    expect(s.world.uploads).toHaveLength(3)
    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
    await s.clock.advance(2_000)
    await s.bot.idle()
    expect(s.world.callsOf('sessions.sendMessage').map((c) => c.args)).toEqual([
      [SESSION_ID, 'compare these', 'auto'],
    ])
  })

  test('a refused prompt is reported back with the reason, escaped', async () => {
    const s = await running({ topics: [boundTopic()] })
    const { conflict } = await import('../src/lib/errors')
    s.world.failNext(
      'sessions.sendMessage',
      conflict('Project is "<cloning>"; it has to finish setup first'),
    )
    await s.deliver({ message: message(ALICE, { text: 'go', thread: THREAD }) })
    const reply = last(s.tg.of('sendMessage'))
    expect(reply.params.message_thread_id).toBe(THREAD)
    expect(reply.params.text).toBe(
      'Could not send your message: Project is "&lt;cloning&gt;"; it has to finish setup first',
    )
  })

  test('a reconfigure while an album is still arriving sends its prompt rather than losing it', async () => {
    const s = await running({ topics: [boundTopic()] })
    s.tg.files.set('p1', new Uint8Array(4))
    await s.deliver({
      message: message(ALICE, {
        thread: THREAD,
        media_group_id: 'g',
        photo: [{ file_id: 'p1', width: 1, height: 1 }],
        caption: 'look',
      }),
    })
    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
    s.world.patchSettings({ updatedAt: new Date(Date.now()).toISOString() })
    await s.bot.tick()
    await s.bot.idle()
    await s.clock.advance(5_000)
    expect(s.world.callsOf('sessions.sendMessage').map((c) => c.args)).toEqual([
      [SESSION_ID, 'look', 'auto'],
    ])
  })

  /** A running session with a status message in Alice's topic; returns its Stop data. */
  async function withStatus(s: Awaited<ReturnType<typeof running>>) {
    s.world.sessions.set(
      SESSION_ID,
      sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'running' }),
    )
    expect(s.world.emit(SESSION_ID, statusEvent(SESSION_ID, 'running'))).toBe(true)
    await s.bot.idle()
    const status = s.tg
      .of('sendMessage')
      .find((c) => c.params.disable_notification === true && c.params.message_thread_id === THREAD)
    if (!status) throw new Error('no status message was sent')
    const stop = buttonsOf(status.params).find((b) => b.text === t('en', 'btn.stop'))
    if (!stop?.callback_data) throw new Error('the status message has no Stop button')
    const messageId = s.world.topics.get(stop.callback_data.slice(3))?.statusMessageId
    if (typeof messageId !== 'number') throw new Error('the status message id was not stored')
    return { status, data: stop.callback_data, messageId }
  }

  test('the status message’s Stop button interrupts the session, with a "Stopping…" toast', async () => {
    const topic = boundTopic()
    const s = await running({ topics: [topic] })
    const { data, messageId } = await withStatus(s)
    expect(data).toBe(`st:${topic.id}`)
    await s.deliver(callback(ALICE, data, { messageId, thread: THREAD }))
    expect(s.world.callsOf('sessions.interruptSession').map((c) => c.args)).toEqual([[SESSION_ID]])
    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual([t('en', 'toast.stopping')])
    // A toast, not a message in the topic.
    expect(s.tg.of('sendMessage').filter((c) => c.params.disable_notification !== true)).toEqual([])
  })

  test('Stop when the turn has already ended: "Nothing is running right now." as the toast', async () => {
    const topic = boundTopic()
    const s = await running({ topics: [topic] })
    const { data } = await withStatus(s)
    s.world.sessions.set(SESSION_ID, sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'idle' }))
    await s.deliver(callback(ALICE, data))
    expect(s.world.callsOf('sessions.interruptSession')).toHaveLength(1)
    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual([t('en', 'stop.idle')])
    expect(t('en', 'stop.idle')).toBe('Nothing is running right now.')
  })

  test("a Stop button naming another chat's topic interrupts nothing", async () => {
    const theirs = topicRow({ chatId: BORIS.id, messageThreadId: 8, sessionId: SESSION_ID })
    const s = await running({ topics: [theirs] })
    s.world.sessions.set(SESSION_ID, sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'running' }))
    // Alice presses (or forges) the button of Boris's status message in her own chat.
    await s.deliver(callback(ALICE, `st:${theirs.id}`))
    expect(s.world.callsOf('sessions.interruptSession')).toEqual([])
    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual([t('en', 'toast.failed')])
  })

  test('a stranger, or a press from someone else’s chat, interrupts nothing and gets no answer', async () => {
    const topic = boundTopic()
    const s = await running({ topics: [topic] })
    const { data } = await withStatus(s)
    s.tg.clear()
    await s.deliver(callback(MALLORY, data))
    // Boris is allowlisted, but the message he presses is in Alice's chat.
    await s.deliver(callback(BORIS, data, { chatId: ALICE.id }))
    expect(s.world.callsOf('sessions.interruptSession')).toEqual([])
    expect(s.world.callsOf('bindings.findTopicById')).toEqual([])
    expect(s.tg.of('answerCallbackQuery')).toEqual([])
  })

  test('forged st: data is answered and harmless', async () => {
    const topic = boundTopic()
    const s = await running({ topics: [topic] })
    s.world.sessions.set(SESSION_ID, sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'running' }))
    for (const data of [
      'st:',
      'st:not-a-uuid',
      `st:${topic.id}:extra`,
      `st:${topic.id.replace(/-/g, '')}`,
      'st:../../etc/passwd',
      `st:${crypto.randomUUID()}`,
    ]) {
      await s.deliver(callback(ALICE, data))
    }
    expect(s.world.callsOf('sessions.interruptSession')).toEqual([])
    // Every press answered, so no spinner is left on a button.
    expect(s.tg.of('answerCallbackQuery')).toHaveLength(6)
  })

  test('a prompt mid-turn moves the status message below it (deleted, sent again)', async () => {
    const topic = boundTopic()
    const s = await running({ topics: [topic] })
    const { messageId } = await withStatus(s)
    await s.clock.advance(3_000)
    await s.deliver({ message: message(ALICE, { text: 'also check the logout', thread: THREAD }) })
    await s.bot.idle()
    expect(s.world.callsOf('sessions.sendMessage').map((c) => c.args)).toEqual([
      [SESSION_ID, 'also check the logout', 'auto'],
    ])
    const deleted = s.tg.of('deleteMessage')
    expect(deleted.map((c) => c.params.message_id)).toEqual([messageId])
    const statuses = s.tg.of('sendMessage').filter((c) => c.params.disable_notification === true)
    expect(statuses).toHaveLength(2)
    expect(s.tg.calls.indexOf(deleted[0] as TgCall)).toBeLessThan(s.tg.calls.indexOf(statuses[1] as TgCall))
    const newId = s.world.topics.get(topic.id)?.statusMessageId
    expect(typeof newId).toBe('number')
    expect(newId).not.toBe(messageId)
    expect(s.tg.of('sendMessageDraft')).toEqual([])
  })

  test('stopped_message_generation with a thread interrupts that topic’s session', async () => {
    const s = await running({ topics: [boundTopic()] })
    s.world.sessions.set(
      SESSION_ID,
      sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'running' }),
    )
    await s.deliver({
      stopped_message_generation: {
        chat: { id: ALICE.id },
        message_thread_id: THREAD,
        draft_id: 12345,
      },
    })
    expect(s.world.callsOf('sessions.interruptSession').map((c) => c.args)).toEqual([[SESSION_ID]])
  })

  test('stopped_message_generation without a thread (no draft to look up any more) is harmless', async () => {
    const s = await running({
      topics: [boundTopic(), topicRow({ chatId: ALICE.id, messageThreadId: 43, sessionId: SESSION2_ID })],
    })
    for (const id of [SESSION_ID, SESSION2_ID]) {
      s.world.sessions.set(id, sessionDto({ id, projectId: PROJECT_ID, status: 'running' }))
    }
    await s.deliver({ stopped_message_generation: { chat: { id: ALICE.id }, draft_id: 12345 } })
    expect(s.world.callsOf('sessions.interruptSession')).toEqual([])
    expect(s.tg.sends()).toEqual([])
    expect(s.log.lines.filter((l) => l.level === 'warn' || l.level === 'error')).toEqual([])
  })
})

// --- /app ----------------------------------------------------------------------------------

describe('/app', () => {
  const THREAD = 42
  const THREAD2 = 43
  /** Service writes other than the bookkeeping every message causes. */
  const realWrites = (world: ReturnType<typeof createWorld>) =>
    world
      .writes()
      .filter((c) => c.fn !== 'bindings.touchUser' && c.fn !== 'settings.writePollerState')

  test('in the lobby: a reply with one web_app button to publicBaseUrl', async () => {
    const s = await running()
    await s.deliver({ message: message(ALICE, { text: '/app' }) })
    const replies = s.tg.of('sendMessage')
    expect(replies).toHaveLength(1)
    const reply = replies[0] as TgCall
    expect(reply.params.chat_id).toBe(ALICE.id)
    expect(reply.params.message_thread_id).toBeUndefined()
    expect(reply.params.text).toBe(tHtml('en', 'app.lobby'))
    expect(buttonsOf(reply.params)).toEqual([
      { text: t('en', 'btn.openApp'), web_app: { url: BASE_URL } },
    ])
    expect(realWrites(s.world)).toEqual([])
  })

  test('in the lobby, in Russian, and with the @bot suffix a command menu adds', async () => {
    const s = await running()
    await s.deliver({ message: message(BORIS, { text: `/app@${BOT_USERNAME}` }) })
    const reply = last(s.tg.of('sendMessage'))
    expect(reply.params.text).toBe(tHtml('ru', 'app.lobby'))
    expect(buttonsOf(reply.params)).toEqual([
      { text: t('ru', 'btn.openApp'), web_app: { url: BASE_URL } },
    ])
  })

  test("in a bound topic: a button to that topic's session, and nothing reaches the agent", async () => {
    const first = topicRow({ chatId: ALICE.id, messageThreadId: THREAD, sessionId: SESSION_ID })
    const second = topicRow({ chatId: ALICE.id, messageThreadId: THREAD2, sessionId: SESSION2_ID })
    const s = await running({ topics: [first, second] })
    // Untitled, so a prompt would also have named it: that must not happen either.
    s.world.sessions.set(
      SESSION2_ID,
      sessionDto({ id: SESSION2_ID, projectId: PROJECT2_ID, title: null }),
    )
    await s.deliver({ message: message(ALICE, { text: '/app', thread: THREAD2 }) })

    const replies = s.tg.of('sendMessage')
    expect(replies).toHaveLength(1)
    const reply = replies[0] as TgCall
    expect(reply.params.chat_id).toBe(ALICE.id)
    expect(reply.params.message_thread_id).toBe(THREAD2)
    expect(reply.params.text).toBe(tHtml('en', 'app.session'))
    expect(buttonsOf(reply.params)).toEqual([
      {
        text: t('en', 'btn.openInApp'),
        web_app: { url: `${BASE_URL}/projects/${PROJECT2_ID}/sessions/${SESSION2_ID}` },
      },
    ])
    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
    expect(realWrites(s.world)).toEqual([])
    expect(s.tg.of('sendMessageDraft')).toEqual([])
    expect(s.tg.of('sendChatAction')).toEqual([])
  })

  test('with no publicBaseUrl: a localized hint and no button, in the lobby and in a topic', async () => {
    const topic = topicRow({ chatId: ALICE.id, messageThreadId: THREAD, sessionId: SESSION_ID })
    const s = await running({ topics: [topic], settings: { publicBaseUrl: null } })
    await s.deliver({ message: message(ALICE, { text: '/app' }) })
    await s.deliver({ message: message(ALICE, { text: '/app', thread: THREAD }) })
    await s.deliver({ message: message(BORIS, { text: '/app' }) })
    expect(
      s.tg.of('sendMessage').map((c) => ({
        chat: c.params.chat_id,
        thread: c.params.message_thread_id,
        text: c.params.text,
        markup: c.params.reply_markup,
      })),
    ).toEqual([
      { chat: ALICE.id, thread: undefined, text: tHtml('en', 'app.noLink'), markup: undefined },
      { chat: ALICE.id, thread: THREAD, text: tHtml('en', 'app.noLink'), markup: undefined },
      { chat: BORIS.id, thread: undefined, text: tHtml('ru', 'app.noLink'), markup: undefined },
    ])
    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
    expect(realWrites(s.world)).toEqual([])
  })

  test('in an unbound topic: the unbound hint, no session looked up or prompted', async () => {
    const s = await running()
    await s.deliver({ message: message(ALICE, { text: '/app', thread: 999 }) })
    const reply = last(s.tg.of('sendMessage'))
    expect(s.tg.of('sendMessage')).toHaveLength(1)
    expect(reply.params.message_thread_id).toBe(999)
    expect(reply.params.text).toBe(t('en', 'topic.unbound'))
    expect(reply.params.reply_markup).toBeUndefined()
    expect(s.world.callsOf('sessions.getSessionLocation')).toEqual([])
    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
  })

  test('in a tombstoned topic: the deleted reply, no session looked up or prompted', async () => {
    const s = await running()
    // Seeded after the first tick, whose sweep would have dropped it.
    const tomb = topicRow({ chatId: ALICE.id, messageThreadId: THREAD, sessionId: null })
    s.world.topics.set(tomb.id, tomb)
    await s.deliver({ message: message(ALICE, { text: '/app', thread: THREAD }) })
    expect(s.tg.of('sendMessage')).toHaveLength(1)
    const reply = last(s.tg.of('sendMessage'))
    expect(reply.params.message_thread_id).toBe(THREAD)
    expect(reply.params.text).toBe(t('en', 'topic.deleted'))
    expect(reply.params.reply_markup).toBeUndefined()
    expect(s.world.callsOf('sessions.getSessionLocation')).toEqual([])
    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
  })

  test('in a topic whose session was deleted but not yet swept: the deleted reply, no button', async () => {
    const s = await running()
    const gone = '44444444-4444-4444-8444-444444444444'
    const topic = topicRow({ chatId: ALICE.id, messageThreadId: THREAD, sessionId: gone })
    s.world.topics.set(topic.id, topic)
    await s.deliver({ message: message(ALICE, { text: '/app', thread: THREAD }) })
    expect(s.world.callsOf('sessions.getSessionLocation').map((c) => c.args)).toEqual([[gone]])
    expect(s.tg.of('sendMessage')).toHaveLength(1)
    const reply = last(s.tg.of('sendMessage'))
    expect(reply.params.text).toBe(t('en', 'topic.deleted'))
    expect(reply.params.reply_markup).toBeUndefined()
    expect(s.world.callsOf('sessions.sendMessage')).toEqual([])
  })

  test('/help mentions /app, in English and in Russian', async () => {
    const s = await running()
    await s.deliver({ message: message(ALICE, { text: '/help' }) })
    await s.deliver({ message: message(BORIS, { text: '/help' }) })
    const [en, ru] = s.tg.of('sendMessage')
    expect(en?.params.text).toBe(tHtml('en', 'help.text'))
    expect(ru?.params.text).toBe(tHtml('ru', 'help.text'))
    expect(String(en?.params.text)).toContain('/app')
    expect(String(ru?.params.text)).toContain('/app')
  })
})
