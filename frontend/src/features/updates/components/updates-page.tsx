import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loading, PageHeader } from '@/shared/components'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { useUpdates } from '../hooks/use-updates'
import { errorMessage } from '../lib/outage'
import { UpdateConfirmDialog } from './update-confirm-dialog'
import { UpdatePanel } from './update-panel'
import { UpdateReadmeDrawer } from './update-readme-drawer'

/**
 * System → Updates: whether a newer agentoo is out, an Update now button, and
 * live progress while it installs. All the waiting — polling, the restart the
 * page has to survive, the request files the updater has not picked up yet —
 * is `useUpdates`'s; this wires its answers to the two things the page owns
 * itself, the confirmation and the README drawer.
 */
export function UpdatesPage() {
  const { t } = useTranslation()
  const updates = useUpdates()
  const { state, view, refresh, resetRun } = updates
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [readmeOpen, setReadmeOpen] = useState(false)

  // The running-turns count in the dialog is the one number that goes stale
  // while the page sits idle, so it is re-read as the dialog opens; and a
  // failure from the last time it was confirmed is not this time's.
  useEffect(() => {
    if (!confirmOpen) return
    refresh()
    resetRun()
  }, [confirmOpen, refresh, resetRun])

  return (
    <div className="flex max-w-2xl flex-col gap-5">
      <PageHeader title={t('updates.heading')} description={t('updates.lead')} />

      {updates.isPending && <Loading label={t('common.loading')} block />}

      {/* No state at all: nothing below can be shown truthfully. The page keeps
          asking, so this clears itself when the server comes back. */}
      {updates.loadError !== null && (
        <Alert variant="destructive">
          <AlertDescription>
            {errorMessage(updates.loadError, t('updates.loadFailed'))}
          </AlertDescription>
        </Alert>
      )}

      {state && view && (
        <>
          <UpdatePanel
            state={state}
            view={view}
            connection={updates.connection}
            checking={updates.checking}
            checkTimedOut={updates.checkTimedOut}
            checkError={updates.checkError}
            onCheck={updates.startCheck}
            onUpdate={() => setConfirmOpen(true)}
            onOpenReadme={() => setReadmeOpen(true)}
          />
          <UpdateConfirmDialog
            open={confirmOpen}
            onOpenChange={setConfirmOpen}
            state={state}
            busy={updates.runPending}
            error={updates.runError}
            onConfirm={() => updates.startRun(() => setConfirmOpen(false))}
          />
        </>
      )}

      <UpdateReadmeDrawer open={readmeOpen} onOpenChange={setReadmeOpen} />
    </div>
  )
}
