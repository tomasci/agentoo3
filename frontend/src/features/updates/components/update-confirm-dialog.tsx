import { useTranslation } from 'react-i18next'
import { ConfirmDialog } from '@/shared/components'
import type { UpdateRunState } from '../model/types'

interface UpdateConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  state: UpdateRunState
  /** The release the server's last check found (GET /updates). */
  latestVersion: string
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
 * the dialog opens so it is not the number from minutes ago. The target is the
 * check's `latestVersion`: the release the page called available.
 */
export function UpdateConfirmDialog({
  open,
  onOpenChange,
  state,
  latestVersion,
  busy,
  error,
  onConfirm,
}: UpdateConfirmDialogProps) {
  const { t } = useTranslation()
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
            {t('updates.confirm.versions', { from: state.current.version, to: latestVersion })}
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
