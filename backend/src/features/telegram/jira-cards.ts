// A Jira draft as a Telegram message: what the agent wants to send to Jira, in
// the topic, with the buttons that decide it. The web app shows the same draft
// as a card under the turn's answer (frontend jira-turn-actions.tsx); this is
// that card in Telegram's terms.
//
// Pure: a card is a function of the draft as it stands, so the same call draws
// it when it is first posted and every time the draft changes after (sent from
// the app, revised by the agent, edited on its page). `shown` is what decides
// whether a message needs editing at all.
//
// Only drafts get cards. A move or an assignment happened already, and the
// agent's own answer says so.

import type { JiraActionDto } from '@/features/jira/actions-schema'
import { encodeCallback } from './callbacks'
import type { InlineKeyboardButton, InlineKeyboardMarkup } from './client'
import { escapeAttribute, escapeHtml, markdownToTelegramHtml, truncateText } from './format'
import { type Locale, t, tHtml } from './i18n'
import { jiraDraftUrl } from './keyboards'

/** The whole card stays under this, well inside Telegram's 4096. */
const CARD_MAX_CHARS = 3_900
/** Of a draft's text, at most this much is shown before it is cut; less when
 * the HTML it becomes is longer. The rest is on the draft's page. */
const BODY_MAX_CHARS = 2_500

export interface CardView {
  html: string
  /** Absent: the card has no buttons (sent, discarded, being sent). */
  keyboard: InlineKeyboardMarkup | undefined
}

export interface CardOptions {
  locale: Locale
  /** The web UI's address; without one there is no Edit button. */
  publicBaseUrl: string | null
  projectId: string | null
  /** When this card carries the turn's "Send all", how many drafts it sends.
   * Below two, no button. */
  sendAll: number
}

type Request = Record<string, unknown>

const str = (request: Request, key: string): string | undefined => {
  const value = request[key]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}
const strs = (request: Request, key: string): string[] => {
  const value = request[key]
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/** Is this action a card at all: a draft (or one on its way), or what one
 * became. Open tasks, moves and assignments are not. */
export const isCardKind = (action: JiraActionDto): boolean =>
  action.kind === 'create' || action.kind === 'comment' || action.kind === 'edit'

function keyOf(action: JiraActionDto): string {
  return action.result?.key ?? str(action.request, 'key') ?? action.context?.target?.key ?? ''
}

function titleKey(action: JiraActionDto) {
  const kind = action.kind as 'create' | 'comment' | 'edit'
  if (action.state === 'done') return `jira.done.${kind}` as const
  if (action.state === 'discarded') return `jira.discarded.${kind}` as const
  return `jira.draft.${kind}` as const
}

function title(action: JiraActionDto, locale: Locale): string {
  return tHtml(locale, titleKey(action), {
    key: keyOf(action),
    type: str(action.request, 'issueType') ?? '',
    project: str(action.request, 'project') ?? '',
  })
}

/** The task a comment or a change is about, as one line. */
function targetLine(action: JiraActionDto): string | null {
  const target = action.context?.target
  if (!target || action.kind === 'create') return null
  return `<b>${escapeHtml(target.key)}</b> · ${escapeHtml(truncateText(target.summary.replace(/\s+/g, ' ').trim(), 200))}`
}

/** A new task's facts besides its text, or which fields a change sets. */
function factsLine(action: JiraActionDto, locale: Locale): string | null {
  const r = action.request
  const facts: string[] = []
  if (action.kind === 'create') {
    const name = action.context?.assigneeName
    if (name) facts.push(t(locale, 'jira.assignee', { name }))
    else if (r.assignee === null) facts.push(t(locale, 'jira.unassigned'))
    const priority = str(r, 'priority')
    if (priority) facts.push(t(locale, 'jira.priority', { name: priority }))
    if (strs(r, 'labels').length > 0) {
      facts.push(t(locale, 'jira.labels', { names: strs(r, 'labels').join(', ') }))
    }
    if (strs(r, 'components').length > 0) {
      facts.push(t(locale, 'jira.components', { names: strs(r, 'components').join(', ') }))
    }
    const parent = str(r, 'parent')
    if (parent) facts.push(t(locale, 'jira.parent', { key: parent }))
  } else if (action.kind === 'edit') {
    const fields = ['summary', 'priority', 'labels', 'components', 'fields'].filter(
      (name) => r[name] !== undefined,
    )
    if (fields.length > 0) facts.push(t(locale, 'jira.fields', { names: fields.join(', ') }))
  }
  return facts.length > 0 ? `<i>${escapeHtml(facts.join(' · '))}</i>` : null
}

/**
 * Markdown as Telegram HTML in a folded quote, cut to fit `budget` characters
 * of HTML. Cut on the Markdown, before it is converted, so no tag is ever
 * split; cut again shorter while the result is still too long.
 */
function quotedBody(markdown: string, budget: number, locale: Locale): string {
  const open = '<blockquote expandable>'
  const close = '</blockquote>'
  const cutNote = `\n<i>${escapeHtml(t(locale, 'jira.cut'))}</i>`
  let room = Math.min(markdown.length, BODY_MAX_CHARS)
  for (let tries = 0; tries < 8 && room > 0; tries += 1) {
    const cut = room < markdown.length
    const html = markdownToTelegramHtml(cut ? truncateText(markdown, room) : markdown)
    const whole = `${open}${html}${close}${cut ? cutNote : ''}`
    if (whole.length <= budget) return whole
    room = Math.floor(room * 0.7)
  }
  return `<i>${escapeHtml(t(locale, 'jira.cut'))}</i>`
}

/** The text a draft carries, and what introduces it. */
function bodyOf(
  action: JiraActionDto,
  locale: Locale,
): { intro: string | null; markdown: string | null } {
  const r = action.request
  if (action.kind === 'comment') return { intro: null, markdown: str(r, 'body') ?? null }
  if (action.kind === 'create') {
    const description = str(r, 'description')
    return description
      ? { intro: null, markdown: description }
      : { intro: `<i>${escapeHtml(t(locale, 'jira.noDescription'))}</i>`, markdown: null }
  }
  const description = str(r, 'description')
  if (!description) return { intro: null, markdown: null }
  const intro =
    r.descriptionMode === 'replace' ? 'jira.descriptionReplace' : 'jira.descriptionAppend'
  return { intro: escapeHtml(t(locale, intro)), markdown: description }
}

function link(href: string | null | undefined, label: string): string | null {
  return href && /^https?:\/\//i.test(href)
    ? `<a href="${escapeAttribute(href)}">${escapeHtml(label)}</a>`
    : null
}

function sendLabel(action: JiraActionDto, locale: Locale): string {
  if (action.kind === 'create') return t(locale, 'btn.jiraCreate')
  if (action.kind === 'comment') return t(locale, 'btn.jiraPost')
  return t(locale, 'btn.jiraApply')
}

function keyboardFor(
  action: JiraActionDto,
  options: CardOptions,
): InlineKeyboardMarkup | undefined {
  if (action.state !== 'draft') return undefined
  const { locale } = options
  const rows: InlineKeyboardButton[][] = [
    [
      {
        text: sendLabel(action, locale),
        callback_data: encodeCallback({ kind: 'jiraSend', actionId: action.id }),
      },
      {
        text: t(locale, 'btn.jiraDiscard'),
        callback_data: encodeCallback({ kind: 'jiraDiscard', actionId: action.id }),
      },
    ],
  ]
  if (options.publicBaseUrl && options.projectId) {
    rows.push([
      {
        text: t(locale, 'btn.jiraEdit'),
        web_app: {
          url: jiraDraftUrl(options.publicBaseUrl, options.projectId, action.sessionId, action.id),
        },
      },
    ])
  }
  if (options.sendAll >= 2 && action.turnId) {
    rows.push([
      {
        text: t(locale, 'btn.jiraSendAll', { n: options.sendAll }),
        callback_data: encodeCallback({ kind: 'jiraSendAll', turnId: action.turnId }),
      },
    ])
  }
  return { inline_keyboard: rows }
}

/** The card for a draft, as it stands. */
export function renderJiraCard(action: JiraActionDto, options: CardOptions): CardView {
  const { locale } = options
  const head: string[] = []
  const tail: string[] = []

  if (action.state === 'done') {
    const result = action.result
    const open =
      action.kind === 'comment'
        ? link(result?.commentUrl ?? result?.url, t(locale, 'jira.openComment'))
        : link(result?.url, t(locale, 'jira.openInJira'))
    head.push(`<b>${title(action, locale)}</b>${open ? ` · ${open}` : ''}`)
    if (action.kind === 'create' && result?.summary) {
      head.push(escapeHtml(truncateText(result.summary.replace(/\s+/g, ' ').trim(), 300)))
    }
    if (action.kind === 'edit' && result?.changed?.length) {
      head.push(
        `<i>${escapeHtml(t(locale, 'jira.fields', { names: result.changed.join(', ') }))}</i>`,
      )
    }
  } else if (action.state === 'discarded') {
    head.push(title(action, locale))
  } else {
    head.push(`<b>${title(action, locale)}</b>`)
    const target = targetLine(action)
    if (target) head.push(target)
    if (action.kind === 'create') {
      const summary = str(action.request, 'summary')
      if (summary) head.push(`<b>${escapeHtml(truncateText(summary, 300))}</b>`)
    }
    if (action.kind === 'edit') {
      const summary = str(action.request, 'summary')
      if (summary) head.push(escapeHtml(truncateText(summary, 300)))
    }
    const facts = factsLine(action, locale)
    if (facts) head.push(facts)
    if (action.state === 'sending') tail.push(`<i>${escapeHtml(t(locale, 'jira.sending'))}</i>`)
    if (action.state === 'draft' && action.error) {
      tail.push(escapeHtml(t(locale, 'jira.lastError', { error: truncateText(action.error, 400) })))
    }
  }

  // A draft shows its text; a sent comment keeps it, so the topic still says
  // what was posted. A new task's description lives in Jira once it is created.
  const showsBody =
    action.state === 'draft' ||
    action.state === 'sending' ||
    (action.state === 'done' && action.kind === 'comment')
  if (showsBody) {
    const { intro, markdown } = bodyOf(action, locale)
    if (intro) head.push(intro)
    if (markdown) {
      const used = [...head, ...tail].join('\n').length + 2
      head.push(quotedBody(markdown, CARD_MAX_CHARS - used, locale))
    }
  }

  return { html: [...head, ...tail].join('\n'), keyboard: keyboardFor(action, options) }
}

/** What a card's message is told when its draft moved to a newer message. */
export function replacedCardHtml(locale: Locale): string {
  return `<i>${escapeHtml(t(locale, 'jira.replaced'))}</i>`
}

/** What a message shows, as one comparable string. */
export function shownOf(view: CardView): string {
  return JSON.stringify({ html: view.html, keyboard: view.keyboard ?? null })
}
