// Small helpers shared by the lobby and the topic handlers: parsing what a user
// typed, and the few ways the bot answers (a reply, an edit, an error reason).

import { AppError } from '@/lib/errors'
import { type InlineKeyboardMarkup, TelegramApiError, type TelegramApiUser } from './client'
import type { BotContext } from './context'
import { type Destination, sendHtml } from './deliver'
import { truncateText } from './format'
import { type Locale, t } from './i18n'

export interface Command {
  /** Lowercase, without the slash or the `@bot` suffix. */
  name: string
  /** Everything after the command, trimmed; empty when there is none. */
  args: string
}

const COMMAND = /^\/([A-Za-z0-9_]{1,32})(?:@[A-Za-z0-9_]{1,64})?(?:\s+([\s\S]*))?$/

/** `text` as a bot command, or null if it is anything else (a path such as
 * `/etc/hosts` is not one: a command ends at whitespace or the end). */
export function parseCommand(text: string | undefined): Command | null {
  const match = COMMAND.exec(text?.trim() ?? '')
  if (!match) return null
  return { name: (match[1] as string).toLowerCase(), args: (match[2] ?? '').trim() }
}

/** How Telegram names a user, as shown next to their id in the web UI. */
export function displayNameOf(user: TelegramApiUser): string | null {
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ').trim()
  const handle = user.username ? `@${user.username}` : ''
  return [name, handle && name ? `(${handle})` : handle].filter(Boolean).join(' ') || null
}

/** A session title from the first words of a prompt: one line, about 60
 * characters. Null when there is nothing to make one of. */
export function promptTitle(text: string): string | null {
  const line = text.replace(/\s+/g, ' ').trim()
  return line === '' ? null : truncateText(line, 60)
}

/** A file name as stored with the session: no control characters, bounded. */
export function cleanFileName(name: string | undefined, fallback: string): string {
  // Dropped by code point rather than a regex of control characters, which
  // the linter (rightly) distrusts.
  const kept = Array.from(name ?? '')
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0
      return code > 0x1f && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)
    })
    .join('')
    .trim()
  return truncateText(kept, 120) || fallback
}

/** Why something failed, in words fit for a chat: the app's own message for an
 * error it raised on purpose, and nothing at all of any other. */
export function reasonOf(locale: Locale, error: unknown): string {
  if (error instanceof AppError) return error.message
  if (error instanceof TelegramApiError) return error.description
  return t(locale, 'error.generic')
}

const deliveryOf = (ctx: BotContext) => ({ client: ctx.client, sender: ctx.sender })

export function replyHtml(
  ctx: BotContext,
  to: Destination,
  html: string,
  keyboard?: InlineKeyboardMarkup,
) {
  return sendHtml(deliveryOf(ctx), to, html, keyboard)
}

/** Replaces a message's text and keyboard (none by default, which removes the
 * buttons so a finished menu cannot be pressed again). An edit that changes
 * nothing is not an error. */
export async function editHtml(
  ctx: BotContext,
  chatId: number,
  messageId: number,
  html: string,
  keyboard: InlineKeyboardMarkup = { inline_keyboard: [] },
): Promise<void> {
  try {
    await ctx.sender.run(chatId, () =>
      ctx.client.editMessageText({
        chat_id: chatId,
        message_id: messageId,
        text: html,
        parse_mode: 'HTML',
        reply_markup: keyboard,
        link_preview_options: { is_disabled: true },
      }),
    )
  } catch (error) {
    if (error instanceof TelegramApiError && error.isNotModified) return
    throw error
  }
}
