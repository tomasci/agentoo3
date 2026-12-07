// The bot's supervisor and long poll (poller.ts), and the access rule that
// sits in front of everything inbound (inbound.ts), driven through createBot
// with a fake Bot API behind the client's fetch and in-memory services.

import { describe, expect, test } from 'bun:test'
import './setup-env'
import { createBot } from '../src/features/telegram/poller'
import type { TelegramSettings } from '../src/features/telegram/settings'
import {
  ALICE,
  BASE_URL,
  BOT_ID,
  callback,
  createFakeClock,
  createFakeTelegram,
  createWorld,
  flush,
  MALLORY,
  message,
  PROJECT_ID,
  projectDto,
  recordingLog,
  SESSION_ID,
  seededRandom,
  sessionDto,
  T0,
  TOKEN,
  topicRow,
  update,
  userRow,
} from './telegram-bot-harness'

function setup(settings: Partial<TelegramSettings> = {}) {
  const clock = createFakeClock()
  const tg = createFakeTelegram(clock)
  const world = createWorld({ settings })
  world.users.set(ALICE.id, userRow(ALICE.id, { languageCode: 'en' }))
  world.projects.push(projectDto({ id: PROJECT_ID, name: 'Web' }))
  world.sessions.set(
    SESSION_ID,
    sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, title: 'Fix' }),
  )
  const log = recordingLog()
  const tokens: string[] = []
  const bot = createBot({
    services: world.services,
    createClient: (token) => {
      tokens.push(token)
      return tg.client(token)
    },
    clock,
    log,
    random: seededRandom(),
  })
  return { clock, tg, world, log, bot, tokens }
}

/** Configures the bot, then forgets what configuring did. */
async function running(settings: Partial<TelegramSettings> = {}) {
  const s = setup(settings)
  await s.bot.tick()
  expect(s.world.poller?.state).toBe('running')
  s.tg.clear()
  s.world.calls.length = 0
  return s
}

const nonOffsetWrites = (world: ReturnType<typeof createWorld>) =>
  world.writes().filter((call) => call.fn !== 'settings.writePollerState')

// --- idle ----------------------------------------------------------------------------

describe('poller: idle', () => {
  test('no token: no Telegram call at all, state idle', async () => {
    const { bot, tg, world, tokens } = setup({ botToken: null })
    await bot.tick()
    await bot.pollOnce()
    expect(tg.calls).toEqual([])
    expect(tokens).toEqual([])
    expect(world.poller?.state).toBe('idle')
  })

  test('enabled=false with a token: no Telegram call at all, state idle', async () => {
    const { bot, tg, world, tokens } = setup({ enabled: false })
    await bot.tick()
    await bot.pollOnce()
    expect(tg.calls).toEqual([])
    expect(tokens).toEqual([])
    expect(world.poller?.state).toBe('idle')
  })

  test('turning the bot off goes back to idle and stops polling', async () => {
    const { bot, tg, world } = await running()
    world.patchSettings({ enabled: false, updatedAt: new Date(T0).toISOString() })
    await bot.tick()
    await bot.pollOnce()
    expect(tg.of('getUpdates')).toEqual([])
    expect(world.poller?.state).toBe('idle')
  })
})

// --- configuring ----------------------------------------------------------------------

describe('poller: configuring', () => {
  test('getMe, setMySettings, setMyCommands (default + ru), setChatMenuButton web_app', async () => {
    const { bot, tg, world } = setup()
    await bot.tick()
    const methods = tg.calls.map((call) => call.method)
    expect(methods.slice(0, 5)).toEqual([
      'getMe',
      'setMySettings',
      'setMyCommands',
      'setMyCommands',
      'setChatMenuButton',
    ])
    expect(tg.of('setMySettings')[0]?.params).toEqual({
      has_topics_enabled: true,
      allows_users_to_create_topics: false,
      has_topic_sidebar: true,
    })
    const [defaults, ru] = tg.of('setMyCommands')
    expect(defaults?.params.language_code).toBeUndefined()
    expect((defaults?.params.commands as unknown[] | undefined)?.length).toBeGreaterThan(0)
    expect(ru?.params.language_code).toBe('ru')
    const menu = tg.of('setChatMenuButton')[0]?.params.menu_button as Record<string, unknown>
    expect(menu.type).toBe('web_app')
    expect(typeof menu.text).toBe('string')
    expect(menu.web_app).toEqual({ url: BASE_URL })
    expect(world.poller?.state).toBe('running')
    expect(world.poller?.detail).toBeNull()
  })

  test('without publicBaseUrl the menu button is {type: default}', async () => {
    const { bot, tg } = setup({ publicBaseUrl: null })
    await bot.tick()
    expect(tg.of('setChatMenuButton')[0]?.params.menu_button).toEqual({ type: 'default' })
  })

  test('menuButton commands: the menu button is {type: commands}, with or without a URL', async () => {
    for (const publicBaseUrl of [BASE_URL, null]) {
      const { bot, tg } = setup({ menuButton: 'commands', publicBaseUrl })
      await bot.tick()
      expect(tg.of('setChatMenuButton').map((c) => c.params.menu_button)).toEqual([
        { type: 'commands' },
      ])
    }
  })

  test('menuButton app with a URL is the web_app launcher; without one, {type: default}', async () => {
    const withUrl = setup({ menuButton: 'app' })
    await withUrl.bot.tick()
    expect(withUrl.tg.of('setChatMenuButton').map((c) => c.params.menu_button)).toEqual([
      { type: 'web_app', text: 'agentoo', web_app: { url: BASE_URL } },
    ])
    const noUrl = setup({ menuButton: 'app', publicBaseUrl: null })
    await noUrl.bot.tick()
    expect(noUrl.tg.of('setChatMenuButton').map((c) => c.params.menu_button)).toEqual([
      { type: 'default' },
    ])
  })

  test('changing menuButton (with the updatedAt bump a write makes) is re-applied on the next tick', async () => {
    const { bot, tg, world } = setup()
    await bot.tick()
    world.patchSettings({ menuButton: 'commands', updatedAt: new Date(T0 + 7).toISOString() })
    await bot.tick()
    world.patchSettings({ menuButton: 'app', updatedAt: new Date(T0 + 8).toISOString() })
    await bot.tick()
    expect(tg.of('setChatMenuButton').map((c) => c.params.menu_button)).toEqual([
      { type: 'web_app', text: 'agentoo', web_app: { url: BASE_URL } },
      { type: 'commands' },
      { type: 'web_app', text: 'agentoo', web_app: { url: BASE_URL } },
    ])
  })

  test('/app is the last entry of both the default and the ru command lists', async () => {
    const { bot, tg } = setup()
    await bot.tick()
    const [defaults, ru] = tg.of('setMyCommands')
    const names = (call: typeof defaults) =>
      ((call?.params.commands ?? []) as { command: string }[]).map((c) => c.command)
    expect(names(defaults)).toEqual(['new', 'sessions', 'help', 'app'])
    expect(names(ru)).toEqual(['new', 'sessions', 'help', 'app'])
    for (const call of [defaults, ru]) {
      const app = (call?.params.commands as { command: string; description: string }[]).at(-1)
      expect(app?.description.length).toBeGreaterThan(0)
    }
  })

  test('a failing setMySettings is recorded in the state detail and is not fatal', async () => {
    const { bot, tg, world } = setup()
    tg.fail('setMySettings', { code: 400, description: 'Bad Request: method not found' })
    await bot.tick()
    expect(world.poller?.state).toBe('running')
    expect(world.poller?.detail).toContain('setMySettings')
    await bot.pollOnce()
    expect(tg.of('getUpdates')).toHaveLength(1)
    expect(world.poller?.state).toBe('running')
    expect(world.poller?.detail).toContain('setMySettings')
  })

  test('reconfigures when updatedAt changes, and only then', async () => {
    const { bot, tg, world } = setup()
    await bot.tick()
    await bot.tick()
    expect(tg.of('getMe')).toHaveLength(1)
    world.patchSettings({ updatedAt: new Date(T0 + 5).toISOString(), publicBaseUrl: null })
    await bot.tick()
    expect(tg.of('getMe')).toHaveLength(2)
    expect(tg.of('setChatMenuButton')[1]?.params.menu_button).toEqual({ type: 'default' })
  })

  test('an invalid token (401 on getMe) is state error, and is not retried until settings change', async () => {
    const { bot, tg, world, clock } = setup()
    tg.fail('getMe', { code: 401, description: 'Unauthorized' }, 10)
    await bot.tick()
    expect(world.poller?.state).toBe('error')
    await clock.advance(120_000)
    await bot.tick()
    expect(tg.of('getMe')).toHaveLength(1)
    await bot.pollOnce()
    expect(tg.of('getUpdates')).toHaveLength(0)
    world.patchSettings({ updatedAt: new Date(T0 + 1).toISOString() })
    await bot.tick()
    expect(tg.of('getMe')).toHaveLength(2)
  })

  test('the token is never written into the state detail', async () => {
    const { bot, tg, world } = setup()
    tg.fail('getMe', { code: 500, description: `Internal error for /bot${TOKEN}/getMe` })
    await bot.tick()
    expect(world.poller?.state).toBe('error')
    expect(world.poller?.detail ?? '').not.toContain(TOKEN.split(':')[1] as string)
  })
})

describe('poller: run and stop', () => {
  test('run() returns after stop(), and the state says the process stopped', async () => {
    const { bot, world, clock, tg } = setup()
    tg.setLongPoll(true)
    const run = bot.run()
    // The poll loop naps 500 ms while the first tick is still configuring.
    await clock.advance(1_000)
    expect(world.poller?.state).toBe('running')
    expect(tg.of('getUpdates').length).toBeGreaterThan(0)
    await bot.stop()
    await clock.advance(60_000)
    await run
    expect(world.poller?.state).toBe('idle')
    expect(world.poller?.detail).toBe('The bot process stopped.')
    const polls = tg.of('getUpdates').length
    await clock.advance(60_000)
    expect(tg.of('getUpdates')).toHaveLength(polls)
  })
})

// --- polling ---------------------------------------------------------------------------

describe('poller: getUpdates', () => {
  test('offset = lastUpdateId + 1, timeout 50, allowed_updates exactly the three kinds', async () => {
    const s = setup()
    s.world.poller = {
      botId: BOT_ID,
      lastUpdateId: 41,
      state: 'idle',
      detail: null,
      heartbeatAt: null,
      allowlistSnapshot: [ALICE.id],
    }
    await s.bot.tick()
    await s.bot.pollOnce()
    expect(s.tg.of('getUpdates')[0]?.params).toEqual({
      offset: 42,
      timeout: 50,
      allowed_updates: ['message', 'callback_query', 'stopped_message_generation'],
    })
  })

  test('a changed botId resets lastUpdateId (no offset carried over from another bot)', async () => {
    const s = setup()
    s.world.poller = {
      botId: 999,
      lastUpdateId: 77,
      state: 'idle',
      detail: null,
      heartbeatAt: null,
      allowlistSnapshot: [ALICE.id],
    }
    await s.bot.tick()
    expect(s.world.poller?.botId).toBe(BOT_ID)
    expect(s.world.poller?.lastUpdateId).toBeNull()
    await s.bot.pollOnce()
    expect(s.tg.of('getUpdates')[0]?.params.offset).toBeUndefined()
  })

  test('lastUpdateId is stored before the update is handled, so a throwing handler is not replayed', async () => {
    const { bot, tg, world } = await running()
    tg.queueUpdates(update(42, { message: message(ALICE, { text: 'hello' }) }))
    world.failNext('bindings.isAllowed', new Error('database went away'))
    await bot.pollOnce()
    await bot.idle()
    const stored = world.calls.findIndex(
      (call) =>
        call.fn === 'settings.writePollerState' &&
        (call.args[0] as { lastUpdateId?: number }).lastUpdateId === 42,
    )
    const handled = world.calls.findIndex((call) => call.fn === 'bindings.isAllowed')
    expect(stored).toBeGreaterThanOrEqual(0)
    expect(handled).toBeGreaterThan(stored)
    await bot.pollOnce()
    expect(tg.of('getUpdates')[1]?.params.offset).toBe(43)
    expect(world.poller?.lastUpdateId).toBe(42)
  })

  test('no handler starts until the offset write has completed', async () => {
    const { bot, tg, world } = await running()
    tg.queueUpdates(update(44, { message: message(ALICE, { text: '/help' }) }))
    const release = world.gate(
      'settings.writePollerState',
      (args) => (args[0] as { lastUpdateId?: number }).lastUpdateId === 44,
    )
    const polling = bot.pollOnce()
    await flush()
    expect(world.callsOf('settings.writePollerState').length).toBeGreaterThan(0)
    expect(world.callsOf('bindings.isAllowed')).toEqual([])
    expect(tg.sends()).toEqual([])
    release()
    await polling
    await bot.idle()
    expect(world.callsOf('bindings.isAllowed')).toHaveLength(1)
    expect(tg.of('sendMessage')).toHaveLength(1)
  })

  test('an offset that could not be stored is not handled, and is offered again', async () => {
    const { bot, tg, world, clock } = await running()
    tg.queueUpdates(update(45, { message: message(ALICE, { text: '/help' }) }))
    world.failNext('settings.writePollerState', new Error('db down'))
    const polling = bot.pollOnce()
    await clock.advance(5_000)
    await polling
    await bot.idle()
    expect(world.callsOf('bindings.isAllowed')).toEqual([])
    expect(tg.sends()).toEqual([])
    await bot.pollOnce()
    expect(tg.of('getUpdates')[1]?.params.offset).toBeUndefined()
  })

  test('updates dated before enabledAt are dropped, and the offset still advances', async () => {
    const { bot, tg, world } = await running({ enabledAt: new Date(T0).toISOString() })
    tg.queueUpdates(
      update(10, { message: message(ALICE, { text: 'old', date: Math.floor(T0 / 1000) - 60 }) }),
    )
    await bot.pollOnce()
    await bot.idle()
    expect(world.callsOf('bindings.isAllowed')).toEqual([])
    expect(tg.sends()).toEqual([])
    expect(world.poller?.lastUpdateId).toBe(10)
  })

  test('409 from getUpdates is state conflict, with a backoff', async () => {
    const { bot, tg, world, clock } = await running()
    tg.fail('getUpdates', { code: 409, description: 'Conflict: terminated by other getUpdates' })
    const polling = bot.pollOnce()
    await clock.advance(0)
    expect(world.poller?.state).toBe('conflict')
    expect(clock.pendingTimers().some((ms) => ms >= 10_000)).toBe(true)
    await clock.advance(30_000)
    await polling
    await bot.pollOnce()
    expect(world.poller?.state).toBe('running')
  })

  test('401 from getUpdates (token revoked) is state error', async () => {
    const { bot, tg, world, clock } = await running()
    tg.fail('getUpdates', { code: 401, description: 'Unauthorized' })
    const polling = bot.pollOnce()
    await clock.advance(0)
    expect(world.poller?.state).toBe('error')
    await clock.advance(30_000)
    await polling
  })

  test('an update the bot cannot parse still advances the offset', async () => {
    const { bot, tg, world } = await running()
    tg.queueUpdates({ update_id: 50, message: { nonsense: true } }, { update_id: 51 })
    await bot.pollOnce()
    await bot.idle()
    expect(world.poller?.lastUpdateId).toBe(51)
    await bot.pollOnce()
    expect(tg.of('getUpdates')[1]?.params.offset).toBe(52)
  })
})

// --- access control ----------------------------------------------------------------------

describe('access control', () => {
  test('a non-allowlisted user: zero sends, zero service writes, offset advances', async () => {
    const { bot, tg, world } = await running()
    tg.queueUpdates(
      update(60, { message: message(MALLORY, { text: '/new Take over' }) }),
      update(61, { message: message(MALLORY, { text: '/sessions' }) }),
      update(62, { message: message(MALLORY, { text: 'hi', thread: 501 }) }),
      update(63, { message: message(MALLORY, { text: '/help' }) }),
    )
    await bot.pollOnce()
    await bot.idle()
    expect(tg.sends()).toEqual([])
    expect(nonOffsetWrites(world)).toEqual([])
    expect(world.callsOf('projects.listProjects')).toEqual([])
    expect(world.poller?.lastUpdateId).toBe(63)
  })

  test("a non-allowlisted user's /app, in the lobby or a topic: nothing at all", async () => {
    const { bot, tg, world } = await running()
    world.topics.set('t', topicRow({ id: 't', chatId: MALLORY.id, messageThreadId: 501 }))
    tg.queueUpdates(
      update(64, { message: message(MALLORY, { text: '/app' }) }),
      update(65, { message: message(MALLORY, { text: '/app', thread: 501 }) }),
    )
    await bot.pollOnce()
    await bot.idle()
    expect(tg.sends()).toEqual([])
    expect(nonOffsetWrites(world)).toEqual([])
    expect(world.callsOf('sessions.getSessionLocation')).toEqual([])
    expect(world.callsOf('bindings.findByThread')).toEqual([])
    expect(world.poller?.lastUpdateId).toBe(65)
  })

  test('an allowlisted user in a group, supergroup or channel: zero sends, zero writes', async () => {
    const { bot, tg, world } = await running()
    world.topics.set('t', topicRow({ id: 't', chatId: -1001, messageThreadId: 5 }))
    tg.queueUpdates(
      update(70, {
        message: message(ALICE, { text: '/new X', chat: { id: -100, type: 'group' } }),
      }),
      update(71, {
        message: message(ALICE, {
          text: 'do it',
          thread: 5,
          chat: { id: -1001, type: 'supergroup' },
        }),
      }),
      update(72, {
        message: message(ALICE, { text: '/sessions', chat: { id: -1002, type: 'channel' } }),
      }),
      // A "private" chat whose id is not the sender's: not a conversation with this user.
      update(73, {
        message: message(ALICE, { text: '/new Y', chat: { id: MALLORY.id, type: 'private' } }),
      }),
    )
    await bot.pollOnce()
    await bot.idle()
    expect(tg.sends()).toEqual([])
    expect(nonOffsetWrites(world)).toEqual([])
    expect(world.poller?.lastUpdateId).toBe(73)
  })

  test('a callback_query from a non-allowlisted user does nothing (not even an answer)', async () => {
    const { bot, tg, world } = await running()
    const topic = topicRow({ chatId: ALICE.id, messageThreadId: 5 })
    world.topics.set(topic.id, topic)
    tg.queueUpdates(
      update(80, callback(MALLORY, `m:${topic.id}:q`)),
      update(81, callback(MALLORY, 'np:abcdefgh:0')),
      // Alice's own button, pressed where the message is not in her private chat.
      update(82, callback(ALICE, `m:${topic.id}:q`, { chatId: -100 })),
    )
    await bot.pollOnce()
    await bot.idle()
    expect(tg.sends()).toEqual([])
    expect(nonOffsetWrites(world)).toEqual([])
    expect(world.topics.get(topic.id)?.mode).toBe('auto')
  })

  test('stopped_message_generation for a chat that is not allowlisted does nothing', async () => {
    const { bot, tg, world } = await running()
    world.sessions.set(
      SESSION_ID,
      sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, status: 'running' }),
    )
    world.topics.set('t1', topicRow({ id: 't1', chatId: MALLORY.id, messageThreadId: 9 }))
    tg.queueUpdates(
      update(90, {
        stopped_message_generation: { chat: { id: MALLORY.id }, message_thread_id: 9, draft_id: 5 },
      }),
      update(91, {
        stopped_message_generation: { chat: { id: -100123 }, message_thread_id: 9, draft_id: 5 },
      }),
    )
    await bot.pollOnce()
    await bot.idle()
    expect(world.callsOf('sessions.interruptSession')).toEqual([])
    expect(tg.sends()).toEqual([])
    expect(nonOffsetWrites(world)).toEqual([])
  })

  test('an allowlisted user is touched with display name and language code', async () => {
    const { bot, tg, world } = await running()
    tg.queueUpdates(update(100, { message: message(ALICE, { text: '/help' }) }))
    await bot.pollOnce()
    await bot.idle()
    expect(world.callsOf('bindings.touchUser').map((call) => call.args)).toEqual([
      [ALICE.id, { displayName: 'Alice Liddell (@alice)', languageCode: 'en' }],
    ])
    expect(tg.of('sendMessage')).toHaveLength(1)
  })
})
