import { type FormEvent, useId, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/shared/ui/field'
import { Input } from '@/shared/ui/input'
import { Spinner } from '@/shared/ui/spinner'
import { useAddTelegramUser } from '../hooks/use-telegram'
import { apiErrorCode } from '../lib/errors'
import { botUrl, USERINFOBOT_URL } from '../lib/links'
import { parseTelegramUserId } from '../lib/user-id'
import { TelegramLink } from './telegram-link'

// Telegram ids are at most 16 digits here: `Number.MAX_SAFE_INTEGER` is, and
// anything longer cannot be a safe integer (lib/user-id.ts).
const MAX_ID_DIGITS = 16
const MAX_LABEL_LENGTH = 100

/**
 * Allows a new Telegram user. The id is digits only — non-digits are dropped
 * as they are typed or pasted, which also tidies a pasted "123 456 789" — and
 * checked for being a positive whole number before anything is sent.
 *
 * Adding someone does not reach them: a bot cannot start a conversation, so
 * the user has to open the bot and press Start once before it can message
 * them. The reminder for that stays up after a successful add (with the link
 * to the bot, when its name is known) until the next attempt replaces it.
 */
export function AddUserForm({ botUsername }: { botUsername: string | null }) {
  const { t } = useTranslation()
  const add = useAddTelegramUser()
  const formId = useId()
  const idFieldId = `${formId}-id`
  const idHintId = `${idFieldId}-hint`
  const idErrorId = `${idFieldId}-error`
  const labelFieldId = `${formId}-label`

  const [rawId, setRawId] = useState('')
  const [label, setLabel] = useState('')
  const [idError, setIdError] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [addedId, setAddedId] = useState<number | null>(null)

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const telegramUserId = parseTelegramUserId(rawId)
    if (telegramUserId === null) {
      setIdError(
        t(rawId === '' ? 'telegram.users.errors.idRequired' : 'telegram.users.errors.idInvalid'),
      )
      return
    }
    setIdError(null)
    setFormError(null)
    setAddedId(null)
    add.mutate(
      { body: { telegramUserId, label: label.trim() || undefined } },
      {
        onSuccess: () => {
          setRawId('')
          setLabel('')
          setAddedId(telegramUserId)
        },
        // The form is left as typed on any failure, so the id can be corrected.
        onError: (e) => {
          if (apiErrorCode(e) === 'already_exists') {
            setIdError(t('telegram.users.errors.alreadyExists'))
          } else {
            setFormError(apiErrorMessage(e, t('telegram.users.addFailed')))
          }
        },
      },
    )
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      <FieldGroup>
        <Field data-invalid={idError ? true : undefined}>
          <FieldLabel htmlFor={idFieldId}>{t('telegram.users.idLabel')}</FieldLabel>
          <Input
            id={idFieldId}
            name="telegram-user-id"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete="off"
            maxLength={MAX_ID_DIGITS}
            value={rawId}
            onChange={(e) => {
              setRawId(e.target.value.replace(/\D/g, ''))
              setIdError(null)
            }}
            aria-invalid={Boolean(idError)}
            aria-describedby={idError ? `${idErrorId} ${idHintId}` : idHintId}
            className="font-mono sm:max-w-xs"
          />
          {idError && <FieldError id={idErrorId}>{idError}</FieldError>}
          {/* Right under the field, and there with or without an error: people
              adding themselves rarely know their id, and this is where they
              find out how to get it. */}
          <FieldDescription id={idHintId}>
            <Trans
              i18nKey="telegram.users.idHint"
              components={{ bot: <TelegramLink href={USERINFOBOT_URL} /> }}
            />
          </FieldDescription>
        </Field>

        <Field>
          <FieldLabel htmlFor={labelFieldId}>{t('telegram.users.newLabel')}</FieldLabel>
          <Input
            id={labelFieldId}
            name="telegram-user-label"
            autoComplete="off"
            maxLength={MAX_LABEL_LENGTH}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            className="sm:max-w-xs"
          />
          <FieldDescription>{t('telegram.users.newLabelHint')}</FieldDescription>
        </Field>
      </FieldGroup>

      {formError && (
        <Alert variant="destructive">
          <AlertDescription>{formError}</AlertDescription>
        </Alert>
      )}

      {addedId !== null && (
        <Alert role="status">
          <AlertDescription>
            {t('telegram.users.addedReminder', { id: addedId })}
            {botUsername && (
              <>
                {' '}
                <TelegramLink href={botUrl(botUsername)}>
                  {t('telegram.status.openBot', { username: botUsername })}
                </TelegramLink>
              </>
            )}
          </AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={add.isPending}>
          {add.isPending && <Spinner data-icon="inline-start" />}
          {t('telegram.users.add')}
        </Button>
      </div>
    </form>
  )
}
