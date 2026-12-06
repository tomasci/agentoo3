// What a compaction means in Telegram.
//
// Compacting a session starts a second one from a summary of the first; the
// first is never touched and stays fully usable. So a compaction is never a
// move: nothing is renamed, re-bound or closed, and both sessions end up with a
// topic in the chats that had the first one, each saying where the other is.
//
// Which chats are told is "every chat the source session is bound in", and what
// they are told depends on that chat's user:
//   - auto-linking on (and the result session is newer than the switch): the
//     result gets its own topic, by the same path as any other new session, and
//     the two topics link to each other;
//   - otherwise: a note in the old topic with a button, "Open compacted session
//     here", which makes the topic on demand, once.
//
// The result session is an ordinary one for the auto-link rules (it is not an
// automation session), so its own topic is linked by the ordinary scan too; the
// shared linker makes whichever comes second find the first's work.

import { wantsAutoLink } from './autolink-rules'
import type { TelegramTopic, TelegramUser } from './bindings'
import { TelegramApiError } from './client'
import type { BotContext } from './context'
import { topicName } from './format'
import { type Locale, localeOf, t, tHtml } from './i18n'
import { compactedKeyboard } from './keyboards'
import { type Linker, topicAnchor } from './link'
import { editHtml, reasonOf, replyHtml } from './messaging'
import type { FinishedCompaction } from './new-sessions'
import { describeError } from './runtime'

export interface AnnounceRequest {
  /** The topic the source session has in the chat being told. */
  topic: TelegramTopic
  user: TelegramUser
  compaction: FinishedCompaction
  project: { id: string; name: string }
}

export interface CompactionLinks {
  /**
   * Tells one chat that the session behind `topic` was compacted, linking the
   * result into it when the user auto-links. Safe to call again after a failure
   * part-way: what was already done for this (compaction, chat) is not repeated,
   * as long as the same instance is used. Throws what Telegram or the database
   * threw, except for a deleted old topic, which is dropped and is not an error.
   */
  announce(request: AnnounceRequest): Promise<void>
  /** Forgets what `announce` remembered about a compaction. For once the caller
   * is done with it (finished, or given up on). */
  forget(compactionId: string): void
  /** A press of "Open compacted session here". `ack` answers the callback query (once). */
  onOpenPressed(
    resultSessionId: string,
    at: { chatId: number; messageId: number },
    locale: Locale,
    ack: (text?: string) => Promise<void>,
  ): Promise<void>
}

export function createCompactionLinks(ctx: BotContext, linker: Linker): CompactionLinks {
  const { services, log } = ctx

  /** The steps already taken for a (compaction, chat): 'offer', 'old', 'new'. */
  const steps = new Map<string, Set<string>>()
  const stepsOf = (compactionId: string, chatId: number): Set<string> => {
    const key = `${compactionId}:${chatId}`
    let set = steps.get(key)
    if (!set) {
      set = new Set()
      steps.set(key, set)
    }
    return set
  }

  /** "Continued from → <old topic>", said in the new topic. */
  async function sayContinuedFrom(
    locale: Locale,
    project: { name: string },
    compaction: FinishedCompaction,
    oldThreadId: number,
    to: { chatId: number; threadId: number },
  ): Promise<void> {
    const untitled = t(locale, 'session.untitled')
    const link = topicAnchor(
      ctx.botUsername,
      oldThreadId,
      topicName(project.name, compaction.sourceTitle, untitled),
    )
    await replyHtml(
      ctx,
      to,
      link
        ? tHtml(locale, 'compaction.continuedFrom', {}, { link })
        : tHtml(locale, 'compaction.continuedFromNoLink'),
    )
  }

  async function announce({ topic, user, compaction, project }: AnnounceRequest): Promise<void> {
    const chatId = topic.chatId
    const locale = localeOf(user.languageCode)
    const untitled = t(locale, 'session.untitled')
    const oldTo = { chatId, threadId: topic.messageThreadId }
    const done = stepsOf(compaction.id, chatId)

    const bound = await services.bindings.findBySession(chatId, compaction.resultSessionId)
    const links = wantsAutoLink(user, { createdAt: compaction.resultCreatedAt }, false)

    if (!links && !bound) {
      // Not linked here and not about to be: offer it, and let the user decide.
      if (done.has('offer')) return
      await replyHtml(
        ctx,
        oldTo,
        tHtml(locale, 'compaction.intoNewOffer'),
        compactedKeyboard(compaction.resultSessionId, locale),
      )
      done.add('offer')
      return
    }

    // Linked already (by the ordinary scan, or because the user opened it by
    // hand) or about to be; the linker answers with what exists either way.
    const result = await linker.link({
      chatId,
      locale,
      project,
      sessionId: compaction.resultSessionId,
      sessionTitle: compaction.resultTitle,
      untitled,
      kind: 'auto',
      mode: user.defaultMode,
    })

    // The old topic first: if the user deleted it there is nothing to link back
    // to, and "Continued from" would point at a dead topic.
    if (!done.has('old')) {
      const link = topicAnchor(
        ctx.botUsername,
        result.threadId,
        topicName(project.name, compaction.resultTitle, untitled),
      )
      try {
        await replyHtml(
          ctx,
          oldTo,
          link
            ? tHtml(locale, 'compaction.intoNew', {}, { link })
            : tHtml(locale, 'compaction.intoNewNoLink'),
        )
      } catch (error) {
        if (!(error instanceof TelegramApiError && error.isThreadNotFound)) throw error
        log.info(`Topic ${topic.id} was deleted in Telegram; dropping its binding`)
        await services.bindings.dropBinding(topic.id)
        // Nothing to say in the new topic either.
        done.add('old')
        done.add('new')
        return
      }
      done.add('old')
    }
    if (!done.has('new')) {
      await sayContinuedFrom(locale, project, compaction, topic.messageThreadId, {
        chatId,
        threadId: result.threadId,
      })
      done.add('new')
    }
  }

  async function onOpenPressed(
    resultSessionId: string,
    at: { chatId: number; messageId: number },
    locale: Locale,
    ack: (text?: string) => Promise<void>,
  ): Promise<void> {
    // The id on the button came back from a client, so it is believed only as
    // far as the database confirms it: it has to be a compaction's result, and
    // this chat has to have a topic for the session that was compacted. That is
    // what stops a hand-made button from opening any session in anyone's chat.
    const compaction = await services.newSessions.findCompactionByResult(resultSessionId)
    const source = compaction
      ? await services.bindings.findBySession(at.chatId, compaction.sourceSessionId)
      : null
    if (!compaction || !source) {
      await ack(t(locale, 'toast.failed'))
      return
    }
    // Answered now: making a topic can wait on Telegram's flood control, and a
    // callback query that is not answered in time expires.
    await ack(t(locale, 'toast.opening'))

    const oldTo = { chatId: at.chatId, threadId: source.messageThreadId }
    let threadId: number
    let project: { id: string; name: string }
    try {
      project = await services.projects.getProject(compaction.resultProjectId)
      const opened = await linker.link({
        chatId: at.chatId,
        locale,
        project,
        sessionId: compaction.resultSessionId,
        sessionTitle: compaction.resultTitle,
        untitled: t(locale, 'session.untitled'),
        kind: 'opened',
      })
      threadId = opened.threadId
      // Only the press that made the topic says where it came from: a second
      // tap (or a stale button on another device) finds it and just links.
      if (opened.created) {
        await sayContinuedFrom(locale, project, compaction, source.messageThreadId, {
          chatId: at.chatId,
          threadId,
        })
      }
    } catch (error) {
      log.warn(`Could not open compacted session ${resultSessionId}: ${describeError(error)}`)
      // The button stays, so the press can be repeated.
      await replyHtml(
        ctx,
        oldTo,
        tHtml(locale, 'sessions.openFailed', { reason: reasonOf(locale, error) }),
      ).catch(() => {})
      return
    }

    const link = topicAnchor(
      ctx.botUsername,
      threadId,
      topicName(project.name, compaction.resultTitle, t(locale, 'session.untitled')),
    )
    try {
      await editHtml(
        ctx,
        at.chatId,
        at.messageId,
        link
          ? tHtml(locale, 'compaction.intoNew', {}, { link })
          : tHtml(locale, 'compaction.intoNewNoLink'),
      )
    } catch (error) {
      // The topic exists and is bound; a note that could not be rewritten
      // (deleted, or too old for the bot to edit) is not worth failing over.
      log.debug(`Could not rewrite the compaction note: ${describeError(error)}`)
    }
  }

  return {
    announce,
    forget(compactionId) {
      for (const key of steps.keys()) if (key.startsWith(`${compactionId}:`)) steps.delete(key)
    },
    onOpenPressed,
  }
}
