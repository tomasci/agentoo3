// Session -> Telegram: following the sessions that have a topic, showing a
// live status message while a turn runs, and delivering each turn's final answer.
//
// The rule that shapes this file: a turn's answer is delivered from the
// database, never from the events. Events say *when* to look (a `turn` event
// means "a turn just ended"); what to send, and from where to resume, comes
// from `endedTurnsSince` and the topic's cursor. That makes the live path and
// the catch-up after downtime the same code, and it is why a missed event
// (Redis blipped, the bot was restarting) costs nothing but a delay: the next
// look finds the turn waiting.
//
// The status message is the one thing that *is* driven by events, because it
// is a display of a turn in flight and nothing else. What it shows is folded
// from the session's messages by progress.ts, once per session and shared by
// every topic that mirrors it; this file decides when to send it, when to edit
// it (at most every few seconds, and only when it changed), and what to do when
// Telegram says it is gone. Its id is stored with the topic, so a restart can
// rebuild what it showed by replaying the transcript and keep editing the same
// message (`adopt`), and the answers still come only from the cursor. A summary
// edit that fails for a reason that may pass is kept and retried on the tick, so
// the message does not stay "Working" until the next restart.

import type { SessionFileDto } from '@/features/attachments/schema'
import type { JiraActionDto } from '@/features/jira/actions-schema'
import type { SessionMessageDto } from '@/features/sessions/schema'
import type { SessionEvent, TurnOutcome } from '@/lib/events'
import type { EndedTurn, TelegramTopic } from './bindings'
import { type InlineKeyboardMarkup, TelegramApiError } from './client'
import type { BotContext } from './context'
import { deliverMarkdown, sendHtml } from './deliver'
import { escapeHtml, stripTelegramHtml, topicName, truncateText } from './format'
import { type Locale, localeOf, t, tHtml } from './i18n'
import { type CardView, isCardKind, renderJiraCard, replacedCardHtml, shownOf } from './jira-cards'
import type { JiraCard } from './jira-cards-store'
import { keyboardHasJira } from './jira-state'
import { sendNowKeyboard, statusKeyboard, topicKeyboard } from './keyboards'
import { createKeyedQueue } from './keyed-queue'
import { MAX_DETAIL_CHARS, outcomeLine } from './outcome'
import {
  applyMessage,
  createProgress,
  type ProgressState,
  renderStatus,
  renderSummary,
  replayProgress,
} from './progress'
import { describeError } from './runtime'
import { waitingNoticeHtml } from './waiting'

// Kept importable from here: it is where the answer's own header is worded.
export { outcomeLine }

/** A status message is edited at most this often. */
export const STATUS_MIN_INTERVAL_MS = 4_000
/** A running turn's status is re-rendered at least this often, so that its clock
 * moves while nothing else does. */
export const STATUS_REFRESH_MS = 20_000
/** The typing indicator fades after about five seconds; the supervisor ticks
 * every five. */
export const TYPING_INTERVAL_MS = 4_500
/** After a session settles with no `turn` event, how long to wait for one. */
export const SETTLE_GRACE_MS = 10_000
/** Finals relayed per topic when catching up after downtime. */
export const CATCH_UP_MAX_FINALS = 3
/** Finals relayed per topic at once on the live path. More than this at a time
 * means the topic was cut off for a while, and the rest are skipped. */
export const LIVE_MAX_FINALS = 10

const LOCALE_TTL_MS = 60_000
const RECENT_BIND_MS = 30_000
/** A status with no sign of life for this long has its session's status checked. */
const STALE_CHECK_MS = 120_000
const MAX_RELAY_ATTEMPTS = 5
const MAX_TOMBSTONE_ATTEMPTS = 5
/** Tries at one summary in all, the first (made when the turn ended) included. */
const MAX_SUMMARY_ATTEMPTS = 5
/** The wait after the first failed try; each failure doubles it (5, 10, 20, 40 s),
 * so Telegram is given about a minute to recover before the summary is given up. */
const SUMMARY_RETRY_BASE_MS = 5_000

// --- pure decisions --------------------------------------------------------------

/** A turn that is not the end of the conversation, or ended with nothing to say. */
const isInterim = (turn: EndedTurn): boolean =>
  turn.outcome === 'continuing' || (turn.outcome === 'drained' && !turn.finalText?.trim())

export interface RelayItem {
  turn: EndedTurn
  /** False for a turn that is passed over: the cursor still moves past it. */
  relay: boolean
  /** Whether to mark it as having ended while the bot was away. */
  offline: boolean
}

/**
 * Which of the ended turns to send, oldest first.
 *
 * `continuing` turns are never sent: another turn follows on the same prompt
 * chain and carries the answer. A `drained` turn is a real answer to a message
 * that happened to have another queued behind it, so it is sent if it said
 * anything. When there are more to send than the cap, only the newest are:
 * the older ones are passed over (the cursor will still move past them),
 * because a topic that was unreachable for a day should not be answered with
 * the whole day at once.
 */
export function planRelay(ended: EndedTurn[], opts: { catchUp: boolean }): RelayItem[] {
  const cap = opts.catchUp ? CATCH_UP_MAX_FINALS : LIVE_MAX_FINALS
  const sendable = ended.filter((turn) => !isInterim(turn))
  const keep = new Set(sendable.slice(-cap))
  return ended.map((turn) => ({ turn, relay: keep.has(turn), offline: opts.catchUp }))
}

// --- the outbound half -----------------------------------------------------------

export interface Outbound {
  /** Starts following session events. */
  start(): void
  /** Stops following them and cancels every timer. */
  stop(): void
  /** Re-reads which sessions have a topic. Called on every tick. */
  refreshBound(): Promise<void>
  /** A topic was just bound: follow its session now rather than at the next tick. */
  noteBound(sessionId: string): void
  /** A topic was just bound to a session that may already be mid-turn: show
   * its status now (rebuilt from the transcript) instead of waiting for an
   * event the turn may never send. */
  resume(sessionId: string): Promise<void>
  /** Takes over the status messages a previous run (or configuration) left:
   * edits a finished turn's into its summary, and keeps editing a running
   * turn's. Sends no answers; that stays catchUp's. */
  adopt(): Promise<void>
  /** The user wrote in this topic (the bot began handling it at `receivedAt`,
   * ms): moves its status message below their message (delete and send again),
   * if a turn is running there and the message is not already below it. */
  repost(topicId: string, receivedAt: number): Promise<void>
  /** Delivers what finished while nobody was relaying, for every topic. */
  catchUp(): Promise<void>
  /** Tells each topic whose session was deleted, then forgets it. */
  sweepTombstones(): Promise<void>
  /** Periodic work: typing indicators, status refreshes, retried deliveries and
   * summaries. */
  tick(): Promise<void>
  /** What a session event does. The subscription calls this; tests may too. */
  handleEvent(sessionId: string, event: SessionEvent): Promise<void>
  /** Resolves once the work queued so far has finished. */
  idle(): Promise<void>
}

/** What is known of a session's running turn. One per session, whatever number
 * of topics mirror it: they show the same progress, each in its own words. */
interface TurnState {
  sessionId: string
  progress: ProgressState
  /** Seqs a replay already folded in: a live event for one is a duplicate. */
  replayed: Set<number> | null
  /** The turn's prompt seq as the database has it, for the status to store.
   * Null when it could not be learned. Never rejects. */
  promptSeq: Promise<number | null>
  /** The session's project, for the "Open in app" button. Never rejects. */
  projectId: Promise<string | null>
  /** Whether that project has Jira, for the task picker's button beside it.
   * Learned once per turn, not on every edit of the status. Never rejects. */
  jira: Promise<boolean>
}

/** Where a status message lives. */
interface StatusTarget {
  topicId: string
  chatId: number
  threadId: number
  sessionId: string
}

/** The status message of a running turn in one topic. */
interface StatusState extends StatusTarget {
  /** What it shows. Held here, not looked up, so that work still queued for a
   * turn that has just ended is about that turn. */
  turn: TurnState
  /** The topic's cursor when this began: where this turn's prompt is looked for
   * if the database cannot name the open one. */
  cursor: number
  /** Null until the first send lands (or after the user deleted the message). */
  messageId: number | null
  /** When the message was last sent, as of the start of that send: a user
   * message received after this is below the status, one received before it
   * is above. Negative infinity for a message an earlier run sent. */
  openedAt: number
  /** What Telegram last showed. Null when unknown, so the next edit is made. */
  lastHtml: string | null
  lastEditAt: number
  lastTypingAt: number
  /** Last event that showed this turn alive, or the last time it was checked. */
  lastActivityAt: number
  dirty: boolean
  /** An edit is already waiting in `chain`. */
  flushQueued: boolean
  warned: boolean
  /** The turn is over (or the topic gone): nothing may edit the message as a live status. */
  closed: boolean
  /** The topic cannot be written to (its thread was deleted, or the user blocked
   * the bot): nothing more is sent to it. */
  abandoned: boolean
  cancelFlush: (() => void) | null
  cancelSettle: (() => void) | null
  /** The one thing at a time that may touch this message: a send, an edit, a
   * re-post, the summary. They need the id the one before returned. */
  chain: Promise<void>
}

/** A summary whose edit failed for a reason that may pass, waiting for its next
 * try. One per topic: a topic has one status message at a time. */
interface PendingSummary {
  target: StatusTarget
  messageId: number
  /** The summary as rendered when the turn ended, so that a late try still says
   * how long the turn took rather than how long it took to get through. */
  html: string
  /** Tries made so far. */
  attempts: number
  /** The earliest time of the next one (ms). */
  nextAt: number
}

/**
 * Whether the turn that began at `promptSeq` has ended, and how, given the
 * ended turns from there on (oldest first). A `continuing` turn is followed by
 * a continuation that the same status message carries on, so the verdict is
 * the first turn that is not; `turns` is how many runs that took, which is
 * where a replay of its transcript stops. Null while it has not ended.
 *
 * A continuation is told from the turns around it only by order. A prompt the
 * user sent in the middle of a continuing turn is the one case that is read
 * wrong: it ends the chain early, and the summary is shorter than the turn was.
 */
export function turnVerdict(
  ended: readonly EndedTurn[],
  promptSeq: number,
): { outcome: string; detail: string | null; turns: number } | null {
  if (ended[0]?.promptSeq !== promptSeq) return null
  for (const [index, turn] of ended.entries()) {
    if (turn.outcome !== 'continuing') {
      return { outcome: turn.outcome ?? 'unknown', detail: turn.detail, turns: index + 1 }
    }
  }
  return null
}

/**
 * Held while a topic is being relayed to. Module-level rather than per Outbound
 * because the poller builds a new Outbound whenever the settings change, and
 * the old one can still be mid-send when the new one starts catching up: with
 * a lock per instance both would read the same cursor and send the same final.
 */
const relayLocks = createKeyedQueue()

export function createOutbound(ctx: BotContext): Outbound {
  const { client, sender, services, clock, log } = ctx
  const deliveryCtx = { client, sender }

  const bound = new Set<string>()
  const recentlyBound = new Map<string, number>()
  const turns = new Map<string, TurnState>()
  const statuses = new Map<string, StatusState>()
  const retries = new Map<string, number>()
  const tombstoneAttempts = new Map<string, number>()
  const pendingSummaries = new Map<string, PendingSummary>()
  /** One try at a topic's pending summary at a time: the tick and the start of
   * the next turn can both reach for it. */
  const summaryLocks = createKeyedQueue()
  const locales = new Map<number, { locale: Locale; at: number }>()
  /** One session's events, handled in the order they arrived. */
  const sessionQueue = createKeyedQueue()
  /** Work started and not finished, so that `idle` can wait for it. */
  const working = new Set<Promise<unknown>>()
  let stopped = false
  let unsubscribe: (() => void) | null = null

  function track<T>(work: Promise<T>): Promise<T> {
    working.add(work)
    const done = () => working.delete(work)
    void work.then(done, done)
    return work
  }

  /** Starts `work` without waiting for it. A failure is logged, never left as
   * an unhandled rejection that would take the process down. */
  function detach(work: Promise<unknown>, what: string): void {
    track(work.catch((error) => log.warn(`${what}: ${describeError(error)}`)))
  }

  async function localeFor(chatId: number): Promise<Locale> {
    const cached = locales.get(chatId)
    if (cached && clock.now() - cached.at < LOCALE_TTL_MS) return cached.locale
    const user = await services.bindings.getUser(chatId)
    const locale = localeOf(user?.languageCode)
    locales.set(chatId, { locale, at: clock.now() })
    return locale
  }

  // --- what a failed send means ---------------------------------------------------

  /**
   * Acts on a failed send to `topic`. A deleted thread means the user removed
   * the topic: the binding goes, the session stays. A 403 means they blocked
   * the bot. Anything else is left to the caller.
   */
  async function onSendError(
    topic: { id: string; chatId: number },
    error: unknown,
  ): Promise<'gone' | 'blocked' | 'failed'> {
    if (error instanceof TelegramApiError) {
      if (error.isThreadNotFound) {
        log.info(`Topic ${topic.id} was deleted in Telegram; dropping its binding`)
        clearState(topic.id)
        await services.bindings.dropBinding(topic.id)
        await refreshBound()
        return 'gone'
      }
      if (error.isBlocked) {
        await services.bindings.markUnreachable(topic.chatId)
        return 'blocked'
      }
    }
    return 'failed'
  }

  // --- the status message ----------------------------------------------------------

  /** Stops a topic's status for good (its thread is gone, or the user blocked
   * the bot). The stored message id is left: it is cleared, or the message is
   * finished, by whoever next finds the topic reachable. */
  function clearState(topicId: string): void {
    // A summary for a topic that cannot be written to would only be retried into
    // the same error.
    pendingSummaries.delete(topicId)
    const status = statuses.get(topicId)
    if (!status) return
    status.closed = true
    status.abandoned = true
    status.cancelFlush?.()
    status.cancelSettle?.()
    statuses.delete(topicId)
    releaseTurn(status.sessionId)
  }

  const statusesOf = (sessionId: string): StatusState[] =>
    [...statuses.values()].filter((status) => status.sessionId === sessionId)

  /** Forgets a session's running turn once no topic is showing it. */
  function releaseTurn(sessionId: string): void {
    if (statusesOf(sessionId).length === 0) turns.delete(sessionId)
  }

  const targetOf = (topic: TelegramTopic, sessionId: string): StatusTarget => ({
    topicId: topic.id,
    chatId: topic.chatId,
    threadId: topic.messageThreadId,
    sessionId,
  })

  /** Runs `work` after everything already queued on this status message. */
  function enqueue(status: StatusState, work: () => Promise<void>, what: string): Promise<void> {
    const run = status.chain.then(work).catch((error) => {
      log.warn(`${what} for session ${status.sessionId}: ${describeError(error)}`)
    })
    status.chain = run
    return track(run)
  }

  /** A failure on the status message that is not about the message itself. */
  async function onStatusError(status: StatusState, error: unknown): Promise<void> {
    if (error instanceof TelegramApiError && (error.isThreadNotFound || error.isBlocked)) {
      await onSendError({ id: status.topicId, chatId: status.chatId }, error)
      // Nobody to show it to: stop re-sending it every few seconds.
      clearState(status.topicId)
      return
    }
    // A status is decoration: say so once per turn and carry on.
    if (!status.warned) {
      status.warned = true
      log.warn(
        `Could not update the status of session ${status.sessionId}: ${describeError(error)}`,
      )
    }
  }

  async function sendTyping(status: StatusState): Promise<void> {
    status.lastTypingAt = clock.now()
    try {
      await sender.runLossy(status.chatId, () =>
        client.sendChatAction({
          chat_id: status.chatId,
          message_thread_id: status.threadId,
          action: 'typing',
        }),
      )
    } catch (error) {
      await onStatusError(status, error)
    }
  }

  /**
   * Edits `messageId` to say `html` with `keyboard` (an empty one removes the
   * buttons), as plain text if Telegram will not parse it. True once it is
   * done; false when a `lossy` edit was dropped because the chat is being
   * rate-limited. A rejection is thrown for the caller to read.
   */
  async function editStatusMessage(
    chatId: number,
    messageId: number,
    html: string,
    keyboard: InlineKeyboardMarkup,
    lossy: boolean,
  ): Promise<boolean> {
    const attempt = (plain: boolean) => {
      const task = async () => {
        await client.editMessageText({
          chat_id: chatId,
          message_id: messageId,
          text: plain ? stripTelegramHtml(html) : html,
          ...(plain ? {} : { parse_mode: 'HTML' as const }),
          reply_markup: keyboard,
          link_preview_options: { is_disabled: true },
        })
        return true as const
      }
      return lossy ? sender.runLossy(chatId, task) : sender.run(chatId, task)
    }
    try {
      return (await attempt(false)) === true
    } catch (error) {
      // Escaping should make this impossible; if it ever happens the status is
      // still worth showing, as plain text.
      if (!(error instanceof TelegramApiError && error.isParseError)) throw error
      return (await attempt(true)) === true
    }
  }

  async function deleteQuietly(chatId: number, messageId: number): Promise<void> {
    try {
      await sender.run(chatId, () =>
        client.deleteMessage({ chat_id: chatId, message_id: messageId }),
      )
    } catch (error) {
      // Already gone, or too old for a bot to delete: either way there is
      // nothing more to do about it.
      log.debug(`Could not delete message ${messageId} of chat ${chatId}: ${describeError(error)}`)
    }
  }

  async function clearStored(topicId: string, messageId: number): Promise<void> {
    try {
      await services.bindings.clearStatusMessage(topicId, messageId)
    } catch (error) {
      log.warn(`Could not forget the status message of topic ${topicId}: ${describeError(error)}`)
    }
  }

  /**
   * The seq of the prompt this status's turn began at. The open prompt when the
   * database names one; failing that, the first prompt after the topic's cursor.
   * Not `cursor + 1`: the cursor is the seq of the last *prompt* relayed, so the
   * next seq is a message inside that earlier turn (its tool calls, its result),
   * and a restart that replayed from there would fold them into this turn's
   * summary. Null when neither lookup can say: a restart then replays nothing and
   * writes a plain header, which is better than a wrong step log.
   */
  async function promptSeqOf(status: StatusState, turn: TurnState): Promise<number | null> {
    const open = await turn.promptSeq
    if (open !== null) return open
    try {
      return await services.bindings.firstPromptAfter(status.sessionId, status.cursor)
    } catch (error) {
      log.warn(
        `Could not find the prompt of session ${status.sessionId} after seq ${status.cursor}: ${describeError(error)}`,
      )
      return null
    }
  }

  /** Writes the turn's id and prompt seq next to the topic, for a restart. */
  async function storeStatus(status: StatusState, turn: TurnState, messageId: number) {
    try {
      const promptSeq = await promptSeqOf(status, turn)
      await services.bindings.setStatusMessage(status.topicId, messageId, promptSeq)
    } catch (error) {
      // The message is up and will be edited; what is lost is the ability to
      // take it over after a restart.
      log.warn(
        `Could not remember the status message of topic ${status.topicId}: ${describeError(error)}`,
      )
    }
  }

  async function renderLive(status: StatusState, turn: TurnState) {
    const locale = await localeFor(status.chatId)
    const projectId = await turn.projectId
    return {
      html: renderStatus(turn.progress, {
        locale,
        now: clock.now(),
        showThoughts: ctx.showThoughts,
      }),
      keyboard: statusKeyboard({
        topicId: status.topicId,
        locale,
        publicBaseUrl: ctx.publicBaseUrl,
        projectId,
        sessionId: status.sessionId,
        jira: await turn.jira,
      }),
    }
  }

  /** Sends the status message (silently: it is a display, not news) and stores
   * its id. Also what a message the user deleted is replaced with. */
  async function openMessage(status: StatusState): Promise<void> {
    const { turn } = status
    if (stopped || status.abandoned) return
    status.dirty = false
    status.openedAt = clock.now()
    const { html, keyboard } = await renderLive(status, turn)
    let messageId: number
    try {
      const sent = await sendHtml(
        deliveryCtx,
        { chatId: status.chatId, threadId: status.threadId },
        html,
        keyboard,
        { silent: true },
      )
      messageId = sent.message_id
    } catch (error) {
      await onStatusError(status, error)
      return
    }
    status.messageId = messageId
    status.lastHtml = html
    status.lastEditAt = clock.now()
    await storeStatus(status, turn, messageId)
    // Events that came in while it was being sent.
    if (status.dirty) requestFlush(status)
  }

  async function pushEdit(status: StatusState): Promise<void> {
    status.flushQueued = false
    const { turn } = status
    if (stopped || status.closed || statuses.get(status.topicId) !== status) return
    if (status.messageId === null) return openMessage(status)

    // The throttle is checked again here: the chain may have held this edit
    // back past the moment it was asked for.
    if (clock.now() < status.lastEditAt + STATUS_MIN_INTERVAL_MS) {
      requestFlush(status)
      return
    }
    status.dirty = false
    const { html, keyboard } = await renderLive(status, turn)
    if (html === status.lastHtml) return
    const messageId = status.messageId
    status.lastEditAt = clock.now()
    try {
      const done = await editStatusMessage(status.chatId, messageId, html, keyboard, true)
      if (done) status.lastHtml = html
      // Dropped while the chat is rate-limited: try again at the next chance.
      else requestFlush(status)
    } catch (error) {
      if (error instanceof TelegramApiError && error.isNotModified) {
        status.lastHtml = html
        return
      }
      if (error instanceof TelegramApiError && error.isMessageGone) {
        // The user deleted it: show the status in a fresh one.
        status.messageId = null
        status.lastHtml = null
        await openMessage(status)
        return
      }
      await onStatusError(status, error)
    }
  }

  /** Edits the status now if the throttle allows, else at the earliest moment it
   * does. Coalesces: any number of calls before then edit once. */
  function requestFlush(status: StatusState): void {
    status.dirty = true
    if (status.closed || status.cancelFlush || status.flushQueued) return
    const wait = Math.max(0, status.lastEditAt + STATUS_MIN_INTERVAL_MS - clock.now())
    if (wait === 0) {
      status.flushQueued = true
      void enqueue(status, () => pushEdit(status), 'Could not update the status')
      return
    }
    status.cancelFlush = clock.after(wait, () => {
      status.cancelFlush = null
      if (statuses.get(status.topicId) === status && status.dirty) requestFlush(status)
    })
  }

  function newStatus(target: StatusTarget, turn: TurnState, cursor: number): StatusState {
    const now = clock.now()
    return {
      ...target,
      turn,
      cursor,
      messageId: null,
      openedAt: now,
      lastHtml: null,
      lastEditAt: now,
      lastTypingAt: now,
      lastActivityAt: now,
      dirty: false,
      flushQueued: false,
      warned: false,
      closed: false,
      abandoned: false,
      cancelFlush: null,
      cancelSettle: null,
      chain: Promise.resolve(),
    }
  }

  /** One status message for `topic`, now. Registered before anything is sent, so
   * that a second event for the same turn finds it and starts no other. */
  function startStatus(topic: TelegramTopic, turn: TurnState): void {
    const status = newStatus(targetOf(topic, turn.sessionId), turn, topic.lastRelayedSeq)
    statuses.set(topic.id, status)
    detach(sendTyping(status), 'Typing indicator')
    void enqueue(
      status,
      async () => {
        await settleLeftover(status)
        await openMessage(status)
      },
      'Could not send the status',
    )
  }

  /**
   * Deals with what the previous turn left on the topic before the next status
   * goes up, so that no "Working" with a live Stop button is left behind (a bot
   * that was stopped, a user who had blocked it, a summary that never got
   * written): the pending summary gets its last try, and a stored message that
   * is still not a summary after it is deleted.
   *
   * All of it holds the topic's summary lock, and the stored id is read inside
   * it. The tick's retry can be mid-flight when the next turn starts (its edit
   * done, the id not yet forgotten); an id read before it finished names a
   * message that is by then a summary, and deleting it would throw away the
   * summary just written. Waiting for the lock and reading afterwards sees what
   * the retry left. `retryPending`, not `retrySummary`: the lock is not
   * re-entrant, so taking it again here would wait on itself for good.
   */
  function settleLeftover(status: StatusState): Promise<void> {
    const { topicId, chatId, sessionId } = status
    return summaryLocks.run(topicId, async () => {
      const dealtWith = await retryPending(topicId, { last: true })
      let left: number | null = null
      try {
        // The query the topic was first read with, run again.
        const topic = (await services.bindings.bindingsForSession(sessionId)).find(
          (candidate) => candidate.id === topicId,
        )
        left = typeof topic?.statusMessageId === 'number' ? topic.statusMessageId : null
      } catch (error) {
        // Not falling back to an id read earlier: that is the stale value this
        // exists to avoid, and a summary deleted by mistake cannot be put back.
        // The status still goes up; the old message stays as it is.
        log.warn(
          `Could not look for a left-over status message of topic ${topicId}: ${describeError(error)}`,
        )
      }
      if (left !== null && left !== dealtWith) await deleteQuietly(chatId, left)
    })
  }

  // --- a turn's progress ------------------------------------------------------------

  /** The turn's prompt seq. Never rejects: the status is worth showing without it. */
  function learnPromptSeq(sessionId: string): Promise<number | null> {
    return (async () => services.bindings.openTurnPromptSeq(sessionId))().catch((error) => {
      log.warn(`Could not read the open turn of session ${sessionId}: ${describeError(error)}`)
      return null
    })
  }

  /** A new turn's project, and whether that project has Jira (false when the
   * project is not known: no project, no button to put beside it). Both are
   * started here and awaited where a keyboard is built. */
  function learnLocation(sessionId: string): Pick<TurnState, 'projectId' | 'jira'> {
    const projectId = learnProjectId(sessionId)
    const jira = projectId.then((id) => (id === null ? false : keyboardHasJira(services, log, id)))
    return { projectId, jira }
  }

  function learnProjectId(sessionId: string): Promise<string | null> {
    return (async () => (await services.sessions.getSessionLocation(sessionId)).projectId)().catch(
      (error) => {
        log.debug(`No location for session ${sessionId}: ${describeError(error)}`)
        return null
      },
    )
  }

  /** Reads the transcript from `fromSeq` on and folds it into a progress. Null
   * when it cannot be read: the status is then built from what comes next. */
  async function replayFrom(
    sessionId: string,
    fromSeq: number,
  ): Promise<{ progress: ProgressState; seqs: Set<number> } | null> {
    try {
      const rows = await services.sessions.listMessages(sessionId, fromSeq - 1)
      return { progress: replayProgress(rows), seqs: new Set(rows.map((row) => row.seq)) }
    } catch (error) {
      log.warn(`Could not replay session ${sessionId}: ${describeError(error)}`)
      return null
    }
  }

  /** Starts following a session's turn. With `replay`, what it has already done
   * is read back from the transcript (a topic bound mid-turn); otherwise the
   * turn is just beginning. */
  async function beginTurn(sessionId: string, replay: boolean): Promise<TurnState> {
    const promptSeq = learnPromptSeq(sessionId)
    let progress = createProgress(clock.now())
    let replayed: Set<number> | null = null
    if (replay) {
      const from = await promptSeq
      const result = from === null ? null : await replayFrom(sessionId, from)
      if (result && result.progress.startedAt !== null) {
        progress = result.progress
        replayed = result.seqs
      }
    }
    const turn: TurnState = {
      sessionId,
      progress,
      replayed,
      promptSeq,
      ...learnLocation(sessionId),
    }
    turns.set(sessionId, turn)
    return turn
  }

  async function ensureTurn(sessionId: string, opts: { replay?: boolean } = {}): Promise<void> {
    for (const topic of await services.bindings.bindingsForSession(sessionId)) {
      const existing = statuses.get(topic.id)
      if (existing) {
        // Running again (a continuation, or the next queued message): whatever
        // was waiting to see whether the session had settled is moot.
        existing.cancelSettle?.()
        existing.cancelSettle = null
        existing.lastActivityAt = clock.now()
        continue
      }
      startStatus(topic, await turnFor(sessionId, opts.replay === true))
    }
  }

  async function turnFor(sessionId: string, replay: boolean): Promise<TurnState> {
    return turns.get(sessionId) ?? (await beginTurn(sessionId, replay))
  }

  /** Folds a transcript message into its session's progress, and has every
   * topic showing it update. */
  function noteMessage(sessionId: string, message: SessionMessageDto): void {
    const turn = turns.get(sessionId)
    if (!turn) return
    const now = clock.now()
    const shown = statusesOf(sessionId)
    // Any message shows the turn alive, whether or not it changes what is shown.
    for (const status of shown) status.lastActivityAt = now
    if (turn.replayed?.has(message.seq)) return
    const next = applyMessage(turn.progress, message, { at: now })
    const changed = next.revision !== turn.progress.revision
    turn.progress = next
    if (changed) for (const status of shown) requestFlush(status)
  }

  // --- the end of a turn ------------------------------------------------------------

  /**
   * One try at turning `messageId` into `html`, the summary. `written` covers
   * "not modified" and "message gone" too: either way nothing is left to write
   * (for a message the user deleted, there is nowhere to write it). `dropped` is
   * a topic that cannot be written to (its thread deleted, or the bot blocked),
   * which onSendError has already acted on. `failed` is anything that may pass.
   */
  async function tryWriteSummary(
    target: StatusTarget,
    messageId: number,
    html: string,
  ): Promise<{ kind: 'written' | 'dropped' } | { kind: 'failed'; error: unknown }> {
    try {
      await editStatusMessage(target.chatId, messageId, html, { inline_keyboard: [] }, false)
      return { kind: 'written' }
    } catch (error) {
      if (error instanceof TelegramApiError && (error.isNotModified || error.isMessageGone)) {
        return { kind: 'written' }
      }
      const kind = await onSendError({ id: target.topicId, chatId: target.chatId }, error)
      return kind === 'failed' ? { kind: 'failed', error } : { kind: 'dropped' }
    }
  }

  /** Keeps a summary that could not be written for another try on the tick, with
   * a longer wait each time. After the last try it is given up, and the stored id
   * is left in place on purpose: a restart's `adopt` can still finish the message,
   * and the next turn's status replaces it rather than leave it "Working". */
  function deferSummary(
    target: StatusTarget,
    messageId: number,
    html: string,
    error: unknown,
  ): void {
    const earlier = pendingSummaries.get(target.topicId)
    const attempts = (earlier?.messageId === messageId ? earlier.attempts : 0) + 1
    if (attempts >= MAX_SUMMARY_ATTEMPTS) {
      pendingSummaries.delete(target.topicId)
      log.error(
        `Giving up writing the summary of session ${target.sessionId}: ${describeError(error)}`,
      )
      return
    }
    pendingSummaries.set(target.topicId, {
      target,
      messageId,
      html,
      attempts,
      nextAt: clock.now() + SUMMARY_RETRY_BASE_MS * 2 ** (attempts - 1),
    })
    log.warn(
      `Could not write the summary of session ${target.sessionId} (will retry): ${describeError(error)}`,
    )
  }

  /**
   * Tries a topic's pending summary again. Resolves with the id of the message
   * it dealt with (written, dropped or deleted), or null when nothing was
   * pending. `last` is the try made when the next turn is about to replace the
   * message: if it fails too, the message is deleted (and that is logged), so
   * that a "Working" with a live Stop button is not left behind.
   *
   * Only for the caller that does not hold the topic's summary lock already.
   */
  function retrySummary(topicId: string, opts: { last: boolean }): Promise<number | null> {
    return summaryLocks.run(topicId, () => retryPending(topicId, opts))
  }

  /** `retrySummary` for a caller that holds the topic's summary lock. */
  async function retryPending(topicId: string, opts: { last: boolean }): Promise<number | null> {
    const pending = pendingSummaries.get(topicId)
    if (!pending || stopped) return null
    const { target, messageId } = pending
    // Anything that throws while trying (onSendError reaches into the database)
    // is a failed try like any other: the record must not be left half-handled.
    const result = await tryWriteSummary(target, messageId, pending.html).catch(
      (error): { kind: 'failed'; error: unknown } => ({ kind: 'failed', error }),
    )
    if (result.kind === 'failed') {
      if (opts.last) {
        pendingSummaries.delete(topicId)
        log.warn(
          `Deleting the status message of session ${target.sessionId}, whose summary could not be written: ${describeError(result.error)}`,
        )
        await deleteQuietly(target.chatId, messageId)
      } else {
        deferSummary(target, messageId, pending.html, result.error)
      }
      return messageId
    }
    pendingSummaries.delete(topicId)
    if (result.kind === 'written') await clearStored(topicId, messageId)
    return messageId
  }

  /**
   * Edits `messageId` into the summary of `progress`, and forgets it once that
   * is settled: written, unchanged, or the message gone. A failure that may pass
   * (Telegram down, a 500, a flood wait) is retried on the tick (`deferSummary`),
   * with the id left stored meanwhile so that a restart finds the message and
   * finishes it.
   */
  async function writeSummary(
    target: StatusTarget,
    messageId: number,
    progress: ProgressState,
    outcome: string | null,
    detail: string | null,
    endedAt: number,
  ): Promise<void> {
    let html: string
    try {
      const locale = await localeFor(target.chatId)
      html = renderSummary(progress, { locale, now: endedAt, outcome, detail })
    } catch (error) {
      log.warn(
        `Could not write the summary of session ${target.sessionId}: ${describeError(error)}`,
      )
      return
    }
    const result = await tryWriteSummary(target, messageId, html)
    if (result.kind === 'failed') {
      deferSummary(target, messageId, html, result.error)
      return
    }
    if (pendingSummaries.get(target.topicId)?.messageId === messageId) {
      pendingSummaries.delete(target.topicId)
    }
    if (result.kind === 'written') await clearStored(target.topicId, messageId)
  }

  /** The turn ended: the status message becomes its summary, with no buttons.
   * Resolves once that is done, so the answer can follow it. */
  function closeStatus(status: StatusState, outcome: string | null, detail: string | null) {
    const { progress } = status.turn
    const endedAt = clock.now()
    status.closed = true
    status.cancelFlush?.()
    status.cancelFlush = null
    status.cancelSettle?.()
    status.cancelSettle = null
    statuses.delete(status.topicId)
    return enqueue(
      status,
      async () => {
        if (status.messageId !== null) {
          await writeSummary(status, status.messageId, progress, outcome, detail, endedAt)
        }
      },
      'Could not write the summary',
    )
  }

  async function deliverTurn(topic: TelegramTopic, item: RelayItem): Promise<void> {
    if (topic.sessionId === null) return
    const locale = await localeFor(topic.chatId)
    const { turn } = item
    const text = turn.finalText?.trim() ?? ''

    const lines: string[] = []
    if (item.offline) lines.push(t(locale, 'final.offline'))
    const outcome = outcomeLine(locale, turn.outcome, turn.detail)
    if (outcome) lines.push(outcome)
    // A turn that stopped abnormally already says what happened; "Done" would
    // contradict it.
    if (text === '' && !outcome) lines.push(t(locale, 'final.noText'))

    // The button needs the project, which the topic row does not have. A session
    // deleted a moment ago has no location; the answer is still worth sending.
    let keyboard: ReturnType<typeof topicKeyboard> | undefined
    let projectId: string | null = null
    try {
      const location = await services.sessions.getSessionLocation(topic.sessionId)
      projectId = location.projectId
      keyboard = topicKeyboard({
        topicId: topic.id,
        mode: topic.mode,
        locale,
        publicBaseUrl: ctx.publicBaseUrl,
        projectId: location.projectId,
        sessionId: topic.sessionId,
        jira: await keyboardHasJira(services, log, location.projectId),
      })
    } catch (error) {
      log.debug(`No location for session ${topic.sessionId}: ${describeError(error)}`)
    }

    await deliverMarkdown(
      deliveryCtx,
      { chatId: topic.chatId, threadId: topic.messageThreadId },
      locale,
      { markdown: text, header: lines.join('\n') || undefined, keyboard },
    )

    // The Jira drafts the agent left for the person, each under the answer
    // that mentions them. Extra to the answer, never a reason to send it again.
    try {
      await postJiraCards(topic, turn.promptMessageId, projectId, locale)
    } catch (error) {
      log.warn(`Could not post the Jira drafts in topic ${topic.id}: ${describeError(error)}`)
    }
  }

  // --- Jira draft cards ------------------------------------------------------------

  /** One session's cards at a time: posting a turn's and refreshing every one
   * of them both read and write the same rows. */
  const cardLocks = createKeyedQueue()

  /** The card, edited in place. A text Telegram will not parse is shown plain,
   * like any other message (deliver.ts). */
  async function editCard(chatId: number, messageId: number, view: CardView): Promise<void> {
    const base = {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: view.keyboard ?? { inline_keyboard: [] },
      link_preview_options: { is_disabled: true },
    }
    try {
      await sender.run(chatId, () =>
        client.editMessageText({ ...base, text: view.html, parse_mode: 'HTML' }),
      )
    } catch (error) {
      if (!(error instanceof TelegramApiError) || !error.isParseError) throw error
      await sender.run(chatId, () =>
        client.editMessageText({ ...base, text: stripTelegramHtml(view.html) }),
      )
    }
  }

  /**
   * Which card of a turn carries "Send all", and how many it sends: in each
   * topic, of the cards posted under the same turn whose drafts still wait,
   * the last. Fewer than two waiting, no button.
   */
  function sendAllCarriers(
    cards: readonly JiraCard[],
    actions: ReadonlyMap<string, JiraActionDto>,
  ): Map<string, number> {
    const groups = new Map<string, JiraCard[]>()
    for (const card of cards) {
      if (actions.get(card.actionId)?.state !== 'draft') continue
      const group = `${card.topicId}:${card.turnId}`
      groups.set(group, [...(groups.get(group) ?? []), card])
    }
    const carriers = new Map<string, number>()
    for (const group of groups.values()) {
      const last = group.at(-1)
      if (last && group.length >= 2) carriers.set(last.id, group.length)
    }
    return carriers
  }

  /**
   * After a turn's answer, a card for each draft waiting in the session that
   * this topic does not show yet: the ones this turn made, any an earlier,
   * unrelayed turn of the same run made, and any made before the topic was
   * bound. A draft the agent revised in this turn is posted again here, under
   * the answer that says so, and its old message is told it was replaced.
   */
  async function postJiraCards(
    topic: TelegramTopic,
    turnId: string,
    projectId: string | null,
    locale: Locale,
  ): Promise<void> {
    const sessionId = topic.sessionId
    if (sessionId === null) return
    await cardLocks.run(sessionId, async () => {
      const [actions, cards] = await Promise.all([
        services.jiraActions.listActions(sessionId),
        services.jiraCards.cardsForSession(sessionId),
      ])
      const shown = new Map(
        cards.filter((card) => card.topicId === topic.id).map((card) => [card.actionId, card]),
      )
      const due = actions.filter((action) => {
        if (!isCardKind(action) || (action.state !== 'draft' && action.state !== 'sending')) {
          return false
        }
        const card = shown.get(action.id)
        return !card || (action.turnId === turnId && card.turnId !== turnId)
      })
      if (due.length === 0) return
      const waiting = due.filter((action) => action.state === 'draft')
      const carrier = waiting.length >= 2 ? waiting.at(-1)?.id : undefined
      const to = { chatId: topic.chatId, threadId: topic.messageThreadId }
      for (const action of due) {
        const view = renderJiraCard(action, {
          locale,
          publicBaseUrl: ctx.publicBaseUrl,
          projectId,
          sendAll: action.id === carrier ? waiting.length : 0,
        })
        const sent = await sendHtml(deliveryCtx, to, view.html, view.keyboard)
        const { previousMessageId } = await services.jiraCards.placeCard({
          topicId: topic.id,
          actionId: action.id,
          turnId,
          messageId: sent.message_id,
          shown: shownOf(view),
        })
        if (previousMessageId !== null) {
          try {
            await editCard(topic.chatId, previousMessageId, {
              html: replacedCardHtml(locale),
              keyboard: undefined,
            })
          } catch (error) {
            log.debug(`Could not mark an old Jira card replaced: ${describeError(error)}`)
          }
        }
      }
    })
  }

  /**
   * Every card of a session's drafts, redrawn where what it shows changed: a
   * draft sent (from a card, the app, or by the agent), discarded, being sent,
   * or edited. A card whose message is gone is forgotten.
   */
  async function refreshJiraCards(sessionId: string): Promise<void> {
    await cardLocks.run(sessionId, async () => {
      let cards: JiraCard[]
      let actions: JiraActionDto[]
      try {
        cards = await services.jiraCards.cardsForSession(sessionId)
        if (cards.length === 0) return
        actions = await services.jiraActions.listActions(sessionId)
      } catch (error) {
        log.warn(`Could not read the Jira drafts of session ${sessionId}: ${describeError(error)}`)
        return
      }
      const byId = new Map(actions.map((action) => [action.id, action]))
      const carriers = sendAllCarriers(cards, byId)
      let projectId: string | null = null
      try {
        projectId = (await services.sessions.getSessionLocation(sessionId)).projectId
      } catch (error) {
        log.debug(`No location for session ${sessionId}: ${describeError(error)}`)
      }
      for (const card of cards) {
        const action = byId.get(card.actionId)
        if (!action) continue
        const view = renderJiraCard(action, {
          locale: await localeFor(card.chatId),
          publicBaseUrl: ctx.publicBaseUrl,
          projectId,
          sendAll: carriers.get(card.id) ?? 0,
        })
        const shown = shownOf(view)
        if (shown === card.shown) continue
        try {
          await editCard(card.chatId, card.messageId, view)
          await services.jiraCards.setCardShown(card.id, shown)
        } catch (error) {
          if (error instanceof TelegramApiError && error.isNotModified) {
            await services.jiraCards.setCardShown(card.id, shown)
          } else if (error instanceof TelegramApiError && error.isMessageGone) {
            await services.jiraCards.dropCard(card.id)
          } else {
            log.warn(
              `Could not update a Jira card in topic ${card.topicId}: ${describeError(error)}`,
            )
          }
        }
      }
    })
  }

  /**
   * Sends every ended turn the topic has not been shown, oldest first, and
   * moves its cursor past each only after that turn's message went out. Returns
   * how many were sent.
   *
   * One at a time per topic (a turn event and the retry tick can arrive
   * together), and it reads the topic afresh: the cursor a caller saw a moment
   * ago may already have moved.
   */
  function relayTopic(topicId: string, opts: { catchUp: boolean }): Promise<number> {
    return relayLocks.run(topicId, async () => {
      const topic = await services.bindings.findTopicById(topicId)
      if (!topic || topic.sessionId === null) {
        retries.delete(topicId)
        return 0
      }
      const ended = await services.bindings.endedTurnsSince(topic.sessionId, topic.lastRelayedSeq)
      let sent = 0
      for (const item of planRelay(ended, opts)) {
        if (item.relay) {
          try {
            await deliverTurn(topic, item)
          } catch (error) {
            const kind = await onSendError(topic, error)
            if (kind === 'gone') return sent
            if (kind === 'blocked') {
              // They can read nothing we send; the next message from them
              // clears the flag, and the cursor stays put so that
              // catch-up has the turn when they are back.
              retries.delete(topicId)
              return sent
            }
            const attempts = (retries.get(topicId) ?? 0) + 1
            if (attempts >= MAX_RELAY_ATTEMPTS) {
              // Stop hammering; the cursor has not moved, so the next turn
              // that ends here carries this one along with it.
              retries.delete(topicId)
              log.error(`Giving up delivering to topic ${topicId} for now: ${describeError(error)}`)
            } else {
              retries.set(topicId, attempts)
              log.warn(
                `Could not deliver to topic ${topicId} (will retry): ${describeError(error)}`,
              )
            }
            return sent
          }
          sent += 1
        }
        await services.bindings.advanceCursor(topic.id, item.turn.promptSeq)
      }
      retries.delete(topicId)
      return sent
    })
  }

  async function onTurn(sessionId: string, outcome: TurnOutcome, detail: string | null) {
    // An auto-continuation's text is a step on the way, not an answer: nothing
    // is relayed and the status carries on into the turn that follows.
    if (outcome === 'continuing') return
    const topics = await services.bindings.bindingsForSession(sessionId)
    await Promise.allSettled(
      topics.map(async (topic) => {
        // The status becomes the summary first, then the answer follows it, so
        // that nothing edits the status after the answer.
        const status = statuses.get(topic.id)
        if (status) await closeStatus(status, outcome, detail)
        else if (typeof topic.statusMessageId === 'number') {
          // A status nothing here is tracking: sent by a run that is gone, and
          // not taken over (or sent while the bot was being reconfigured). Its
          // turn has ended, so finish it from the transcript.
          try {
            // The event says how it ended, which is all a status without a
            // stored prompt seq has to go on.
            await adoptGroup(sessionId, topic.statusPromptSeq, [topic], { outcome, detail })
          } catch (error) {
            log.warn(`Could not finish the status of topic ${topic.id}: ${describeError(error)}`)
          }
        }
        try {
          await relayTopic(topic.id, { catchUp: false })
        } catch (error) {
          log.warn(
            `Could not relay session ${sessionId} to topic ${topic.id}: ${describeError(error)}`,
          )
        }
      }),
    )
    releaseTurn(sessionId)
    // `drained` is a finished answer (sent above) to a prompt with another
    // already queued behind it: the session is still busy, and the chat should
    // keep saying so. Opened after the answer went out so the new status sits
    // below it in the chat's send order, not ahead of it. The old status was
    // closed above, so this starts one per binding; the `queued`/`running`
    // status of the next turn, whichever side of this it lands, then finds that
    // one through ensureTurn instead of starting a second.
    if (outcome === 'drained') await ensureTurn(sessionId)
  }

  // --- a session that stopped without saying how -----------------------------------

  function armSettle(sessionId: string, status: string, lastError: string | null | undefined) {
    for (const state of statusesOf(sessionId)) {
      state.cancelSettle?.()
      state.cancelSettle = clock.after(SETTLE_GRACE_MS, () => {
        state.cancelSettle = null
        void sessionQueue
          .run(sessionId, () => settle(state, status, lastError))
          .catch((error) =>
            log.warn(`Could not settle session ${sessionId}: ${describeError(error)}`),
          )
      })
    }
  }

  /**
   * A session went idle/failed/completed/interrupted and no `turn` event
   * followed. The usual cause is a failure before a turn was even recorded (no
   * credential, the project gone), which has a status and an error but no
   * verdict; a lost event looks the same. Either way the status must not be
   * left saying "Working", and anything that did finish is delivered.
   */
  async function settle(state: StatusState, status: string, lastError: string | null | undefined) {
    if (statuses.get(state.topicId) !== state) return
    const outcome =
      status === 'failed' ? 'failed' : status === 'interrupted' ? 'interrupted' : 'completed'
    await closeStatus(state, outcome, lastError ?? null)
    const sent = await relayTopic(state.topicId, { catchUp: false })
    releaseTurn(state.sessionId)
    if (sent > 0 || status !== 'failed' || !lastError) return
    const locale = await localeFor(state.chatId)
    const notice = `${t(locale, 'outcome.failed')}: ${truncateText(lastError.replace(/\s+/g, ' ').trim(), MAX_DETAIL_CHARS)}`
    try {
      await sendHtml(
        deliveryCtx,
        { chatId: state.chatId, threadId: state.threadId },
        escapeHtml(notice),
      )
    } catch (error) {
      await onSendError({ id: state.topicId, chatId: state.chatId }, error)
    }
  }

  /**
   * A status that has shown no sign of life for a while: ask the database
   * whether its session is still running. This is the net under every other way
   * of ending a status: an event lost to a Redis blip, or one that arrived in an
   * order nothing here expected, would otherwise leave "Working" being
   * refreshed for as long as the process lives.
   */
  async function checkStale(state: StatusState): Promise<void> {
    state.lastActivityAt = clock.now()
    const summaries = await services.sessions.sessionSummariesFor([state.sessionId])
    const status = summaries.get(state.sessionId)?.status
    if (status === 'running' || status === 'queued') return
    await sessionQueue.run(state.sessionId, () => settle(state, status ?? 'idle', null))
  }

  // --- a previous run's status messages ---------------------------------------------

  /**
   * One session's status messages, left by an earlier run of the bot for the
   * turn that began at `promptSeq`. The transcript is replayed to see what that
   * turn did and whether it is over.
   *
   * `promptSeq` is null when it was never stored (it could not be learned when
   * the status was sent). Nothing is replayed then, and no seq is guessed: where
   * the turn began is not known, and a replay from the wrong place would put
   * another turn's steps in this one's summary. A finished turn gets a plain
   * header (how it ended, from `told` when the caller knows, else unknown), a
   * running one carries on from the events that follow.
   */
  async function adoptGroup(
    sessionId: string,
    promptSeq: number | null,
    topics: TelegramTopic[],
    told?: { outcome: string; detail: string | null },
  ): Promise<void> {
    const [messages, ended] =
      promptSeq === null
        ? [[], []]
        : await Promise.all([
            services.sessions.listMessages(sessionId, promptSeq - 1),
            services.bindings.endedTurnsSince(sessionId, promptSeq - 1),
          ])
    const verdict = promptSeq === null ? null : turnVerdict(ended, promptSeq)

    let finished: { outcome: string; detail: string | null; turns: number | null } | null =
      verdict ?? (promptSeq === null && told ? { ...told, turns: null } : null)
    if (!finished) {
      const summary = (await services.sessions.sessionSummariesFor([sessionId])).get(sessionId)
      // No verdict recorded and nothing running it: the turn is over, and how
      // is not known.
      if (summary?.status !== 'running' && summary?.status !== 'queued') {
        finished = { outcome: 'unknown', detail: null, turns: null }
      }
    }

    if (finished) {
      const progress = replayProgress(
        messages,
        finished.turns === null ? {} : { stopAfterResults: finished.turns },
      )
      for (const topic of topics) {
        const messageId = topic.statusMessageId
        if (messageId === null) continue
        if (statuses.has(topic.id)) {
          // A newer turn has a status of its own already; this one is only left over.
          await deleteQuietly(topic.chatId, messageId)
          continue
        }
        await writeSummary(
          targetOf(topic, sessionId),
          messageId,
          progress,
          finished.outcome,
          finished.detail,
          // A turn that ended while nobody watched ended at its last message.
          progress.lastAt ?? clock.now(),
        )
      }
      return
    }

    const rebuilt = promptSeq === null ? null : replayProgress(messages)
    const turn: TurnState = turns.get(sessionId) ?? {
      sessionId,
      // Without a prompt seq nothing was replayed, so when the turn began is not
      // known. `clock.now()` would be the bot's restart, and the live timer would
      // count from there and read as a turn that had just started; null leaves
      // the elapsed time out instead (renderStatus and renderSummary both do).
      progress: rebuilt ?? createProgress(null),
      replayed: null,
      promptSeq: Promise.resolve(promptSeq),
      ...learnLocation(sessionId),
    }
    if (rebuilt) {
      // What the database holds now is everything an event handled so far could
      // have said, and more: the replay replaces it, and events for what it
      // covers are skipped from here on.
      turn.progress = rebuilt
      turn.replayed = new Set(messages.map((message) => message.seq))
    }
    turns.set(sessionId, turn)

    for (const topic of topics) {
      const messageId = topic.statusMessageId
      if (messageId === null) continue
      if (statuses.has(topic.id)) {
        await deleteQuietly(topic.chatId, messageId)
        continue
      }
      const status = newStatus(targetOf(topic, sessionId), turn, topic.lastRelayedSeq)
      status.messageId = messageId
      status.openedAt = Number.NEGATIVE_INFINITY
      // Never edited by this run yet, and what it shows is not known: the first
      // edit is made at once, and a "not modified" reply is fine.
      status.lastEditAt = Number.NEGATIVE_INFINITY
      statuses.set(topic.id, status)
      detach(sendTyping(status), 'Typing indicator')
      requestFlush(status)
    }
  }

  async function adopt(): Promise<void> {
    const left = (await services.bindings.listBindings()).filter(
      (topic) => topic.sessionId !== null && typeof topic.statusMessageId === 'number',
    )
    // One replay per turn, however many topics show it.
    const groups = new Map<
      string,
      { sessionId: string; promptSeq: number | null; topics: TelegramTopic[] }
    >()
    for (const topic of left) {
      if (topic.sessionId === null) continue
      const promptSeq = topic.statusPromptSeq
      const key = `${topic.sessionId}:${promptSeq}`
      const group = groups.get(key) ?? { sessionId: topic.sessionId, promptSeq, topics: [] }
      group.topics.push(topic)
      groups.set(key, group)
    }
    for (const group of groups.values()) {
      if (stopped) return
      try {
        // In the session's queue, so no event for it is handled half-way through.
        await sessionQueue.run(group.sessionId, () =>
          adoptGroup(group.sessionId, group.promptSeq, group.topics),
        )
      } catch (error) {
        // The ids stay stored, so the next start tries again.
        log.warn(
          `Could not take over the status of session ${group.sessionId}: ${describeError(error)}`,
        )
      }
    }
  }

  // --- renaming --------------------------------------------------------------------

  async function onTitle(sessionId: string, title: string | null): Promise<void> {
    const topics = await services.bindings.bindingsForSession(sessionId)
    if (topics.length === 0) return
    const { projectId } = await services.sessions.getSessionLocation(sessionId)
    const project = await services.projects.getProject(projectId)
    for (const topic of topics) {
      const locale = await localeFor(topic.chatId)
      const name = topicName(project.name, title, t(locale, 'session.untitled'))
      try {
        await sender.run(topic.chatId, () =>
          client.editForumTopic({
            chat_id: topic.chatId,
            message_thread_id: topic.messageThreadId,
            name,
          }),
        )
      } catch (error) {
        if (error instanceof TelegramApiError && error.isNotModified) continue
        const kind = await onSendError(topic, error)
        if (kind === 'failed') {
          log.warn(`Could not rename topic ${topic.id}: ${describeError(error)}`)
        }
      }
    }
  }

  // --- attached from the task picker -------------------------------------------------

  /**
   * The task picker (a Mini App page) attached files to the session: confirm it
   * in every topic of the session, with what will go with the next message and a
   * button to send it on its own.
   *
   * The list is read again, not taken from the event: the event says which files
   * the page added, but what the user needs to see is what the next message will
   * carry (an earlier attach, from the app, is part of it; a file the user sent
   * a message past in the meantime is not). Nothing waiting any more means the
   * user already sent, and there is nothing to confirm.
   */
  async function onTelegramAttached(sessionId: string): Promise<void> {
    let topics: TelegramTopic[]
    let waiting: SessionFileDto[]
    try {
      topics = await services.bindings.bindingsForSession(sessionId)
      if (topics.length === 0) return
      const { files } = await services.attachments.listFiles(sessionId)
      waiting = files.filter((file) => file.waiting)
    } catch (error) {
      // A confirmation, not a delivery: nothing is lost by its absence.
      log.warn(`Could not read what is waiting in session ${sessionId}: ${describeError(error)}`)
      return
    }
    if (waiting.length === 0) return

    for (const topic of topics) {
      try {
        const locale = await localeFor(topic.chatId)
        await sendHtml(
          deliveryCtx,
          { chatId: topic.chatId, threadId: topic.messageThreadId },
          waitingNoticeHtml(waiting, locale),
          sendNowKeyboard(topic.id, locale),
        )
      } catch (error) {
        const kind = await onSendError(topic, error)
        // Gone and blocked are dealt with there; anything else is this topic's
        // loss only, not the other topics' (the same session can be open in
        // several chats).
        if (kind === 'failed') {
          log.warn(`Could not confirm attached files in topic ${topic.id}: ${describeError(error)}`)
        }
      }
    }
  }

  // --- the bound-session cache -----------------------------------------------------

  async function refreshBound(): Promise<void> {
    const ids = await services.bindings.boundSessionIds()
    const now = clock.now()
    for (const [id, at] of recentlyBound) if (now - at > RECENT_BIND_MS) recentlyBound.delete(id)
    bound.clear()
    for (const id of ids) bound.add(id)
    // A binding made while the query above was in flight is not in `ids`; the
    // next refresh will have it, and until then it must not be dropped.
    for (const id of recentlyBound.keys()) bound.add(id)
  }

  // --- tombstones ------------------------------------------------------------------

  async function sweepOne(topic: TelegramTopic): Promise<void> {
    const locale = await localeFor(topic.chatId)
    try {
      await sendHtml(
        deliveryCtx,
        { chatId: topic.chatId, threadId: topic.messageThreadId },
        tHtml(locale, 'tombstone.notice'),
      )
    } catch (error) {
      const kind = await onSendError(topic, error)
      if (kind === 'gone') return
      if (kind === 'failed') {
        const attempts = (tombstoneAttempts.get(topic.id) ?? 0) + 1
        if (attempts < MAX_TOMBSTONE_ATTEMPTS) {
          tombstoneAttempts.set(topic.id, attempts)
          log.warn(
            `Could not tell topic ${topic.id} its session is gone (will retry): ${describeError(error)}`,
          )
          return
        }
        log.error(`Dropping topic ${topic.id} without telling it: ${describeError(error)}`)
      }
      // Blocked: nothing can be said to this user, so the binding goes.
    }
    tombstoneAttempts.delete(topic.id)
    await services.bindings.dropBinding(topic.id)
  }

  // --- the surface -----------------------------------------------------------------

  async function handleEvent(sessionId: string, event: SessionEvent): Promise<void> {
    switch (event.kind) {
      case 'status': {
        if (event.status === 'running' || event.status === 'queued') {
          await ensureTurn(sessionId)
        } else if (['idle', 'completed', 'failed', 'interrupted'].includes(event.status)) {
          armSettle(sessionId, event.status, event.lastError)
        }
        return
      }
      case 'message': {
        const { message } = event
        if (message.type === 'prompt') {
          // Published twice: at send time (still pending) and again when the
          // worker claims it. Only the claim is the turn starting; a pending one
          // is announced by the `queued` status that follows it.
          if (!message.pending) await ensureTurn(sessionId)
          return
        }
        noteMessage(sessionId, message)
        return
      }
      case 'turn':
        await onTurn(sessionId, event.outcome, event.detail)
        return
      case 'session':
        await onTitle(sessionId, event.title)
        return
      case 'telegram_attached':
        await onTelegramAttached(sessionId)
        return
      case 'files':
        // For the web composer's list of what is waiting; the bot has none.
        return
      case 'jira_actions':
        // A draft changed somewhere (sent, discarded, revised, edited): its
        // cards say so.
        await refreshJiraCards(sessionId)
        return
      case 'turns':
        // The web transcript's turn timings. The bot follows a turn through
        // the claimed prompt and the `turn` event above instead.
        return
    }
  }

  return {
    start() {
      if (unsubscribe) return
      unsubscribe = services.subscribe(
        (sessionId) => bound.has(sessionId),
        (sessionId, event) => {
          if (stopped) return
          // Per session, in order: a message must not be handled after the
          // turn event that follows it.
          void sessionQueue
            .run(sessionId, () => handleEvent(sessionId, event))
            .catch((error) =>
              log.warn(
                `Could not handle a ${event.kind} event for ${sessionId}: ${describeError(error)}`,
              ),
            )
        },
      )
    },

    stop() {
      stopped = true
      unsubscribe?.()
      unsubscribe = null
      for (const topicId of [...statuses.keys()]) clearState(topicId)
      // The stored ids stay: the next run's adopt finishes these messages.
      pendingSummaries.clear()
      turns.clear()
    },

    refreshBound,

    noteBound(sessionId) {
      bound.add(sessionId)
      recentlyBound.set(sessionId, clock.now())
    },

    async resume(sessionId) {
      const summaries = await services.sessions.sessionSummariesFor([sessionId])
      const status = summaries.get(sessionId)?.status
      if (status === 'running' || status === 'queued') {
        await sessionQueue.run(sessionId, () => ensureTurn(sessionId, { replay: true }))
      }
    },

    adopt,

    async repost(topicId, receivedAt) {
      const status = statuses.get(topicId)
      if (!status || status.closed) return
      await enqueue(
        status,
        async () => {
          if (status.closed || statuses.get(topicId) !== status) return
          // Sent after their message came in, so it is already the newer one:
          // the first message of a turn is the usual case, its status being
          // opened by the event the prompt itself caused. Equal counts as after:
          // Telegram has the user's message before the bot hears of it, so a
          // status whose send began in the very millisecond the bot began handling
          // that message was sent after it, and moving it would be a delete and a
          // send for nothing.
          if (status.openedAt >= receivedAt) return
          const old = status.messageId
          status.messageId = null
          status.lastHtml = null
          if (old !== null) await deleteQuietly(status.chatId, old)
          await openMessage(status)
        },
        'Could not re-post the status',
      )
    },

    async catchUp() {
      for (const topic of await services.bindings.listBindings()) {
        try {
          await relayTopic(topic.id, { catchUp: true })
        } catch (error) {
          log.warn(`Catch-up for topic ${topic.id} failed: ${describeError(error)}`)
        }
      }
    },

    async sweepTombstones() {
      for (const topic of await services.bindings.listTombstones()) {
        try {
          await relayLocks.run(topic.id, () => sweepOne(topic))
        } catch (error) {
          log.warn(`Could not clean up topic ${topic.id}: ${describeError(error)}`)
        }
      }
    },

    async tick() {
      const now = clock.now()
      for (const status of statuses.values()) {
        if (status.closed) continue
        if (now - status.lastTypingAt >= TYPING_INTERVAL_MS) {
          detach(sendTyping(status), 'Typing indicator')
        }
        // So its clock moves while nothing else does, and so that an edit
        // that failed is tried again.
        if (now - status.lastEditAt >= STATUS_REFRESH_MS) requestFlush(status)
      }
      await Promise.allSettled([
        ...[...retries.keys()].map((topicId) => relayTopic(topicId, { catchUp: false })),
        ...[...pendingSummaries.values()]
          .filter((pending) => now >= pending.nextAt)
          .map((pending) => retrySummary(pending.target.topicId, { last: false })),
        ...[...statuses.values()]
          .filter((status) => now - status.lastActivityAt >= STALE_CHECK_MS)
          .map((status) => checkStale(status)),
      ])
    },

    handleEvent,

    async idle() {
      for (;;) {
        await sessionQueue.idle()
        await relayLocks.idle()
        await Promise.allSettled([...working])
        await sender.idle()
        if (working.size === 0) return
      }
    },
  }
}
