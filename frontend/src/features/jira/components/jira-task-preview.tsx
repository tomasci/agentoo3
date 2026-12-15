import { ExternalLinkIcon } from 'lucide-react'
import type { ElementType } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { Markdown } from '@/shared/components'
import { formatDateTime } from '@/shared/lib/date'
import { cn } from '@/shared/lib/utils'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Badge } from '@/shared/ui/badge'
import { Button } from '@/shared/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/shared/ui/sheet'
import { Skeleton } from '@/shared/ui/skeleton'
import { type JiraIssueSummary, useJiraIssue, useSessionFileText } from '../hooks/use-jira'
import type { JiraIssueHeader, JiraOrigin } from '../lib/types'
import { JiraStatusBadge } from './jira-status-badge'

/** A few lines of grey while the text is on its way — the preview's height is
 * unknown until it lands, so this only has to look like prose, not match it. */
function PreviewSkeleton() {
  return (
    <div className="flex flex-col gap-2" aria-hidden="true">
      <Skeleton className="h-4 w-2/5" />
      <Skeleton className="h-3 w-full" />
      <Skeleton className="h-3 w-11/12" />
      <Skeleton className="h-3 w-4/5" />
      <Skeleton className="mt-2 h-3 w-full" />
      <Skeleton className="h-3 w-3/5" />
    </div>
  )
}

/**
 * One task, read-only: who and what it is, then its Markdown. The one
 * component all three places that preview a task render — the picker's pane
 * (live from Jira), the session panel's row and the transcript's chip (both the
 * stored copy) — so a task looks the same wherever it is opened. It only shows what
 * it is handed; `JiraLivePreview` and `JiraStoredPreview` below are the two
 * that know where it comes from.
 *
 * `fetchedAt` is what makes it a stored copy: the line it adds is the reminder
 * that what is shown is the task as it was when attached, not as it is now.
 * `titleAs` lets a Sheet make this heading its own accessible title instead of
 * carrying a second one beside it.
 */
export function JiraTaskPreview({
  issue,
  fetchedAt,
  markdown,
  isPending,
  error,
  onRetry,
  truncated = false,
  titleAs: Title = 'h3',
  className,
  headerClassName,
}: {
  issue: JiraIssueHeader
  fetchedAt?: string | null
  markdown: string | undefined
  isPending: boolean
  error?: unknown
  onRetry?: () => void
  truncated?: boolean
  titleAs?: ElementType
  className?: string
  /** For the header alone — the sheet keeps it clear of its close button
   * without narrowing the text below it. */
  headerClassName?: string
}) {
  const { t, i18n } = useTranslation()
  const attachedOn = fetchedAt ? formatDateTime(fetchedAt, i18n.resolvedLanguage) : ''

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col gap-3', className)}>
      <header className={cn('flex shrink-0 flex-col gap-2', headerClassName)}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-sm font-medium">{issue.key}</span>
          <JiraStatusBadge status={issue.status} category={issue.statusCategory} />
          {issue.issueType && <Badge variant="secondary">{issue.issueType}</Badge>}
          <a
            href={issue.url}
            target="_blank"
            rel="noreferrer"
            className="ml-auto inline-flex items-center gap-1 rounded-sm text-xs font-medium text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            {t('jira.preview.openInJira')}
            <ExternalLinkIcon aria-hidden="true" className="size-3" />
          </a>
        </div>
        <Title className="text-base font-medium wrap-anywhere">{issue.summary}</Title>
        {issue.assignee && (
          <p className="text-xs text-muted-foreground">
            {t('jira.preview.assignee', { name: issue.assignee })}
          </p>
        )}
        {attachedOn && (
          <p className="text-xs text-muted-foreground">
            {t('jira.preview.attachedOn', { date: attachedOn })}
          </p>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {isPending ? (
          <PreviewSkeleton />
        ) : error ? (
          <div className="flex flex-col items-start gap-2">
            <Alert variant="destructive">
              <AlertDescription>
                {apiErrorMessage(error, t('jira.preview.loadFailed'))}
              </AlertDescription>
            </Alert>
            {onRetry && (
              <Button type="button" variant="outline" size="sm" onClick={onRetry}>
                {t('jira.retry')}
              </Button>
            )}
          </div>
        ) : (
          <>
            <Markdown compact>{markdown ?? ''}</Markdown>
            {truncated && (
              <p className="mt-3 text-xs text-muted-foreground">{t('jira.preview.truncated')}</p>
            )}
          </>
        )}
      </div>
    </div>
  )
}

/**
 * A task straight from Jira, for the picker's pane: the row already carries
 * everything the header needs, so it shows at once and only the body waits on
 * the fetch. `enabled` is off while the pane is not on screen (the picker on a
 * phone, showing its list), so highlighting a row there does not cost a
 * request nobody will see.
 */
export function JiraLivePreview({
  projectId,
  summary,
  enabled = true,
  className,
}: {
  projectId: string
  summary: JiraIssueSummary
  enabled?: boolean
  className?: string
}) {
  const issue = useJiraIssue(projectId, summary.key, enabled)
  return (
    <JiraTaskPreview
      className={className}
      issue={issue.data ?? summary}
      markdown={issue.data?.markdown}
      isPending={issue.isPending}
      error={issue.error}
      onRetry={() => void issue.refetch()}
    />
  )
}

/**
 * A task as it was saved into the session — what the agent was, or will be,
 * handed — read back through the session's own file route, not from Jira.
 */
export function JiraStoredPreview({
  sessionId,
  fileId,
  origin,
  titleAs,
  headerClassName,
}: {
  sessionId: string
  fileId: string
  origin: JiraOrigin
  titleAs?: ElementType
  headerClassName?: string
}) {
  const text = useSessionFileText(sessionId, fileId)
  return (
    <JiraTaskPreview
      headerClassName={headerClassName}
      titleAs={titleAs}
      issue={origin}
      fetchedAt={origin.fetchedAt}
      markdown={text.data?.text}
      truncated={text.data?.truncated}
      isPending={text.isPending}
      error={text.error}
      onRetry={() => void text.refetch()}
    />
  )
}

/**
 * The stored copy in a side sheet, opened from a row of the session's panel or a
 * chip in the transcript. Its body is only mounted while open, so a chip that is never
 * clicked never reads the file.
 */
export function JiraStoredSheet({
  open,
  onOpenChange,
  sessionId,
  fileId,
  origin,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  fileId: string
  origin: JiraOrigin
}) {
  const { t } = useTranslation()
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      {/* The `data-[side=right]:` prefix is what the sheet's own width classes
          carry (`w-3/4`, `sm:max-w-sm`), and what lets these replace them: full
          width on a phone, wide enough to read a task on anything bigger. The
          header's `pr-10` keeps it clear of the close button the sheet pins to
          its top-right corner. */}
      <SheetContent className="gap-0 p-4 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl">
        <SheetDescription className="sr-only">
          {t('jira.preview.sheetDescription')}
        </SheetDescription>
        <JiraStoredPreview
          sessionId={sessionId}
          fileId={fileId}
          origin={origin}
          titleAs={SheetTitle}
          headerClassName="pr-10"
        />
      </SheetContent>
    </Sheet>
  )
}
