// How the bot names files attached to a session: the lines under "Attached to
// this session" when the task picker adds some, and under "Already in this
// session" on /task.
//
// Pure, like format.ts and keyboards.ts: a function of the files and the language.

import type { SessionFileDto } from '@/features/attachments/schema'
import { escapeHtml, truncateText } from './format'
import { type Locale, t, tHtml } from './i18n'

/** Lines listed before "+N more". Ten short lines are far below Telegram's
 * message cap, whatever the summaries say (each is cut, below). */
export const MAX_ATTACHED_LINES = 10

const MAX_SUMMARY_CHARS = 120
const MAX_FILENAME_CHARS = 80

/** One line of text, however the Jira side wrote it: whitespace collapsed and
 * cut, so a title with a newline cannot start a line of its own. */
const oneLine = (text: string, max: number): string =>
  truncateText(text.replace(/\s+/g, ' ').trim(), max)

/**
 * One file as an HTML line: a Jira task as `<b>AB-1234</b> · summary
 * (Status)`, any other file as its name. Everything from the file is escaped,
 * so nothing a person typed in Jira or in a filename can become markup.
 */
export function fileLine(file: SessionFileDto): string {
  const { origin } = file
  if (origin === null) return escapeHtml(oneLine(file.originalFilename, MAX_FILENAME_CHARS))
  const summary = oneLine(origin.summary, MAX_SUMMARY_CHARS)
  const status = origin.status ? oneLine(origin.status, 40) : ''
  return [
    `<b>${escapeHtml(origin.key)}</b>`,
    ...(summary ? ['·', escapeHtml(summary)] : []),
    ...(status ? [`(${escapeHtml(status)})`] : []),
  ].join(' ')
}

/** The files, one per line, the oldest first, capped with "+N more". Empty for
 * none. */
export function fileLinesHtml(files: readonly SessionFileDto[], locale: Locale): string {
  const lines = [...files]
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
    .slice(0, MAX_ATTACHED_LINES)
    .map(fileLine)
  const rest = files.length - lines.length
  if (rest > 0) lines.push(tHtml(locale, 'attached.more', { n: rest }))
  return lines.join('\n')
}

/** The confirmation that files were attached: the header and the list, as one
 * message's text. Empty when there is nothing to name. */
export function attachedNoticeHtml(files: readonly SessionFileDto[], locale: Locale): string {
  if (files.length === 0) return ''
  return `${escapeHtml(t(locale, 'attached.header'))}\n${fileLinesHtml(files, locale)}`
}
