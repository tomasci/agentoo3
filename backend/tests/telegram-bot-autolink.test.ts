// Auto-linking new sessions into Telegram topics (autolink.ts, link.ts) and the
// notes that tie a compacted session to its result (compaction-links.ts),
// driven through createBot end to end: the supervisor's tick runs the scan, the
// fake Bot API records every call, the in-memory services hold sessions,
// automation runs, compactions and the poller's watermarks, and the clock is
// virtual, so the 15 s grace, the retry schedule and the 10 min hold are
// stepped rather than waited.

import { describe, expect, test } from 'bun:test'
import './setup-env'
import type { TelegramUser } from '../src/features/telegram/bindings'
import { t } from '../src/features/telegram/i18n'
import { createBot } from '../src/features/telegram/poller'
import { DEFAULT_POLLER_STATE, type PollerState } from '../src/features/telegram/settings'
import {
  ALICE,
  BORIS,
  BOT_USERNAME,
  buttonsOf,
  callback,
  createFakeClock,
  createFakeTelegram,
  createWorld,
  type FakeClock,
  type FakeTelegram,
  MALLORY,
  message,
  messageDto,
  PROJECT_ID,
  PROJECT2_ID,
  projectDto,
  recordingLog,
  seededRandom,
  sessionDto,
  T0,
  type TgCall,
  topicRow,
  update,
  userRow,
  type World,
} from './telegram-bot-harness'

// Ordered ids: (createdAt, id) is the scan's order, so these sort as numbered.
const S1 = '10000000-0000-4000-8000-000000000001'
const S2 = '10000000-0000-4000-8000-000000000002'
const S3 = '10000000-0000-4000-8000-000000000003'
const S4 = '10000000-0000-4000-8000-000000000004'
const SRC = '20000000-0000-4000-8000-000000000001'
const RES = '20000000-0000-4000-8000-000000000002'
const RES2 = '20000000-0000-4000-8000-000000000003'
const C1 = '30000000-0000-4000-8000-000000000001'
const C2 = '30000000-0000-4000-8000-000000000002'
const NIL = '00000000-0000-0000-0000-000000000000'

/** When the opted-in users switched auto-linking on: a minute before the bot starts. */
const SINCE = new Date(T0 - 60_000)
const ON: Partial<TelegramUser> = { autoLink: true, autoLinkSince: SINCE }

function startBot(world: World, tg: FakeTelegram, clock: FakeClock) {
  const log = recordingLog()
  const bot = createBot({
    services: world.services,
    createClient: (token) => tg.client(token),
    clock,
    log,
    random: seededRandom(),
  })
  /** Moves the clock to `ms` (absolute) and runs one supervisor pass. */
  const tickAt = async (ms: number) => {
    if (ms > clock.now()) await clock.advance(ms - clock.now())
    await bot.tick()
    await bot.idle()
  }
  /** One supervisor pass every `step` ms from now through `until` (absolute). */
  const tickThrough = async (until: number, step = 5_000) => {
    while (clock.now() + step <= until) await tickAt(clock.now() + step)
  }
  let nextUpdate = 1
  const deliver = async (...bodies: Record<string, unknown>[]) => {
    tg.queueUpdates(...bodies.map((body) => update(nextUpdate++, body)))
    await bot.pollOnce()
    await bot.idle()
  }
  return { bot, log, tickAt, tickThrough, deliver }
}

async function running(
  opts: {
    alice?: Partial<TelegramUser> | null
    boris?: Partial<TelegramUser> | null
    poller?: PollerState | null
    before?: (world: World) => void
  } = {},
) {
  const clock = createFakeClock()
  const tg = createFakeTelegram(clock)
  const world = createWorld({ now: () => clock.now() })
  world.projects.push(
    projectDto({ id: PROJECT_ID, name: 'Web' }),
    projectDto({ id: PROJECT2_ID, name: 'Api' }),
  )
  if (opts.alice !== null)
    world.users.set(ALICE.id, userRow(ALICE.id, { languageCode: 'en', ...ON, ...opts.alice }))
  if (opts.boris !== null)
    world.users.set(BORIS.id, userRow(BORIS.id, { languageCode: 'ru', ...opts.boris }))
  if (opts.poller !== undefined) world.poller = opts.poller
  opts.before?.(world)
  const started = startBot(world, tg, clock)
  await started.bot.tick()
  expect(world.poller?.state).toBe('running')
  return { clock, tg, world, ...started }
}

type S = Awaited<ReturnType<typeof running>>

function addSession(
  world: World,
  id: string,
  p: { createdAt: number; projectId?: string; title?: string | null; status?: 'idle' | 'running' },
) {
  world.sessions.set(
    id,
    sessionDto({
      id,
      projectId: p.projectId ?? PROJECT_ID,
      title: p.title ?? null,
      status: p.status ?? 'idle',
      createdAt: new Date(p.createdAt).toISOString(),
    }),
  )
}

const topicsIn = (tg: FakeTelegram, chatId: number): string[] =>
  tg
    .of('createForumTopic')
    .filter((c) => c.params.chat_id === chatId)
    .map((c) => String(c.params.name))
const inThread = (tg: FakeTelegram, chatId: number, thread: number): TgCall[] =>
  tg
    .of('sendMessage')
    .filter((c) => c.params.chat_id === chatId && c.params.message_thread_id === thread)
const textOf = (call: TgCall | undefined) => String(call?.params.text ?? '')
const boundIn = (world: World, chatId: number) =>
  [...world.topics.values()].filter((x) => x.chatId === chatId).map((x) => x.sessionId)
const warns = (s: S) => s.log.lines.filter((l) => l.level === 'warn' || l.level === 'error')
const anchor = (thread: number, label: string) =>
  `<a href="https://t.me/${BOT_USERNAME}/${thread}">${label}</a>`

// --- the grace period and who gets a topic -----------------------------------------------

describe('auto-link: when and for whom', () => {
  test('a new session is linked 15 s after it was created, not a millisecond sooner', async () => {
    const s = await running()
    addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'One' })

    await s.tickAt(T0 + 1_000 + 14_999)
    expect(s.tg.of('createForumTopic')).toEqual([])

    await s.tickAt(T0 + 1_000 + 15_000)
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · One'])
    expect(boundIn(s.world, ALICE.id)).toEqual([S1])
    const hello = inThread(s.tg, ALICE.id, 500)
    expect(hello).toHaveLength(1)
    expect(textOf(hello[0])).toContain(
      t('en', 'topic.autoLinked', { project: 'Web', session: 'One' }),
    )
    // Boris has auto-linking off: nothing in his chat.
    expect(topicsIn(s.tg, BORIS.id)).toEqual([])
    expect(s.world.poller?.sessionWatermark).toEqual({
      createdAt: new Date(T0 + 1_000).toISOString(),
      id: S1,
    })
    expect(warns(s)).toEqual([])
  })

  test('sessions created before the switch-on are never linked; one created at that instant is', async () => {
    const since = T0 + 5_000
    const s = await running({ alice: { autoLinkSince: new Date(since) } })
    addSession(s.world, S1, { createdAt: since - 1, title: 'Before' })
    addSession(s.world, S2, { createdAt: since, title: 'At' })
    await s.tickThrough(T0 + 60_000)
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · At'])
  })

  test('an unreachable user and a user who did not opt in get nothing', async () => {
    const s = await running({ alice: { unreachableAt: new Date(T0 - 1_000) } })
    addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'One' })
    await s.tickThrough(T0 + 60_000)
    expect(s.tg.of('createForumTopic')).toEqual([])
    expect(s.world.callsOf('bindings.bindTopic')).toEqual([])
  })

  test('a session created from Telegram (/new) in that chat is not linked a second time', async () => {
    const s = await running()
    await s.tickAt(T0 + 1_000)
    await s.deliver({ message: message(ALICE, { text: '/new From phone' }) })
    const picker = s.tg.of('sendMessage').at(-1)
    const web = buttonsOf(picker?.params ?? {}).find((b) => b.text === 'Web')
    if (!web?.callback_data) throw new Error('no Web button in the /new picker')
    await s.deliver(callback(ALICE, web.callback_data, { messageId: 1000 }))
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · From phone'])
    const created = [...s.world.sessions.values()].find((x) => x.title === 'From phone')
    expect(created?.createdAt).toBe(new Date(T0 + 1_000).toISOString())

    await s.tickThrough(T0 + 60_000)
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · From phone'])
    expect(s.world.callsOf('bindings.bindTopic')).toHaveLength(1)
    const autoText = t('en', 'topic.autoLinked', { project: 'Web', session: 'From phone' })
    expect(s.tg.of('sendMessage').some((c) => textOf(c).includes(autoText))).toBe(false)
    // The scan did look at it and moved past it.
    expect(s.world.poller?.sessionWatermark?.id).toBe(created?.id)
  })

  test('two opted-in users each get their own topic, in their own language', async () => {
    const s = await running({ boris: ON })
    addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'One' })
    await s.tickAt(T0 + 20_000)
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · One'])
    expect(topicsIn(s.tg, BORIS.id)).toEqual(['Web · One'])
    expect(boundIn(s.world, ALICE.id)).toEqual([S1])
    expect(boundIn(s.world, BORIS.id)).toEqual([S1])
    const borisThread = s.tg.of('createForumTopic').findIndex((c) => c.params.chat_id === BORIS.id)
    const hello = inThread(s.tg, BORIS.id, 500 + borisThread)
    expect(textOf(hello[0])).toContain(
      t('ru', 'topic.autoLinked', { project: 'Web', session: 'One' }),
    )
  })

  test('a session an automation made: skipped without autoLinkAutomations, linked with it', async () => {
    const s = await running({ boris: { ...ON, autoLinkAutomations: true } })
    addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'Nightly' })
    s.world.automationRuns.push({
      projectId: PROJECT_ID,
      sessionId: S1,
      status: 'dispatched',
      startedAt: new Date(T0 + 900),
    })
    await s.tickThrough(T0 + 60_000)
    expect(topicsIn(s.tg, ALICE.id)).toEqual([])
    expect(topicsIn(s.tg, BORIS.id)).toEqual(['Web · Nightly'])
    expect(s.world.poller?.sessionWatermark?.id).toBe(S1)
  })

  test('a running turn in an auto-linked session gets its live status message', async () => {
    const s = await running()
    addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'Busy', status: 'running' })
    s.world.openPrompts.set(S1, 0)
    s.world.maxSeq.set(S1, 1)
    s.world.transcripts.set(S1, [
      messageDto(S1, 0, 'prompt', { text: 'go' }, { createdAt: new Date(T0 + 2_000).toISOString() }),
      messageDto(
        S1,
        1,
        'assistant',
        {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 'x1', name: 'Read', input: { file_path: 'a.ts' } }] },
        },
        { createdAt: new Date(T0 + 3_000).toISOString() },
      ),
    ])
    await s.tickAt(T0 + 20_000)
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · Busy'])
    const status = inThread(s.tg, ALICE.id, 500).filter((c) => c.params.disable_notification === true)
    expect(status).toHaveLength(1)
    expect(textOf(status[0])).toContain('Read a.ts')
    const topic = [...s.world.topics.values()].find((x) => x.sessionId === S1)
    expect(topic?.statusMessageId).not.toBeNull()
    expect(s.world.callsOf('bindings.rewindToOpenTurns')).toHaveLength(1)
  })
})

// --- the hold for an automation that has not recorded its session yet ----------------------

describe('auto-link: held while an automation of the project is still dispatching', () => {
  function dispatching(world: World, projectId = PROJECT_ID, startedAt = T0 + 500) {
    const run = {
      projectId,
      sessionId: null as string | null,
      status: 'dispatching' as 'dispatching' | 'dispatched' | 'failed',
      startedAt: new Date(startedAt),
    }
    world.automationRuns.push(run)
    return run
  }

  test('the session and everything after it wait; it turns out to be the automation’s and is skipped', async () => {
    const s = await running({ boris: { ...ON, autoLinkAutomations: true } })
    const run = dispatching(s.world)
    addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'Maybe auto' })
    addSession(s.world, S2, { createdAt: T0 + 2_000, projectId: PROJECT2_ID, title: 'Other' })

    await s.tickThrough(T0 + 120_000)
    expect(s.tg.of('createForumTopic')).toEqual([])
    // Nothing passed: the watermark has not moved past the start.
    expect(s.world.poller?.sessionWatermark).toEqual({ createdAt: new Date(T0).toISOString(), id: NIL })

    run.sessionId = S1
    run.status = 'dispatched'
    await s.tickAt(T0 + 125_000)
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Api · Other'])
    expect(topicsIn(s.tg, BORIS.id)).toEqual(['Web · Maybe auto', 'Api · Other'])
    expect(s.world.poller?.sessionWatermark?.id).toBe(S2)
  })

  test('a run of another project does not hold the session', async () => {
    const s = await running()
    dispatching(s.world, PROJECT2_ID)
    addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'One' })
    await s.tickAt(T0 + 16_000)
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · One'])
  })

  test('a run that started after the session was created does not hold it', async () => {
    const s = await running()
    dispatching(s.world, PROJECT_ID, T0 + 1_001)
    addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'One' })
    await s.tickAt(T0 + 16_000)
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · One'])
  })

  test('the hold ends 10 minutes after creation, and the session is linked as an ordinary one', async () => {
    const s = await running()
    dispatching(s.world)
    addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'Orphan' })
    await s.tickThrough(T0 + 60_000)
    await s.tickAt(T0 + 1_000 + 600_000 - 1)
    expect(s.tg.of('createForumTopic')).toEqual([])
    await s.tickAt(T0 + 1_000 + 600_000)
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · Orphan'])
  })
})

// --- failures --------------------------------------------------------------------------------

describe('auto-link: failures', () => {
  test('a transient failure is retried at +5, +10, +20, +40 s, given up after the 5th; the next session links in that same pass', async () => {
    const s = await running()
    addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'One' })
    addSession(s.world, S2, { createdAt: T0 + 2_000, title: 'Two' })
    s.tg.fail(
      'createForumTopic',
      { code: 500, description: 'Internal Server Error' },
      99,
      (p) => p.name === 'Web · One',
    )

    await s.tickThrough(T0 + 200_000)
    const tries = s.tg.of('createForumTopic').filter((c) => c.params.name === 'Web · One')
    // Ticks every 5 s; first eligible at T0+16 s, so the first pass that sees it is T0+20 s.
    expect(tries.map((c) => c.at - T0)).toEqual([20_000, 25_000, 35_000, 55_000, 95_000])
    const two = s.tg.of('createForumTopic').filter((c) => c.params.name === 'Web · Two')
    expect(two.map((c) => c.at - T0)).toEqual([95_000])
    expect(boundIn(s.world, ALICE.id)).toEqual([S2])
    expect(s.world.poller?.sessionWatermark?.id).toBe(S2)
    expect(
      s.log.lines.filter((l) => l.level === 'warn' && l.message.includes(`Giving up on linking session ${S1} after 5 tries`)),
    ).toHaveLength(1)
  })

  test('while a session waits for its retry, the watermark stays before it', async () => {
    const s = await running()
    addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'One' })
    addSession(s.world, S2, { createdAt: T0 + 2_000, title: 'Two' })
    s.tg.fail('createForumTopic', { code: 500, description: 'Internal Server Error' }, 1, (p) => p.name === 'Web · One')
    await s.tickAt(T0 + 20_000)
    expect(s.world.poller?.sessionWatermark).toEqual({ createdAt: new Date(T0).toISOString(), id: NIL })
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · One'])
    await s.tickAt(T0 + 25_000)
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · One', 'Web · One', 'Web · Two'])
    expect(boundIn(s.world, ALICE.id)).toEqual([S1, S2])
    expect(s.world.poller?.sessionWatermark?.id).toBe(S2)
  })

  test('the welcome fails once after the topic was made: the retry still introduces the topic and shows the running turn', async () => {
    const s = await running()
    addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'Busy', status: 'running' })
    s.world.openPrompts.set(S1, 0)
    s.world.maxSeq.set(S1, 0)
    s.world.transcripts.set(S1, [
      messageDto(S1, 0, 'prompt', { text: 'go' }, { createdAt: new Date(T0 + 2_000).toISOString() }),
    ])
    s.tg.fail('sendMessage', { code: 500, description: 'Internal Server Error' }, 1, (p) => p.message_thread_id === 500)
    await s.tickThrough(T0 + 120_000)
    // One topic, not a second one per retry.
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · Busy'])
    const intro = t('en', 'topic.autoLinked', { project: 'Web', session: 'Busy' })
    // The fake records refused calls too: one refused intro plus exactly one delivered.
    expect(inThread(s.tg, ALICE.id, 500).filter((c) => textOf(c).includes(intro))).toHaveLength(2)
    const status = inThread(s.tg, ALICE.id, 500).filter((c) => c.params.disable_notification === true)
    expect(status.length).toBeGreaterThanOrEqual(1)
  })

  for (const [label, fail] of [
    ['403 (blocked)', { code: 403, description: 'Forbidden: bot was blocked by the user' }],
    ['400 chat not found', { code: 400, description: 'Bad Request: chat not found' }],
  ] as const) {
    test(`${label}: the user is marked unreachable, not retried, and skipped from then on`, async () => {
      const s = await running({ boris: ON })
      addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'One' })
      s.tg.fail('createForumTopic', fail, 1, (p) => p.chat_id === ALICE.id)
      await s.tickAt(T0 + 20_000)
      expect(s.world.callsOf('bindings.markUnreachable').map((c) => c.args)).toEqual([[ALICE.id]])
      expect(s.world.users.get(ALICE.id)?.unreachableAt).not.toBeNull()
      expect(s.world.poller?.sessionWatermark?.id).toBe(S1)

      addSession(s.world, S2, { createdAt: T0 + 30_000, title: 'Two' })
      await s.tickThrough(T0 + 120_000)
      expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · One'])
      // Boris is unaffected.
      expect(topicsIn(s.tg, BORIS.id)).toEqual(['Web · One', 'Web · Two'])
      expect(s.log.lines.some((l) => l.message.includes('Giving up'))).toBe(false)
    })
  }

  test('a pass stops starting sessions after 20 s; the rest go in the next pass', async () => {
    const s = await running()
    addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'One' })
    addSession(s.world, S2, { createdAt: T0 + 2_000, title: 'Two' })
    // A 25 s flood-control wait, served in the chat's queue, inside the pass.
    s.tg.fail(
      'createForumTopic',
      { code: 429, description: 'Too Many Requests: retry after 25', parameters: { retry_after: 25 } },
      1,
      (p) => p.name === 'Web · One',
    )
    await s.clock.advance(19_000)
    const pass = s.bot.tick()
    await s.clock.advance(30_000)
    await pass
    await s.bot.idle()
    expect(boundIn(s.world, ALICE.id)).toEqual([S1])
    expect(s.world.poller?.sessionWatermark?.id).toBe(S1)
    await s.tickAt(s.clock.now() + 5_000)
    expect(boundIn(s.world, ALICE.id)).toEqual([S1, S2])
  })
})

// --- restarts and the watermark -------------------------------------------------------------

describe('auto-link: restarts', () => {
  test('sessions created while the bot was down are each linked exactly once after it comes back', async () => {
    const s = await running()
    addSession(s.world, S1, { createdAt: T0 + 1_000, title: 'Before stop' })
    await s.tickAt(T0 + 20_000)
    await s.bot.stop()

    addSession(s.world, S2, { createdAt: T0 + 40_000, title: 'Down A' })
    // Two in the same millisecond: (createdAt, id) keeps them apart.
    addSession(s.world, S3, { createdAt: T0 + 50_000, title: 'Down B' })
    addSession(s.world, S4, { createdAt: T0 + 50_000, title: 'Down C' })
    await s.clock.advance(T0 + 300_000 - s.clock.now())

    const second = startBot(s.world, s.tg, s.clock)
    await second.tickAt(s.clock.now())
    await second.tickThrough(T0 + 400_000)
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · Before stop', 'Web · Down A', 'Web · Down B', 'Web · Down C'])
    expect(boundIn(s.world, ALICE.id)).toEqual([S1, S2, S3, S4])
    expect(s.world.poller?.sessionWatermark?.id).toBe(S4)
    await second.bot.stop()

    // A restart that lost the last watermark write replays; nothing is made twice.
    s.world.poller = { ...(s.world.poller as PollerState), sessionWatermark: { createdAt: new Date(T0).toISOString(), id: NIL } }
    const sendsBefore = s.tg.sends().length
    const third = startBot(s.world, s.tg, s.clock)
    await third.tickAt(s.clock.now() + 5_000)
    await third.tickThrough(s.clock.now() + 30_000)
    expect(s.tg.of('createForumTopic')).toHaveLength(4)
    expect(s.tg.sends().slice(sendsBefore).filter((c) => c.method !== 'sendChatAction')).toEqual([])
    expect(s.world.poller?.sessionWatermark?.id).toBe(S4)
    await third.bot.stop()
  })

  test('first run with no watermark: starts at now, nothing made before is linked', async () => {
    const s = await running({
      poller: null,
      before: (world) => {
        addSession(world, S1, { createdAt: T0 - 30_000, title: 'Old A' })
        addSession(world, S2, { createdAt: T0 - 1, title: 'Old B' })
        addSession(world, RES, { createdAt: T0 - 20_000, title: 'Old result' })
        addSession(world, SRC, { createdAt: T0 - 3_600_000, title: 'Src' })
        world.topics.set('t', topicRow({ chatId: ALICE.id, messageThreadId: 42, sessionId: SRC }))
        world.compactions.push({ id: C1, sourceSessionId: SRC, resultSessionId: RES, status: 'succeeded', finishedAt: new Date(T0 - 10_000) })
      },
    })
    expect(s.world.poller?.sessionWatermark).toEqual({ createdAt: new Date(T0).toISOString(), id: NIL })
    expect(s.world.poller?.compactionWatermark).toEqual({ finishedAt: new Date(T0).toISOString(), id: NIL })
    await s.tickThrough(T0 + 120_000)
    expect(s.tg.of('createForumTopic')).toEqual([])
    expect(inThread(s.tg, ALICE.id, 42)).toEqual([])
  })

  test('a poller row from before the watermarks keeps its update offset and gains both watermarks', async () => {
    const legacy = { ...DEFAULT_POLLER_STATE, botId: 123456, lastUpdateId: 41, state: 'running' } as Record<string, unknown>
    delete legacy.sessionWatermark
    delete legacy.compactionWatermark
    const s = await running({ poller: legacy as PollerState })
    await s.bot.pollOnce()
    expect(s.tg.of('getUpdates').at(-1)?.params.offset).toBe(42)
    expect(s.world.poller?.lastUpdateId).toBe(41)
    expect(s.world.poller?.sessionWatermark).toEqual({ createdAt: new Date(T0).toISOString(), id: NIL })
  })
})

// --- compaction -----------------------------------------------------------------------------

describe('compaction links', () => {
  /** SRC is an old session bound in Alice's chat (thread 42) and, if asked, Boris's
   * (thread 43); RES is its compaction's result, created after the bot started. */
  function compacted(world: World, p: { boris?: boolean; status?: 'succeeded' | 'running' } = {}) {
    addSession(world, SRC, { createdAt: T0 - 3_600_000, title: 'Source' })
    addSession(world, RES, { createdAt: T0 + 1_000, title: 'Compact' })
    world.topics.set('ta', topicRow({ id: 'ta', chatId: ALICE.id, messageThreadId: 42, sessionId: SRC }))
    if (p.boris)
      world.topics.set('tb', topicRow({ id: 'tb', chatId: BORIS.id, messageThreadId: 43, sessionId: SRC }))
    world.compactions.push({
      id: C1,
      sourceSessionId: SRC,
      resultSessionId: RES,
      status: p.status ?? 'succeeded',
      finishedAt: new Date(T0 + 3_000),
    })
  }

  test('auto-link on: the result gets one topic, and each topic links to the other', async () => {
    const s = await running()
    compacted(s.world)
    await s.tickThrough(T0 + 60_000)

    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · Compact'])
    const old = inThread(s.tg, ALICE.id, 42)
    expect(old.map(textOf)).toEqual([`Compacted into a new session → ${anchor(500, 'Web · Compact')}`])
    const fresh = inThread(s.tg, ALICE.id, 500).map(textOf)
    expect(fresh.filter((x) => x.startsWith('Continued from'))).toEqual([
      `Continued from → ${anchor(42, 'Web · Source')}`,
    ])
    expect(s.world.poller?.compactionWatermark).toEqual({ finishedAt: new Date(T0 + 3_000).toISOString(), id: C1 })
    expect(warns(s)).toEqual([])
  })

  test('auto-link off: a note with a button; the first tap makes the topic once; a second only links', async () => {
    const s = await running({ alice: { autoLink: false, autoLinkSince: null } })
    compacted(s.world)
    await s.tickThrough(T0 + 60_000)

    expect(s.tg.of('createForumTopic')).toEqual([])
    const note = inThread(s.tg, ALICE.id, 42)
    expect(note.map(textOf)).toEqual([t('en', 'compaction.intoNewOffer')])
    expect(buttonsOf(note[0]?.params ?? {})).toEqual([
      { text: t('en', 'btn.openCompacted'), callback_data: `ck:${RES}` },
    ])

    await s.deliver(callback(ALICE, `ck:${RES}`, { messageId: 4242, thread: 42 }))
    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual([t('en', 'toast.opening')])
    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · Compact'])
    expect(boundIn(s.world, ALICE.id).sort()).toEqual([SRC, RES].sort())
    const continued = () => inThread(s.tg, ALICE.id, 500).map(textOf).filter((x) => x.startsWith('Continued from'))
    expect(continued()).toEqual([`Continued from → ${anchor(42, 'Web · Source')}`])
    const edits = () => s.tg.of('editMessageText').filter((c) => c.params.message_id === 4242)
    expect(edits().map(textOf)).toEqual([`Compacted into a new session → ${anchor(500, 'Web · Compact')}`])

    await s.deliver(callback(ALICE, `ck:${RES}`, { messageId: 4242, thread: 42 }))
    expect(s.tg.of('createForumTopic')).toHaveLength(1)
    expect(s.world.callsOf('bindings.bindTopic')).toHaveLength(1)
    expect(continued()).toHaveLength(1)
    expect(edits().map(textOf).at(-1)).toContain(anchor(500, 'Web · Compact'))
    // Nothing more said in the old topic than the note itself.
    expect(inThread(s.tg, ALICE.id, 42)).toHaveLength(1)
  })

  test('forged and invalid taps create nothing', async () => {
    const s = await running({ alice: { autoLink: false, autoLinkSince: null } })
    compacted(s.world)
    // A compaction that has not succeeded (yet) has a result already recorded.
    addSession(s.world, RES2, { createdAt: T0 + 1_500, title: 'Half' })
    s.world.compactions.push({ id: C2, sourceSessionId: SRC, resultSessionId: RES2, status: 'running', finishedAt: null })
    await s.tickThrough(T0 + 60_000)
    s.tg.clear()

    // Boris is allowlisted but has no topic for the source in his chat.
    await s.deliver(callback(BORIS, `ck:${RES}`, { messageId: 1 }))
    // Not a compaction's result at all.
    await s.deliver(callback(ALICE, `ck:${S1}`, { messageId: 2 }))
    // A compaction that is still running.
    await s.deliver(callback(ALICE, `ck:${RES2}`, { messageId: 3 }))
    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text)).toEqual([
      t('ru', 'toast.failed'),
      t('en', 'toast.failed'),
      t('en', 'toast.failed'),
    ])
    // Not allowlisted: ignored outright. Malformed: answered, nothing else.
    await s.deliver(callback(MALLORY, `ck:${RES}`, { messageId: 4 }))
    await s.deliver(callback(ALICE, 'ck:not-a-uuid', { messageId: 5 }))
    await s.deliver(callback(ALICE, `ck:${RES}:extra`, { messageId: 6 }))
    expect(s.tg.of('answerCallbackQuery').map((c) => c.params.text ?? null)).toEqual([
      t('ru', 'toast.failed'),
      t('en', 'toast.failed'),
      t('en', 'toast.failed'),
      null,
      null,
    ])
    expect(s.tg.of('createForumTopic')).toEqual([])
    expect(s.tg.of('editMessageText')).toEqual([])
    expect(s.world.callsOf('bindings.bindTopic')).toEqual([])
  })

  test('a source bound in two chats: each gets the variant its own setting asks for', async () => {
    const s = await running()
    compacted(s.world, { boris: true })
    await s.tickThrough(T0 + 60_000)

    expect(topicsIn(s.tg, ALICE.id)).toEqual(['Web · Compact'])
    expect(inThread(s.tg, ALICE.id, 42).map(textOf)).toEqual([
      `Compacted into a new session → ${anchor(500, 'Web · Compact')}`,
    ])
    expect(topicsIn(s.tg, BORIS.id)).toEqual([])
    const borisNote = inThread(s.tg, BORIS.id, 43)
    expect(borisNote.map(textOf)).toEqual([t('ru', 'compaction.intoNewOffer')])
    expect(buttonsOf(borisNote[0]?.params ?? {}).map((b) => b.callback_data)).toEqual([`ck:${RES}`])
  })

  for (const on of [true, false]) {
    test(`the note is posted once per compaction across a restart (auto-link ${on ? 'on' : 'off'})`, async () => {
      const s = await running({ alice: on ? {} : { autoLink: false, autoLinkSince: null } })
      compacted(s.world)
      await s.tickThrough(T0 + 60_000)
      expect(inThread(s.tg, ALICE.id, 42)).toHaveLength(1)
      await s.bot.stop()

      const second = startBot(s.world, s.tg, s.clock)
      await second.tickAt(s.clock.now() + 5_000)
      await second.tickThrough(s.clock.now() + 120_000)
      expect(inThread(s.tg, ALICE.id, 42)).toHaveLength(1)
      expect(s.tg.of('createForumTopic')).toHaveLength(on ? 1 : 0)
      await second.bot.stop()
    })
  }

  test('auto-link on but the result predates the switch-on: the button variant, not a topic', async () => {
    const s = await running({ alice: { autoLinkSince: new Date(T0 + 2_000) } })
    compacted(s.world) // RES created at T0 + 1 s
    await s.tickThrough(T0 + 60_000)
    expect(s.tg.of('createForumTopic')).toEqual([])
    expect(inThread(s.tg, ALICE.id, 42).map(textOf)).toEqual([t('en', 'compaction.intoNewOffer')])
  })
})
