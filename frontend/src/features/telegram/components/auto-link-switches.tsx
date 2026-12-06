import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { Field, FieldContent, FieldDescription, FieldLabel } from '@/shared/ui/field'
import { Switch } from '@/shared/ui/switch'
import { type TelegramUser, useUpdateTelegramUser } from '../hooks/use-telegram'

type Flag = 'autoLink' | 'autoLinkAutomations'

/**
 * One boolean on an allowed user, saved the moment it flips.
 *
 * Each flag keeps its own `useUpdateTelegramUser` instance, so one switch's
 * pending state and failure never show on the other, and each PATCH carries
 * only the flag it owns — the server keeps everything the body leaves out, and
 * the other switch's value, the label or the mode are never sent back stale.
 *
 * While the save is in flight the switch shows the requested value, so it moves
 * when pressed rather than after the round trip. The mutation stays pending
 * until the list has been refetched (see `useUpdateTelegramUser`), so a failure
 * falls back to the stored value, which is what the switch then shows again.
 * A flip during a save is ignored rather than the control disabled: disabling
 * the control that has focus drops a keyboard user out of it.
 */
function useUserFlag(user: TelegramUser, flag: Flag) {
  const { t } = useTranslation()
  const update = useUpdateTelegramUser()
  const [error, setError] = useState<string | null>(null)

  const shown = update.isPending ? (update.variables?.body?.[flag] ?? user[flag]) : user[flag]

  const toggle = (next: boolean) => {
    if (update.isPending) return
    setError(null)
    update.mutate(
      {
        path: { telegramUserId: user.telegramUserId },
        body: flag === 'autoLink' ? { autoLink: next } : { autoLinkAutomations: next },
      },
      { onError: (e) => setError(apiErrorMessage(e, t('telegram.users.updateFailed'))) },
    )
  }

  return { shown, toggle, error }
}

interface UserSwitchProps {
  /** Unique per user and flag: the label's `for` and the hint's `id` hang off it. */
  id: string
  label: string
  /** Which user the switch is for, e.g. "for user 42". Read out as part of the
   *  label but not shown: several rows carry the same label, and the id is
   *  already on the row. */
  forUser: string
  hint: string
  /** A second, situational line that is part of the switch's description too. */
  note?: string | null
  checked: boolean
  disabled?: boolean
  error: string | null
  onToggle: (next: boolean) => void
}

function UserSwitch({
  id,
  label,
  forUser,
  hint,
  note,
  checked,
  disabled,
  error,
  onToggle,
}: UserSwitchProps) {
  const hintId = `${id}-hint`
  const noteId = `${id}-note`

  return (
    <div className="flex flex-col gap-1.5">
      <Field orientation="horizontal" data-disabled={disabled ? 'true' : undefined}>
        <FieldContent>
          <FieldLabel htmlFor={id}>
            {label}
            <span className="sr-only"> {forUser}</span>
          </FieldLabel>
          <FieldDescription id={hintId}>{hint}</FieldDescription>
          {note && <FieldDescription id={noteId}>{note}</FieldDescription>}
        </FieldContent>
        {/* No `aria-label`: the switch names itself after the `<label for>` above
            (Base UI sets its `aria-labelledby`), and that takes precedence over
            an `aria-label`, so one would silently never be read. The user's id
            therefore goes inside the label, as the screen-reader-only part. */}
        <Switch
          id={id}
          aria-describedby={note ? `${hintId} ${noteId}` : hintId}
          checked={checked}
          disabled={disabled}
          onCheckedChange={onToggle}
        />
      </Field>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

/**
 * The two auto-link switches on an allowed user's row.
 *
 * The second is a refinement of the first, so it is indented beneath it and
 * disabled — not hidden — while auto-link is off: the row keeps its height, and
 * the stored choice stays visible for when the first is turned back on.
 *
 * An unreachable user can still be switched on; the topics just cannot be
 * created until they press Start, which the badge up in the row only names as a
 * state, so the consequence is spelled out next to the switch it affects.
 */
export function AutoLinkSwitches({ user }: { user: TelegramUser }) {
  const { t } = useTranslation()
  const id = user.telegramUserId
  const link = useUserFlag(user, 'autoLink')
  const automations = useUserFlag(user, 'autoLinkAutomations')

  return (
    <div className="flex w-full flex-col gap-3 border-t pt-3">
      <UserSwitch
        id={`telegram-user-${id}-auto-link`}
        label={t('telegram.users.autoLink')}
        forUser={t('telegram.users.forUser', { id })}
        hint={t('telegram.users.autoLinkHint')}
        note={user.unreachableAt ? t('telegram.users.autoLinkUnreachable') : null}
        checked={link.shown}
        error={link.error}
        onToggle={link.toggle}
      />
      <div className="ml-1.5 border-l pl-4">
        <UserSwitch
          id={`telegram-user-${id}-auto-link-automations`}
          label={t('telegram.users.autoLinkAutomations')}
          forUser={t('telegram.users.forUser', { id })}
          hint={t('telegram.users.autoLinkAutomationsHint')}
          checked={automations.shown}
          disabled={!link.shown}
          error={automations.error}
          onToggle={automations.toggle}
        />
      </div>
    </div>
  )
}
