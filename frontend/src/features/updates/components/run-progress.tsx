import { useTranslation } from 'react-i18next'
import { Code, Loading } from '@/shared/components'
import { formatTimeOfDay } from '@/shared/lib/date'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/shared/ui/card'
import { logPath, UPDATE_LOG_DIR } from '../lib/commands'
import { realVersion } from '../lib/revision'
import { type PhaseKind, phaseKind } from '../lib/run-phase'
import type { UpdateRun } from '../model/types'

/** An unreachable API that the update is expected to cause. */
interface Outage {
  /** `restarting`: the API itself is being restarted. `reconnecting`: something
   *  earlier in the update (Redis, nginx) took it away briefly. */
  kind: 'restarting' | 'reconnecting'
  /** The outage has gone on longer than an update's restarts should take. */
  slow: boolean
}

interface RunProgressProps {
  /** The run being followed; `null` while the update is asked for and no run has started. */
  run: UpdateRun | null
  /** Set while the API is unreachable and the update is why. */
  outage: Outage | null
}

/**
 * Where an update is, in words. The phase is the updater's own free-form
 * string, mapped to the handful of things the reader cares about; one this
 * build has never heard of reads as a plain "Updating" rather than as an error.
 *
 * During an update the API goes away *on purpose*, so a read that fails then
 * is "Restarting…" or "Reconnecting…", not a fault. If it goes on much longer
 * than that should take, `outage.slow` says so and points at the log on the
 * server, since the API that would have served it is the thing that is down.
 */
export function RunProgress({ run, outage }: RunProgressProps) {
  const { t, i18n } = useTranslation()

  if (!run) {
    return (
      <Card>
        <CardContent className="flex flex-col gap-2">
          <Loading
            label={outage ? t('updates.progress.reconnecting') : t('updates.progress.requested')}
          />
          {outage && <OutageNote outage={outage} runId={null} />}
        </CardContent>
      </Card>
    )
  }

  const from = realVersion(run.from)
  const to = realVersion(run.to)
  const kind: PhaseKind | 'reconnecting' = outage ? outage.kind : phaseKind(run.phase)
  const drain = run.drain

  let label: string
  switch (kind) {
    case 'checking':
      label = t('updates.progress.checking')
      break
    case 'waiting':
      label =
        drain && drain.running > 0
          ? t('updates.progress.waiting', { count: drain.running })
          : t('updates.progress.waitingUnknown')
      break
    case 'lock':
      label = t('updates.progress.waitingForLock')
      break
    case 'reconnecting':
      label = t('updates.progress.reconnecting')
      break
    case 'migrating':
      label = t('updates.progress.migrating')
      break
    case 'restarting':
      label = t('updates.progress.restarting')
      break
    case 'verifying':
      label = t('updates.progress.verifying')
      break
    default:
      label = t('updates.progress.updating')
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('updates.progress.heading')}</CardTitle>
        {from && to && (
          <CardDescription>{t('updates.progress.versions', { from, to })}</CardDescription>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {/* A live region: the label changes with nobody touching the page, and
            a screen reader should hear that the update moved on. */}
        <div aria-live="polite">
          <Loading label={label} />
        </div>
        {!outage && kind === 'waiting' && drain && (
          <p className="text-sm text-muted-foreground">
            {t('updates.progress.deadline', {
              time: formatTimeOfDay(drain.deadline, i18n.resolvedLanguage),
            })}
          </p>
        )}
        {!outage && kind === 'updating' && run.step && (
          <p className="text-sm text-muted-foreground">
            {t('updates.progress.step', { step: run.step })}
          </p>
        )}
        {outage && <OutageNote outage={outage} runId={run.runId} />}
      </CardContent>
    </Card>
  )
}

/** What to tell the reader while the API cannot be reached, and when it has
 *  been unreachable longer than it should. */
function OutageNote({ outage, runId }: { outage: Outage; runId: string | null }) {
  const { t } = useTranslation()
  return (
    <>
      <p className="text-sm text-muted-foreground">
        {outage.kind === 'restarting'
          ? t('updates.progress.restartingHint')
          : t('updates.progress.reconnectingHint')}
      </p>
      {outage.slow && (
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium">{t('updates.progress.restartSlow')}</p>
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
            {t('updates.progress.restartSlowLog')}{' '}
            <Code wrap>{runId ? logPath(runId) : UPDATE_LOG_DIR}</Code>
          </p>
        </div>
      )}
    </>
  )
}
