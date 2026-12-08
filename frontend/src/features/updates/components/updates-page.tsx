import { CircleAlertIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { DefinitionList, Loading, PageHeader, StatusBadge } from '@/shared/components'
import { formatDateTime } from '@/shared/lib/date'
import { Alert, AlertDescription, AlertTitle } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import { Card, CardContent } from '@/shared/ui/card'
import { Spinner } from '@/shared/ui/spinner'
import { useOpenUpdateDrawer } from '../hooks/use-open-update-drawer'
import { useUpdateRun } from '../hooks/use-update-run'
import { useCheckForUpdates, useUpdateStatus } from '../hooks/use-updates'
import { errorMessage, isServerGone } from '../lib/outage'
import { isUpdating } from '../lib/run-view'
import { UpdateConfirmDialog } from './update-confirm-dialog'
import { UpdateNowButton, UpdateUnsupported } from './update-now'
import { UpdatePanel } from './update-panel'

/**
 * System → Updates: the running version against the latest one the server's
 * hourly check found, when that check last ran and how it went, plus a Check
 * now button. The check itself is the server's (a worker); this page only
 * reads its result and can ask for one early.
 *
 * When that check says a release is out, Update now installs it, and the page
 * follows the update through to its end (`useUpdateRun`: the progress, the
 * restart it has to survive, how it ended). That is a second answer from a
 * second endpoint — the check says *whether* there is something to install,
 * the run state says whether this install *can* and what the last attempt did.
 */
export function UpdatesPage() {
  const { t, i18n } = useTranslation()
  const status = useUpdateStatus()
  const check = useCheckForUpdates()
  const run = useUpdateRun()
  const openDrawer = useOpenUpdateDrawer()
  const [confirmOpen, setConfirmOpen] = useState(false)
  const { refresh, resetRun, state: runState, view } = run

  // The running-turns count in the dialog is the one number that goes stale
  // while the page sits idle, so it is re-read as the dialog opens; and a
  // failure from the last time it was confirmed is not this time's.
  useEffect(() => {
    if (!confirmOpen) return
    refresh()
    resetRun()
  }, [confirmOpen, refresh, resetRun])

  const data = status.data
  const updateAvailable = Boolean(data?.updateAvailable)

  // An update takes the API away on purpose, so a status read that fails while
  // one is in flight is that outage — said by the progress as "Restarting…" —
  // and not a fault; and so is the leftover of one, until the status has been
  // read again after the update ended (`settling`). Only a failure the update
  // does not explain is an alarm.
  const updating = view !== null && isUpdating(view)
  const statusFailed = status.isError && !((updating || run.settling) && isServerGone(status.error))

  // A second alarm for the same unreachable server would only repeat the first.
  const runUnreachable =
    !statusFailed && (run.loadError !== null || run.connection.kind === 'offline')

  const updateSupported = runState?.supported === true
  const canUpdate = updateAvailable && !statusFailed && updateSupported && !updating

  // "Unknown" is its own state, not "up to date": with no release ever read
  // there is nothing the running version could be compared against.
  const state =
    !data || data.latestVersion === null
      ? 'unknown'
      : data.updateAvailable
        ? 'available'
        : 'upToDate'

  return (
    <div className="flex flex-col gap-8">
      <PageHeader title={t('updates.page.heading')} description={t('updates.page.lead')} />

      {statusFailed && (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertTitle>{t('updates.page.loadFailed')}</AlertTitle>
          <AlertDescription>
            {apiErrorMessage(status.error, t('updates.page.loadFailed'))}
          </AlertDescription>
        </Alert>
      )}
      {!statusFailed && data === undefined && <Loading label={t('common.loading')} block />}
      {!statusFailed && data && (
        <Card>
          <CardContent className="flex flex-col gap-3">
            <h3 className="text-base font-semibold">{t('updates.page.summaryHeading')}</h3>
            <DefinitionList
              items={[
                {
                  id: 'current',
                  term: t('updates.page.current'),
                  description: data.currentVersion,
                },
                {
                  id: 'latest',
                  term: t('updates.page.latest'),
                  description: data.latestVersion ?? t('updates.page.latestUnknown'),
                },
                {
                  id: 'status',
                  term: t('updates.page.status'),
                  description:
                    state === 'available' ? (
                      <StatusBadge tone="warning">{t('updates.page.available')}</StatusBadge>
                    ) : state === 'upToDate' ? (
                      <StatusBadge tone="success">{t('updates.page.upToDate')}</StatusBadge>
                    ) : (
                      <StatusBadge tone="neutral">{t('updates.page.unknown')}</StatusBadge>
                    ),
                },
                {
                  id: 'lastChecked',
                  term: t('updates.page.lastChecked'),
                  description: data.lastCheckedAt
                    ? formatDateTime(data.lastCheckedAt, i18n.resolvedLanguage) ||
                      data.lastCheckedAt
                    : t('updates.page.never'),
                },
                {
                  id: 'lastResult',
                  term: t('updates.page.lastResult'),
                  description:
                    data.lastCheckOk === null
                      ? t('updates.page.never')
                      : data.lastCheckOk
                        ? t('updates.page.resultOk')
                        : t('updates.page.resultFailed', {
                            error: data.lastError ?? t('updates.page.unknown'),
                          }),
                },
              ]}
            />
          </CardContent>
        </Card>
      )}

      {runUnreachable && (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertDescription>
            {run.loadError !== null
              ? errorMessage(run.loadError, t('updates.runLoadFailed'))
              : t('updates.connectionLost')}
          </AlertDescription>
        </Alert>
      )}
      {runState && view && <UpdatePanel state={runState} view={view} connection={run.connection} />}

      <Card>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-3">
            {canUpdate && <UpdateNowButton onClick={() => setConfirmOpen(true)} />}
            <Button
              type="button"
              variant="outline"
              disabled={check.isPending}
              onClick={() => check.mutate(undefined)}
            >
              {check.isPending && <Spinner data-icon="inline-start" />}
              {check.isPending ? t('updates.page.checking') : t('updates.page.checkNow')}
            </Button>
            <Button
              type="button"
              variant={updateAvailable && !updateSupported ? 'default' : 'secondary'}
              onClick={openDrawer}
            >
              {t('updates.open')}
            </Button>
          </div>
          {check.isError && (
            <Alert variant="destructive">
              <CircleAlertIcon />
              <AlertTitle>{t('updates.page.checkFailed')}</AlertTitle>
              <AlertDescription>
                {apiErrorMessage(check.error, t('updates.page.checkFailed'))}
              </AlertDescription>
            </Alert>
          )}
          {runState && !runState.supported && (
            <UpdateUnsupported reason={runState.unsupportedReason} />
          )}
        </CardContent>
      </Card>

      {runState && data?.latestVersion && (
        <UpdateConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          state={runState}
          latestVersion={data.latestVersion}
          busy={run.runPending}
          error={run.runError}
          onConfirm={() => run.startRun(() => setConfirmOpen(false))}
        />
      )}
    </div>
  )
}
