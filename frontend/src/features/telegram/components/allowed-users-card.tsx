import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { Loading } from '@/shared/components'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/shared/ui/card'
import { Empty, EmptyHeader, EmptyTitle } from '@/shared/ui/empty'
import { Separator } from '@/shared/ui/separator'
import { useTelegramUsers } from '../hooks/use-telegram'
import { AddUserForm } from './add-user-form'
import { AllowedUserRow } from './allowed-user-row'

/**
 * Who may use the bot. It ignores everyone else, silently, so this list is
 * the whole access control — which is why the add form is on the same card
 * rather than somewhere a reader has to go looking for.
 *
 * Owns its own query states, so a failed settings load above does not hide
 * the list and a failed list does not hide the settings.
 */
export function AllowedUsersCard({ botUsername }: { botUsername: string | null }) {
  const { t } = useTranslation()
  const { data: users, isPending, isError, error } = useTelegramUsers()

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('telegram.users.heading')}</CardTitle>
        <CardDescription>{t('telegram.users.lead')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {isError && (
          <Alert variant="destructive">
            <AlertDescription>
              {apiErrorMessage(error, t('telegram.users.loadFailed'))}
            </AlertDescription>
          </Alert>
        )}
        {isPending && <Loading label={t('common.loading')} />}
        {users && users.length === 0 && (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>{t('telegram.users.empty')}</EmptyTitle>
            </EmptyHeader>
          </Empty>
        )}
        {users && users.length > 0 && (
          <>
            {/* The mode select on each row has no room for an explanation of
                what Auto, Code and Talk mean, so it is said once, above them. */}
            <p className="text-sm text-muted-foreground">{t('telegram.users.modeHint')}</p>
            <ul className="flex flex-col gap-2">
              {users.map((user) => (
                <li key={user.telegramUserId}>
                  <AllowedUserRow user={user} />
                </li>
              ))}
            </ul>
          </>
        )}

        <Separator />
        <h3 className="text-sm font-medium">{t('telegram.users.addHeading')}</h3>
        <AddUserForm botUsername={botUsername} />
      </CardContent>
    </Card>
  )
}
