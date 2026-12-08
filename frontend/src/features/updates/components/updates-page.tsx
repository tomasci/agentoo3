import { CircleAlertIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { DefinitionList, Loading, PageHeader, StatusBadge } from '@/shared/components'
import { formatDateTime } from '@/shared/lib/date'
import { Alert, AlertDescription, AlertTitle } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import { Card, CardContent } from '@/shared/ui/card'
import { Spinner } from '@/shared/ui/spinner'
import { useOpenUpdateDrawer } from '../hooks/use-open-update-drawer'
import { useCheckForUpdates, useUpdateStatus } from '../hooks/use-updates'

/**
 * System → Updates: the running version against the latest one the server's
 * hourly check found, when that check last ran and how it went, plus a Check
 * now button. The check itself is the server's (a worker); this page only
 * reads its result and can ask for one early.
 */
export function UpdatesPage() {
  const { t, i18n } = useTranslation()
  const status = useUpdateStatus()
  const check = useCheckForUpdates()
  const openDrawer = useOpenUpdateDrawer()

  const data = status.data
  const updateAvailable = Boolean(data?.updateAvailable)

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

      {status.isError && (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertTitle>{t('updates.page.loadFailed')}</AlertTitle>
          <AlertDescription>
            {apiErrorMessage(status.error, t('updates.page.loadFailed'))}
          </AlertDescription>
        </Alert>
      )}
      {!status.isError && status.isPending && <Loading label={t('common.loading')} block />}
      {!status.isError && data && (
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

      <Card>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-3">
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
              variant={updateAvailable ? 'default' : 'secondary'}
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
        </CardContent>
      </Card>
    </div>
  )
}
