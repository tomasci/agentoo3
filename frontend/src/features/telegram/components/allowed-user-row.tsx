import { Trash2Icon } from 'lucide-react'
import { type KeyboardEvent, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { ConfirmDialog, StatusBadge, toast } from '@/shared/components'
import { Button } from '@/shared/ui/button'
import { Input } from '@/shared/ui/input'
import { Item, ItemActions, ItemContent } from '@/shared/ui/item'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/shared/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/shared/ui/tooltip'
import {
  type TelegramUser,
  useRemoveTelegramUser,
  useUpdateTelegramUser,
} from '../hooks/use-telegram'
import { AutoLinkSwitches } from './auto-link-switches'

// The tooltip trigger around the "unreachable" badge: the focus ring follows the
// badge's own pill shape.
const BADGE_TRIGGER =
  'w-fit rounded-4xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

// The backend's cap on a label (`labelSchema` in features/telegram/schema.ts).
const MAX_LABEL_LENGTH = 100

/**
 * One allowed user: their id, the operator's own label for them (edited in
 * place), what Telegram calls them once they have written to the bot, and the
 * mode their new topics start in, and the two auto-link switches beneath.
 *
 * The label is a plain input that saves when it loses focus or on Enter, and
 * puts the old value back on Escape — no separate edit mode to find or leave.
 * `draft` is `null` until the reader types, so until then the field follows the
 * server and a refetch cannot overwrite something half-typed.
 */
export function AllowedUserRow({ user }: { user: TelegramUser }) {
  const { t } = useTranslation()
  const update = useUpdateTelegramUser()
  const remove = useRemoveTelegramUser()
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState(false)
  // Escape blurs the input to leave it, and the blur handler runs before the
  // `setDraft(null)` it follows has rendered — so it would still see the
  // abandoned text and save it. This tells it the edit was thrown away.
  const cancelledRef = useRef(false)

  const id = user.telegramUserId
  const labelValue = draft ?? user.label ?? ''
  // The requested mode while the save is in flight, so the select does not
  // snap back to the old one for the round trip.
  const mode = update.isPending
    ? (update.variables?.body?.defaultMode ?? user.defaultMode)
    : user.defaultMode

  // The stored value stays `qa` for Talk; only the label changed.
  const modeOptions: { value: TelegramUser['defaultMode']; label: string }[] = [
    { value: 'auto', label: t('telegram.users.mode.auto') },
    { value: 'code', label: t('telegram.users.mode.code') },
    { value: 'qa', label: t('telegram.users.mode.qa') },
  ]

  const saveLabel = () => {
    if (cancelledRef.current) {
      cancelledRef.current = false
      setDraft(null)
      return
    }
    if (draft === null || update.isPending) return
    const next = draft.trim()
    if (next === (user.label ?? '')) {
      setDraft(null)
      return
    }
    setError(null)
    update.mutate(
      { path: { telegramUserId: id }, body: { label: next === '' ? null : next } },
      {
        onSuccess: () => setDraft(null),
        // The text stays in the box, so the reader can try again.
        onError: (e) => setError(apiErrorMessage(e, t('telegram.users.updateFailed'))),
      },
    )
  }

  const onLabelKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      event.currentTarget.blur()
    } else if (event.key === 'Escape') {
      cancelledRef.current = true
      event.currentTarget.blur()
    }
  }

  const changeMode = (value: string | null) => {
    const next = modeOptions.find((option) => option.value === value)?.value
    if (next === undefined || next === user.defaultMode) return
    setError(null)
    update.mutate(
      { path: { telegramUserId: id }, body: { defaultMode: next } },
      { onError: (e) => setError(apiErrorMessage(e, t('telegram.users.updateFailed'))) },
    )
  }

  const name = user.label ?? user.displayName ?? String(id)

  return (
    <Item variant="outline" className="items-start">
      <ItemContent className="min-w-0 basis-60">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <code className="font-mono text-sm font-medium">{id}</code>
          {user.displayName && (
            <span className="min-w-0 text-sm break-words text-muted-foreground">
              {user.displayName}
            </span>
          )}
          {user.unreachableAt && (
            <Tooltip>
              <TooltipTrigger
                render={
                  // A read-only badge with nothing to activate, made focusable only
                  // so its tooltip opens on focus and a keyboard or touch reader can
                  // get at the explanation — the same trade usage-page.tsx's
                  // reset-time trigger makes.
                  // biome-ignore lint/a11y/noNoninteractiveTabindex: see above
                  <span tabIndex={0} className={BADGE_TRIGGER} />
                }
              >
                <StatusBadge tone="warning">{t('telegram.users.unreachable')}</StatusBadge>
              </TooltipTrigger>
              <TooltipContent>{t('telegram.users.unreachableHint')}</TooltipContent>
            </Tooltip>
          )}
        </div>
        <Input
          value={labelValue}
          maxLength={MAX_LABEL_LENGTH}
          placeholder={t('telegram.users.labelPlaceholder')}
          aria-label={t('telegram.users.label', { id })}
          aria-invalid={Boolean(error)}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={saveLabel}
          onKeyDown={onLabelKeyDown}
        />
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </ItemContent>

      <ItemActions className="flex-wrap">
        <Select items={modeOptions} value={mode} onValueChange={changeMode}>
          <SelectTrigger
            aria-label={t('telegram.users.defaultMode', { id })}
            disabled={update.isPending}
            className="w-32"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {modeOptions.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          type="button"
          variant="outline"
          disabled={remove.isPending}
          onClick={() => setConfirmRemove(true)}
        >
          <Trash2Icon data-icon="inline-start" aria-hidden="true" />
          {t('telegram.users.remove')}
          <span className="sr-only"> {name}</span>
        </Button>
      </ItemActions>

      <AutoLinkSwitches user={user} />

      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={t('telegram.users.removeTitle')}
        description={t('telegram.users.removeConfirm', { name: `${name} (${id})` })}
        confirmLabel={t('telegram.users.remove')}
        busy={remove.isPending}
        onConfirm={() =>
          remove.mutate(
            { path: { telegramUserId: id } },
            {
              onSuccess: () => toast.add({ title: t('telegram.users.removed'), type: 'success' }),
              onError: (e) =>
                toast.add({
                  type: 'error',
                  title: apiErrorMessage(e, t('telegram.users.removeFailed')),
                }),
              onSettled: () => setConfirmRemove(false),
            },
          )
        }
      />
    </Item>
  )
}
