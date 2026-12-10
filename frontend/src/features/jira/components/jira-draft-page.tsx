import { useNavigate } from '@tanstack/react-router'
import { SearchXIcon, TriangleAlertIcon } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { Loading } from '@/shared/components'
import { isTelegramMiniApp } from '@/shared/telegram/web-app'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import { useJiraActions } from '../hooks/use-jira-actions'
import { closeMiniApp, PageMessage } from './jira-attach-page'
import { ActionCard } from './jira-turn-actions'

/** How long a sent or discarded draft stays on screen before the Mini App
 * closes itself, as the task picker's success flash. */
const DONE_FLASH_MS = 900

/**
 * One Jira draft on a page of its own: what a Telegram card's Edit button
 * opens as a Mini App (`/projects/:id/sessions/:id/jira/drafts/:actionId`, a
 * bare route like the task picker's, see shared/store/tabs.ts). The same card
 * the session page shows under the turn, open in its editor: change the text,
 * save it, send it or discard it. The card in Telegram follows whatever is done
 * here (the bot redraws it from the change's event).
 *
 * Inside Telegram the page closes itself once the draft is sent or discarded,
 * after a moment to read that it was; in a browser it offers the way back to
 * the session instead.
 */
export function JiraDraftPage({
  projectId,
  sessionId,
  actionId,
}: {
  projectId: string
  sessionId: string
  actionId: string
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const actions = useJiraActions(sessionId)
  const [inTelegram] = useState(isTelegramMiniApp)
  const action = actions.data?.find((a) => a.id === actionId)

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const leave = useCallback(async () => {
    if (inTelegram && (await closeMiniApp())) return
    if (mounted.current) {
      void navigate({
        to: '/projects/$projectId/sessions/$sessionId',
        params: { projectId, sessionId },
      })
    }
  }, [inTelegram, navigate, projectId, sessionId])

  // A draft that stops waiting while this page shows it (sent or discarded
  // here) is done with: inside Telegram the page closes. One that was already
  // sent when the page opened stays, to be read.
  const wasDraft = useRef(false)
  const state = action?.state
  useEffect(() => {
    if (state === 'draft' || state === 'sending') {
      wasDraft.current = true
      return
    }
    if (!inTelegram || !wasDraft.current || (state !== 'done' && state !== 'discarded')) return
    const timer = setTimeout(() => void closeMiniApp(), DONE_FLASH_MS)
    return () => clearTimeout(timer)
  }, [state, inTelegram])

  const leaveButton = (
    <Button type="button" variant="outline" onClick={() => void leave()}>
      {inTelegram ? t('common.close') : t('jira.attachPage.backToSession')}
    </Button>
  )

  let body: ReactNode
  if (actions.isPending) {
    body = <Loading label={t('common.loading')} block />
  } else if (actions.isError) {
    body = (
      <div className="flex flex-1 flex-col justify-center gap-4 p-4">
        <Alert variant="destructive">
          <TriangleAlertIcon />
          <AlertDescription className="wrap-anywhere">
            {apiErrorMessage(actions.error, t('jira.draftPage.loadFailed'))}
          </AlertDescription>
        </Alert>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={() => void actions.refetch()}>
            {t('jira.retry')}
          </Button>
          {leaveButton}
        </div>
      </div>
    )
  } else if (!action || action.kind === 'open') {
    body = (
      <PageMessage
        icon={<SearchXIcon />}
        title={t('jira.draftPage.notFound')}
        description={t('jira.draftPage.notFoundDescription')}
      >
        {leaveButton}
      </PageMessage>
    )
  } else {
    body = (
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        <h1 className="m-0 text-base font-semibold">{t('jira.draftPage.title')}</h1>
        <ActionCard action={action} startEditing />
        {action.state === 'draft' && (
          <p className="m-0 text-xs text-muted-foreground">{t('jira.actions.mark')}</p>
        )}
        <div className="flex flex-wrap gap-2">{leaveButton}</div>
      </div>
    )
  }

  return (
    <div
      data-slot="jira-draft-page"
      className="flex h-dvh flex-col overflow-hidden bg-background pt-[var(--mini-app-inset-top,env(safe-area-inset-top))] pr-[env(safe-area-inset-right)] pb-[var(--mini-app-inset-bottom,env(safe-area-inset-bottom))] pl-[env(safe-area-inset-left)] text-sm text-foreground"
    >
      {body}
    </div>
  )
}
