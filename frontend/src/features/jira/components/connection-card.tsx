import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { ConfirmDialog, toast } from '@/shared/components'
import { formatDateTime } from '@/shared/lib/date'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import { Item, ItemContent, ItemDescription, ItemHeader, ItemTitle } from '@/shared/ui/item'
import { Spinner } from '@/shared/ui/spinner'
import {
  type JiraConnection,
  useDeleteJiraConnection,
  useVerifyJiraConnection,
} from '../hooks/use-jira'
import { EditConnectionDialog, ReplaceTokenDialog } from './connection-dialogs'

/**
 * One saved connection: which site and account it is, whether it worked the
 * last time it was checked, how many projects rely on it, and the four things
 * that can be done to it.
 *
 * "Check again" is the one place a connection's health is re-read — the server
 * answers 200 either way and puts the reason on the connection itself
 * (`lastError`), so the result is whatever the row says afterwards, not this
 * call's return value. A removed connection takes Jira away from every project
 * that used it, which is what the confirm says before it happens.
 */
export function ConnectionCard({ connection }: { connection: JiraConnection }) {
  const { t, i18n } = useTranslation()
  const verify = useVerifyJiraConnection()
  const remove = useDeleteJiraConnection()
  const [editing, setEditing] = useState(false)
  const [replacingToken, setReplacingToken] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  const checkedAt = connection.lastVerifiedAt
    ? formatDateTime(connection.lastVerifiedAt, i18n.resolvedLanguage)
    : ''

  const check = () => {
    setActionError(null)
    verify.mutate(
      { path: { id: connection.id } },
      {
        onSuccess: (next) => {
          if (!next.lastError) toast.add({ title: t('jira.connection.checkOk'), type: 'success' })
        },
        onError: (e) => setActionError(apiErrorMessage(e, t('jira.connection.checkFailed'))),
      },
    )
  }

  const doRemove = () => {
    setActionError(null)
    remove.mutate(
      { path: { id: connection.id } },
      {
        onSuccess: () => toast.add({ title: t('jira.connection.removed'), type: 'success' }),
        onError: (e) => setActionError(apiErrorMessage(e, t('jira.connection.removeFailed'))),
        onSettled: () => setConfirmRemove(false),
      },
    )
  }

  return (
    <Item variant="outline" render={<article />} className="content-start">
      <ItemHeader>
        <ItemContent>
          <ItemTitle>{connection.name}</ItemTitle>
          <ItemDescription className="line-clamp-none font-mono wrap-anywhere">
            {connection.baseUrl}
          </ItemDescription>
          <ItemDescription className="line-clamp-none wrap-anywhere">
            {connection.accountName
              ? t('jira.connection.connectedAs', { name: connection.accountName })
              : t('jira.connection.notVerified')}
            {' · '}
            {connection.email}
          </ItemDescription>
          <ItemDescription className="line-clamp-none">
            {t('jira.connection.usedBy', { count: connection.projectCount })}
            {checkedAt && ` · ${t('jira.connection.checkedAt', { date: checkedAt })}`}
          </ItemDescription>
        </ItemContent>
      </ItemHeader>

      <div className="flex w-full basis-full flex-col gap-3">
        {connection.lastError && (
          <Alert variant="destructive">
            <AlertDescription className="wrap-anywhere">{connection.lastError}</AlertDescription>
          </Alert>
        )}
        {actionError && (
          <Alert variant="destructive">
            <AlertDescription>{actionError}</AlertDescription>
          </Alert>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={verify.isPending}
            onClick={check}
          >
            {verify.isPending && <Spinner data-icon="inline-start" />}
            {t('jira.connection.check')}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setEditing(true)}>
            {t('common.edit')}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setReplacingToken(true)}>
            {t('jira.connection.replaceToken')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={remove.isPending}
            onClick={() => setConfirmRemove(true)}
          >
            {t('jira.connection.remove')}
          </Button>
        </div>
      </div>

      <EditConnectionDialog connection={connection} open={editing} onOpenChange={setEditing} />
      <ReplaceTokenDialog
        connection={connection}
        open={replacingToken}
        onOpenChange={setReplacingToken}
      />
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={t('jira.connection.removeTitle', { name: connection.name })}
        description={
          connection.projectCount > 0
            ? t('jira.connection.removeConfirm', { count: connection.projectCount })
            : t('jira.connection.removeConfirmUnused')
        }
        confirmLabel={t('jira.connection.remove')}
        busy={remove.isPending}
        onConfirm={doRemove}
      />
    </Item>
  )
}
