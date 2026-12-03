import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { StatusBadge, type Tone } from '@/shared/components'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/shared/ui/card'
import { Field, FieldContent, FieldDescription, FieldLabel } from '@/shared/ui/field'
import { Switch } from '@/shared/ui/switch'
import { type TelegramSettings, useSaveTelegramSettings } from '../hooks/use-telegram'
import { type BotStatus, botStatus } from '../lib/bot-status'
import { settingsErrorKey } from '../lib/errors'
import { botUrl } from '../lib/links'
import { TelegramLink } from './telegram-link'

const SWITCH_ID = 'telegram-enabled'

const STATUS_TONE: Record<BotStatus['kind'], Tone> = {
  off: 'neutral',
  notRunning: 'warning',
  connected: 'success',
  idle: 'neutral',
  conflict: 'warning',
  error: 'danger',
}

// Literal keys rather than built from `kind`, so a key that goes missing from
// a locale is found by searching for it.
const STATUS_LABEL_KEY: Record<BotStatus['kind'], string> = {
  off: 'telegram.status.off',
  notRunning: 'telegram.status.notRunning',
  connected: 'telegram.status.connected',
  idle: 'telegram.status.idle',
  conflict: 'telegram.status.conflict',
  error: 'telegram.status.error',
}

interface StatusCardProps {
  settings: TelegramSettings
  /** The moment `settings` was read, which the heartbeat's age is measured to. */
  readAt: number
}

/**
 * Whether the bot is on, and whether it is actually working.
 *
 * The switch saves on its own, like the Active/Paused switch on an
 * automation: there is no half-state of "on, but not saved yet" worth
 * showing for a toggle. It keeps the *stored* app address — the one on the
 * server, not whatever is typed in the App link card — so flipping it never
 * saves an edit the reader has not chosen to save.
 */
export function StatusCard({ settings, readAt }: StatusCardProps) {
  const { t } = useTranslation()
  const save = useSaveTelegramSettings()
  const [error, setError] = useState<string | null>(null)

  const status = botStatus(settings, readAt)
  const detail = status.kind === 'conflict' || status.kind === 'error' ? status.detail : null

  // The requested value while the save is in flight, so the switch moves when
  // pressed rather than after the round trip.
  const enabled = save.isPending
    ? (save.variables?.body?.enabled ?? settings.enabled)
    : settings.enabled
  // Turning it on needs a token; the server refuses it otherwise, and saying so
  // up front beats a failed save.
  const blocked = !settings.configured && !settings.enabled

  const toggle = (next: boolean) => {
    setError(null)
    save.mutate(
      { body: { enabled: next, publicBaseUrl: settings.publicBaseUrl } },
      {
        onError: (e) => {
          const key = settingsErrorKey(e)
          setError(key ? t(key) : apiErrorMessage(e, t('telegram.saveFailed')))
        },
      },
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('telegram.status.heading')}</CardTitle>
        <CardDescription>{t('telegram.status.lead')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <Field orientation="horizontal">
          <FieldContent>
            <FieldLabel htmlFor={SWITCH_ID}>{t('telegram.status.enabled')}</FieldLabel>
            <FieldDescription>
              {blocked ? t('telegram.status.needsToken') : t('telegram.status.enabledHint')}
            </FieldDescription>
          </FieldContent>
          {/* `aria-label` as well as the label above: the label's `for` reaches
              the switch's hidden input, not the element carrying `role=switch`. */}
          <Switch
            id={SWITCH_ID}
            aria-label={t('telegram.status.enabled')}
            checked={enabled}
            disabled={save.isPending || blocked}
            onCheckedChange={toggle}
          />
        </Field>

        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {/* A live region: the poll changes this text with nobody touching it,
            and a screen reader should hear that the bot dropped. */}
        <div role="status" className="flex flex-col items-start gap-1.5">
          <StatusBadge
            tone={STATUS_TONE[status.kind]}
            className="h-auto min-h-5 max-w-full whitespace-normal py-0.5 text-left"
          >
            {t(STATUS_LABEL_KEY[status.kind])}
          </StatusBadge>
          {status.kind === 'notRunning' && (
            <p className="text-sm text-muted-foreground">
              {t('telegram.status.notRunningHint', { service: 'agentoo-telegram' })}
            </p>
          )}
          {detail && <p className="text-sm break-words text-muted-foreground">{detail}</p>}
        </div>

        {settings.botUsername && (
          <TelegramLink href={botUrl(settings.botUsername)} icon>
            {t('telegram.status.openBot', { username: settings.botUsername })}
          </TelegramLink>
        )}
      </CardContent>
    </Card>
  )
}
