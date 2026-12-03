import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { Loading, PageHeader } from '@/shared/components'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { useTelegramSettings } from '../hooks/use-telegram'
import { AllowedUsersCard } from './allowed-users-card'
import { AppLinkCard } from './app-link-card'
import { BotTokenCard } from './bot-token-card'
import { HowToUseCard } from './how-to-use-card'
import { StatusCard } from './status-card'

/**
 * Everything about the Telegram bot, in one place: whether it is on and
 * working, its token, the app address it opens, and who may use it. It lives
 * in the system tab rather than Settings because it is the one page an
 * operator should have to visit to set the bot up, front to back.
 *
 * The settings are read once here (and polled — see `useTelegramSettings`) and
 * handed down, so the three cards that depend on them always agree about what
 * is stored. The allowed-users card and the how-to do not wait on them.
 */
export function TelegramPage() {
  const { t } = useTranslation()
  const { data: settings, isPending, isError, error, dataUpdatedAt } = useTelegramSettings()

  return (
    <div className="flex max-w-2xl flex-col gap-5">
      <PageHeader title={t('telegram.heading')} description={t('telegram.lead')} />

      {isPending && <Loading label={t('common.loading')} block />}

      {/* No settings at all: nothing below can be shown truthfully, and the poll
          keeps retrying, so this clears itself when the server comes back. */}
      {isError && !settings && (
        <Alert variant="destructive">
          <AlertDescription>{apiErrorMessage(error, t('telegram.loadFailed'))}</AlertDescription>
        </Alert>
      )}

      {settings && (
        <>
          {/* A failed poll with a previous answer in hand: keep showing it, but
              say it may be out of date — a bot that went down is exactly when
              the page cannot reach the server either. */}
          {isError && (
            <Alert variant="destructive">
              <AlertDescription>{t('telegram.refreshFailed')}</AlertDescription>
            </Alert>
          )}
          <StatusCard settings={settings} readAt={dataUpdatedAt} />
          <BotTokenCard settings={settings} />
          <AppLinkCard settings={settings} />
        </>
      )}

      <AllowedUsersCard botUsername={settings?.botUsername ?? null} />
      <HowToUseCard />
    </div>
  )
}
