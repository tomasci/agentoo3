import { FlagIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { toast } from '@/shared/components'
import { cn } from '@/shared/lib/utils'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/shared/ui/tooltip'
import { type Session, useSetSessionFlag } from '../hooks/use-sessions'

/**
 * The mail-client flag on a session row: a filled orange flag while set, and
 * nothing at all while not — until the row is hovered, when a muted outline
 * offers to set it. Keyboard focus reveals it too, and so does a touch screen
 * (`pointer-coarse`), which has no hover to reveal it with and would
 * otherwise leave an invisible button under the finger.
 *
 * `group-hover/row` relies on DataTable naming its rows `group/row`.
 */
export function SessionFlagButton({ session, projectId }: { session: Session; projectId: string }) {
  const { t } = useTranslation()
  const setFlag = useSetSessionFlag(projectId)
  const flagged = session.flaggedAt !== null
  const label = t(flagged ? 'sessions.flag.clear' : 'sessions.flag.set')

  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        aria-label={label}
        onClick={() =>
          setFlag.mutate(
            { id: session.id, flagged: !flagged },
            {
              onError: (e) =>
                toast.add({ type: 'error', title: apiErrorMessage(e, t('sessions.flag.failed')) }),
            },
          )
        }
        className={cn(
          'flex size-6 items-center justify-center rounded-md outline-none transition-opacity hover:bg-muted focus-visible:opacity-100 focus-visible:ring-3 focus-visible:ring-ring/50',
          flagged
            ? 'text-orange-500 dark:text-orange-400'
            : 'text-muted-foreground opacity-0 group-hover/row:opacity-100 pointer-coarse:opacity-100',
        )}
      >
        <FlagIcon aria-hidden="true" className={cn('size-4', flagged && 'fill-current')} />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
