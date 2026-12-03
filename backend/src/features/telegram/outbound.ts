// Session -> Telegram: following the sessions that have a topic, showing a
// draft while a turn runs, and delivering each turn's final answer.
//
// The rule that shapes this file: a turn's answer is delivered from the
// database, never from the events. Events say *when* to look (a `turn` event
// means "a turn just ended"); what to send, and from where to resume, comes
// from `endedTurnsSince` and the topic's cursor. That makes the live path and
// the catch-up after downtime the same code, and it is why a missed event
// (Redis blipped, the bot was restarting) costs nothing but a delay: the next
// look finds the turn waiting.

import type { SessionEvent, TurnOutcome } from '@/lib/events'
import type { EndedTurn, TelegramTopic } from './bindings'
import { TelegramApiError } from './client'
import type { BotContext } from './context'
import { deliverMarkdown, sendHtml } from './deliver'
import { escapeHtml, topicName, truncateText } from './format'
import { type Locale, localeOf, t, tHtml } from './i18n'
import { topicKeyboard } from './keyboards'
import { createKeyedQueue } from './keyed-queue'
import { describeError } from './runtime'
import { appendSteps, renderDraft, stepLinesOf } from './steps'

/** Drafts to one chat are at least this far apart. */
export const DRAFT_MIN_INTERVAL_MS = 1_500
/** A draft fades on its own, so a running turn re-sends it this often. */
export const DRAFT_KEEPALIVE_MS = 20_000
/** After a session settles with no `turn` event, how long to wait for one. */
export const SETTLE_GRACE_MS = 10_000
/** Finals relayed per topic when catching up after downtime. */
export const CATCH_UP_MAX_FINALS = 3
/** Finals relayed per topic at once on the live path. More than this at a time
 * means the topic was cut off for a while, and the rest are skipped. */
export const LIVE_MAX_FINALS = 10

const LOCALE_TTL_MS = 60_000
const RECENT_BIND_MS = 30_000
/** A draft with no sign of life for this long has its session's status checked. */
const STALE_CHECK_MS = 120_000
const MAX_RELAY_ATTEMPTS = 5
const MAX_TOMBSTONE_ATTEMPTS = 5
/** The most of a failure's detail put in a chat. */
const MAX_DETAIL_CHARS = 300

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

/** The line that opens a message about a turn that did not end normally, or
 * null for one that did. */
export function outcomeLine(
  locale: Locale,
  outcome: string | null,
  detail: string | null,
): string | null {
  const why = detail?.replace(/\s+/g, ' ').trim()
  const withDetail = (line: string) =>
    why ? `${line}: ${truncateText(why, MAX_DETAIL_CHARS)}` : line
  switch (outcome as TurnOutcome | null) {
    case 'completed':
    case 'drained':
    case 'continuing':
      return null
    case 'stopped_turn_limit':
      return t(locale, 'outcome.limit')
    case 'stopped_api_error':
      return withDetail(t(locale, 'outcome.apiError'))
    case 'stopped_execution_error':
      return withDetail(t(locale, 'outcome.execError'))
    case 'stopped_over_budget':
      return t(locale, 'outcome.budget')
    case 'failed':
      return withDetail(t(locale, 'outcome.failed'))
    case 'stalled':
      return withDetail(t(locale, 'outcome.stalled'))
    case 'interrupted':
      return t(locale, 'outcome.interrupted')
    case 'abandoned':
      return withDetail(t(locale, 'outcome.abandoned'))
    case 'stranded':
      return withDetail(t(locale, 'outcome.stranded'))
    default:
      return withDetail(t(locale, 'outcome.unknown'))
  }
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
   * its draft now instead of waiting for an event the turn may never send. */
  resume(sessionId: string): Promise<void>
  /** Delivers what finished while nobody was relaying, for every topic. */
  catchUp(): Promise<void>
  /** Tells each topic whose session was deleted, then forgets it. */
  sweepTombstones(): Promise<void>
  /** Periodic work: keeps drafts alive, retries deliveries that failed. */
  tick(): Promise<void>
  /** What a session event does. The subscription calls this; tests may too. */
  handleEvent(sessionId: string, event: SessionEvent): Promise<void>
  /** The session whose draft carries `draftId` in `chatId`, while it is running. */
  sessionForDraft(chatId: number, draftId: number): string | undefined
  /** Resolves once the work queued so far has finished. */
  idle(): Promise<void>
}

/** A running turn in one topic. */
interface TurnState {
  topicId: string
  chatId: number
  threadId: number
  sessionId: string
  draftId: number
  steps: string[]
  lastDraftAt: number
  /** Last event that showed this turn alive, or the last time it was checked. */
  lastActivityAt: number
  dirty: boolean
  warned: boolean
  cancelFlush: (() => void) | null
  cancelSettle: (() => void) | null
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
  const states = new Map<string, TurnState>()
  const draftOwners = new Map<string, string>()
  const lastDraftAtByChat = new Map<number, number>()
  const retries = new Map<string, number>()
  const tombstoneAttempts = new Map<string, number>()
  const locales = new Map<number, { locale: Locale; at: number }>()
  /** One session's events, handled in the order they arrived. */
  const sessionQueue = createKeyedQueue()
  let stopped = false
  let unsubscribe: (() => void) | null = null
  let draftsSupported = true

  /** Starts `work` without waiting for it. A failure is logged, never left as
   * an unhandled rejection that would take the process down. */
  function detach(work: Promise<unknown>, what: string): void {
    void work.catch((error) => log.warn(`${what}: ${describeError(error)}`))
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

  // --- the draft -------------------------------------------------------------------

  function clearState(topicId: string): void {
    const state = states.get(topicId)
    if (!state) return
    state.cancelFlush?.()
    state.cancelSettle?.()
    states.delete(topicId)
    draftOwners.delete(`${state.chatId}:${state.draftId}`)
  }

  const statesOf = (sessionId: string): TurnState[] =>
    [...states.values()].filter((state) => state.sessionId === sessionId)

  async function sendTyping(state: TurnState): Promise<void> {
    try {
      await sender.runLossy(state.chatId, () =>
        client.sendChatAction({
          chat_id: state.chatId,
          message_thread_id: state.threadId,
          action: 'typing',
        }),
      )
    } catch (error) {
      await onDraftError(state, error)
    }
  }

  async function pushDraft(state: TurnState): Promise<void> {
    if (!draftsSupported || stopped) return
    const now = clock.now()
    state.dirty = false
    state.lastDraftAt = now
    lastDraftAtByChat.set(state.chatId, now)
    const body = renderDraft(state.steps)
    const draft = {
      chat_id: state.chatId,
      message_thread_id: state.threadId,
      draft_id: state.draftId,
      can_stop: true,
    }
    try {
      await sender.runLossy(state.chatId, () =>
        client.sendMessageDraft(
          body ? { ...draft, text: body, parse_mode: 'HTML' } : { ...draft, text: '' },
        ),
      )
    } catch (error) {
      if (error instanceof TelegramApiError && error.isParseError) {
        // Escaping should make this impossible; if it ever happens the draft
        // is still worth showing, as plain text.
        await sender
          .runLossy(state.chatId, () =>
            client.sendMessageDraft({ ...draft, text: state.steps.join('\n') }),
          )
          .catch((again) => onDraftError(state, again))
        return
      }
      await onDraftError(state, error)
    }
  }

  async function onDraftError(state: TurnState, error: unknown): Promise<void> {
    if (error instanceof TelegramApiError) {
      // A Bot API that predates drafts answers the method with 404. Stop trying
      // for the life of this configuration; the typing indicator still works.
      if (error.code === 404 && error.method === 'sendMessageDraft') {
        if (draftsSupported)
          log.warn('Telegram does not support sendMessageDraft; showing typing only')
        draftsSupported = false
        return
      }
      if (error.isThreadNotFound || error.isBlocked) {
        await onSendError({ id: state.topicId, chatId: state.chatId }, error)
        // Nobody to show it to: stop re-sending it every few seconds.
        clearState(state.topicId)
        return
      }
    }
    // A draft is decoration: say so once per turn and carry on.
    if (!state.warned) {
      state.warned = true
      log.warn(`Could not update the draft for session ${state.sessionId}: ${describeError(error)}`)
    }
  }

  /** Sends the draft now if the chat's throttle allows, else at the earliest
   * moment it does. Coalesces: any number of calls before then send once. */
  function requestFlush(state: TurnState): void {
    state.dirty = true
    if (state.cancelFlush) return
    const wait = Math.max(
      0,
      (lastDraftAtByChat.get(state.chatId) ?? Number.NEGATIVE_INFINITY) +
        DRAFT_MIN_INTERVAL_MS -
        clock.now(),
    )
    if (wait === 0) {
      detach(pushDraft(state), 'Draft')
      return
    }
    state.cancelFlush = clock.after(wait, () => {
      state.cancelFlush = null
      if (states.get(state.topicId) === state && state.dirty) requestFlush(state)
    })
  }

  function startState(topic: TelegramTopic): void {
    if (topic.sessionId === null) return
    // Non-zero, as Telegram requires, and stable for the whole turn so every
    // update replaces the same draft.
    const draftId = 1 + Math.floor(ctx.random() * 0x7ffffffe)
    const state: TurnState = {
      topicId: topic.id,
      chatId: topic.chatId,
      threadId: topic.messageThreadId,
      sessionId: topic.sessionId,
      draftId,
      steps: [],
      lastDraftAt: clock.now(),
      lastActivityAt: clock.now(),
      dirty: false,
      warned: false,
      cancelFlush: null,
      cancelSettle: null,
    }
    states.set(topic.id, state)
    draftOwners.set(`${state.chatId}:${draftId}`, topic.sessionId)
    detach(sendTyping(state), 'Typing indicator')
    detach(pushDraft(state), 'Draft')
  }

  async function ensureTurn(sessionId: string): Promise<void> {
    for (const topic of await services.bindings.bindingsForSession(sessionId)) {
      const existing = states.get(topic.id)
      if (existing) {
        // Running again (a continuation, or the next queued message): whatever
        // was waiting to see whether the session had settled is moot.
        existing.cancelSettle?.()
        existing.cancelSettle = null
        existing.lastActivityAt = clock.now()
      } else startState(topic)
    }
  }

  function addSteps(sessionId: string, lines: string[]): void {
    if (lines.length === 0) return
    for (const state of statesOf(sessionId)) {
      state.steps = appendSteps(state.steps, lines)
      state.lastActivityAt = clock.now()
      requestFlush(state)
    }
  }

  // --- delivering finals -----------------------------------------------------------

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
    try {
      const location = await services.sessions.getSessionLocation(topic.sessionId)
      keyboard = topicKeyboard({
        topicId: topic.id,
        mode: topic.mode,
        locale,
        publicBaseUrl: ctx.publicBaseUrl,
        projectId: location.projectId,
        sessionId: topic.sessionId,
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

  async function onTurn(sessionId: string, outcome: TurnOutcome): Promise<void> {
    // An auto-continuation's text is a step on the way, not an answer: nothing
    // is relayed and the draft carries on into the turn that follows.
    if (outcome === 'continuing') return
    const topics = await services.bindings.bindingsForSession(sessionId)
    await Promise.allSettled(
      topics.map(async (topic) => {
        // Cleared first so that no draft is sent after the answer.
        clearState(topic.id)
        try {
          await relayTopic(topic.id, { catchUp: false })
        } catch (error) {
          log.warn(
            `Could not relay session ${sessionId} to topic ${topic.id}: ${describeError(error)}`,
          )
        }
      }),
    )
    // `drained` is a finished answer (sent above) to a prompt with another
    // already queued behind it: the session is still busy, and the chat should
    // keep saying so. Opened after the answer went out so the new draft sits
    // below it in the chat's send order, not ahead of it. The drafts were
    // cleared above, so this starts one per binding; the `queued`/`running`
    // status of the next turn, whichever side of this it lands, then finds that
    // draft through ensureTurn instead of starting a second.
    if (outcome === 'drained') await ensureTurn(sessionId)
  }

  // --- a session that stopped without saying how -----------------------------------

  function armSettle(sessionId: string, status: string, lastError: string | null | undefined) {
    for (const state of statesOf(sessionId)) {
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
   * verdict; a lost event looks the same. Either way the draft must not be left
   * running, and anything that did finish is delivered.
   */
  async function settle(state: TurnState, status: string, lastError: string | null | undefined) {
    if (states.get(state.topicId) !== state) return
    const sent = await relayTopic(state.topicId, { catchUp: false })
    clearState(state.topicId)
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
   * A draft that has shown no sign of life for a while: ask the database
   * whether its session is still running. This is the net under every other way
   * of ending a draft: an event lost to a Redis blip, or one that arrived in an
   * order nothing here expected, would otherwise leave "Thinking…" being
   * re-sent for as long as the process lives.
   */
  async function checkStale(state: TurnState): Promise<void> {
    state.lastActivityAt = clock.now()
    const summaries = await services.sessions.sessionSummariesFor([state.sessionId])
    const status = summaries.get(state.sessionId)?.status
    if (status === 'running' || status === 'queued') return
    await sessionQueue.run(state.sessionId, () => settle(state, status ?? 'idle', null))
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
        addSteps(sessionId, stepLinesOf(message))
        return
      }
      case 'turn':
        await onTurn(sessionId, event.outcome)
        return
      case 'session':
        await onTitle(sessionId, event.title)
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
      for (const topicId of [...states.keys()]) clearState(topicId)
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
        await sessionQueue.run(sessionId, () => ensureTurn(sessionId))
      }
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
      for (const state of states.values()) {
        if (now - state.lastDraftAt >= DRAFT_KEEPALIVE_MS) {
          detach(sendTyping(state), 'Typing indicator')
          detach(pushDraft(state), 'Draft')
        }
      }
      await Promise.allSettled([
        ...[...retries.keys()].map((topicId) => relayTopic(topicId, { catchUp: false })),
        ...[...states.values()]
          .filter((state) => now - state.lastActivityAt >= STALE_CHECK_MS)
          .map((state) => checkStale(state)),
      ])
    },

    handleEvent,

    sessionForDraft: (chatId, draftId) => draftOwners.get(`${chatId}:${draftId}`),

    async idle() {
      await sessionQueue.idle()
      await relayLocks.idle()
      await sender.idle()
    },
  }
}
