// Data access for the Telegram allowlist and the topic <-> session bindings.
// The only module that writes `telegram_users` and `telegram_topics`; the API
// routes and the bot process both go through it, so the rules about those two
// tables (what a cursor may do, what a tombstone is) live in one place.

import { z } from '@hono/zod-openapi'
import { and, asc, desc, eq, gt, isNotNull, isNull, lt, sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { messages, telegramTopics, telegramUsers } from '@/db/schema'
import type { RequestedMode } from '@/features/sessions/schema'
import { isUniqueViolation } from '@/lib/errors'

export type TelegramUser = typeof telegramUsers.$inferSelect
export type TelegramTopic = typeof telegramTopics.$inferSelect

/** The thing being created is already there. */
export class AlreadyExistsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AlreadyExistsError'
  }
}

/** A topic binding that cannot be made because the thread, or the session in
 * that chat, is already bound to something else. */
export class BindingConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BindingConflictError'
  }
}

/** A label as stored: trimmed, and no label rather than an empty one. */
const normalizeLabel = (label: string | null | undefined): string | null => label?.trim() || null

// --- allowlist ---------------------------------------------------------------

/** Everyone on the allowlist, oldest first. */
export function listAllowedUsers(): Promise<TelegramUser[]> {
  return db
    .select()
    .from(telegramUsers)
    .orderBy(asc(telegramUsers.createdAt), asc(telegramUsers.telegramUserId))
}

/** Whether `userId` may use the bot. In a private chat the chat id is the user id. */
export async function isAllowed(userId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: telegramUsers.telegramUserId })
    .from(telegramUsers)
    .where(eq(telegramUsers.telegramUserId, userId))
    .limit(1)
  return row !== undefined
}

/** Adds a user. Throws AlreadyExistsError if they are already on the list. */
export async function addUser(input: {
  telegramUserId: number
  label?: string | null
}): Promise<TelegramUser> {
  // Letting the primary key arbitrate, in one statement, rather than checking
  // first: two requests adding the same id converge on one row and one error.
  const [row] = await db
    .insert(telegramUsers)
    .values({ telegramUserId: input.telegramUserId, label: normalizeLabel(input.label) })
    .onConflictDoNothing()
    .returning()
  if (!row) {
    throw new AlreadyExistsError(
      `Telegram user ${input.telegramUserId} is already on the allowlist`,
    )
  }
  return row
}

/** Applies the fields present in `patch` (`label: null` clears the label).
 * Null if there is no such user.
 *
 * Switching `autoLink` on stamps `auto_link_since` with the database's own now(),
 * the clock a session's `created_at` comes from, so "created after it was turned
 * on" compares two readings of one clock. The stamp is decided inside the UPDATE
 * from the row's *old* `auto_link` (a column on the right of a SET reads the row
 * as it was), so two requests cannot both see "off" and both restamp, and
 * sending `autoLink: true` to a user who already has it on keeps the original
 * moment instead of silently dropping the sessions made since. A row that is on
 * with no stamp (only a hand edit makes one) is stamped too: the bot reads that
 * as "nothing is eligible", which is never what turning it on means. */
export async function updateUser(
  id: number,
  patch: {
    label?: string | null
    defaultMode?: RequestedMode
    autoLink?: boolean
    autoLinkAutomations?: boolean
  },
): Promise<TelegramUser | null> {
  const set = {
    ...(patch.label !== undefined && { label: normalizeLabel(patch.label) }),
    ...(patch.defaultMode !== undefined && { defaultMode: patch.defaultMode }),
    ...(patch.autoLink !== undefined && { autoLink: patch.autoLink }),
    ...(patch.autoLink === true && {
      autoLinkSince: sql`case when ${telegramUsers.autoLink} and ${telegramUsers.autoLinkSince} is not null then ${telegramUsers.autoLinkSince} else now() end`,
    }),
    ...(patch.autoLinkAutomations !== undefined && {
      autoLinkAutomations: patch.autoLinkAutomations,
    }),
  }
  if (Object.keys(set).length === 0) {
    const [current] = await db
      .select()
      .from(telegramUsers)
      .where(eq(telegramUsers.telegramUserId, id))
      .limit(1)
    return current ?? null
  }
  const [row] = await db
    .update(telegramUsers)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(telegramUsers.telegramUserId, id))
    .returning()
  return row ?? null
}

/** Removes a user, and with them their topic bindings (cascade). False if they were not there. */
export async function removeUser(id: number): Promise<boolean> {
  const rows = await db
    .delete(telegramUsers)
    .where(eq(telegramUsers.telegramUserId, id))
    .returning({ id: telegramUsers.telegramUserId })
  return rows.length > 0
}

/** Longest display name kept. Telegram's own limits are far below this; it is
 * a bound on what an update can make us store. */
const MAX_DISPLAY_NAME = 256

/** An IETF language tag as Telegram sends it ("en", "pt-br", "zh-hans"). Anything
 * else is dropped rather than stored: the value is only ever read back to pick a
 * catalog, and it comes straight from an update. */
const LANGUAGE_CODE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{1,8}){0,3}$/

/**
 * Records that the user just wrote to the bot: stores how Telegram names them
 * and which language their client is in, and clears `unreachable_at`, since a
 * user who can write can be written to. Called on every update, so it writes
 * only when something would change. No-op for a user who is not on the list.
 *
 * `languageCode` absent (or not a language tag) leaves the stored one alone:
 * Telegram omits the field for some accounts, and forgetting a known language
 * because one update lacked it would flip that user's messages back to English.
 */
export async function touchUser(
  id: number,
  input: { displayName: string | null; languageCode?: string | null },
): Promise<void> {
  const displayName = input.displayName?.trim().slice(0, MAX_DISPLAY_NAME) || null
  const code = input.languageCode?.trim()
  const languageCode = code && LANGUAGE_CODE.test(code) ? code.toLowerCase() : null
  await db
    .update(telegramUsers)
    .set({
      displayName,
      ...(languageCode !== null && { languageCode }),
      unreachableAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(telegramUsers.telegramUserId, id),
        languageCode === null
          ? sql`(${telegramUsers.displayName} is distinct from ${displayName} or ${telegramUsers.unreachableAt} is not null)`
          : sql`(${telegramUsers.displayName} is distinct from ${displayName} or ${telegramUsers.languageCode} is distinct from ${languageCode} or ${telegramUsers.unreachableAt} is not null)`,
      ),
    )
}

/** One allowed user, or null if they are not on the list. */
export async function getUser(id: number): Promise<TelegramUser | null> {
  const [row] = await db
    .select()
    .from(telegramUsers)
    .where(eq(telegramUsers.telegramUserId, id))
    .limit(1)
  return row ?? null
}

/** Marks the user as having blocked the bot. The first mark stands: it says since when. */
export async function markUnreachable(chatId: number): Promise<void> {
  await db
    .update(telegramUsers)
    .set({ unreachableAt: new Date(), updatedAt: new Date() })
    .where(and(eq(telegramUsers.telegramUserId, chatId), isNull(telegramUsers.unreachableAt)))
}

// --- topics ------------------------------------------------------------------

/**
 * Binds a Telegram topic to a session, starting its relay cursor at the
 * session's current last message so that history is not replayed into a topic
 * that did not exist when it was written. The cursor is -1 for a session with
 * no messages: seqs start at 0, so 0 would already claim the first one.
 *
 * Safe to repeat. A binding of the same thread to the same session comes back
 * as it is, which is what a bot retrying after a crash between creating the
 * topic and replying needs. Anything else in the way, the thread bound to a
 * different session or tombstoned, or the session already bound to another
 * thread in this chat, throws BindingConflictError.
 */
export async function bindTopic(
  chatId: number,
  threadId: number,
  sessionId: string,
  mode: RequestedMode,
): Promise<TelegramTopic> {
  try {
    const [row] = await db
      .insert(telegramTopics)
      .values({
        chatId,
        messageThreadId: threadId,
        sessionId,
        mode,
        // In the insert itself, so the position read and the binding are one
        // statement and no message can land between them.
        lastRelayedSeq: sql`coalesce((select max(${messages.seq}) from ${messages} where ${messages.sessionId} = ${sessionId}), -1)`,
      })
      .onConflictDoNothing({ target: [telegramTopics.chatId, telegramTopics.messageThreadId] })
      .returning()
    if (row) return row
  } catch (error) {
    // The other unique index: this session already has a topic in this chat.
    if (!isUniqueViolation(error, 'telegram_topics_chat_session_key')) throw error
  }

  const existing = await findByThread(chatId, threadId)
  if (existing?.sessionId === sessionId) return existing
  throw new BindingConflictError(
    existing
      ? `Thread ${threadId} in chat ${chatId} is already bound to ${existing.sessionId ? `session ${existing.sessionId}` : 'a deleted session'}`
      : `Session ${sessionId} already has a topic in chat ${chatId}`,
  )
}

/** The binding for a topic, which may be a tombstone (null `sessionId`). */
export async function findByThread(
  chatId: number,
  threadId: number,
): Promise<TelegramTopic | null> {
  const [row] = await db
    .select()
    .from(telegramTopics)
    .where(and(eq(telegramTopics.chatId, chatId), eq(telegramTopics.messageThreadId, threadId)))
    .limit(1)
  return row ?? null
}

/** The topic a session has in `chatId`, if any. */
export async function findBySession(
  chatId: number,
  sessionId: string,
): Promise<TelegramTopic | null> {
  const [row] = await db
    .select()
    .from(telegramTopics)
    .where(and(eq(telegramTopics.chatId, chatId), eq(telegramTopics.sessionId, sessionId)))
    .limit(1)
  return row ?? null
}

/** A binding by its own id, which is what a button's callback data carries.
 * `topicId` must be a UUID: anything else is a Postgres error, not a miss. */
export async function findTopicById(topicId: string): Promise<TelegramTopic | null> {
  const [row] = await db
    .select()
    .from(telegramTopics)
    .where(eq(telegramTopics.id, topicId))
    .limit(1)
  return row ?? null
}

/** Every live binding (tombstones excluded), oldest first. For the bot's
 * catch-up after a restart, which has to look at each topic once. */
export function listBindings(): Promise<TelegramTopic[]> {
  return db
    .select()
    .from(telegramTopics)
    .where(isNotNull(telegramTopics.sessionId))
    .orderBy(asc(telegramTopics.createdAt))
}

/** Every topic mirroring a session, one per chat at most. */
export function bindingsForSession(sessionId: string): Promise<TelegramTopic[]> {
  return db
    .select()
    .from(telegramTopics)
    .where(eq(telegramTopics.sessionId, sessionId))
    .orderBy(asc(telegramTopics.createdAt))
}

/** The ids of all sessions that have at least one topic. */
export async function boundSessionIds(): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ sessionId: telegramTopics.sessionId })
    .from(telegramTopics)
    .where(isNotNull(telegramTopics.sessionId))
  return new Set(rows.flatMap((row) => (row.sessionId === null ? [] : [row.sessionId])))
}

export async function setTopicMode(topicId: string, mode: RequestedMode): Promise<void> {
  await db
    .update(telegramTopics)
    .set({ mode, updatedAt: new Date() })
    .where(eq(telegramTopics.id, topicId))
}

/**
 * Moves a topic's relay cursor forward to `seq`. Never backwards: the write is
 * conditional on the stored value being lower, so a slow relay finishing after
 * a faster one cannot rewind the cursor and have messages sent twice.
 */
export async function advanceCursor(topicId: string, seq: number): Promise<void> {
  await db
    .update(telegramTopics)
    .set({ lastRelayedSeq: seq, updatedAt: new Date() })
    .where(and(eq(telegramTopics.id, topicId), lt(telegramTopics.lastRelayedSeq, seq)))
}

/**
 * Moves a binding's cursor back so the turns that were queued or running when
 * it was made are relayed when they end. bindTopic starts the cursor at the
 * session's newest message, which is right for history and wrong for a turn in
 * flight: that turn's prompt is already behind the cursor, so its answer would
 * be silently skipped, and someone who opens a running session in Telegram would
 * watch its status message end with no reply.
 *
 * Only prompts that are waiting or claimed-and-unfinished, and only recent
 * ones: an ancient prompt that never got a verdict must not rewind a cursor
 * over a session's whole history. A no-op when nothing qualifies, and never
 * moves the cursor forward.
 */
export async function rewindToOpenTurns(topicId: string): Promise<void> {
  await db.execute(sql`
    update telegram_topics t
       set last_relayed_seq = open.floor, updated_at = now()
      from (
        select min(m.seq) - 1 as floor
          from messages m
         where m.session_id = (select session_id from telegram_topics where id = ${topicId})
           and m.type = 'prompt'
           and m.turn_ended_at is null
           and (m.pending or m.turn_started_at is not null)
           and m.created_at > now() - interval '1 day'
      ) open
     where t.id = ${topicId}
       and open.floor is not null
       and open.floor < t.last_relayed_seq
  `)
}

// --- the live status message --------------------------------------------------

/**
 * Remembers the status message of the turn running in a topic, with the seq of
 * that turn's prompt (where its transcript is replayed from). Null when the
 * prompt could not be found: a wrong seq would replay another turn's steps into
 * this one's summary, while none only costs the step log. Last write wins:
 * re-posting the message under the user's newest one replaces the id.
 */
export async function setStatusMessage(
  topicId: string,
  messageId: number,
  promptSeq: number | null,
): Promise<void> {
  await db
    .update(telegramTopics)
    .set({ statusMessageId: messageId, statusPromptSeq: promptSeq, updatedAt: new Date() })
    .where(eq(telegramTopics.id, topicId))
}

/**
 * Forgets the topic's status message. With `onlyMessageId` the write is
 * conditional on that message still being the stored one, so the end of one
 * turn cannot erase the message a newer turn (or a re-post) has since stored.
 */
export async function clearStatusMessage(topicId: string, onlyMessageId?: number): Promise<void> {
  await db
    .update(telegramTopics)
    .set({ statusMessageId: null, statusPromptSeq: null, updatedAt: new Date() })
    .where(
      and(
        eq(telegramTopics.id, topicId),
        onlyMessageId === undefined ? undefined : eq(telegramTopics.statusMessageId, onlyMessageId),
      ),
    )
}

/**
 * The seq of the oldest prompt of `sessionId` whose turn has not ended: waiting
 * for a worker, or claimed and unfinished. That is the turn a status message
 * started now is about, whether or not the worker has claimed it yet (the
 * `running` status is published a moment before the claim). Null when there is
 * none, or only one so old it is not a live turn (the same one-day horizon as
 * rewindToOpenTurns).
 */
export async function openTurnPromptSeq(sessionId: string): Promise<number | null> {
  const [row] = await db
    .select({ seq: sql<number | null>`min(${messages.seq})` })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.type, 'prompt'),
        isNull(messages.turnEndedAt),
        sql`(${messages.pending} or ${messages.turnStartedAt} is not null)`,
        sql`${messages.createdAt} > now() - interval '1 day'`,
      ),
    )
  return row?.seq ?? null
}

/**
 * The seq of the first prompt of `sessionId` after `afterSeq`, whatever its age
 * or state. What a status message's turn is when openTurnPromptSeq cannot say
 * (it failed, or the open prompt is past its one-day horizon): the turn is the
 * next one after the topic's cursor. `afterSeq` is a topic's `last_relayed_seq`,
 * which is the seq of the last *prompt* relayed, so `afterSeq + 1` is not the
 * answer: that is a message inside the turn already relayed, and a replay from
 * it would fold that turn's steps into the next one's. Null when there is none.
 */
export async function firstPromptAfter(
  sessionId: string,
  afterSeq: number,
): Promise<number | null> {
  const [row] = await db
    .select({ seq: sql<number | null>`min(${messages.seq})` })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.type, 'prompt'),
        gt(messages.seq, afterSeq),
      ),
    )
  return row?.seq ?? null
}

/** Forgets a binding. The Telegram topic and the session are not touched. */
export async function dropBinding(topicId: string): Promise<void> {
  await db.delete(telegramTopics).where(eq(telegramTopics.id, topicId))
}

/** Bindings whose session was deleted: topics still open in Telegram that the
 * bot should tell so and then drop. The topic itself is left for the user to
 * delete; the bot neither closes nor deletes it. */
export function listTombstones(): Promise<TelegramTopic[]> {
  return db
    .select()
    .from(telegramTopics)
    .where(isNull(telegramTopics.sessionId))
    .orderBy(asc(telegramTopics.createdAt))
}

// --- catch-up ----------------------------------------------------------------

export interface EndedTurn {
  promptSeq: number
  promptMessageId: string
  /** `messages.turn_outcome` as text (completed, stopped_*, failed, drained,
   * continuing, ...). Not filtered: `drained` and `continuing` turns ended too,
   * and whether to relay them is the caller's decision. */
  outcome: string | null
  /** `messages.turn_detail`, the sentence the worker wrote about how it ended. */
  detail: string | null
  finalText: string | null
}

const endedTurnRowSchema = z.object({
  prompt_seq: z.number().int(),
  prompt_message_id: z.string(),
  outcome: z.string().nullable(),
  detail: z.string().nullable(),
  final_text: z.string().nullable(),
})

/**
 * SQL (over the prompt row `p`) for "message `c` was written during p's turn".
 * `c` is one of this file's own table aliases, never input.
 *
 * A turn's messages are not a contiguous run of seqs: a prompt sent while a
 * turn is running takes a seq in the middle of it. So the window is time, from
 * the moment the prompt's turn was claimed until the moment any later turn was
 * claimed. Turns of one session run one at a time, so that is exactly the
 * turn. Only turn starts are compared to message times, never turn ends:
 * `turn_ended_at` can be written long after the fact by the reconciler, and
 * the next turn's start is the bound that cannot be.
 *
 * `parent_tool_use_id is null` keeps a subagent's messages out: only the main
 * thread's words are the turn's answer.
 */
const turnWindow = (c: 'r' | 'a') =>
  sql.raw(`
    ${c}.session_id = p.session_id
    and ${c}.parent_tool_use_id is null
    and ${c}.seq > p.seq
    and ${c}.created_at >= p.turn_started_at
    and not exists (
      select 1 from messages t
      where t.session_id = p.session_id
        and t.type = 'prompt'
        and t.turn_started_at > p.turn_started_at
        and t.turn_started_at <= ${c}.created_at
    )`)

/**
 * The prompts of `sessionId` after `afterSeq` whose turn has ended, oldest
 * first, with what each turn answered. For catching a topic up after the bot
 * was down: the turns that finished while nobody was relaying them.
 *
 * `finalText` is the `result` message's `payload.result` — the SDK's own final
 * text, as ideas/handoff.ts reads it. A turn with no usable result (the SDK's
 * error results carry none; a turn that died has no result at all) falls back
 * to the text blocks of the last main-thread assistant message that had any.
 * Null when the turn said nothing, or never started.
 *
 * Runs as one statement and reads only the text it returns, not whole
 * payloads, because a long outage can mean many turns.
 */
export async function endedTurnsSince(sessionId: string, afterSeq: number): Promise<EndedTurn[]> {
  const rows = await db.execute(sql`
    select
      p.seq as prompt_seq,
      p.id as prompt_message_id,
      p.turn_outcome::text as outcome,
      p.turn_detail as detail,
      -- coalesce stops at the first non-null, so the fallback only runs for a
      -- turn the first branch found nothing for.
      coalesce(
        (select r.payload->>'result'
           from messages r
          where ${turnWindow('r')}
            and r.type = 'result'
            and btrim(coalesce(r.payload->>'result', '')) <> ''
          order by r.seq
          limit 1),
        (select string_agg(b.block->>'text', chr(10) || chr(10) order by b.ord)
           from (select a.payload
                   from messages a
                  where ${turnWindow('a')}
                    and a.type = 'assistant'
                    and jsonb_path_exists(
                          a.payload,
                          '$.message.content[*] ? (@.type == "text" && @.text != "")',
                          '{}',
                          true)
                  order by a.seq desc
                  limit 1) as last_text,
                jsonb_array_elements(
                  case when jsonb_typeof(last_text.payload->'message'->'content') = 'array'
                       then last_text.payload->'message'->'content'
                       else '[]'::jsonb end
                ) with ordinality as b(block, ord)
          where b.block->>'type' = 'text')
      ) as final_text
    from messages p
    where p.session_id = ${sessionId}
      and p.type = 'prompt'
      and p.seq > ${afterSeq}
      and p.turn_ended_at is not null
    order by p.seq
  `)

  return z
    .array(endedTurnRowSchema)
    .parse(Array.from(rows))
    .map((row) => ({
      promptSeq: row.prompt_seq,
      promptMessageId: row.prompt_message_id,
      outcome: row.outcome,
      detail: row.detail,
      finalText: row.final_text,
    }))
}

/**
 * The most recent answer a session gave: the last ended turn that has a final
 * text and was not an interim one (`continuing` is followed by another turn
 * that carries the real answer). Null when there is none.
 *
 * For "link this session into a topic" (the newest answer is what someone
 * picking a session up wants to see first). It looks only at the last few
 * ended turns instead of calling endedTurnsSince from the start, so a session
 * with hundreds of turns costs the same as one with three.
 */
export async function lastFinalAnswer(sessionId: string, scan = 5): Promise<EndedTurn | null> {
  const recent = await db
    .select({ seq: messages.seq })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.type, 'prompt'),
        isNotNull(messages.turnEndedAt),
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(scan)
  const oldest = recent.at(-1)
  if (!oldest) return null
  const turns = await endedTurnsSince(sessionId, oldest.seq - 1)
  return (
    turns.findLast(
      (turn) => turn.outcome !== 'continuing' && (turn.finalText ?? '').trim() !== '',
    ) ?? null
  )
}
