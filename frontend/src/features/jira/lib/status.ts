import type { Tone } from '@/shared/components'
import type { JiraStatusCategory } from './types'

// Jira groups every workflow's own status names into three categories, and
// those, not the names, are what carry the colour: a team's "Ready for QA"
// and "Code review" are both just "in progress" to anyone who has not read
// their board. `unknown` is a status the server could not categorise — it gets
// the neutral dot too, and `STATUS_MUTED` below is what tells the two apart.
export const STATUS_TONE: Record<JiraStatusCategory, Tone> = {
  new: 'neutral',
  indeterminate: 'accent',
  done: 'success',
  unknown: 'neutral',
}

/** `unknown` reads as "nothing known" rather than as a to-do, so its text is
 * muted as well as its dot being grey. */
export const STATUS_MUTED: Record<JiraStatusCategory, boolean> = {
  new: false,
  indeterminate: false,
  done: false,
  unknown: true,
}
