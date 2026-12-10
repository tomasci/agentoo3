// Redis pub/sub bridge between the worker and the API.
//
// The worker runs sessions; the API serves the SSE stream. They are separate
// processes, so the transcript has to cross a process boundary to reach a
// browser. Redis is already a dependency for BullMQ, so it carries this too.
//
// Delivery is best-effort by design. Every event is persisted before it is
// published, and each carries its `seq`, so a client that misses one (a dropped
// connection, a slow subscriber, an API restart) recovers by replaying from the
// database rather than by us trying to make pub/sub reliable.

import Redis from 'ioredis'
import type { turnOutcomeEnum } from '@/db/schema'
import { env } from '@/env'
import type { SessionMessageDto, SessionTurnDto } from '@/features/sessions/schema'
import { logger } from './logger'

// Split out so `subscribeAllSessions` can strip it back off a channel name: the
// session id it filters on lives only in the channel, and building both from
// one constant keeps the pattern, the publisher and the parser from drifting.
const SESSION_CHANNEL_PREFIX = 'agentoo:session:'

/**
 * Events for one session: appended messages, status changes, turn outcomes and
 * renames.
 */
export const sessionChannel = (sessionId: string) => `${SESSION_CHANNEL_PREFIX}${sessionId}`

/** Control messages *to* a running session, for interrupts. */
export const controlChannel = (sessionId: string) => `agentoo:control:${sessionId}`

/**
 * The turn_outcome enum's own value type, so a typo cannot compile. Exported
 * because a consumer of the `turn` event below has to switch on it, and
 * re-deriving it from the schema in each place is how two copies drift.
 */
export type TurnOutcome = (typeof turnOutcomeEnum.enumValues)[number]

export type SessionEvent =
  // `message` is the same DTO every read path returns (see `toMessageDto` in
  // sessions/service.ts) — never a raw Drizzle row. All three publish sites
  // (sendMessage, appendMessage, the post-turn files re-publish) go through
  // that one function so a browser can never tell a live frame from a
  // replayed one by which keys happen to be present.
  | { kind: 'message'; sessionId: string; seq: number; message: SessionMessageDto }
  | { kind: 'status'; sessionId: string; status: string; lastError?: string | null }
  // A session's `status` says where it is, not how its last turn went: a turn
  // that hit the turn limit or an API error still leaves the session
  // `completed`. This is the verdict `endTurn` records on the prompt row,
  // announced so a live consumer does not have to poll for it or infer it from
  // the status. `promptSeq` is the prompt's position in the transcript, so a
  // consumer can name the turn without a lookup.
  //
  // Not every outcome ends the conversation: `continuing` and `drained` are
  // followed by another turn on the same session (an auto-continuation, and
  // the next queued message, respectively), so a consumer that wants "the agent
  // is done" must not treat them as final.
  //
  // No order is promised against the `status` event of the same moment. The
  // branches that settle the status themselves record the outcome first, but
  // the recovery branches (`continuing`, `stalled`) set the status inside
  // `recover` before the outcome is known, and `abandoned` moves no status at
  // all. A consumer has to cope with either arriving first.
  | {
      kind: 'turn'
      sessionId: string
      promptMessageId: string
      promptSeq: number
      outcome: TurnOutcome
      detail: string | null
    }
  // A turn's current state, in the shape a page of messages lists it: sent
  // when a worker claims a prompt and again when the turn ends, and as a
  // snapshot of the newest turns when a stream connects (see /events). Separate
  // from `turn` above, which only ever says "ended" and has consumers of its
  // own: a browser showing how long a turn has been running needs the start
  // too, and the timestamps rather than the bare outcome.
  | { kind: 'turns'; sessionId: string; turns: SessionTurnDto[] }
  // The title changed. Only the title, deliberately: it is the one session
  // field a client shows that nothing else announces, whereas status and the
  // transcript already have their own events.
  | { kind: 'session'; sessionId: string; title: string | null }
  // The session's files changed in a way a client showing "waiting to be sent"
  // has to refetch for: one was added or removed, a message was sent that will
  // take the waiting ones, or a turn linked them to its message (or gave them
  // back when it failed). Carries nothing else on purpose: GET
  // /sessions/{id}/files is the one shape of the answer.
  | { kind: 'files'; sessionId: string }
  // Files were attached from the Telegram task picker (the Mini App page), so
  // the bot confirms it in the session's topic, with a button to send them on
  // their own. Published by POST /telegram/sessions/{id}/attached: the bot is a
  // separate process, and this channel is the one it already listens on.
  | { kind: 'telegram_attached'; sessionId: string; fileIds: string[] }
  // The session's Jira actions changed: the agent opened a task or asked for a
  // change, a draft was edited, sent or discarded. Carries nothing else, like
  // `files`: GET /sessions/{id}/jira/actions is the one shape of the answer.
  | { kind: 'jira_actions'; sessionId: string }

export type ControlEvent = { kind: 'interrupt' }

/**
 * Connections for pub/sub, deliberately not BullMQ's.
 *
 * BullMQ needs `maxRetriesPerRequest: null` because it blocks on a connection
 * waiting for jobs, and a bounded retry would tear that down. Those exact
 * settings are wrong here: with an unbounded retry and the offline queue on, a
 * publish to a Redis that is down never rejects — it waits, forever, inside the
 * turn that called it. Verified against a stopped server: the call hangs rather
 * than throwing. A dropped live update is not worth stalling a session for, so
 * these fail fast instead and the transcript recovers by replaying from the
 * database.
 */
const pubSubConnection = () =>
  new Redis(env.REDIS_URL, {
    // Bounded, so a publish against a dead Redis rejects instead of waiting.
    maxRetriesPerRequest: 1,
    // Left on so the first publish after boot is buffered through the
    // handshake rather than rejected for arriving a few milliseconds early;
    // maxRetriesPerRequest is what flushes it with an error if Redis is really
    // gone. Both were verified against a server that is up, and one that is not.
    enableOfflineQueue: true,
    enableReadyCheck: false,
  })

/**
 * The subscriber side keeps retrying: it holds no caller waiting on it, and a
 * reader that gives up on the first blip would go silent for good.
 */
const subscriberConnection = () =>
  new Redis(env.REDIS_URL, { maxRetriesPerRequest: null, enableReadyCheck: false })

let publisher: Redis | null = null

/** One shared publisher. Publishing does not block the connection. */
function pub(): Redis {
  if (!publisher) {
    publisher = pubSubConnection()
    // Without a listener ioredis escalates connection errors to an unhandled
    // 'error' event, which would take the process down over a blip.
    publisher.on('error', (error) => logger.warn(`Redis publisher: ${error.message}`))
  }
  return publisher
}

export async function publishSessionEvent(event: SessionEvent): Promise<void> {
  try {
    await pub().publish(sessionChannel(event.sessionId), JSON.stringify(event))
  } catch (error) {
    // A failed publish costs a client its live update, not its data — the row
    // is already committed. Never let it break the run.
    logger.warn(`Could not publish ${event.kind} for session ${event.sessionId}: ${String(error)}`)
  }
}

/**
 * Unlike a transcript event, a dropped interrupt is not recoverable by replay:
 * nothing re-sends it, so the caller is told when it did not land.
 */
export async function publishControl(sessionId: string, event: ControlEvent): Promise<void> {
  await pub().publish(controlChannel(sessionId), JSON.stringify(event))
}

/**
 * Subscribe to one session's events.
 *
 * A subscribed ioredis connection cannot issue ordinary commands, so each
 * subscriber gets its own. SSE readers are few (one per open browser tab) and
 * short-lived, which is the case this trades for simplicity.
 */
/**
 * The unsubscribe function, plus `ready`: settles once Redis has confirmed the
 * subscription (or failed to), for a caller that has to know nothing published
 * from then on can be missed — /events reads its turn snapshot only after it.
 * Never rejects. Callers that do not care can ignore it, as before.
 */
export type SessionSubscription = (() => void) & { ready: Promise<void> }

export function subscribeSession(
  sessionId: string,
  onEvent: (event: SessionEvent) => void,
): SessionSubscription {
  const sub = subscriberConnection()
  sub.on('error', (error) => logger.warn(`Redis subscriber: ${error.message}`))
  const ready = sub.subscribe(sessionChannel(sessionId)).then(
    () => undefined,
    (error: unknown) =>
      logger.warn(`Could not subscribe to session ${sessionId}: ${String(error)}`),
  )
  sub.on('message', (_channel, payload) => {
    try {
      onEvent(JSON.parse(payload) as SessionEvent)
    } catch {
      logger.warn(`Dropped a malformed session event for ${sessionId}`)
    }
  })
  return Object.assign(
    () => {
      void sub.quit().catch(() => sub.disconnect())
    },
    { ready },
  )
}

/**
 * One Redis connection with PSUBSCRIBE 'agentoo:session:*' for a long-lived consumer that
 * follows every session (the Telegram bot), instead of one connection per session.
 * `wants(sessionId)` is checked on the channel suffix BEFORE JSON.parse, so events for
 * sessions the caller does not follow cost no parsing. Returns an unsubscribe/close function.
 *
 * `subscribeSession` is the wrong tool for that consumer: a connection per
 * followed session is fine for a handful of browser tabs, but it would grow with
 * every session the bot follows and has to be re-opened as that set changes. The
 * trade here is the opposite one: Redis delivers every session's events to this
 * connection, so the filter has to be cheap — hence checking the id before
 * parsing, not after.
 *
 * Same best-effort contract as the rest of this module: a payload that does not
 * parse is logged and skipped, and a handler that throws costs that one event,
 * never the connection. A consumer that cannot afford a gap recovers by
 * replaying from the database, exactly as a browser does.
 */
export function subscribeAllSessions(
  wants: (sessionId: string) => boolean,
  onEvent: (sessionId: string, event: SessionEvent) => void,
): () => void {
  const sub = subscriberConnection()
  sub.on('error', (error) => logger.warn(`Redis subscriber: ${error.message}`))
  // ioredis re-issues the pattern after a reconnect, so this is one call for the
  // life of the connection; the catch is only for a connection torn down before
  // the command was sent, which would otherwise be an unhandled rejection.
  sub.psubscribe(`${SESSION_CHANNEL_PREFIX}*`).catch((error) => {
    logger.warn(`Could not subscribe to session events: ${String(error)}`)
  })
  sub.on('pmessage', (_pattern, channel, payload) => {
    const sessionId = channel.slice(SESSION_CHANNEL_PREFIX.length)
    // A caller's predicate is outside this module, so a throw from it is
    // contained like a throw from the handler below rather than left to
    // surface as an uncaught exception on the socket.
    try {
      if (!wants(sessionId)) return
    } catch (error) {
      logger.warn(`Session event filter threw for ${sessionId}: ${String(error)}`)
      return
    }

    let event: SessionEvent
    try {
      const parsed: unknown = JSON.parse(payload)
      // `JSON.parse` accepts `null` and bare scalars, which would then fail on
      // the consumer's first `event.kind` rather than here where they arrive.
      if (typeof parsed !== 'object' || parsed === null || !('kind' in parsed)) {
        throw new Error('not an event object')
      }
      event = parsed as SessionEvent
    } catch {
      logger.warn(`Dropped a malformed session event for ${sessionId}`)
      return
    }

    try {
      onEvent(sessionId, event)
    } catch (error) {
      logger.warn(`Session event handler threw for ${sessionId}: ${String(error)}`)
    }
  })
  return () => {
    void sub.quit().catch(() => sub.disconnect())
  }
}

export function subscribeControl(
  sessionId: string,
  onEvent: (event: ControlEvent) => void,
): () => void {
  const sub = subscriberConnection()
  sub.on('error', (error) => logger.warn(`Redis subscriber: ${error.message}`))
  void sub.subscribe(controlChannel(sessionId))
  sub.on('message', (_channel, payload) => {
    try {
      onEvent(JSON.parse(payload) as ControlEvent)
    } catch {
      logger.warn(`Dropped a malformed control event for ${sessionId}`)
    }
  })
  return () => {
    void sub.quit().catch(() => sub.disconnect())
  }
}
