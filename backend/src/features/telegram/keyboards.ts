// The buttons the bot puts under its messages, and the links they carry.
//
// Pure: a keyboard is a function of the topic, the mode and the settings, so
// the same call builds it for a relayed answer, for a topic's welcome message
// and for the edit that follows a mode switch.

import type { RequestedMode } from '@/features/sessions/schema'
import { encodeCallback } from './callbacks'
import type { InlineKeyboardButton, InlineKeyboardMarkup } from './client'
import { type Locale, t } from './i18n'

/** Where a session lives in the web UI. `publicBaseUrl` has no trailing slash
 * (settings.ts normalizes it). */
export const sessionAppUrl = (publicBaseUrl: string, projectId: string, sessionId: string) =>
  `${publicBaseUrl}/projects/${projectId}/sessions/${sessionId}`

/** The Jira task picker of a session: the page the frontend serves inside
 * Telegram's Mini App, under the session's own address. */
export const sessionJiraUrl = (publicBaseUrl: string, projectId: string, sessionId: string) =>
  `${sessionAppUrl(publicBaseUrl, projectId, sessionId)}/jira`

/** A Jira draft's own page: its card, to edit before sending. Served by the
 * frontend under the session's address, opened as a Mini App. */
export const jiraDraftUrl = (
  publicBaseUrl: string,
  projectId: string,
  sessionId: string,
  actionId: string,
) => `${sessionJiraUrl(publicBaseUrl, projectId, sessionId)}/drafts/${actionId}`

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

/** The button that opens a session's Jira task picker, or nothing when the web
 * UI has no address. `label` is the longer "Choose Jira tasks" where the button
 * is the point of the message, and the shorter "Jira tasks" beside another. */
export function jiraTasksButton(
  publicBaseUrl: string | null,
  projectId: string,
  sessionId: string,
  locale: Locale,
  label: 'btn.chooseJira' | 'btn.jiraTasks' = 'btn.chooseJira',
): InlineKeyboardButton | null {
  if (!publicBaseUrl) return null
  return {
    text: t(locale, label),
    web_app: { url: sessionJiraUrl(publicBaseUrl, projectId, sessionId) },
  }
}

/**
 * "Open in app", and beside it the Jira task picker when the session's project
 * has Jira (`jira`): the one row every topic keyboard that links to the app
 * carries, so the picker is wherever "Open in app" is. Empty when the web UI has
 * no address, since both buttons open a page of it.
 */
export function appButtons(
  publicBaseUrl: string | null,
  projectId: string,
  sessionId: string,
  locale: Locale,
  jira: boolean,
): InlineKeyboardButton[] {
  const open = openInAppButton(publicBaseUrl, projectId, sessionId, locale)
  if (!open) return []
  const picker = jira
    ? jiraTasksButton(publicBaseUrl, projectId, sessionId, locale, 'btn.jiraTasks')
    : null
  return picker ? [open, picker] : [open]
}

/** An "Open in app" button for one session, or nothing when the web UI has no
 * address. What /app answers with inside a topic; `jira` (the project has a
 * Jira connection) adds the task picker's button beside it. */
export function openSessionKeyboard(
  publicBaseUrl: string | null,
  projectId: string,
  sessionId: string,
  locale: Locale,
  options: { jira?: boolean } = {},
): InlineKeyboardMarkup | undefined {
  const row = appButtons(publicBaseUrl, projectId, sessionId, locale, options.jira === true)
  return row.length > 0 ? { inline_keyboard: [row] } : undefined
}

/** The one button under the confirmation that tasks were attached: send what is
 * waiting now, without writing anything. */
export function sendNowKeyboard(topicId: string, locale: Locale): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        {
          text: t(locale, 'btn.sendNow'),
          callback_data: encodeCallback({ kind: 'sendNow', topicId }),
        },
      ],
    ],
  }
}

/** The order the mode buttons appear in, left to right. */
const MODE_ORDER: readonly RequestedMode[] = ['auto', 'code', 'qa']

/** Put in front of the label of the mode a topic is in. A plain character, not
 * an emoji, and not translated, so it reads the same in every language. */
export const CURRENT_MODE_MARK = '✓ '

/**
 * One row of three buttons, Auto · Code · Talk, with the topic's current mode
 * marked. Every button's callback names the mode it switches *to*, the marked
 * one included, not "toggle": a press on a stale keyboard then does what its
 * label said, instead of undoing a newer change. Pressing the marked one is
 * harmless: the mode is set to what it already is and the keyboard is redrawn.
 */
export function modeButtons(
  topicId: string,
  current: RequestedMode,
  locale: Locale,
): InlineKeyboardButton[] {
  return MODE_ORDER.map((mode) => ({
    text: `${mode === current ? CURRENT_MODE_MARK : ''}${t(locale, `mode.name.${mode}`)}`,
    callback_data: encodeCallback({ kind: 'mode', topicId, mode }),
  }))
}

/** The keyboard under a message in a session topic. */
export function topicKeyboard(args: {
  topicId: string
  mode: RequestedMode
  locale: Locale
  publicBaseUrl: string | null
  projectId: string
  sessionId: string
  /** The project has a Jira connection: the task picker sits beside "Open in app". */
  jira?: boolean
}): InlineKeyboardMarkup {
  const app = appButtons(
    args.publicBaseUrl,
    args.projectId,
    args.sessionId,
    args.locale,
    args.jira === true,
  )
  return {
    inline_keyboard: [
      ...(app.length > 0 ? [app] : []),
      modeButtons(args.topicId, args.mode, args.locale),
    ],
  }
}

/**
 * The buttons under a turn's status message: Stop, and a link to the session
 * when the web UI has an address and the session's project is known. The one
 * message of a topic that has no mode buttons, because it is replaced by a
 * summary when the turn ends and the answer that follows carries them.
 */
export function statusKeyboard(args: {
  topicId: string
  locale: Locale
  publicBaseUrl: string | null
  /** Null when the session's location could not be read: Stop alone is still useful. */
  projectId: string | null
  sessionId: string
  /** The project has a Jira connection: the task picker sits beside "Open in app".
   * A task attached while the turn runs goes with the next message. */
  jira?: boolean
}): InlineKeyboardMarkup {
  const stop: InlineKeyboardButton = {
    text: t(args.locale, 'btn.stop'),
    callback_data: encodeCallback({ kind: 'stop', topicId: args.topicId }),
  }
  const app =
    args.projectId === null
      ? []
      : appButtons(
          args.publicBaseUrl,
          args.projectId,
          args.sessionId,
          args.locale,
          args.jira === true,
        )
  return { inline_keyboard: [[stop, ...app]] }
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
