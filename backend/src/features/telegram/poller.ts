// The bot's main loop: reads its settings, keeps one long poll of Telegram
// open, and hands what arrives to inbound.ts.
//
// Two loops run side by side. The *tick* (every 5 s) is the supervisor: it
// writes the heartbeat, reads the settings, (re)configures the bot when they
// changed, and does the periodic upkeep (which sessions have topics, topics
// whose session was deleted, the allowlist, topics for newly created sessions).
// The *poll* loop is the worker: it long-polls for as long as there is a
// configuration to poll for. They only meet through `active`, so a slow
// Telegram during configuration never stops the heartbeat, and a settings
// change aborts a poll that is mid-flight.
//
// Updates are consumed at most once, on purpose. The offset is stored before an
// update is handled, so a crash in the middle of one loses that update instead
// of replaying it: a replayed prompt would run a second agent turn.

import { logger } from '@/lib/logger'
import { createAllowlistWatcher } from './allowlist'
import { type AutoLinker, createAutoLinker } from './autolink'
import {
  type BotInfo,
  type MenuButton,
  parseUpdate,
  type RawUpdate,
  TelegramApiError,
  type TelegramClient,
  TelegramNetworkError,
  type Update,
} from './client'
import type { BotContext } from './context'
import { createInbound, type Inbound } from './inbound'
import { createOutbound, type Outbound } from './outbound'
import { type BotLogger, type Clock, describeError, systemClock } from './runtime'
import { createChatSender } from './sender'
import type { BotServices } from './services'
import type { PollerState, TelegramSettings } from './settings'

export const TICK_MS = 5_000
export const LONG_POLL_SECONDS = 50
const CONFLICT_BACKOFF_MS = 30_000
const MIN_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 30_000
/** How long a stop waits for the updates it is in the middle of. */
const DRAIN_MS = 10_000
const ALLOWED_UPDATES = ['message', 'callback_query', 'stopped_message_generation']

// What the bot offers in Telegram's command menu. Commands that only make sense
// inside a topic (/mode, /auto, /code, /talk, /qa, /stop, /task) are deliberately not
// listed: the menu is the lobby's, and there they would only answer "works inside
// a session topic". The mode buttons under every message of a topic and /help
// are where they are found. /app is listed because it is how the app stays one
// tap away when the menu button shows these commands instead of launching it.
const COMMANDS = {
  en: [
    { command: 'new', description: 'Start a new session' },
    { command: 'sessions', description: 'Open an existing session here' },
    { command: 'help', description: 'What this bot does' },
    { command: 'app', description: 'Open agentoo' },
  ],
  ru: [
    { command: 'new', description: 'Начать новую сессию' },
    { command: 'sessions', description: 'Открыть существующую сессию здесь' },
    { command: 'help', description: 'Что умеет этот бот' },
    { command: 'app', description: 'Открыть agentoo' },
  ],
}

export interface BotOptions {
  services: BotServices
  /** Builds the Telegram client for a token. Where a test injects a fake fetch. */
  createClient: (token: string) => TelegramClient
  clock?: Clock
  log?: BotLogger
  /** In [0, 1). Defaults to a cryptographic source. */
  random?: () => number
  tickMs?: number
  longPollSeconds?: number
}

export interface Bot {
  /** Runs until stop(). */
  run(): Promise<void>
  /** Aborts the poll, stops following sessions, lets running handlers finish
   * (briefly), and makes run() return. Safe to call twice. */
  stop(): Promise<void>
  /** One supervisor pass: heartbeat, settings, configuration, upkeep. */
  tick(): Promise<void>
  /** One long poll (or one backoff after a failed one), and the updates it got. */
  pollOnce(): Promise<void>
  /** Resolves once every update handed to a handler, and everything queued to
   * send, has finished. For tests. */
  idle(): Promise<void>
}

/** One configuration of the bot: what a token and a set of settings built. */
interface Active {
  updatedAt: string
  token: string
  client: TelegramClient
  sender: ReturnType<typeof createChatSender>
  outbound: Outbound
  inbound: Inbound
  allowlist: ReturnType<typeof createAllowlistWatcher>
  autolink: AutoLinker
  /** Aborts this configuration's in-flight getUpdates. */
  abort: AbortController
  lastUpdateId: number | null
  /** Updates for messages sent before this are from before the bot was enabled. */
  enabledAtMs: number | null
  /** Why the bot is running with less than everything, or null. */
  detail: string | null
}

/**
 * What the chat's menu button should be. Telegram has one such button, so the
 * command menu and the Mini App launcher exclude each other. Only an explicit
 * `commands` gives up the launcher: anything else is the original behaviour,
 * the launcher when there is an app link to open and Telegram's default
 * without one.
 */
function menuButtonFor(settings: TelegramSettings): MenuButton {
  if (settings.menuButton === 'commands') return { type: 'commands' }
  return settings.publicBaseUrl
    ? { type: 'web_app', text: 'agentoo', web_app: { url: settings.publicBaseUrl } }
    : { type: 'default' }
}

const cryptoRandom = (): number => (crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) / 2 ** 32

export function createBot(options: BotOptions): Bot {
  const { services, createClient } = options
  const clock = options.clock ?? systemClock
  const log = options.log ?? logger
  const random = options.random ?? cryptoRandom
  const tickMs = options.tickMs ?? TICK_MS
  const longPollSeconds = options.longPollSeconds ?? LONG_POLL_SECONDS

  let active: Active | null = null
  let stopped = false
  let stopping: Promise<void> | null = null
  const lifecycle = new AbortController()

  // --- reporting what the poller is doing -------------------------------------

  let reported: { state: PollerState['state']; detail: string | null } | null = null

  /** Writes the state only when it differs from what was last written, so a
   * poll that succeeds every few seconds does not write every few seconds. A
   * failed write is retried by the next call, since `reported` is not updated. */
  async function report(state: PollerState['state'], detail: string | null): Promise<void> {
    if (reported?.state === state && reported.detail === detail) return
    try {
      await services.settings.writePollerState({ state, detail })
      reported = { state, detail }
    } catch (error) {
      log.warn(`Could not record the poller state: ${describeError(error)}`)
    }
  }

  async function heartbeat(): Promise<void> {
    try {
      await services.settings.writePollerState({
        heartbeatAt: new Date(clock.now()).toISOString(),
      })
    } catch (error) {
      log.warn(`Could not write the heartbeat: ${describeError(error)}`)
    }
  }

  // --- configuring -------------------------------------------------------------

  function teardown(config: Active): void {
    config.abort.abort()
    config.outbound.stop()
    config.autolink.stop()
    // An album still waiting for its last picture is sent now rather than lost
    // (its files are already attached), through the services, which outlive
    // this configuration.
    track(config.inbound.stop())
  }

  /** The settings a failed configuration was tried with, so that it is not
   * retried until they change (a rejected token) or a backoff has passed. */
  let failed: { updatedAt: string; retryAt: number; delayMs: number; permanent: boolean } | null =
    null

  function noteFailure(settings: TelegramSettings, permanent: boolean): void {
    const delayMs =
      failed?.updatedAt === settings.updatedAt
        ? Math.min(failed.delayMs * 2, MAX_BACKOFF_MS)
        : MIN_BACKOFF_MS
    failed = { updatedAt: settings.updatedAt, retryAt: clock.now() + delayMs, delayMs, permanent }
  }

  async function goIdle(): Promise<void> {
    if (active) {
      teardown(active)
      active = null
    }
    failed = null
    await report('idle', null)
  }

  /**
   * Builds a configuration from `settings`: asks Telegram who the bot is,
   * sets up its menus, starts following sessions, and catches topics up on what
   * finished while nobody was relaying. On a failure nothing is left running
   * and the state says why.
   */
  async function configure(settings: TelegramSettings): Promise<void> {
    if (active) {
      teardown(active)
      active = null
    }
    const token = settings.botToken
    if (token === null) return

    let client: TelegramClient
    try {
      client = createClient(token)
    } catch {
      noteFailure(settings, true)
      await report('error', 'The stored bot token has characters a Telegram token cannot have.')
      return
    }

    let me: BotInfo
    try {
      me = await client.getMe()
    } catch (error) {
      if (error instanceof TelegramApiError && error.isInvalidToken) {
        noteFailure(settings, true)
        await report('error', 'Telegram does not recognise the bot token. Save a valid one.')
      } else {
        noteFailure(settings, false)
        await report('error', `Could not reach Telegram: ${describeError(error, token)}`)
      }
      return
    }
    if (stopped) return

    const warnings: string[] = []
    const attempt = async (what: string, call: () => Promise<unknown>) => {
      try {
        await call()
      } catch (error) {
        // An older client or Bot API may not know a method, or refuse a
        // setting. The bot works without any of these, so it says so and goes on.
        warnings.push(`${what} failed: ${describeError(error, token)}`)
      }
    }
    await attempt('setMySettings', () =>
      client.setMySettings({
        has_topics_enabled: true,
        allows_users_to_create_topics: false,
        has_topic_sidebar: true,
      }),
    )
    await attempt('setMyCommands', () => client.setMyCommands({ commands: COMMANDS.en }))
    await attempt('setMyCommands (ru)', () =>
      client.setMyCommands({ commands: COMMANDS.ru, language_code: 'ru' }),
    )
    await attempt('setChatMenuButton', () =>
      client.setChatMenuButton({ menu_button: menuButtonFor(settings) }),
    )
    if (stopped) return

    const sender = createChatSender({ clock })
    const ctx: BotContext = {
      client,
      sender,
      services,
      clock,
      log,
      botUsername: me.username ?? settings.botUsername,
      publicBaseUrl: settings.publicBaseUrl,
      showThoughts: settings.showThoughts,
      random,
    }
    const outbound = createOutbound(ctx)
    const next: Active = {
      updatedAt: settings.updatedAt,
      token,
      client,
      sender,
      outbound,
      inbound: createInbound(ctx, {
        noteBound: outbound.noteBound,
        resume: outbound.resume,
        repost: outbound.repost,
      }),
      allowlist: createAllowlistWatcher(ctx),
      autolink: createAutoLinker(ctx, { noteBound: outbound.noteBound, resume: outbound.resume }),
      abort: new AbortController(),
      lastUpdateId: null,
      enabledAtMs: settings.enabledAt ? Date.parse(settings.enabledAt) : null,
      detail: warnings.length > 0 ? warnings.join('; ') : null,
    }

    try {
      const persisted = await services.settings.readPollerState()
      next.lastUpdateId = persisted?.lastUpdateId ?? null
      // Update ids belong to one bot: another token starts its own sequence, and
      // carrying this one's offset over would skip everything it had waiting.
      if (persisted?.botId !== me.id) {
        next.lastUpdateId = null
        await services.settings.writePollerState({ botId: me.id, lastUpdateId: null })
      }
      await outbound.refreshBound()
      outbound.start()
      // Before catch-up, so a finished turn's status is its summary by the time
      // its answer arrives. The answers themselves are catch-up's alone.
      await outbound.adopt()
      await outbound.catchUp()
    } catch (error) {
      outbound.stop()
      noteFailure(settings, false)
      await report('error', `Could not start: ${describeError(error, token)}`)
      return
    }
    if (stopped) {
      teardown(next)
      return
    }

    failed = null
    active = next
    if (next.detail)
      log.warn(`Telegram bot @${me.username ?? me.id} started with warnings: ${next.detail}`)
    else log.info(`Telegram bot @${me.username ?? me.id} started`)
    await report('running', next.detail)
  }

  // --- the supervisor ----------------------------------------------------------

  let maintaining: Promise<void> | null = null

  async function maintainOnce(): Promise<void> {
    const settings = await services.settings.readTelegramSettings()
    if (!settings.enabled || !settings.botToken) {
      await goIdle()
      return
    }

    if (!active || active.updatedAt !== settings.updatedAt) {
      // A token Telegram rejected stays rejected until it is replaced; anything
      // else is retried, slowly.
      const waiting =
        failed?.updatedAt === settings.updatedAt &&
        (failed.permanent || clock.now() < failed.retryAt)
      if (waiting) return
      await configure(settings)
    }

    const config = active
    if (!config) return
    const upkeep: [string, () => Promise<unknown>][] = [
      ['Refreshing the bound sessions', () => config.outbound.refreshBound()],
      ['Cleaning up deleted sessions', () => config.outbound.sweepTombstones()],
      ['Outbound upkeep', () => config.outbound.tick()],
      ['Checking the allowlist', () => config.allowlist.check()],
      ['Linking new sessions', () => config.autolink.tick()],
    ]
    const results = await Promise.allSettled(upkeep.map(([, run]) => run()))
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        log.warn(`${upkeep[index]?.[0]} failed: ${describeError(result.reason, config.token)}`)
      }
    }
  }

  /** One supervisor pass at a time; a tick that arrives during a slow one
   * waits for it instead of starting a second. */
  function maintain(): Promise<void> {
    if (!maintaining) {
      maintaining = maintainOnce()
        .catch((error) => log.warn(`Supervisor pass failed: ${describeError(error)}`))
        .finally(() => {
          maintaining = null
        })
    }
    return maintaining
  }

  async function tick(): Promise<void> {
    await Promise.allSettled([heartbeat(), maintain()])
  }

  // --- the poll ----------------------------------------------------------------

  let backoffMs = MIN_BACKOFF_MS
  const inFlight = new Set<Promise<void>>()
  const chatTails = new Map<number, Promise<void>>()

  function track(work: Promise<void>): void {
    inFlight.add(work)
    const done = () => inFlight.delete(work)
    // Both arms, so a handler that ever rejected would not also leave an
    // unhandled rejection behind on the derived promise.
    void work.then(done, done)
  }

  /** Queues `update` behind the chat's earlier ones. Chats run side by side: a
   * slow /new in one must not hold up everyone else. */
  function dispatch(config: Active, update: Update): void {
    // From before the bot was enabled: a backlog Telegram held while it was off,
    // not something anyone is waiting on an answer to.
    if (
      update.message &&
      config.enabledAtMs !== null &&
      update.message.date * 1000 < config.enabledAtMs
    ) {
      return
    }

    // A Stop must not wait behind the chat's other work: it exists to cut that
    // work short.
    if (update.stopped_message_generation) {
      track(config.inbound.handleUpdate(update))
      return
    }

    const chatId = config.inbound.chatOf(update)
    if (chatId === null) return
    const run = (chatTails.get(chatId) ?? Promise.resolve()).then(() =>
      config.inbound.handleUpdate(update),
    )
    const tail = run.catch(() => {})
    chatTails.set(chatId, tail)
    void tail.then(() => {
      if (chatTails.get(chatId) === tail) chatTails.delete(chatId)
    })
    track(run)
  }

  async function onPollFailure(config: Active, error: unknown): Promise<void> {
    if (error instanceof TelegramApiError && error.isConflict) {
      await report(
        'conflict',
        'Another client is polling this bot (a second bot process, or a webhook). Backing off.',
      )
      await clock.sleep(CONFLICT_BACKOFF_MS, config.abort.signal)
      return
    }
    if (error instanceof TelegramApiError && error.isInvalidToken) {
      await report('error', 'Telegram rejected the bot token. Save a valid one.')
      await clock.sleep(CONFLICT_BACKOFF_MS, config.abort.signal)
      return
    }
    const rateLimit =
      error instanceof TelegramApiError && error.code === 429 && error.retryAfter
        ? Math.min(error.retryAfter * 1000, MAX_BACKOFF_MS)
        : null
    await report('error', `Polling failed: ${describeError(error, config.token)}`)
    await clock.sleep(rateLimit ?? backoffMs, config.abort.signal)
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS)
  }

  async function pollOnce(): Promise<void> {
    const config = active
    if (!config || stopped) return

    let updates: RawUpdate[]
    try {
      updates = await config.client.getUpdates({
        ...(config.lastUpdateId !== null && { offset: config.lastUpdateId + 1 }),
        timeout: longPollSeconds,
        allowed_updates: ALLOWED_UPDATES,
        signal: config.abort.signal,
      })
    } catch (error) {
      // Aborted because the settings changed or the process is stopping: not a
      // failure, and nothing to report.
      if (config !== active || stopped) return
      if (error instanceof TelegramNetworkError && error.kind === 'aborted') return
      await onPollFailure(config, error)
      return
    }

    backoffMs = MIN_BACKOFF_MS
    await report('running', config.detail)

    for (const raw of updates) {
      if (config !== active || stopped) return
      try {
        // Before the handler, not after: see the header.
        await services.settings.writePollerState({ lastUpdateId: raw.update_id })
      } catch (error) {
        // Not stored, so not handled; the poll that follows offers it again.
        log.warn(`Could not store the update offset: ${describeError(error)}`)
        await clock.sleep(backoffMs, config.abort.signal)
        return
      }
      config.lastUpdateId = raw.update_id

      const update = parseUpdate(raw)
      if (!update) {
        log.debug(`Skipped an update ${raw.update_id} that is not one the bot reads`)
        continue
      }
      dispatch(config, update)
    }
  }

  // --- the process -------------------------------------------------------------

  async function tickLoop(): Promise<void> {
    while (!stopped) {
      await tick()
      await clock.sleep(tickMs, lifecycle.signal)
    }
  }

  async function pollLoop(): Promise<void> {
    while (!stopped) {
      if (!active) {
        await clock.sleep(500, lifecycle.signal)
        continue
      }
      try {
        await pollOnce()
      } catch (error) {
        // Nothing in a poll may end the loop; this is a bug if it is ever seen.
        log.error(`Poll loop error: ${describeError(error)}`)
        await clock.sleep(backoffMs, lifecycle.signal)
      }
    }
  }

  function stop(): Promise<void> {
    stopping ??= (async () => {
      stopped = true
      lifecycle.abort()
      if (active) {
        teardown(active)
        active = null
      }
      // Updates already taken off Telegram's queue are not replayed, so give
      // the ones in progress a moment to finish rather than dropping them.
      await Promise.race([Promise.allSettled([...inFlight]), clock.sleep(DRAIN_MS)])
      // Said on the way out, so the status panel does not show a bot that died
      // as one that is running with a stale heartbeat.
      await Promise.race([
        services.settings
          .writePollerState({ state: 'idle', detail: 'The bot process stopped.' })
          .catch(() => {}),
        clock.sleep(2_000),
      ])
    })()
    return stopping
  }

  return {
    async run() {
      await Promise.all([tickLoop(), pollLoop()])
    },
    stop,
    tick,
    pollOnce,
    async idle() {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight])
      await active?.outbound.idle()
      await active?.sender.idle()
    },
  }
}
