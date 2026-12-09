import { StatusBadge } from '@/shared/components'
import { STATUS_MUTED, STATUS_TONE } from '../lib/status'
import type { JiraStatusCategory } from '../lib/types'

/**
 * A task's status as a pill: the workflow's own name for it, coloured by the
 * category Jira files that name under (`lib/status.ts`). Nothing renders for a
 * task with no status at all — an empty pill would just be a dot.
 */
export function JiraStatusBadge({
  status,
  category,
}: {
  status: string | null
  category: JiraStatusCategory
}) {
  if (!status) return null
  return (
    <StatusBadge
      tone={STATUS_TONE[category]}
      className={STATUS_MUTED[category] ? 'text-muted-foreground' : undefined}
    >
      {status}
    </StatusBadge>
  )
}
