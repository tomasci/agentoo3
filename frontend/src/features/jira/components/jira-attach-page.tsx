import { Link, useNavigate } from '@tanstack/react-router'
import { CheckIcon, InfoIcon, TriangleAlertIcon, UnplugIcon } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { Loading } from '@/shared/components'
import { logger } from '@/shared/lib/logger'
import { isTelegramMiniApp, loadTelegramWebApp } from '@/shared/telegram/web-app'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Button, buttonVariants } from '@/shared/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/shared/ui/empty'
import { Spinner } from '@/shared/ui/spinner'
import {
  type JiraAttachOutcome,
  notifyAttached,
  useAttachJiraTasks,
  useProjectJira,
  useWaitingJiraKeys,
} from '../hooks/use-jira'
import { JiraTaskPickerBody } from './jira-task-picker'

/** How long the success state stays up before the Mini App closes itself —
 * long enough to read "attached", short enough not to feel like waiting. */
const SUCCESS_FLASH_MS = 700

const NO_KEYS: ReadonlySet<string> = new Set()

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

type Row = { key: string; outcome: { kind: 'pending' } | JiraAttachOutcome }

/** `rows` with each of `keys` set to `outcome` — in place for a key already
 * listed, at the end for a new one, so the order the reader sees is the order
 * they were first attached in. */
function withOutcome(rows: Row[], keys: string[], outcome: Row['outcome']): Row[] {
  const next = [...rows]
  for (const key of keys) {
    const at = next.findIndex((row) => row.key === key)
    if (at >= 0) next[at] = { key, outcome }
    else next.push({ key, outcome })
  }
  return next
}

/** Closes Telegram's webview. `false` when it could not — the SDK never
 * loaded, or refused — so the caller can leave the page another way. Also the
 * draft page's (jira-draft-page.tsx). */
export async function closeMiniApp(): Promise<boolean> {
  const webApp = await loadTelegramWebApp()
  if (!webApp) {
    logger.warn('Telegram WebApp is not available; cannot close the Mini App')
    return false
  }
  try {
    webApp.close()
    return true
  } catch (error) {
    logger.warn('Telegram WebApp close failed', error)
    return false
  }
}

function RowIcon({ outcome }: { outcome: Row['outcome'] }) {
  switch (outcome.kind) {
    case 'pending':
      return <Spinner className="mt-0.5" />
    case 'saved':
      return <CheckIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
    case 'already':
      return (
        <InfoIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      )
    case 'failed':
      return (
        <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
      )
  }
}

/**
 * What the page shows after Attach: each key with how it ended — saved (and so
 * waiting for the next message), already in the session, or failed with the
 * server's own reason — and what the reader can do next. It stays up while a
 * key is still being saved, as a spinner on its row, so the picker is never
 * seen to "do nothing" for the seconds Jira takes.
 */
function AttachResult({
  rows,
  closing,
  inTelegram,
  projectId,
  sessionId,
  onRetry,
  onAttachMore,
  onLeave,
}: {
  rows: Row[]
  closing: boolean
  inTelegram: boolean
  projectId: string
  sessionId: string
  onRetry: () => void
  onAttachMore: () => void
  onLeave: () => void
}) {
  const { t } = useTranslation()
  const pending = rows.some((row) => row.outcome.kind === 'pending')
  const failed = rows.some((row) => row.outcome.kind === 'failed')
  const saved = rows.some((row) => row.outcome.kind === 'saved')

  const [title, hint] = pending
    ? [t('jira.attachPage.attaching'), null]
    : failed
      ? [t('jira.attachPage.someFailed'), null]
      : saved
        ? [
            t('jira.attachPage.done'),
            closing ? t('jira.attachPage.returning') : t('jira.attachPage.doneHint'),
          ]
        : [t('jira.attachPage.nothingNew'), t('jira.attachPage.nothingNewHint')]

  return (
    <div data-slot="jira-attach-result" className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-2 border-b p-4" role="status" aria-live="polite">
        <h1 className="font-heading text-base leading-none font-medium">{title}</h1>
        {hint && <p className="text-muted-foreground">{hint}</p>}
      </div>

      <ul className="min-h-0 flex-1 overflow-y-auto p-2">
        {rows.map(({ key, outcome }) => (
          <li
            key={key}
            data-key={key}
            data-outcome={outcome.kind}
            className="flex items-start gap-3 rounded-lg px-3 py-2"
          >
            <RowIcon outcome={outcome} />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="font-mono text-xs font-medium">{key}</span>
              <span className="text-muted-foreground wrap-anywhere">
                {outcome.kind === 'pending'
                  ? t('jira.chip.saving')
                  : outcome.kind === 'saved'
                    ? t('jira.attachPage.saved')
                    : outcome.kind === 'already'
                      ? t('jira.attachPage.alreadyInSession')
                      : apiErrorMessage(outcome.error, t('jira.chip.saveFailed'))}
              </span>
            </div>
          </li>
        ))}
      </ul>

      <div
        data-slot="jira-attach-footer"
        className="flex flex-col-reverse gap-2 border-t bg-muted/50 p-4 sm:flex-row sm:justify-end"
      >
        {/* Not while the Mini App is about to close itself: that would close it
            under a reader who has just started picking more. */}
        <Button
          type="button"
          variant="outline"
          disabled={pending || closing}
          onClick={onAttachMore}
        >
          {t('jira.attachPage.attachMore')}
        </Button>
        {failed && (
          <Button type="button" disabled={pending} onClick={onRetry}>
            {t('jira.attachPage.tryAgain')}
          </Button>
        )}
        {inTelegram ? (
          <Button type="button" variant={failed ? 'outline' : 'default'} onClick={onLeave}>
            {t('common.close')}
          </Button>
        ) : (
          <Link
            to="/projects/$projectId/sessions/$sessionId"
            params={{ projectId, sessionId }}
            className={buttonVariants({ variant: failed ? 'outline' : 'default' })}
          >
            {t('jira.attachPage.backToSession')}
          </Link>
        )}
      </div>
    </div>
  )
}

/** A whole-page message with something to do about it: the picker's own
 * states (loading, failed, no Jira) all look like this. */
export function PageMessage({
  icon,
  title,
  description,
  children,
}: {
  icon: ReactNode
  title: string
  description: string
  children: ReactNode
}) {
  return (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyMedia variant="icon">{icon}</EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>{children}</EmptyContent>
    </Empty>
  )
}

/**
 * The Jira task picker as a page of its own — what the Telegram bot opens as a
 * Mini App from a session's topic (`/projects/:id/sessions/:id/jira`, a bare
 * route: no app shell, see shared/store/tabs.ts's `isBareShellPath`), and what
 * a plain browser can open too.
 *
 * The same picker body as the composer's dialog (`JiraTaskPickerBody`), with
 * the tasks already waiting for the next message — attached from the web or
 * from here earlier, whatever the device — marked from the server's own list.
 * Attach saves every ticked task as a session file (the same request the
 * composer's tray makes) and shows how each one ended. Inside Telegram, once at
 * least one was saved, it tells the bot (which posts its confirmation, with a
 * "Send now" button, in the session's topic) and closes the Mini App after a
 * short success flash — unless something failed: that stays up to be read, and
 * retried. If the bot cannot be told the tasks are attached all the same, so
 * the Mini App still closes. In a browser there is nothing to tell or close:
 * the result offers the way back to the session instead.
 *
 * Full viewport, padded by Telegram's safe areas (`--mini-app-inset-*`, set in
 * globals.css under `html[data-telegram-mini-app]`; the `env()` fallback is the
 * same inset for a plain browser). The shell that normally pads for them is
 * not here.
 */
export function JiraAttachPage({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const projectJira = useProjectJira(projectId)
  const waiting = useWaitingJiraKeys(sessionId)
  const attachTasks = useAttachJiraTasks(sessionId)
  // Decided once per mount, the way use-telegram-mini-app.ts does: the launch
  // hash it was read from is gone after the first navigation.
  const [inTelegram] = useState(isTelegramMiniApp)

  // `null` while picking; the rows once something has been attached.
  const [rows, setRows] = useState<Row[] | null>(null)
  // The success flash before the Mini App closes itself.
  const [closing, setClosing] = useState(false)

  // The attach flow outlives a render and may outlive the page (the reader
  // navigated away mid-request): it must not set state, or close a webview, on
  // behalf of a page that is gone.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const backToSession = useCallback(
    () =>
      void navigate({
        to: '/projects/$projectId/sessions/$sessionId',
        params: { projectId, sessionId },
      }),
    [navigate, projectId, sessionId],
  )

  /** Closes the Mini App, or — outside Telegram, or where it will not close —
   * goes back to the session. */
  const leave = useCallback(async () => {
    if (inTelegram && (await closeMiniApp())) return
    if (mounted.current) backToSession()
  }, [inTelegram, backToSession])

  /** Tells the bot, then — if nothing failed — shows the success flash and
   * closes. The two overlap: the flash is not made longer by a slow bot, and
   * the Mini App is not closed under a request still on its way. */
  const finishInTelegram = async (fileIds: string[], autoClose: boolean) => {
    const notified = notifyAttached(sessionId, fileIds).catch((error: unknown) => {
      logger.warn(`Could not tell the Telegram bot about the attached tasks: ${String(error)}`)
    })
    if (!autoClose) {
      await notified
      return
    }
    if (mounted.current) setClosing(true)
    await Promise.all([notified, sleep(SUCCESS_FLASH_MS)])
    if (!mounted.current) return
    if (!(await closeMiniApp()) && mounted.current) setClosing(false)
  }

  const attach = async (keys: string[]) => {
    if (keys.length === 0) return
    setRows((prev) => withOutcome(prev ?? [], keys, { kind: 'pending' }))
    const outcomes = await attachTasks(keys, (key, outcome) => {
      if (mounted.current) setRows((prev) => withOutcome(prev ?? [], [key], outcome))
    })
    if (!inTelegram || !mounted.current) return
    // Only what was newly saved: a task that was already in the session adds
    // nothing for the bot to list.
    const saved = outcomes.flatMap((outcome) => (outcome.kind === 'saved' ? [outcome.fileId] : []))
    if (saved.length === 0) return
    await finishInTelegram(saved, !outcomes.some((outcome) => outcome.kind === 'failed'))
  }

  const failedKeys = (rows ?? []).filter((row) => row.outcome.kind === 'failed').map((r) => r.key)

  const leaveButton = (
    <Button type="button" variant="outline" onClick={() => void leave()}>
      {inTelegram ? t('common.close') : t('jira.attachPage.backToSession')}
    </Button>
  )

  // Keyed on the data, not on the query's status: a later read of the project's
  // Jira that fails must not swap a picker the reader is in the middle of for an
  // error page.
  let body: ReactNode
  if (!projectJira.data && !projectJira.isError) {
    body = <Loading label={t('common.loading')} block />
  } else if (!projectJira.data) {
    body = (
      <div className="flex flex-1 flex-col justify-center gap-4 p-4">
        <Alert variant="destructive">
          <TriangleAlertIcon />
          <AlertDescription className="wrap-anywhere">
            {apiErrorMessage(projectJira.error, t('jira.project.loadFailed'))}
          </AlertDescription>
        </Alert>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={() => void projectJira.refetch()}>
            {t('jira.retry')}
          </Button>
          {leaveButton}
        </div>
      </div>
    )
  } else if (!projectJira.data.connectionId) {
    body = (
      <PageMessage
        icon={<UnplugIcon />}
        title={t('jira.picker.errors.notConfigured')}
        description={t('jira.picker.errors.notConfiguredDescription')}
      >
        <Link
          to="/projects/$projectId/settings"
          params={{ projectId }}
          className={buttonVariants({ variant: 'default', size: 'sm' })}
        >
          {t('jira.picker.errors.openProjectSettings')}
        </Link>
        {leaveButton}
      </PageMessage>
    )
  } else if (rows === null) {
    body = (
      <JiraTaskPickerBody
        variant="page"
        projectId={projectId}
        inTrayKeys={waiting.data ?? NO_KEYS}
        onAttach={(keys) => void attach(keys)}
        onCancel={() => void leave()}
      />
    )
  } else {
    body = (
      <AttachResult
        rows={rows}
        closing={closing}
        inTelegram={inTelegram}
        projectId={projectId}
        sessionId={sessionId}
        onRetry={() => void attach(failedKeys)}
        onAttachMore={() => setRows(null)}
        onLeave={() => void leave()}
      />
    )
  }

  return (
    <div
      data-slot="jira-attach-page"
      className="flex h-dvh flex-col overflow-hidden bg-background pt-[var(--mini-app-inset-top,env(safe-area-inset-top))] pr-[env(safe-area-inset-right)] pb-[var(--mini-app-inset-bottom,env(safe-area-inset-bottom))] pl-[env(safe-area-inset-left)] text-sm text-foreground"
    >
      {body}
    </div>
  )
}
