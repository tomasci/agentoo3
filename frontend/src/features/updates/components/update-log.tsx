import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Code, Loading } from '@/shared/components'
import { Button } from '@/shared/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/shared/ui/collapsible'
import { useUpdateLog } from '../hooks/use-update-log'
import { logPath } from '../lib/commands'

/**
 * The end of a finished run's log, collapsible, with where the whole thing is
 * on the server. Open to begin with: it is only shown for a run that did not
 * go well, and the reason is the first thing the reader came here to find.
 *
 * The lines arrive already redacted by the API (tokens and `user:password@`
 * masked) and are rendered as text, never as markup.
 */
export function UpdateLog({ runId }: { runId: string }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(true)
  const log = useUpdateLog(runId)

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">{t('updates.log.heading')}</span>
        <CollapsibleTrigger render={<Button type="button" variant="ghost" size="sm" />}>
          {open ? (
            <ChevronDownIcon data-icon="inline-start" />
          ) : (
            <ChevronRightIcon data-icon="inline-start" />
          )}
          {open ? t('updates.log.hide') : t('updates.log.show')}
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent className="flex flex-col gap-2">
        {log.isPending && <Loading label={t('updates.log.loading')} />}
        {log.isError && (
          <p className="text-sm text-muted-foreground">{t('updates.log.unavailable')}</p>
        )}
        {log.data && (
          <>
            {log.data.lines.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('updates.log.empty')}</p>
            ) : (
              <section
                // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable log with nothing of its own to activate — it still needs a stop in the tab order, the only way a keyboard user (no scroll wheel, no touch) can reach and scroll it.
                tabIndex={0}
                aria-label={t('updates.log.heading')}
                className="rounded-md outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <Code block wrap>
                  {log.data.lines.join('\n')}
                </Code>
              </section>
            )}
            {log.data.truncated && (
              <p className="text-xs text-muted-foreground">{t('updates.log.truncated')}</p>
            )}
          </>
        )}
        <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {t('updates.log.path')} <Code wrap>{logPath(runId)}</Code>
        </p>
      </CollapsibleContent>
    </Collapsible>
  )
}
