import { type FormEvent, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { toast } from '@/shared/components'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/shared/ui/card'
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from '@/shared/ui/field'
import { Input } from '@/shared/ui/input'
import { Separator } from '@/shared/ui/separator'
import { Spinner } from '@/shared/ui/spinner'
import { type TelegramSettings, useSaveTelegramSettings } from '../hooks/use-telegram'
import { settingsErrorKey } from '../lib/errors'

type MenuButton = TelegramSettings['menuButton']

// Literal keys rather than built from `value`, so a key that goes missing from
// a locale is found by searching for it.
const MENU_BUTTON_OPTIONS = [
  {
    value: 'app',
    labelKey: 'telegram.appLink.menuButton.app.label',
    hintKey: 'telegram.appLink.menuButton.app.hint',
  },
  {
    value: 'commands',
    labelKey: 'telegram.appLink.menuButton.commands.label',
    hintKey: 'telegram.appLink.menuButton.commands.hint',
  },
] as const satisfies readonly { value: MenuButton; labelKey: string; hintKey: string }[]

/**
 * The address the bot opens this web app at, inside Telegram: its menu button
 * (when that is set to show the app) and every "Open in app" button. The server needs it because the bot has no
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

        <Separator />

        <MenuButtonField settings={settings} />
      </CardContent>
    </Card>
  )
}

/**
 * What the bottom-left button in the bot's chat shows: agentoo itself, or the
 * bot's command menu. Telegram has room for one of the two, never both.
 *
 * Saves on its own the moment it changes, like the enable switch in the Status
 * card, and for the same reason: a choice between two things has no useful
 * "picked but not saved" state. It sends the *stored* app address, never the
 * draft in the field above, so choosing here cannot save an edit the reader
 * has not chosen to save. Its own `useSaveTelegramSettings` instance keeps its
 * pending state and failure apart from the address form's.
 *
 * Native radios, as the swatch grids on /settings use: arrow keys and the
 * group's semantics come with them. They stay enabled while a save is in
 * flight (a change is ignored instead) because disabling the radio that has
 * focus drops a keyboard user out of the group.
 */
function MenuButtonField({ settings }: { settings: TelegramSettings }) {
  const { t } = useTranslation()
  const save = useSaveTelegramSettings()
  const groupId = useId()
  const noteId = `${groupId}-note`
  const [error, setError] = useState<string | null>(null)

  // The requested value while the save is in flight, so the radio moves when
  // pressed rather than after the round trip.
  const choice: MenuButton = save.isPending
    ? (save.variables?.body?.menuButton ?? settings.menuButton)
    : settings.menuButton
  // With no stored address Telegram has nothing to open, so the server leaves
  // its own default button in place; saying so beats a choice that seems ignored.
  const needsLink = choice === 'app' && !settings.publicBaseUrl

  const choose = (next: MenuButton) => {
    if (save.isPending) return
    setError(null)
    save.mutate(
      {
        body: {
          enabled: settings.enabled,
          publicBaseUrl: settings.publicBaseUrl,
          menuButton: next,
        },
      },
      {
        // The radio falls back to the stored choice by itself, since only a
        // successful save changes what `settings` holds.
        onError: (e) => {
          const key = settingsErrorKey(e)
          setError(key ? t(key) : apiErrorMessage(e, t('telegram.saveFailed')))
        },
      },
    )
  }

  return (
    <FieldSet aria-describedby={needsLink ? noteId : undefined}>
      <FieldLegend variant="label">{t('telegram.appLink.menuButton.label')}</FieldLegend>
      <div className="flex flex-col gap-2">
        {MENU_BUTTON_OPTIONS.map(({ value, labelKey, hintKey }) => {
          const checked = choice === value
          const labelId = `${groupId}-${value}-label`
          const hintId = `${groupId}-${value}-hint`
          return (
            // The whole row is the label, so the hit target is the row and not
            // the 16px circle. The radio is named by its title alone and
            // described by the line under it; as plain label text it would be
            // read out as one long name.
            <FieldLabel key={value}>
              <Field orientation="horizontal">
                <input
                  type="radio"
                  name={groupId}
                  value={value}
                  checked={checked}
                  onChange={() => choose(value)}
                  aria-labelledby={labelId}
                  aria-describedby={hintId}
                  // What `FieldLabel` tints a chosen row by; Base UI's own radios
                  // set it, a native one does not.
                  data-checked={checked ? '' : undefined}
                  className="mt-0.5 size-4 shrink-0 accent-primary"
                />
                <FieldContent>
                  <FieldTitle id={labelId}>{t(labelKey)}</FieldTitle>
                  <FieldDescription id={hintId}>{t(hintKey)}</FieldDescription>
                </FieldContent>
              </Field>
            </FieldLabel>
          )
        })}
      </div>

      {needsLink && (
        <FieldDescription id={noteId}>
          {t('telegram.appLink.menuButton.needsLink')}
        </FieldDescription>
      )}

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </FieldSet>
  )
}
