import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { ConfirmDialog, toast } from '@/shared/components'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/shared/ui/card'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/shared/ui/field'
import { Input } from '@/shared/ui/input'
import { Spinner } from '@/shared/ui/spinner'
import { type TelegramSettings, useSaveTelegramSettings } from '../hooks/use-telegram'
import { settingsErrorKey } from '../lib/errors'
import { BOTFATHER_URL } from '../lib/links'
import { TelegramLink } from './telegram-link'

/**
 * The bot's token: what is connected, how to replace or remove it, and, for a
 * bot that is not set up yet, how to get one.
 *
 * The token is write-only. The server never sends it back (`configured` and
 * the bot's username are all it says), so there is nothing to prefill or
 * reveal — replacing means typing a new one. It lives only in this input's
 * state: never in a URL, a log line or a query key, and it is cleared the
 * moment the save succeeds. A failed save leaves it in the box so a typo can
 * be fixed without pasting it again.
 *
 * Both writes keep the stored `enabled` and app address: the token is the only
 * thing this card changes, and unsaved text in the App link card is not its
 * to save.
 */
export function BotTokenCard({ settings }: { settings: TelegramSettings }) {
  const { t } = useTranslation()
  const save = useSaveTelegramSettings()
  const removal = useSaveTelegramSettings()
  const tokenId = useId()
  const hintId = `${tokenId}-hint`
  const errorId = `${tokenId}-error`
  const inputRef = useRef<HTMLInputElement>(null)

  const [replacing, setReplacing] = useState(false)
  const [token, setToken] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [removeError, setRemoveError] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState(false)

  const showInput = !settings.configured || replacing

  // Focus follows the reveal; `autoFocus` would also fire on the first render
  // of a bot that has no token yet, scrolling the page to this card on load.
  useEffect(() => {
    if (replacing) inputRef.current?.focus()
  }, [replacing])

  const failureMessage = (e: unknown) => {
    const key = settingsErrorKey(e)
    return key ? t(key) : apiErrorMessage(e, t('telegram.saveFailed'))
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const botToken = token.trim()
    if (!botToken) return
    setError(null)
    save.mutate(
      { body: { enabled: settings.enabled, publicBaseUrl: settings.publicBaseUrl, botToken } },
      {
        onSuccess: () => {
          setToken('')
          setReplacing(false)
          toast.add({ title: t('telegram.token.saved'), type: 'success' })
        },
        onError: (e) => setError(failureMessage(e)),
        // The request, token included, is dropped from the mutation as soon as
        // it is done with.
        onSettled: () => save.reset(),
      },
    )
  }

  const cancelReplace = () => {
    setReplacing(false)
    setToken('')
    setError(null)
  }

  const remove = () => {
    setRemoveError(null)
    removal.mutate(
      { body: { enabled: false, publicBaseUrl: settings.publicBaseUrl, botToken: null } },
      {
        onSuccess: () => {
          setToken('')
          setReplacing(false)
          toast.add({ title: t('telegram.token.removed'), type: 'success' })
        },
        onError: (e) => setRemoveError(failureMessage(e)),
        onSettled: () => setConfirmRemove(false),
      },
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('telegram.token.heading')}</CardTitle>
        <CardDescription>{t('telegram.token.lead')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {settings.configured && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <p className="min-w-0 text-sm font-medium break-words">
              {settings.botUsername
                ? t('telegram.token.connectedAs', { username: settings.botUsername })
                : t('telegram.token.connected')}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {!replacing && (
                <Button type="button" variant="outline" onClick={() => setReplacing(true)}>
                  {t('telegram.token.replace')}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                disabled={removal.isPending}
                onClick={() => setConfirmRemove(true)}
              >
                {t('telegram.token.remove')}
              </Button>
            </div>
          </div>
        )}

        {removeError && (
          <Alert variant="destructive">
            <AlertDescription>{removeError}</AlertDescription>
          </Alert>
        )}

        {!settings.configured && (
          <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
            <li>
              <Trans
                i18nKey="telegram.token.steps.open"
                components={{ botfather: <TelegramLink href={BOTFATHER_URL} /> }}
              />
            </li>
            <li>{t('telegram.token.steps.newbot')}</li>
            <li>{t('telegram.token.steps.follow')}</li>
            <li>{t('telegram.token.steps.paste')}</li>
          </ol>
        )}

        {showInput && (
          <form onSubmit={submit} noValidate className="flex flex-col gap-4">
            <Field data-invalid={error ? true : undefined}>
              <FieldLabel htmlFor={tokenId}>
                {settings.configured ? t('telegram.token.newLabel') : t('telegram.token.label')}
              </FieldLabel>
              {/* A password field so the token is masked on a shared screen, and
                  `autoComplete="off"` so a password manager does not offer to
                  file it away (or fill in a real password). */}
              <Input
                ref={inputRef}
                id={tokenId}
                name="telegram-bot-token"
                type="password"
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                aria-invalid={Boolean(error)}
                aria-describedby={error ? `${errorId} ${hintId}` : hintId}
                className="font-mono sm:max-w-md"
              />
              {error && <FieldError id={errorId}>{error}</FieldError>}
              <FieldDescription id={hintId}>{t('telegram.token.hint')}</FieldDescription>
            </Field>

            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" disabled={save.isPending || token.trim() === ''}>
                {save.isPending && <Spinner data-icon="inline-start" />}
                {t('telegram.token.save')}
              </Button>
              {replacing && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={save.isPending}
                  onClick={cancelReplace}
                >
                  {t('common.cancel')}
                </Button>
              )}
            </div>
          </form>
        )}
      </CardContent>

      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={t('telegram.token.removeTitle')}
        description={t('telegram.token.removeConfirm')}
        confirmLabel={t('telegram.token.remove')}
        busy={removal.isPending}
        onConfirm={remove}
      />
    </Card>
  )
}
