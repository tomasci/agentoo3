import { TriangleAlertIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Alert, AlertDescription, AlertTitle } from '@/shared/ui/alert'
import { useStaleTrigger } from '../hooks/use-stale-trigger'
import type { Connection } from '../hooks/use-update-run'
import { UPDATER_PATH_STATUS_COMMAND } from '../lib/commands'
import type { RunView } from '../lib/run-view'
import type { UpdateRunState } from '../model/types'
import { RunProgress } from './run-progress'
import { RunResult } from './run-result'
import { TerminalCommand } from './terminal-command'

interface UpdatePanelProps {
  state: UpdateRunState
  view: RunView
  connection: Connection
}

/**
 * The update run for one state, with no data fetching of its own: it is
 * `UpdatesPage`'s run state, laid out. Kept apart from the page so every state
 * the updater can report can be rendered from a plain object.
 *
 * What it shows is only what the run itself has to say: a request nothing has
 * picked up, the update in progress (or how the last one ended). The button
 * that starts one, and what to say when this install cannot, sit with the
 * page's other actions. Nor does it word an unreachable API that nothing
 * explains — only the outage an update causes, inside the progress.
 */
export function UpdatePanel({ state, view, connection }: UpdatePanelProps) {
  const { t } = useTranslation()
  const triggerStale = useStaleTrigger(state.runRequestedAt)
  const outage =
    connection.kind === 'restarting' || connection.kind === 'reconnecting' ? connection : null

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

      {view.kind === 'requested' && <RunProgress run={null} outage={outage} />}
      {view.kind === 'running' && <RunProgress run={view.run} outage={outage} />}
      {view.kind === 'finished' && <RunResult run={view.run} />}
      {view.kind === 'stale' && <RunResult run={view.run} stale />}
    </>
  )
}
