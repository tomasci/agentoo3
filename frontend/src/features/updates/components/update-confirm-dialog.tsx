import { useTranslation } from 'react-i18next'
import { ConfirmDialog } from '@/shared/components'
import { effectiveCheck } from '../lib/check'
import { shortSha } from '../lib/revision'
import type { UpdateState } from '../model/types'

interface UpdateConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  state: UpdateState
  busy: boolean
  /** Why the last attempt to start the update failed, if it did. */
  error: string | null
  onConfirm: () => void
}

/**
 * The last chance before agentoo restarts itself, so it says everything that
 * will happen: which versions, how many agent turns are running right now and
 * what becomes of them, and that the app goes away for a moment.
 *
 * `destructive={false}`: nothing here is lost, and a red button would say it
 * is. The count comes from `state.drain.running`, which the page re-reads as
 * the dialog opens so it is not the number from minutes ago.
 */
export function UpdateConfirmDialog({
  open,
  onOpenChange,
  state,
  busy,
  error,
  onConfirm,
}: UpdateConfirmDialogProps) {
  const { t } = useTranslation()
  const latest = effectiveCheck(state)?.latest
  const from = state.current.version
  const to = latest ? (latest.version ?? shortSha(latest.sha)) : null
  const running = state.drain.running

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('updates.confirm.title')}
      confirmLabel={t('updates.confirm.confirm')}
      destructive={false}
      busy={busy}
      onConfirm={onConfirm}
      // Spans, not paragraphs: the dialog's description is itself a `<p>`.
      description={
        <>
          <span className="block">
            {to && to !== from
              ? t('updates.confirm.versions', { from, to })
              : t('updates.confirm.reinstall', { version: from })}
          </span>
          <span className="mt-2 block">
            {running > 0
              ? t('updates.confirm.turns', { count: running })
              : t('updates.confirm.noTurns')}
          </span>
          <span className="mt-2 block">{t('updates.confirm.restart')}</span>
          {error && (
            <span role="alert" className="mt-3 block text-destructive">
              {error}
            </span>
          )}
        </>
      }
    />
  )
}
