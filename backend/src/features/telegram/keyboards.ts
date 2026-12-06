// The buttons the bot puts under its messages, and the links they carry.
//
// Pure: a keyboard is a function of the topic, the mode and the settings, so
// the same call builds it for a relayed answer, for a topic's welcome message
// and for the edit that follows a mode toggle.

import type { TurnMode } from '@/features/sessions/schema'
import { encodeCallback } from './callbacks'
import type { InlineKeyboardButton, InlineKeyboardMarkup } from './client'
import { type Locale, t } from './i18n'

/** Where a session lives in the web UI. `publicBaseUrl` has no trailing slash
 * (settings.ts normalizes it). */
export const sessionAppUrl = (publicBaseUrl: string, projectId: string, sessionId: string) =>
  `${publicBaseUrl}/projects/${projectId}/sessions/${sessionId}`

/** A link to a topic of the bot's private chat. */
export const topicLink = (botUsername: string, threadId: number) =>
  `https://t.me/${botUsername}/${threadId}`

export function openInAppButton(
  publicBaseUrl: string | null,
  projectId: string,
  sessionId: string,
  locale: Locale,
): InlineKeyboardButton | null {
  if (!publicBaseUrl) return null
  return {
    text: t(locale, 'btn.openInApp'),
    web_app: { url: sessionAppUrl(publicBaseUrl, projectId, sessionId) },
  }
}

/** A lone "Open in app" button for one session, or nothing when the web UI has
 * no address. What /app answers with inside a topic. */
export function openSessionKeyboard(
  publicBaseUrl: string | null,
  projectId: string,
  sessionId: string,
  locale: Locale,
): InlineKeyboardMarkup | undefined {
  const open = openInAppButton(publicBaseUrl, projectId, sessionId, locale)
  return open ? { inline_keyboard: [[open]] } : undefined
}

/** Shows the topic's current mode, and switches to the other one when pressed.
 * The callback names the mode to switch *to*, not "toggle": a press on a stale
 * keyboard then does what its label said, instead of undoing a newer change. */
export function modeToggleButton(
  topicId: string,
  current: TurnMode,
  locale: Locale,
): InlineKeyboardButton {
  const next: TurnMode = current === 'qa' ? 'code' : 'qa'
  return {
    text: t(locale, current === 'qa' ? 'btn.modeToCode' : 'btn.modeToQa'),
    callback_data: encodeCallback({ kind: 'mode', topicId, mode: next }),
  }
}

/** The keyboard under a message in a session topic. */
export function topicKeyboard(args: {
  topicId: string
  mode: TurnMode
  locale: Locale
  publicBaseUrl: string | null
  projectId: string
  sessionId: string
}): InlineKeyboardMarkup {
  const open = openInAppButton(args.publicBaseUrl, args.projectId, args.sessionId, args.locale)
  return {
    inline_keyboard: [
      ...(open ? [[open]] : []),
      [modeToggleButton(args.topicId, args.mode, args.locale)],
    ],
  }
}

/**
 * The buttons under a turn's status message: Stop, and a link to the session
 * when the web UI has an address and the session's project is known. The one
 * message of a topic that has no mode toggle, because it is replaced by a
 * summary when the turn ends and the answer that follows carries the toggle.
 */
export function statusKeyboard(args: {
  topicId: string
  locale: Locale
  publicBaseUrl: string | null
  /** Null when the session's location could not be read: Stop alone is still useful. */
  projectId: string | null
  sessionId: string
}): InlineKeyboardMarkup {
  const stop: InlineKeyboardButton = {
    text: t(args.locale, 'btn.stop'),
    callback_data: encodeCallback({ kind: 'stop', topicId: args.topicId }),
  }
  const open =
    args.projectId === null
      ? null
      : openInAppButton(args.publicBaseUrl, args.projectId, args.sessionId, args.locale)
  return { inline_keyboard: [open ? [stop, open] : [stop]] }
}

/** The button under "Compacted into a new session" for a user who does not
 * auto-link: opens the session the compaction produced as a topic of this chat. */
export function compactedKeyboard(resultSessionId: string, locale: Locale): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        {
          text: t(locale, 'btn.openCompacted'),
          callback_data: encodeCallback({ kind: 'compacted', sessionId: resultSessionId }),
        },
      ],
    ],
  }
}

/** The lobby's "Open agentoo" button, when the web UI has an address. */
export function openAppKeyboard(
  publicBaseUrl: string | null,
  locale: Locale,
): InlineKeyboardMarkup | undefined {
  if (!publicBaseUrl) return undefined
  return {
    inline_keyboard: [[{ text: t(locale, 'btn.openApp'), web_app: { url: publicBaseUrl } }]],
  }
}
