import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { Loading, PageHeader } from '@/shared/components'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/shared/ui/empty'
import { useJiraConnections } from '../hooks/use-jira'
import { AddConnectionCard } from './add-connection-card'
import { ConnectionCard } from './connection-card'

/**
 * The System tab's Jira page: the connections — a Jira site plus the account
 * and token agentoo uses on it — that projects pick from in their own
 * Settings. Global, like an SSH key, so two projects on one site share one
 * token and it is renewed in one place.
 */
export function JiraPage() {
  const { t } = useTranslation()
  const { data, isPending, isError, error } = useJiraConnections()
  const connections = data?.connections ?? []

  return (
    <div className="flex max-w-3xl flex-col gap-5">
      <PageHeader title={t('jira.heading')} description={t('jira.lead')} />

      {isError && (
        <Alert variant="destructive">
          <AlertDescription>{apiErrorMessage(error, t('jira.loadFailed'))}</AlertDescription>
        </Alert>
      )}
      {isPending && <Loading label={t('common.loading')} block />}
      {!isPending && !isError && connections.length === 0 && (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>{t('jira.empty')}</EmptyTitle>
            <EmptyDescription>{t('jira.emptyHint')}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {connections.length > 0 && (
        <div className="flex flex-col gap-3">
          {connections.map((connection) => (
            <ConnectionCard key={connection.id} connection={connection} />
          ))}
        </div>
      )}

      <AddConnectionCard />
    </div>
  )
}
