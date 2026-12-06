// Getting text into a chat: the one place that knows how a reply is cut into
// messages, what happens to one too long to read in a chat, and what to do
// when Telegram will not parse what was sent.
//
// Every send goes through the per-chat queue (sender.ts), so this is also what
// keeps a long reply's pieces in order.

import {
  type InlineKeyboardMarkup,
  type SentMessage,
  TelegramApiError,
  type TelegramClient,
} from './client'
import {
  escapeHtml,
  MAX_REPLY_CHUNKS,
  markdownToTelegramHtml,
  splitTelegramHtml,
  stripTelegramHtml,
  TELEGRAM_MESSAGE_LIMIT,
  truncateText,
} from './format'
import { type Locale, t } from './i18n'
import type { ChatSender } from './sender'

/** How much of a reply too long for the chat is shown before "full reply attached". */
const PREVIEW_CHARS = 800

export interface Destination {
  chatId: number
  /** Absent for the lobby, the chat outside any topic. */
  threadId?: number
}

export interface DeliveryContext {
  client: Pick<TelegramClient, 'sendMessage' | 'sendDocument'>
  sender: ChatSender
}

const thread = (to: Destination) =>
  to.threadId === undefined ? {} : { message_thread_id: to.threadId }

/**
 * One message of `html`. If Telegram will not parse it (a construct the
 * converter let through that the API rejects), it is sent again as plain text:
 * the user gets the words rather than nothing. `silent` sends it without a
 * notification, for a message that is a display and not news (the status).
 */
export async function sendHtml(
  ctx: DeliveryContext,
  to: Destination,
  html: string,
  keyboard?: InlineKeyboardMarkup,
  options: { silent?: boolean } = {},
): Promise<SentMessage> {
  const base = {
    chat_id: to.chatId,
    ...thread(to),
    ...(keyboard && { reply_markup: keyboard }),
    ...(options.silent && { disable_notification: true }),
    link_preview_options: { is_disabled: true },
  }
  try {
    return await ctx.sender.run(to.chatId, () =>
      ctx.client.sendMessage({ ...base, text: html, parse_mode: 'HTML' }),
    )
  } catch (error) {
    if (!(error instanceof TelegramApiError) || !error.isParseError) throw error
    return ctx.sender.run(to.chatId, () =>
      ctx.client.sendMessage({ ...base, text: stripTelegramHtml(html) }),
    )
  }
}

/**
 * Sends `markdown` (an agent's reply) to `to`, optionally under a plain-text
 * `header`, with `keyboard` on the last message.
 *
 * A reply that would take more than MAX_REPLY_CHUNKS messages is not sent in
 * pieces: the chat gets a preview and the whole text as a `.md` file. The
 * file carries the raw markdown, which is the form the agent wrote and the one
 * a viewer can render properly.
 */
export async function deliverMarkdown(
  ctx: DeliveryContext,
  to: Destination,
  locale: Locale,
  args: { markdown: string; header?: string; keyboard?: InlineKeyboardMarkup },
): Promise<void> {
  const headerHtml = args.header ? escapeHtml(args.header) : ''
  const join = (...parts: string[]) => parts.filter((part) => part !== '').join('\n\n')
  const bodyHtml = args.markdown.trim() === '' ? '' : markdownToTelegramHtml(args.markdown)

  const chunks = splitTelegramHtml(join(headerHtml, bodyHtml))
  if (chunks.length === 0) return

  if (chunks.length > MAX_REPLY_CHUNKS) {
    const note = `<i>${escapeHtml(t(locale, 'final.attached'))}</i>`
    // The preview is cut to leave room for the header and the note, which
    // must survive: the note is what tells the reader there is more.
    const room = TELEGRAM_MESSAGE_LIMIT - headerHtml.length - note.length - 8
    const [preview = ''] = splitTelegramHtml(
      markdownToTelegramHtml(truncateText(args.markdown, PREVIEW_CHARS)),
      Math.max(room, 32),
    )
    await sendHtml(ctx, to, join(headerHtml, preview, note), args.keyboard)
    await ctx.sender.run(to.chatId, () =>
      ctx.client.sendDocument({
        chat_id: to.chatId,
        ...thread(to),
        document: { filename: 'reply.md', content: args.markdown },
      }),
    )
    return
  }

  for (const [index, chunk] of chunks.entries()) {
    await sendHtml(ctx, to, chunk, index === chunks.length - 1 ? args.keyboard : undefined)
  }
}
