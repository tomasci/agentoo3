import {
  CircleAlertIcon,
  CircleCheckIcon,
  DownloadIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Loading } from '@/shared/components'
import { formatDateTime } from '@/shared/lib/date'
import { cn } from '@/shared/lib/utils'
import { Alert, AlertDescription, AlertTitle } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/shared/ui/card'
import { effectiveCheck } from '../lib/check'
import { gitStatusCommand, gitSwitchCommand, INSTALL_COMMAND } from '../lib/commands'
import { shortSha } from '../lib/revision'
import type { UpdateCheckResult, UpdateState } from '../model/types'
import { TerminalCommand } from './terminal-command'

interface CheckCardProps {
  state: UpdateState
  /** The reader asked for a check and it has not been answered yet. */
  checking: boolean
  /** The check the reader asked for did not finish in time. */
  timedOut: boolean
  /** Why asking for a check failed, when it did. */
  requestError: string | null
  onCheck: () => void
  onUpdate: () => void
}

/**
 * The answer to "is there a newer version", and the button that asks again.
 * Every state the server can report ends in something the reader can read and,
 * where there is one, act on: a button, or the terminal command that fixes it.
 */
export function CheckCard({
  state,
  checking,
  timedOut,
  requestError,
  onCheck,
  onUpdate,
}: CheckCardProps) {
  const { t } = useTranslation()
  const check = effectiveCheck(state)
  // A check someone else started (the updater's own hourly one) counts: the
  // answer is on its way either way. Once the page has given up waiting, a
  // request that is still pending does not get to hold the button hostage.
  const pending = state.checkRequested || state.check?.inProgress === true
  const waiting = !timedOut && (checking || pending)

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('updates.check.heading')}</CardTitle>
        <CardAction>
          <Button type="button" variant="outline" size="sm" disabled={waiting} onClick={onCheck}>
            <RefreshCwIcon data-icon="inline-start" className={cn(waiting && 'animate-spin')} />
            {t('updates.check.button')}
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {requestError && (
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertDescription>{requestError}</AlertDescription>
          </Alert>
        )}
        {timedOut && (
          <Alert>
            <TriangleAlertIcon />
            <AlertTitle>{t('updates.check.timedOut')}</AlertTitle>
            <AlertDescription>{t('updates.check.timedOutHint')}</AlertDescription>
          </Alert>
        )}
        {waiting ? (
          <Loading label={t('updates.check.checking')} />
        ) : (
          <CheckResult state={state} check={check} onUpdate={onUpdate} />
        )}
      </CardContent>
    </Card>
  )
}

function UpdateNowButton({ onUpdate }: { onUpdate: () => void }) {
  const { t } = useTranslation()
  return (
    <div>
      <Button type="button" onClick={onUpdate}>
        <DownloadIcon data-icon="inline-start" />
        {t('updates.updateNow')}
      </Button>
    </div>
  )
}

/** The terminal route out of a checkout the updater will not touch. */
function FixSteps({ fix }: { fix: string }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-muted-foreground">{t('updates.check.terminalFix')}</p>
      <TerminalCommand command={fix} />
      <p className="text-sm text-muted-foreground">{t('updates.check.terminalFallback')}</p>
      <TerminalCommand command={INSTALL_COMMAND} />
    </div>
  )
}

function Problem({ title, hint }: { title: ReactNode; hint: ReactNode }) {
  return (
    <Alert>
      <TriangleAlertIcon />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{hint}</AlertDescription>
    </Alert>
  )
}

function CheckResult({
  state,
  check,
  onUpdate,
}: {
  state: UpdateState
  check: UpdateCheckResult | null
  onUpdate: () => void
}) {
  const { t, i18n } = useTranslation()
  if (!check) {
    return <p className="text-sm text-muted-foreground">{t('updates.check.never')}</p>
  }

  const checkedAt = (
    <p className="text-xs text-muted-foreground">
      {t('updates.check.lastChecked', {
        when: formatDateTime(check.checkedAt, i18n.resolvedLanguage),
      })}
    </p>
  )
  const branch = check.source.branch

  switch (check.state) {
    case 'up_to_date':
      return (
        <div className="flex flex-col gap-1">
          <p className="flex items-center gap-2 font-medium">
            <CircleCheckIcon aria-hidden="true" className="size-4 text-muted-foreground" />
            {t('updates.check.upToDate', { version: state.current.version })}
          </p>
          {checkedAt}
        </div>
      )

    case 'available': {
      const latest = check.latest
      if (!latest) {
        return (
          <div className="flex flex-col gap-3">
            <p className="font-medium">{t('updates.check.availableUnknown')}</p>
            <UpdateNowButton onUpdate={onUpdate} />
            {checkedAt}
          </div>
        )
      }
      const version = latest.version ?? shortSha(latest.sha) ?? latest.sha
      return (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <p className="font-medium">
              {check.behindBy
                ? t('updates.check.available', { version, count: check.behindBy })
                : t('updates.check.availableNoCount', { version })}
            </p>
            <p className="text-sm wrap-anywhere">{latest.subject}</p>
            <p className="text-xs text-muted-foreground">
              {t('updates.check.committedAt', {
                when: formatDateTime(latest.committedAt, i18n.resolvedLanguage),
              })}
            </p>
          </div>
          <UpdateNowButton onUpdate={onUpdate} />
          {checkedAt}
        </div>
      )
    }

    case 'install_incomplete':
      return (
        <div className="flex flex-col gap-3">
          <Problem
            title={t('updates.check.installIncomplete')}
            hint={t('updates.check.installIncompleteHint')}
          />
          <UpdateNowButton onUpdate={onUpdate} />
          {checkedAt}
        </div>
      )

    case 'diverged':
      return (
        <div className="flex flex-col gap-3">
          <Problem
            title={t('updates.check.diverged', { branch })}
            hint={t('updates.check.divergedHint', { branch })}
          />
          <FixSteps fix={gitStatusCommand()} />
          {checkedAt}
        </div>
      )

    case 'dirty':
      return (
        <div className="flex flex-col gap-3">
          <Problem title={t('updates.check.dirty')} hint={t('updates.check.dirtyHint')} />
          <FixSteps fix={gitStatusCommand()} />
          {checkedAt}
        </div>
      )

    case 'wrong_branch':
      return (
        <div className="flex flex-col gap-3">
          <Problem
            title={
              check.current.branch
                ? t('updates.check.wrongBranch', { current: check.current.branch, branch })
                : t('updates.check.wrongBranchDetached', { branch })
            }
            hint={t('updates.check.wrongBranchHint', { branch })}
          />
          <FixSteps fix={gitSwitchCommand(branch)} />
          {checkedAt}
        </div>
      )

    case 'error':
      return (
        <div className="flex flex-col gap-3">
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertDescription>
              {check.error?.message ?? t('updates.check.unknownError')}
            </AlertDescription>
          </Alert>
          {checkedAt}
        </div>
      )
  }
}
