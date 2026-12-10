// Telegram -> agentoo: what happens when someone writes to the bot.
//
// The access rule is the first thing in every path and is deliberately blunt:
// a private chat with a user on the allowlist, or nothing. Anyone else gets no
// reply and leaves no trace (no row written, no read of anything of theirs), so
// the bot is indistinguishable from a bot that does not exist to a stranger who
// finds its name.
//
// Updates for one chat are handled one at a time by the caller (the poller
// queues them per chat), so nothing here has to guard against two messages of
// one conversation running at once.

import type { RequestedMode } from '@/features/sessions/schema'
import { AppError } from '@/lib/errors'
import type { TelegramTopic } from './bindings'
import { type Callback, decodeCallback } from './callbacks'
import {
  type InlineKeyboardMarkup,
  type MessageGenerationStopped,
  TelegramApiError,
  type TelegramCallbackQuery,
  type TelegramMessage,
  type Update,
} from './client'
import { createCompactionLinks } from './compaction-links'
import type { BotContext } from './context'
import type { Destination } from './deliver'
import { truncateText } from './format'
import { type Locale, localeOf, t, tHtml } from './i18n'
import { keyboardHasJira, projectHasJira } from './jira-state'
import { jiraTasksButton, openAppKeyboard, openSessionKeyboard, topicKeyboard } from './keyboards'
import { createLinker } from './link'
import { createLobby, type LobbyHooks } from './lobby'
import {
  cleanFileName,
  displayNameOf,
  parseCommand,
  promptTitle,
  reasonOf,
  replyHtml,
} from './messaging'
import { describeError } from './runtime'
import { waitingLinesHtml } from './waiting'

/** Telegram will not let a bot download a file over this, whatever the size says. */
export const TELEGRAM_DOWNLOAD_LIMIT = 20 * 1024 * 1024

/** The mode `/mode <word>` names. Talk was called Q&A, so `qa` still works and
 * means the same (as `/qa` does for `/talk`). */
function modeNamed(word: string): RequestedMode | null {
  switch (word.toLowerCase()) {
    case 'auto':
      return 'auto'
    case 'code':
      return 'code'
    case 'talk':
    case 'qa':
      return 'qa'
    default:
      return null
  }
}

/** What a mode is confirmed with: the reply to /auto, /code, /talk, and the button's toast. */
const MODE_REPLY = { auto: 'mode.auto', code: 'mode.code', qa: 'mode.qa' } as const
const MODE_TOAST = { auto: 'toast.modeAuto', code: 'toast.modeCode', qa: 'toast.modeQa' } as const

/** How long an album is waited on for another picture before its prompt is sent. */
export const MEDIA_GROUP_SETTLE_MS = 1_200

/** Message kinds the bot understands it cannot pass on, as opposed to the
 * service messages (a topic closed, renamed) that are not meant for it at all. */
const UNSUPPORTED_KINDS = [
  'voice',
  'audio',
  'video',
  'video_note',
  'animation',
  'sticker',
  'location',
  'contact',
  'poll',
  'venue',
  'dice',
] as const

export interface Attachment {
  fileId: string
  name: string
  mime: string | undefined
  size: number | undefined
}

/** The file a message carries, if it carries one: a photo's largest size, or a document. */
export function pickAttachment(message: TelegramMessage): Attachment | null {
  if (message.photo && message.photo.length > 0) {
    const largest = message.photo.reduce((best, size) =>
      size.width * size.height > best.width * best.height ? size : best,
    )
    return {
      fileId: largest.file_id,
      // Telegram re-encodes every photo to JPEG.
      name: `photo-${message.message_id}.jpg`,
      mime: 'image/jpeg',
      size: largest.file_size,
    }
  }
  if (message.document) {
    return {
      fileId: message.document.file_id,
      name: cleanFileName(message.document.file_name, `file-${message.message_id}`),
      mime: message.document.mime_type,
      size: message.document.file_size,
    }
  }
  return null
}

export interface InboundHooks extends LobbyHooks {
  /** A prompt was just accepted for this topic (received at `receivedAt`, ms):
   * moves the running turn's status message below it, if there is one. */
  repost(topicId: string, receivedAt: number): Promise<void>
}

export interface Inbound {
  handleUpdate(update: Update): Promise<void>
  /** Sends the prompt of every album still waiting for another picture, now.
   * Called when the bot is reconfigured or stopped. */
  stop(): Promise<void>
  /** The chat an update belongs to (the caller queues per chat), or null for one with none. */
  chatOf(update: Update): number | null
}

interface PendingAlbum {
  topicId: string
  locale: Locale
  /** When the newest picture came in (ms). */
  receivedAt: number
  /** The first caption any picture of the album carried. */
  caption: string
  /** A name for the session if there is no caption: the first file's. */
  titleHint: string
  cancel: () => void
}

export function createInbound(ctx: BotContext, hooks: InboundHooks): Inbound {
  const { services, log, clock } = ctx
  const linker = createLinker(ctx, hooks)
  const lobby = createLobby(ctx, hooks, linker)
  const compaction = createCompactionLinks(ctx, linker)
  const albums = new Map<string, PendingAlbum>()

  const chatOf = (update: Update): number | null =>
    update.message?.chat.id ??
    update.callback_query?.message?.chat.id ??
    update.stopped_message_generation?.chat.id ??
    null

  /** A topic's keyboard, or undefined if the session has gone (a message is
   * still worth sending without its buttons). */
  async function keyboardFor(topic: TelegramTopic, locale: Locale) {
    if (topic.sessionId === null) return undefined
    try {
      const { projectId } = await services.sessions.getSessionLocation(topic.sessionId)
      return topicKeyboard({
        topicId: topic.id,
        mode: topic.mode,
        locale,
        publicBaseUrl: ctx.publicBaseUrl,
        projectId,
        sessionId: topic.sessionId,
        jira: await keyboardHasJira(services, log, projectId),
      })
    } catch (error) {
      log.debug(`No keyboard for topic ${topic.id}: ${describeError(error)}`)
      return undefined
    }
  }

  async function touch(from: TelegramMessage['from']): Promise<void> {
    try {
      await services.bindings.touchUser(from.id, {
        displayName: displayNameOf(from),
        languageCode: from.language_code,
      })
    } catch (error) {
      // Bookkeeping: the user can still be served without it.
      log.warn(`Could not record user ${from.id}: ${describeError(error)}`)
    }
  }

  // --- topics --------------------------------------------------------------------

  async function setMode(topic: TelegramTopic, mode: RequestedMode, locale: Locale) {
    await services.bindings.setTopicMode(topic.id, mode)
    const updated = { ...topic, mode }
    await replyHtml(
      ctx,
      { chatId: topic.chatId, threadId: topic.messageThreadId },
      tHtml(locale, MODE_REPLY[mode]),
      await keyboardFor(updated, locale),
    )
  }

  async function stop(topic: TelegramTopic, locale: Locale) {
    const to = { chatId: topic.chatId, threadId: topic.messageThreadId }
    if (topic.sessionId === null) return
    try {
      await services.sessions.interruptSession(topic.sessionId)
      await replyHtml(ctx, to, tHtml(locale, 'stop.requested'))
    } catch (error) {
      // The session is not running: nothing to stop, which is not a failure.
      if (error instanceof AppError && error.status === 409) {
        await replyHtml(ctx, to, tHtml(locale, 'stop.idle'))
        return
      }
      throw error
    }
  }

  /**
   * Answers /app with `keyboard`, or with a hint when there is none. Both
   * keyboard builders return nothing exactly when the app link is not set, so
   * the missing link is told rather than answered with a message that promises
   * a button and has none.
   */
  async function replyWithAppButton(
    to: Destination,
    locale: Locale,
    keyboard: InlineKeyboardMarkup | undefined,
    key: 'app.lobby' | 'app.session',
  ) {
    if (!keyboard) {
      await replyHtml(ctx, to, tHtml(locale, 'app.noLink'))
      return
    }
    await replyHtml(ctx, to, tHtml(locale, key), keyboard)
  }

  /** /app in a topic: the button opens that topic's session, not the app's front page. */
  async function openSessionInApp(topic: TelegramTopic, locale: Locale) {
    if (topic.sessionId === null) return
    const to = { chatId: topic.chatId, threadId: topic.messageThreadId }
    const location = await services.sessions.getSessionLocation(topic.sessionId).catch((error) => {
      if (error instanceof AppError && error.status === 404) return null
      throw error
    })
    if (!location) {
      // Deleted since the topic was read, before the sweep unbinds it: the same
      // answer as for a topic that is already a tombstone.
      await replyHtml(ctx, to, tHtml(locale, 'topic.deleted'))
      return
    }
    // The task picker's button is an extra: a project whose Jira could not be
    // read still gets the one /app is for.
    const jira = await projectHasJira(services, location.projectId).catch((error) => {
      log.warn(`Could not read the Jira setup of ${location.projectId}: ${describeError(error)}`)
      return false
    })
    await replyWithAppButton(
      to,
      locale,
      openSessionKeyboard(ctx.publicBaseUrl, location.projectId, topic.sessionId, locale, { jira }),
      'app.session',
    )
  }

  /** /task in a topic: the button that opens the Jira task picker for this
   * session, or what is missing for it to open (no Jira for the project, or no
   * address for the app). Says what already waits to go with the next message. */
  async function offerTaskPicker(topic: TelegramTopic, locale: Locale) {
    if (topic.sessionId === null) return
    const sessionId = topic.sessionId
    const to = { chatId: topic.chatId, threadId: topic.messageThreadId }
    const location = await services.sessions.getSessionLocation(sessionId).catch((error) => {
      if (error instanceof AppError && error.status === 404) return null
      throw error
    })
    if (!location) {
      await replyHtml(ctx, to, tHtml(locale, 'topic.deleted'))
      return
    }

    let jira: boolean
    try {
      jira = await projectHasJira(services, location.projectId)
    } catch (error) {
      log.warn(`Could not read the Jira setup of ${location.projectId}: ${describeError(error)}`)
      await replyHtml(ctx, to, tHtml(locale, 'task.failed'))
      return
    }
    if (!jira) {
      // The settings live in the app, so its button comes with the explanation.
      await replyHtml(
        ctx,
        to,
        tHtml(locale, 'task.noJira'),
        openSessionKeyboard(ctx.publicBaseUrl, location.projectId, sessionId, locale),
      )
      return
    }
    const choose = jiraTasksButton(ctx.publicBaseUrl, location.projectId, sessionId, locale)
    if (!choose) {
      await replyHtml(ctx, to, tHtml(locale, 'task.noLink'))
      return
    }

    // What the next message will carry already, read afresh. Not essential to
    // the picker opening, so a failure to read it is only a shorter answer.
    const waiting = await services.attachments
      .listFiles(sessionId)
      .then(({ files }) => files.filter((file) => file.waiting))
      .catch((error) => {
        log.warn(`Could not read the files of session ${sessionId}: ${describeError(error)}`)
        return []
      })
    const list = waiting.length > 0 ? waitingLinesHtml(waiting, locale) : ''
    await replyHtml(
      ctx,
      to,
      list
        ? `${tHtml(locale, 'task.pick')}\n\n${tHtml(locale, 'waiting.header')}\n${list}`
        : tHtml(locale, 'task.pick'),
      { inline_keyboard: [[choose]] },
    )
  }

  /** Sends `text` to the topic's session as a prompt, and names the session
   * after `titleSource` if it has no name yet. A refusal is told to the user. */
  async function sendPrompt(
    topic: TelegramTopic,
    text: string,
    locale: Locale,
    titleSource: string,
    receivedAt: number,
  ): Promise<void> {
    const sessionId = topic.sessionId
    if (sessionId === null) return
    const to = { chatId: topic.chatId, threadId: topic.messageThreadId }
    const before = (await services.sessions.sessionSummariesFor([sessionId])).get(sessionId)
    try {
      await services.sessions.sendMessage(sessionId, text, topic.mode)
    } catch (error) {
      log.warn(`Could not send a prompt to session ${sessionId}: ${describeError(error)}`)
      await replyHtml(ctx, to, tHtml(locale, 'send.failed', { reason: reasonOf(locale, error) }))
      return
    }

    // A turn that is already running has its status message above this one now:
    // the status is what the user is waiting on, so it goes below their message.
    // Not waited for: it can sit behind a rate limit, and this chat's next
    // update (a Stop press, say) must not wait behind that. The prompt is in
    // either way, so a failure is only logged.
    hooks
      .repost(topic.id, receivedAt)
      .catch((error) =>
        log.warn(`Could not re-post the status of topic ${topic.id}: ${describeError(error)}`),
      )

    // Naming the session is a courtesy; the prompt is already in. It publishes a
    // `session` event, which is what renames the topic (see outbound.ts).
    const title = promptTitle(titleSource)
    if (before && !before.title?.trim() && title) {
      try {
        await services.sessions.updateSession(sessionId, { title })
      } catch (error) {
        log.warn(`Could not title session ${sessionId}: ${describeError(error)}`)
      }
    }
  }

  /** Downloads the message's file from Telegram and attaches it to the session.
   * Returns the attachment's name, or null after telling the user why not. */
  async function attach(
    topic: TelegramTopic,
    attachment: Attachment,
    locale: Locale,
  ): Promise<string | null> {
    const sessionId = topic.sessionId
    if (sessionId === null) return null
    const to = { chatId: topic.chatId, threadId: topic.messageThreadId }
    const tooBig = () => replyHtml(ctx, to, tHtml(locale, 'file.tooBig'))
    const failed = () => replyHtml(ctx, to, tHtml(locale, 'file.failed'))

    // Telegram's own size is checked before asking for the file, and again on
    // what getFile reports: the first is a hint from the update, the second is
    // what a download would actually move.
    if (attachment.size !== undefined && attachment.size > TELEGRAM_DOWNLOAD_LIMIT) {
      await tooBig()
      return null
    }

    let filePath: string
    let size: number | undefined = attachment.size
    try {
      const info = await ctx.client.getFile({ file_id: attachment.fileId })
      if (info.file_size !== undefined && info.file_size > TELEGRAM_DOWNLOAD_LIMIT) {
        await tooBig()
        return null
      }
      filePath = info.file_path
      size = info.file_size ?? size
    } catch (error) {
      if (error instanceof TelegramApiError && /too big/i.test(error.description)) {
        await tooBig()
        return null
      }
      log.warn(`getFile failed: ${describeError(error)}`)
      await failed()
      return null
    }

    let body: ReadableStream<Uint8Array> | null
    try {
      body = (await ctx.client.downloadFile(filePath)).body
    } catch (error) {
      log.warn(`Could not download a file: ${describeError(error)}`)
      await failed()
      return null
    }
    if (!body) {
      await failed()
      return null
    }

    try {
      await services.attachments.uploadFile(sessionId, attachment.name, body, attachment.mime, size)
      return attachment.name
    } catch (error) {
      // The app refuses a file it will not keep (too large, a type it does not
      // take) with a message meant to be read: pass it on.
      if (error instanceof AppError) {
        await replyHtml(ctx, to, tHtml(locale, 'file.rejected', { reason: error.message }))
      } else {
        log.warn(`Could not store an attachment: ${describeError(error)}`)
        await failed()
      }
      return null
    }
  }

  /**
   * An album arrives as one update per picture. Each is attached as it comes,
   * but the prompt that tells the agent to look is sent once, a moment after
   * the last one: five pictures are one thought, not five turns.
   */
  function noteAlbumItem(
    key: string,
    topic: TelegramTopic,
    message: TelegramMessage,
    name: string,
    locale: Locale,
    receivedAt: number,
  ) {
    const existing = albums.get(key)
    existing?.cancel()
    const album: PendingAlbum = existing ?? {
      topicId: topic.id,
      locale,
      receivedAt,
      caption: '',
      titleHint: name,
      cancel: () => {},
    }
    album.caption ||= message.caption?.trim() ?? ''
    album.receivedAt = receivedAt
    album.cancel = clock.after(MEDIA_GROUP_SETTLE_MS, () => {
      albums.delete(key)
      void flushAlbum(album).catch((error) =>
        log.warn(`Could not send an album's prompt: ${describeError(error)}`),
      )
    })
    albums.set(key, album)
  }

  async function flushAlbum(album: PendingAlbum): Promise<void> {
    // Read afresh: the mode may have been switched while the album was arriving.
    const topic = await services.bindings.findTopicById(album.topicId)
    if (!topic || topic.sessionId === null) return
    const text = album.caption || t(album.locale, 'file.see')
    await sendPrompt(topic, text, album.locale, album.caption || album.titleHint, album.receivedAt)
  }

  async function onTopicMessage(message: TelegramMessage, threadId: number, locale: Locale) {
    const receivedAt = clock.now()
    const chatId = message.chat.id
    const to = { chatId, threadId }
    const topic = await services.bindings.findByThread(chatId, threadId)
    if (!topic) {
      await replyHtml(ctx, to, tHtml(locale, 'topic.unbound'))
      return
    }
    if (topic.sessionId === null) {
      await replyHtml(ctx, to, tHtml(locale, 'topic.deleted'))
      return
    }

    const command = parseCommand(message.text)
    if (command) {
      switch (command.name) {
        case 'auto':
          return setMode(topic, 'auto', locale)
        case 'code':
          return setMode(topic, 'code', locale)
        case 'talk':
        case 'qa':
          return setMode(topic, 'qa', locale)
        case 'mode': {
          const wanted = modeNamed(command.args)
          if (wanted) return setMode(topic, wanted, locale)
          await replyHtml(
            ctx,
            to,
            tHtml(locale, 'mode.current', { mode: t(locale, `mode.name.${topic.mode}`) }),
            await keyboardFor(topic, locale),
          )
          return
        }
        case 'stop':
          return stop(topic, locale)
        case 'help':
        case 'start':
          return lobby.help(chatId, locale, threadId)
        case 'app':
          return openSessionInApp(topic, locale)
        case 'task':
          return offerTaskPicker(topic, locale)
        case 'new':
        case 'sessions':
          await replyHtml(
            ctx,
            to,
            tHtml(locale, 'topic.wrongPlace', { command: `/${command.name}` }),
          )
          return
        // Any other slash-word is the user's text for the agent (a command it
        // may understand), not ours to refuse. /app is listed above because
        // the bot's own menu offers it: it would otherwise reach the agent as
        // a prompt and start a turn.
      }
    }

    const attachment = pickAttachment(message)
    if (attachment) {
      const name = await attach(topic, attachment, locale)
      if (name === null) return
      if (message.media_group_id) {
        noteAlbumItem(
          `${chatId}:${threadId}:${message.media_group_id}`,
          topic,
          message,
          name,
          locale,
          receivedAt,
        )
        return
      }
      const caption = message.caption?.trim()
      await sendPrompt(topic, caption || t(locale, 'file.see'), locale, caption || name, receivedAt)
      return
    }

    const text = message.text?.trim()
    if (text) {
      await sendPrompt(topic, text, locale, text, receivedAt)
      return
    }

    if (UNSUPPORTED_KINDS.some((kind) => kind in message)) {
      await replyHtml(ctx, to, tHtml(locale, 'file.unsupported'))
    }
  }

  // --- the lobby -----------------------------------------------------------------

  async function onLobbyMessage(message: TelegramMessage, locale: Locale) {
    const chatId = message.chat.id
    const command = parseCommand(message.text)
    switch (command?.name) {
      case 'start':
      case 'help':
        return lobby.help(chatId, locale)
      case 'new':
        return lobby.startNew(chatId, command.args, locale)
      case 'sessions':
        return lobby.startSessions(chatId, locale)
      case 'app':
        return replyWithAppButton(
          { chatId },
          locale,
          openAppKeyboard(ctx.publicBaseUrl, locale),
          'app.lobby',
        )
      case 'mode':
      case 'auto':
      case 'code':
      case 'talk':
      case 'qa':
      case 'stop':
      case 'task':
        await replyHtml(
          ctx,
          { chatId },
          tHtml(locale, 'lobby.topicOnly', { command: `/${command.name}` }),
        )
        return
      default:
        return lobby.hint(chatId, locale)
    }
  }

  // --- the entry points ----------------------------------------------------------

  async function onMessage(message: TelegramMessage) {
    // A private chat has the user's own id as its id; anything else (a group the
    // bot was added to, a channel) is not a conversation this bot has.
    if (message.chat.type !== 'private' || message.from.is_bot) return
    if (message.chat.id !== message.from.id) return
    if (!(await services.bindings.isAllowed(message.from.id))) return

    await touch(message.from)
    const locale = localeOf(message.from.language_code)
    const inTopic = message.is_topic_message === true && message.message_thread_id !== undefined
    if (inTopic) await onTopicMessage(message, message.message_thread_id as number, locale)
    else await onLobbyMessage(message, locale)
  }

  /** The Stop button on a status message. Reaching here already means an
   * allowlisted user pressing it in their own chat; the topic must be that
   * chat's too, so a button forwarded from someone else's cannot stop their
   * session. */
  async function onStopPressed(
    topicId: string,
    chatId: number,
    locale: Locale,
    ack: (text?: string) => Promise<void>,
  ) {
    const topic = await services.bindings.findTopicById(topicId)
    if (!topic || topic.sessionId === null || topic.chatId !== chatId) {
      await ack(t(locale, 'toast.failed'))
      return
    }
    try {
      await services.sessions.interruptSession(topic.sessionId)
    } catch (error) {
      // Not running: the turn ended before the press arrived, which is not a failure.
      if (error instanceof AppError && error.status === 409) {
        await ack(t(locale, 'stop.idle'))
        return
      }
      throw error
    }
    await ack(t(locale, 'toast.stopping'))
  }

  /** "Send now" under the confirmation that tasks were attached: the next
   * message, with nothing typed, so only what is waiting goes. The same chat
   * check as Stop's: a forwarded button names a topic that is not this chat's. */
  async function onSendNowPressed(
    topicId: string,
    at: { chatId: number; messageId: number },
    locale: Locale,
    ack: (text?: string) => Promise<void>,
  ) {
    const topic = await services.bindings.findTopicById(topicId)
    if (!topic || topic.sessionId === null || topic.chatId !== at.chatId) {
      await ack(t(locale, 'toast.failed'))
      return
    }
    let sent = true
    try {
      await services.sessions.sendMessage(topic.sessionId, '', topic.mode)
    } catch (error) {
      // The only way an empty message is refused is that nothing waits (the
      // user sent already, from here or from the app): the buttons' premise is
      // gone. Anything else is a failure.
      if (!(error instanceof AppError && error.status === 400)) throw error
      sent = false
    }
    // Answered before the edit: that can wait on the chat's flood control, and a
    // callback query that is not answered in time expires.
    await ack(t(locale, sent ? 'toast.sent' : 'toast.nothingWaiting'))
    // Either way the button has done what it can; leaving it would invite a
    // press that can only repeat this. The press itself already worked, so a
    // message that cannot be edited (too old, deleted) is not a failure.
    try {
      await ctx.sender.run(at.chatId, () =>
        ctx.client.editMessageReplyMarkup({
          chat_id: at.chatId,
          message_id: at.messageId,
          reply_markup: { inline_keyboard: [] },
        }),
      )
    } catch (error) {
      log.debug(`Could not remove the Send now button: ${describeError(error)}`)
    }
  }

  /** Telegram shows at most 200 characters of a callback's answer. */
  const toastText = (text: string) => truncateText(text.replace(/\s+/g, ' ').trim(), 190)

  /**
   * A Jira draft card's buttons: send it, discard it, or send every draft the
   * card's turn left. What the button names is proved to be a draft of the
   * session whose topic the card sits in, in this chat, before anything is
   * done: a card forwarded from someone else's chat names a draft of a session
   * this one has no topic for.
   *
   * The press is the person's, like the app's Send: the rule that keeps the
   * agent from sending a draft in the turn that made it does not apply. The
   * card itself is redrawn from the `jira_actions` event the change publishes,
   * the same way as when the draft is sent from the app.
   */
  async function onJiraPressed(
    callback: Extract<Callback, { kind: 'jiraSend' | 'jiraDiscard' | 'jiraSendAll' }>,
    at: { chatId: number; threadId: number | undefined },
    locale: Locale,
    ack: (text?: string) => Promise<void>,
  ) {
    const topic =
      at.threadId === undefined
        ? null
        : await services.bindings.findByThread(at.chatId, at.threadId)
    const sessionId = topic?.sessionId
    if (!topic || !sessionId) {
      await ack(t(locale, 'toast.failed'))
      return
    }
    const actions = await services.jiraActions.listActions(sessionId)

    if (callback.kind === 'jiraSendAll') {
      // The drafts this topic shows under that turn's answer and that still
      // wait: what the button's count said.
      const cards = await services.jiraCards.cardsForSession(sessionId)
      const ids = new Set(
        cards
          .filter((card) => card.topicId === topic.id && card.turnId === callback.turnId)
          .map((card) => card.actionId),
      )
      const drafts = actions.filter((a) => ids.has(a.id) && a.state === 'draft')
      if (drafts.length === 0) {
        await ack(t(locale, 'toast.jiraNotWaiting'))
        return
      }
      // Answered first: several drafts are several calls to Jira, and a press
      // not answered in time leaves a spinner and then an error. Each card
      // shows how its own send ended.
      await ack(t(locale, 'jira.sending'))
      for (const draft of drafts) {
        try {
          await services.jiraActions.sendDraft(sessionId, draft.id, 'user')
        } catch (error) {
          // The draft keeps the reason; its card shows it.
          if (!(error instanceof AppError)) throw error
        }
      }
      return
    }

    const action = actions.find((a) => a.id === callback.actionId)
    if (!action) {
      await ack(t(locale, 'toast.failed'))
      return
    }
    if (action.state !== 'draft') {
      await ack(t(locale, 'toast.jiraNotWaiting'))
      return
    }
    try {
      if (callback.kind === 'jiraDiscard') {
        await services.jiraActions.discardDraft(sessionId, action.id, 'user')
        await ack(t(locale, 'toast.jiraDiscarded'))
        return
      }
      const done = await services.jiraActions.sendDraft(sessionId, action.id, 'user')
      await ack(
        done.kind === 'create' && done.result
          ? t(locale, 'toast.jiraCreated', { key: done.result.key })
          : t(locale, 'toast.jiraSent'),
      )
    } catch (error) {
      // Jira's (or the rules') own reason: the draft stays, with it on the card.
      if (error instanceof AppError) {
        await ack(toastText(error.message))
        return
      }
      throw error
    }
  }

  async function onCallback(query: TelegramCallbackQuery) {
    const at = query.message
    if (!at || at.chat.id !== query.from.id || query.from.is_bot) return
    if (!(await services.bindings.isAllowed(query.from.id))) return

    const locale = localeOf(query.from.language_code)
    let answered = false
    // Always answered, even when the action fails: an unanswered query leaves a
    // spinner on the button for the user until Telegram gives up on it.
    const ack = async (text?: string) => {
      if (answered) return
      answered = true
      try {
        await ctx.client.answerCallbackQuery({
          callback_query_id: query.id,
          ...(text && { text }),
        })
      } catch (error) {
        log.debug(`Could not answer a callback query: ${describeError(error)}`)
      }
    }

    try {
      await touch(query.from)
      const callback = decodeCallback(query.data)
      if (!callback) {
        await ack()
        return
      }
      if (callback.kind === 'stop') {
        await onStopPressed(callback.topicId, at.chat.id, locale, ack)
        return
      }
      if (callback.kind === 'sendNow') {
        await onSendNowPressed(
          callback.topicId,
          { chatId: at.chat.id, messageId: at.message_id },
          locale,
          ack,
        )
        return
      }
      if (
        callback.kind === 'jiraSend' ||
        callback.kind === 'jiraDiscard' ||
        callback.kind === 'jiraSendAll'
      ) {
        await onJiraPressed(
          callback,
          { chatId: at.chat.id, threadId: at.message_thread_id },
          locale,
          ack,
        )
        return
      }
      if (callback.kind === 'compacted') {
        await compaction.onOpenPressed(
          callback.sessionId,
          { chatId: at.chat.id, messageId: at.message_id },
          locale,
          ack,
        )
        return
      }
      if (callback.kind !== 'mode') {
        await lobby.onCallback(
          callback,
          { chatId: at.chat.id, messageId: at.message_id },
          locale,
          ack,
        )
        return
      }

      const topic = await services.bindings.findTopicById(callback.topicId)
      // The topic must be this chat's own: a button forwarded from someone else's
      // chat names a topic that is not.
      if (!topic || topic.sessionId === null || topic.chatId !== at.chat.id) {
        await ack(t(locale, 'toast.failed'))
        return
      }
      await services.bindings.setTopicMode(topic.id, callback.mode)
      const keyboard = await keyboardFor({ ...topic, mode: callback.mode }, locale)
      if (keyboard) {
        try {
          await ctx.sender.run(at.chat.id, () =>
            ctx.client.editMessageReplyMarkup({
              chat_id: at.chat.id,
              message_id: at.message_id,
              reply_markup: keyboard,
            }),
          )
        } catch (error) {
          if (!(error instanceof TelegramApiError && error.isNotModified)) throw error
        }
      }
      await ack(t(locale, MODE_TOAST[callback.mode]))
    } catch (error) {
      log.warn(`Callback failed: ${describeError(error)}`)
      await ack(t(locale, 'toast.failed'))
    } finally {
      await ack()
    }
  }

  async function onStopped(stopped: MessageGenerationStopped) {
    const chatId = stopped.chat.id
    // This update names no sender, only a chat; in a private chat the two are
    // the same number, and a group or channel has a negative one.
    if (chatId <= 0 || !(await services.bindings.isAllowed(chatId))) return

    // The bot sends no drafts now (a running turn is a status message with its
    // own Stop button), so this should never arrive: at most from a draft an
    // older run of the bot left on screen. It still works, by the topic.
    if (stopped.message_thread_id === undefined) return
    const topic = await services.bindings.findByThread(chatId, stopped.message_thread_id)
    const sessionId = topic?.sessionId
    if (!sessionId) return

    try {
      await services.sessions.interruptSession(sessionId)
    } catch (error) {
      // Already finished: the Stop arrived after the turn did.
      if (error instanceof AppError && error.status === 409) return
      throw error
    }
  }

  return {
    chatOf,
    async stop() {
      const waiting = [...albums.values()]
      albums.clear()
      await Promise.allSettled(
        waiting.map((album) => {
          album.cancel()
          return flushAlbum(album)
        }),
      )
    },
    async handleUpdate(update) {
      try {
        if (update.message) await onMessage(update.message)
        else if (update.callback_query) await onCallback(update.callback_query)
        else if (update.stopped_message_generation)
          await onStopped(update.stopped_message_generation)
      } catch (error) {
        const chatId = chatOf(update)
        if (error instanceof TelegramApiError && error.isBlocked && chatId !== null) {
          // They blocked the bot between writing and our answer.
          await services.bindings.markUnreachable(chatId).catch(() => {})
          return
        }
        log.warn(`Could not handle an update: ${describeError(error)}`)
      }
    },
  }
}
