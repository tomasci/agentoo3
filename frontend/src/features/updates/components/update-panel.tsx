import { BookOpenIcon, TriangleAlertIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Alert, AlertDescription, AlertTitle } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/shared/ui/card'
import type { Connection } from '../hooks/use-updates'
import { INSTALL_COMMAND, UPDATER_PATH_STATUS_COMMAND } from '../lib/commands'
import { isUpdating, type RunView } from '../lib/run-view'
import { isStaleTrigger } from '../lib/timing'
import type { UpdateState } from '../model/types'
import { CheckCard } from './check-card'
import { RunProgress } from './run-progress'
import { RunResult } from './run-result'
import { TerminalCommand } from './terminal-command'
import { VersionCard } from './version-card'

interface UpdatePanelProps {
  state: UpdateState
  view: RunView
  connection: Connection
  checking: boolean
  checkTimedOut: boolean
  checkError: string | null
  onCheck: () => void
  onUpdate: () => void
  onOpenReadme: () => void
}

/**
 * The whole Updates page for one state, with no data fetching of its own: it
 * is `UpdatesPage`'s state, laid out. Kept apart from the page so every state
 * the server can report can be rendered from a plain object.
 *
 * Top to bottom: anything wrong with the updater itself, what is installed,
 * the update in progress or how the last one ended, the answer to "is there a
 * newer version", and the way to do it by hand. While an update is in flight
 * the check card is gone — a check is skipped on the server while an update
 * holds the install lock, and an answer to it would be wrong by the time the
 * update finished.
 */
export function UpdatePanel({
  state,
  view,
  connection,
  checking,
  checkTimedOut,
  checkError,
  onCheck,
  onUpdate,
  onOpenReadme,
}: UpdatePanelProps) {
  const { t } = useTranslation()
  const now = Date.now()
  const outage =
    connection.kind === 'restarting' || connection.kind === 'reconnecting' ? connection : null
  const triggerStale =
    isStaleTrigger(state.checkRequestedAt, now) || isStaleTrigger(state.runRequestedAt, now)

  return (
    <>
      {triggerStale && (
        <Alert role="status">
          <TriangleAlertIcon />
          <AlertTitle>{t('updates.staleTrigger')}</AlertTitle>
          <AlertDescription>
            <TerminalCommand command={UPDATER_PATH_STATUS_COMMAND} />
          </AlertDescription>
        </Alert>
      )}

      {connection.kind === 'offline' && (
        <Alert variant="destructive">
          <TriangleAlertIcon />
          <AlertDescription>{t('updates.connectionLost')}</AlertDescription>
        </Alert>
      )}

      {!state.supported && (
        <Alert>
          <TriangleAlertIcon />
          <AlertTitle>{t('updates.unsupported.title')}</AlertTitle>
          <AlertDescription className="flex flex-col gap-2">
            {state.unsupportedReason && <span>{state.unsupportedReason}</span>}
            <span>{t('updates.unsupported.terminal')}</span>
            <TerminalCommand command={INSTALL_COMMAND} />
          </AlertDescription>
        </Alert>
      )}

      <VersionCard state={state} />

      {view.kind === 'requested' && <RunProgress run={null} outage={outage} />}
      {view.kind === 'running' && <RunProgress run={view.run} outage={outage} />}
      {view.kind === 'finished' && <RunResult run={view.run} />}
      {view.kind === 'stale' && <RunResult run={view.run} stale />}

      {state.supported && !isUpdating(view) && (
        <CheckCard
          state={state}
          checking={checking}
          timedOut={checkTimedOut}
          requestError={checkError}
          onCheck={onCheck}
          onUpdate={onUpdate}
        />
      )}

      <Card>
        <CardHeader>
          <CardTitle>{t('updates.byHand.heading')}</CardTitle>
          <CardDescription>{t('updates.byHand.lead')}</CardDescription>
        </CardHeader>
        <CardContent>
          <Button type="button" variant="outline" onClick={onOpenReadme}>
            <BookOpenIcon data-icon="inline-start" />
            {t('updates.open')}
          </Button>
        </CardContent>
      </Card>
    </>
  )
}
