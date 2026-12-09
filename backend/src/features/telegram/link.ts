// Linking a session into a chat: make its topic, bind it, say hello, and make
// sure a turn that is running right now is followed. The one place that does it,
// for the three ways a session gets a topic: /new (a session this chat just
// made), "Open here" (an existing one the user picked), and the two that nobody
// asks for in the moment, auto-linking and the compaction button.
//
// Idempotent and safe to race. Everything that links takes the same lock per
// (chat, session) and looks for an existing binding under it, so the scan that
// auto-links a session cannot make a second topic next to the one /new made a
// few seconds earlier, and a second tap on a button finds what the first made.
// The lock is module-level, like outbound.ts's relay locks, because the poller
// builds a new set of handlers whenever the settings change and the old ones can
// still be mid-link when the new ones start.
//
// A link that fails after the topic is bound (the welcome could not be sent) is
// finished by the next call for the same session, not repeated and not dropped:
// see `owed`.

import type { RequestedMode } from '@/features/sessions/schema'
import { BindingConflictError, type TelegramTopic } from './bindings'
import type { BotContext } from './context'
import { deliverMarkdown } from './deliver'
import { escapeAttribute, escapeHtml, topicName } from './format'
import { type Locale, t, tHtml } from './i18n'
import { keyboardHasJira } from './jira-state'
import { topicKeyboard, topicLink } from './keyboards'
import { createKeyedQueue } from './keyed-queue'
import { replyHtml } from './messaging'

/** What linking needs of the outbound half. */
export interface LinkHooks {
  /** A topic was just bound: follow its session now rather than at the next tick. */
  noteBound(sessionId: string): void
  /** Show a turn that is running right now (rebuilt from the transcript). */
  resume(sessionId: string): Promise<void>
}

/**
 * Why the topic is being made, which is how its first message reads:
 *  - `new`: the session was created from this chat a moment ago. A plain
 *    welcome; there is nothing to catch up on.
 *  - `opened`: the user picked an existing session here.
 *  - `auto`: nobody asked; the bot linked it because the user opted in, and
 *    says so, so a topic that appears on its own is not a mystery.
 * `opened` and `auto` are for a session that may already have history and a
 * running turn, so they pull the cursor back over it and show the last answer.
 */
export type LinkKind = 'new' | 'opened' | 'auto'

export interface LinkRequest {
  chatId: number
  locale: Locale
  project: { id: string; name: string }
  sessionId: string
  sessionTitle: string | null
  /** What stands in for a title until the session has one (already in the
   * user's language). */
  untitled: string
  kind: LinkKind
  /** The topic's mode. Absent: the user's default. */
  mode?: RequestedMode
}

export interface LinkResult {
  /** False when the session already had a topic in this chat, which is returned as
   * it is. True for the call that introduced the topic: the one that made it, or
   * the retry that finished an introduction a failed call left owed (see `owed`).
   * It is what callers say "opened" or "continued from" on, once. */
  created: boolean
  threadId: number
  topic: TelegramTopic
}

export interface Linker {
  /** Throws what Telegram or the database threw. The caller decides what a
   * blocked user, a 429 that outlasted its retries, or a network error mean. */
  link(request: LinkRequest): Promise<LinkResult>
}

const linkLocks = createKeyedQueue()

/** How far a topic's introduction got. `rewound` and `welcomed` are the steps
 * that must not be done twice (a second rewind replays a turn the relay has
 * already shown; a second welcome is a duplicate message). */
interface Introduction {
  bindingId: string
  /** What the topic was made for, which is how its welcome reads. */
  kind: LinkKind
  rewound: boolean
  welcomed: boolean
}

/**
 * Topics that were made and bound but not yet fully introduced, by (chat,
 * session). The topic is bound before the welcome is sent, so when the welcome
 * fails the caller retries (the auto-link scan, 5 s later) and finds a binding,
 * which on its own reads as "already linked": without this the retry returns at
 * once, the topic never gets its intro, and a running turn is never shown. An
 * entry is what says the binding is still owed its introduction.
 *
 * In memory, not in the database. A restart forgets it and that topic stays
 * without an intro, which catch-up (it still relays the topic's messages) makes
 * cheaper than a column nothing else reads. Module-level, like `linkLocks`: the
 * handlers, the lobby and the auto-linker each hold a linker, and the poller
 * replaces all of them when the settings change. It is only read and written
 * under the (chat, session) lock. Bounded, for the topics nobody retries.
 */
const owed = new Map<string, Introduction>()
const MAX_OWED = 1000

function remember(key: string, introduction: Introduction): Introduction {
  // Re-inserted, so the oldest entry is the one nothing has touched longest.
  owed.delete(key)
  owed.set(key, introduction)
  const oldest = owed.size > MAX_OWED ? owed.keys().next().value : undefined
  if (oldest !== undefined) owed.delete(oldest)
  return introduction
}

const titleOf = (request: LinkRequest): string | null => request.sessionTitle?.trim() || null

/** An `<a>` to a topic of the bot's chat, or null when the bot's username is
 * unknown (Telegram did not say), which is when there is no link to make. */
export function topicAnchor(
  botUsername: string | null,
  threadId: number,
  label: string,
): string | null {
  return botUsername
    ? `<a href="${escapeAttribute(topicLink(botUsername, threadId))}">${escapeHtml(label)}</a>`
    : null
}

export function createLinker(ctx: BotContext, hooks: LinkHooks): Linker {
  const { services, log } = ctx

  async function linkOnce(request: LinkRequest): Promise<LinkResult> {
    const { chatId, project, sessionId } = request
    const key = `${chatId}:${sessionId}`

    const existing = await services.bindings.findBySession(chatId, sessionId)
    if (existing) {
      const unfinished = owed.get(key)
      if (unfinished?.bindingId === existing.id) {
        // Made by a call that failed before it was done: finish its work, and
        // no more than that (the topic is the one it made, not a second one).
        await introduce(key, existing, request, unfinished)
        return { created: true, threadId: existing.messageThreadId, topic: existing }
      }
      // Fully linked, or an entry for a binding that has since been dropped.
      owed.delete(key)
      return { created: false, threadId: existing.messageThreadId, topic: existing }
    }

    // 'auto' for the (unreachable: the topic table references the user table)
    // case of no user row, so it agrees with the column default.
    const mode = request.mode ?? (await services.bindings.getUser(chatId))?.defaultMode ?? 'auto'
    const title = titleOf(request)
    // Through the chat's send queue like every other call into the chat, so a
    // flood-control wait is served in order instead of failing the link.
    const topic = await ctx.sender.run(chatId, () =>
      ctx.client.createForumTopic({
        chat_id: chatId,
        name: topicName(project.name, title, request.untitled),
      }),
    )

    let binding: TelegramTopic
    try {
      binding = await services.bindings.bindTopic(chatId, topic.message_thread_id, sessionId, mode)
    } catch (error) {
      // Something outside this lock bound the session here while the topic was
      // being made. What is bound is the answer; the topic just made is the stray.
      if (error instanceof BindingConflictError) {
        const bound = await services.bindings.findBySession(chatId, sessionId)
        if (bound) {
          log.warn(`Session ${sessionId} was bound in chat ${chatId} while its topic was made`)
          return { created: false, threadId: bound.messageThreadId, topic: bound }
        }
      }
      throw error
    }
    hooks.noteBound(sessionId)

    // Recorded before anything is sent: if the first send throws, the retry
    // has to find that this binding was never introduced.
    const unfinished = remember(key, {
      bindingId: binding.id,
      kind: request.kind,
      rewound: false,
      welcomed: false,
    })
    await introduce(key, binding, request, unfinished)
    return { created: true, threadId: binding.messageThreadId, topic: binding }
  }

  /** The topic's first message and, for a session that already has a history,
   * its running turn. Each step is marked done as it is, so a retry after a
   * failure part-way resumes at the step that failed instead of repeating the
   * ones before it. Throws what the failed step threw. */
  async function introduce(
    key: string,
    binding: TelegramTopic,
    request: LinkRequest,
    progress: Introduction,
  ): Promise<void> {
    const { chatId, locale, project, sessionId } = request
    const keyboard = topicKeyboard({
      topicId: binding.id,
      mode: binding.mode,
      locale,
      publicBaseUrl: ctx.publicBaseUrl,
      projectId: project.id,
      sessionId,
      jira: await keyboardHasJira(services, log, project.id),
    })
    const to = { chatId, threadId: binding.messageThreadId }
    const params = { project: project.name, session: titleOf(request) ?? request.untitled }

    if (!progress.welcomed) {
      if (progress.kind === 'new') {
        await replyHtml(ctx, to, tHtml(locale, 'topic.welcome', params), keyboard)
      } else {
        // An existing session: the turn that is running right now was started
        // before this binding, so the cursor (which starts at the newest
        // message) would skip its answer. Pull it back, then show what the
        // session last said.
        if (!progress.rewound) {
          await services.bindings.rewindToOpenTurns(binding.id)
          progress.rewound = true
        }
        const last = await services.bindings.lastFinalAnswer(sessionId)
        const linked = t(
          locale,
          progress.kind === 'auto' ? 'topic.autoLinked' : 'topic.linked',
          params,
        )
        await deliverMarkdown({ client: ctx.client, sender: ctx.sender }, to, locale, {
          markdown: last?.finalText ?? '',
          header: last ? `${linked}\n\n${t(locale, 'topic.lastAnswer')}` : linked,
          keyboard,
        })
      }
      progress.welcomed = true
    }
    if (progress.kind !== 'new') await hooks.resume(sessionId)
    owed.delete(key)
  }

  return {
    link: (request) =>
      linkLocks.run(`${request.chatId}:${request.sessionId}`, () => linkOnce(request)),
  }
}
