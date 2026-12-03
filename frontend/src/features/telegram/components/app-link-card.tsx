import { type FormEvent, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { toast } from '@/shared/components'
import { Button } from '@/shared/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/shared/ui/card'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/shared/ui/field'
import { Input } from '@/shared/ui/input'
import { Spinner } from '@/shared/ui/spinner'
import { type TelegramSettings, useSaveTelegramSettings } from '../hooks/use-telegram'
import { settingsErrorKey } from '../lib/errors'

/**
 * The address the bot opens this web app at, inside Telegram: its menu button
 * and every "Open in app" button. The server needs it because the bot has no
 * way to know what name the phone reaches this machine by.
 *
 * With nothing stored, the field offers the address this page was loaded from
 * — usually exactly right, and the one thing the operator would otherwise have
 * to type from memory — and says plainly that it is only a suggestion until
 * saved. `draft` is `null` until the reader types: until then the field
 * follows the server, which is also what keeps the 5s status poll and a save
 * from another tab from overwriting something half-typed.
 *
 * Whether the address is https is left to the server, which is the one place
 * the rule lives; its refusal is shown as a message on the field.
 */
export function AppLinkCard({ settings }: { settings: TelegramSettings }) {
  const { t } = useTranslation()
  const save = useSaveTelegramSettings()
  const fieldId = useId()
  const hintId = `${fieldId}-hint`
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const stored = settings.publicBaseUrl
  const value = draft ?? stored ?? window.location.origin
  const unsaved = value.trim() !== (stored ?? '')

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!unsaved) return
    setError(null)
    save.mutate(
      // Empty clears it; `enabled` stays what is stored.
      { body: { enabled: settings.enabled, publicBaseUrl: value.trim() || null } },
      {
        onSuccess: () => {
          // Back to following the server, which stores it without a trailing
          // slash and so may show something slightly different from what was typed.
          setDraft(null)
          toast.add({ title: t('telegram.appLink.saved'), type: 'success' })
        },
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
        <CardTitle>{t('telegram.appLink.heading')}</CardTitle>
        <CardDescription>{t('telegram.appLink.lead')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          <li>{t('telegram.appLink.points.where')}</li>
          <li>{t('telegram.appLink.points.https')}</li>
          <li>{t('telegram.appLink.points.reach')}</li>
        </ul>

        <form onSubmit={submit} noValidate className="flex flex-col gap-4">
          <Field data-invalid={error ? true : undefined}>
            <FieldLabel htmlFor={fieldId}>{t('telegram.appLink.label')}</FieldLabel>
            <Input
              id={fieldId}
              name="telegram-public-base-url"
              type="url"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="https://agentoo.example.org"
              value={value}
              onChange={(e) => {
                setDraft(e.target.value)
                setError(null)
              }}
              aria-invalid={Boolean(error)}
              aria-describedby={hintId}
              className="sm:max-w-md"
            />
            {/* A refusal replaces the hint, in the same slot and under the same id. */}
            {error ? (
              <FieldError id={hintId}>{error}</FieldError>
            ) : (
              <FieldDescription id={hintId}>
                {!unsaved
                  ? t('telegram.appLink.current')
                  : stored === null && draft === null
                    ? t('telegram.appLink.unsavedSuggestion')
                    : t('telegram.appLink.unsaved')}
              </FieldDescription>
            )}
          </Field>

          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={save.isPending || !unsaved}>
              {save.isPending && <Spinner data-icon="inline-start" />}
              {t('common.save')}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}
