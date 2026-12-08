import { CircleAlertIcon, CircleCheckIcon, RotateCwIcon, TriangleAlertIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { formatDateTime } from '@/shared/lib/date'
import { Button } from '@/shared/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/shared/ui/card'
import { INSTALL_COMMAND } from '../lib/commands'
import { realVersion } from '../lib/revision'
import type { UpdateRun } from '../model/types'
import { TerminalCommand } from './terminal-command'
import { UpdateLog } from './update-log'

/**
 * How the latest run ended. Every way but success shows the updater's own
 * message and the end of its log: the reader is here to find out what went
 * wrong, and "the update failed" alone sends them to a terminal to look.
 *
 * `run.from` and `run.source` are never read for display except through
 * `realVersion`: when the updater could not read its config it fills them
 * with placeholders (forty zeros, `0.0.0`, empty strings) of the right type,
 * and a page that printed them would be stating something false.
 *
 * `stale` is a run that says "running" but has stopped reporting: the updater
 * died, and the page must not pretend it is still working.
 */
export function RunResult({ run, stale = false }: { run: UpdateRun; stale?: boolean }) {
  const { t, i18n } = useTranslation()
  const language = i18n.resolvedLanguage
  const from = realVersion(run.from)
  const to = realVersion(run.to)
  const message = run.error?.message ?? t('updates.result.noDetails')

  let icon = <TriangleAlertIcon aria-hidden="true" className="size-4 shrink-0" />
  let title: string
  let body: ReactNode = null
  let showLog = true

  if (stale) {
    title = t('updates.progress.stale')
    body = <p className="text-sm text-muted-foreground">{t('updates.progress.staleHint')}</p>
  } else {
    switch (run.state) {
      case 'succeeded':
        icon = <CircleCheckIcon aria-hidden="true" className="size-4 shrink-0" />
        title =
          from && to
            ? t('updates.result.succeeded', { from, to })
            : t('updates.result.succeededPlain')
        showLog = false
        body = (
          <>
            <p className="text-sm text-muted-foreground">{t('updates.result.succeededHint')}</p>
            <div>
              <Button type="button" variant="secondary" onClick={() => window.location.reload()}>
                <RotateCwIcon data-icon="inline-start" />
                {t('updates.result.reload')}
              </Button>
            </div>
          </>
        )
        break
      case 'up_to_date':
        icon = <CircleCheckIcon aria-hidden="true" className="size-4 shrink-0" />
        title = t('updates.result.upToDate')
        showLog = false
        break
      case 'rolled_back':
        title = t('updates.result.rolledBack')
        body = <p className="text-sm text-muted-foreground wrap-anywhere">{message}</p>
        break
      case 'failed':
        icon = <CircleAlertIcon aria-hidden="true" className="size-4 shrink-0" />
        title = t('updates.result.failed')
        body = (
          <>
            <p className="text-sm text-muted-foreground wrap-anywhere">{message}</p>
            {run.pastMigration && (
              <div className="flex flex-col gap-2">
                <p className="text-sm">{t('updates.result.pastMigration')}</p>
                <TerminalCommand command={INSTALL_COMMAND} />
              </div>
            )}
          </>
        )
        break
      case 'refused':
        title = t('updates.result.refused')
        body = (
          <>
            <p className="text-sm text-muted-foreground wrap-anywhere">{message}</p>
            {/* The updater waited for the install lock and gave up. The message
                says that; what it cannot know is who held it, and the likeliest
                holder is someone running the installer by hand. */}
            {run.error?.code === 'locked' && (
              <p className="text-sm">{t('updates.result.lockedHint')}</p>
            )}
          </>
        )
        break
      case 'interrupted':
        title = t('updates.result.interrupted')
        body = <p className="text-sm text-muted-foreground wrap-anywhere">{message}</p>
        break
      case 'running':
        // Not reachable: a fresh running run is `RunProgress`'s, and a silent
        // one arrives here with `stale`. Said as what it is rather than left
        // blank if that ever changes.
        title = t('updates.progress.stale')
        break
    }
  }

  const when = stale ? run.heartbeatAt : run.finishedAt
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-start gap-2">
          {icon}
          <span className="min-w-0 wrap-anywhere">{title}</span>
        </CardTitle>
        {when && (
          <CardDescription>
            {t(stale ? 'updates.progress.lastHeard' : 'updates.result.finishedAt', {
              when: formatDateTime(when, language),
            })}
          </CardDescription>
        )}
      </CardHeader>
      {(body || showLog) && (
        <CardContent className="flex flex-col gap-3">
          {body}
          {showLog && <UpdateLog runId={run.runId} />}
        </CardContent>
      )}
    </Card>
  )
}
