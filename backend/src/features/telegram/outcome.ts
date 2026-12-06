// How a turn that did not end normally is worded in a chat. Its own module
// because two messages say it: the answer that follows the turn (outbound.ts)
// and the summary the turn's status message turns into (progress.ts), and the
// second must not import the first.

import type { TurnOutcome } from '@/lib/events'
import { truncateText } from './format'
import { type Locale, t } from './i18n'

/** The most of a failure's detail put in a chat. */
export const MAX_DETAIL_CHARS = 300

/** The line that opens a message about a turn that did not end normally, or
 * null for one that did. */
export function outcomeLine(
  locale: Locale,
  outcome: string | null,
  detail: string | null,
): string | null {
  const why = detail?.replace(/\s+/g, ' ').trim()
  const withDetail = (line: string) =>
    why ? `${line}: ${truncateText(why, MAX_DETAIL_CHARS)}` : line
  switch (outcome as TurnOutcome | null) {
    case 'completed':
    case 'drained':
    case 'continuing':
      return null
    case 'stopped_turn_limit':
      return t(locale, 'outcome.limit')
    case 'stopped_api_error':
      return withDetail(t(locale, 'outcome.apiError'))
    case 'stopped_execution_error':
      return withDetail(t(locale, 'outcome.execError'))
    case 'stopped_over_budget':
      return t(locale, 'outcome.budget')
    case 'failed':
      return withDetail(t(locale, 'outcome.failed'))
    case 'stalled':
      return withDetail(t(locale, 'outcome.stalled'))
    case 'interrupted':
      return t(locale, 'outcome.interrupted')
    case 'abandoned':
      return withDetail(t(locale, 'outcome.abandoned'))
    case 'stranded':
      return withDetail(t(locale, 'outcome.stranded'))
    default:
      return withDetail(t(locale, 'outcome.unknown'))
  }
}
