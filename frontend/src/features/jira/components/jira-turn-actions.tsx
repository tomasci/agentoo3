import {
  ArrowRightLeftIcon,
  ExternalLinkIcon,
  type LucideIcon,
  MessageSquareTextIcon,
  PencilLineIcon,
  TicketPlusIcon,
  UserRoundIcon,
} from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import type { JiraActionRequest } from '@/shared/api/generated/types/JiraActionRequest'
import { Markdown } from '@/shared/components'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Badge } from '@/shared/ui/badge'
import { Button } from '@/shared/ui/button'
import { Input } from '@/shared/ui/input'
import { Spinner } from '@/shared/ui/spinner'
import { Textarea } from '@/shared/ui/textarea'
import {
  type JiraAction,
  useDiscardJiraDraft,
  useReviseJiraDraft,
  useSendJiraDraft,
} from '../hooks/use-jira-actions'
import type { JiraOrigin } from '../lib/types'
import { JiraTaskCopyChip } from './jira-task-chip'

/**
 * What the agent did in Jira during one turn, under that turn's answer: the
 * tasks it opened (as the same chips, with the same preview, as tasks a person
 * attached) and a card per change. A draft's card is where it is sent: Send,
 * Edit and Discard here, or ask the agent to send it in the next message.
 *
 * Everything shown comes from the session's action list (useJiraActions); a
 * button's answer is written back into it, and the session stream's
 * `jira_actions` event keeps it current from anywhere else.
 */

type Request = Record<string, unknown>

const str = (request: Request, key: string): string | undefined => {
  const value = request[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}
const strs = (request: Request, key: string): string[] => {
  const value = request[key]
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

const ICONS: Record<JiraAction['kind'], LucideIcon> = {
  open: TicketPlusIcon,
  create: TicketPlusIcon,
  comment: MessageSquareTextIcon,
  edit: PencilLineIcon,
  transition: ArrowRightLeftIcon,
  assign: UserRoundIcon,
}

/** A task as the chip and its preview know one, from what an action holds. */
function originOf(action: JiraAction): JiraOrigin | null {
  const result = action.result
  if (!result) return null
  return {
    kind: 'jira',
    key: result.key,
    summary: result.summary ?? action.context?.target?.summary ?? '',
    status: result.status,
    statusCategory: result.statusCategory,
    issueType: null,
    url: result.url,
    issueUpdatedAt: null,
    fetchedAt: action.doneAt ?? action.updatedAt,
  }
}

function keyOf(action: JiraAction): string {
  return action.result?.key ?? str(action.request, 'key') ?? action.context?.target?.key ?? ''
}

function useTitle(action: JiraAction): string {
  const { t } = useTranslation()
  const r = action.request
  const key = keyOf(action)
  const done = action.state === 'done'
  switch (action.kind) {
    case 'create':
      return done
        ? t('jira.actions.created', { key })
        : t('jira.actions.createDraft', {
            type: str(r, 'issueType') ?? '',
            project: str(r, 'project') ?? '',
          })
    case 'comment':
      return done ? t('jira.actions.commented', { key }) : t('jira.actions.commentDraft', { key })
    case 'edit':
      return done ? t('jira.actions.edited', { key }) : t('jira.actions.editDraft', { key })
    case 'transition':
      return t('jira.actions.moved', { key })
    case 'assign': {
      const name = action.result?.assigneeAfter ?? action.context?.assigneeName ?? null
      return name
        ? t('jira.actions.assigned', { key, name })
        : t('jira.actions.unassigned', { key })
    }
    case 'open':
      return key
  }
}

function StateBadge({ state }: { state: JiraAction['state'] }) {
  const { t } = useTranslation()
  if (state === 'draft') return <Badge variant="secondary">{t('jira.actions.draft')}</Badge>
  if (state === 'sending') {
    return (
      <Badge variant="secondary">
        <Spinner data-icon="inline-start" />
        {t('jira.actions.sending')}
      </Badge>
    )
  }
  if (state === 'discarded')
    return <Badge variant="outline">{t('jira.actions.discardedBadge')}</Badge>
  return null
}

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="inline-flex items-center gap-1 text-sm underline underline-offset-4"
    >
      {children}
      <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
    </a>
  )
}

/** The facts of a new task besides its text, one muted line. */
function CreateFacts({ action }: { action: JiraAction }) {
  const { t } = useTranslation()
  const r = action.request
  const facts = [
    action.context?.assigneeName
      ? t('jira.actions.assignee', { name: action.context.assigneeName })
      : null,
    str(r, 'priority') ? t('jira.actions.priority', { name: str(r, 'priority') }) : null,
    strs(r, 'labels').length > 0
      ? t('jira.actions.labels', { names: strs(r, 'labels').join(', ') })
      : null,
    strs(r, 'components').length > 0
      ? t('jira.actions.components', { names: strs(r, 'components').join(', ') })
      : null,
    str(r, 'parent') ? t('jira.actions.parent', { key: str(r, 'parent') }) : null,
  ].filter((fact): fact is string => fact !== null)
  if (facts.length === 0) return null
  return <p className="m-0 text-xs text-muted-foreground">{facts.join(' · ')}</p>
}

/** The text a draft (or a sent change) carries, as it will read in Jira. */
function DraftBody({ action }: { action: JiraAction }) {
  const { t } = useTranslation()
  const r = action.request
  if (action.kind === 'create') {
    const description = str(r, 'description')
    return (
      <div className="flex flex-col gap-2">
        <p className="m-0 font-medium">{str(r, 'summary')}</p>
        <CreateFacts action={action} />
        {description ? (
          <div className="rounded-md border bg-muted/30 p-2">
            <Markdown compact>{description}</Markdown>
          </div>
        ) : (
          <p className="m-0 text-xs text-muted-foreground italic">
            {t('jira.actions.noDescription')}
          </p>
        )}
      </div>
    )
  }
  if (action.kind === 'comment') {
    return (
      <div className="rounded-md border bg-muted/30 p-2">
        <Markdown compact>{str(r, 'body') ?? ''}</Markdown>
      </div>
    )
  }
  if (action.kind === 'edit') {
    const fields = ['summary', 'priority', 'labels', 'components', 'fields'].filter(
      (name) => r[name] !== undefined,
    )
    const description = str(r, 'description')
    return (
      <div className="flex flex-col gap-2">
        {str(r, 'summary') && <p className="m-0 font-medium">{str(r, 'summary')}</p>}
        {fields.length > 0 && (
          <p className="m-0 text-xs text-muted-foreground">
            {t('jira.actions.changedFields', { names: fields.join(', ') })}
          </p>
        )}
        {description && (
          <>
            <p className="m-0 text-xs text-muted-foreground">
              {r.descriptionMode === 'replace'
                ? t('jira.actions.descriptionReplace')
                : t('jira.actions.descriptionAppend')}
            </p>
            <div className="rounded-md border bg-muted/30 p-2">
              <Markdown compact>{description}</Markdown>
            </div>
          </>
        )}
      </div>
    )
  }
  return null
}

/** Editing a draft's text on its card: the fields a person would want to fix. */
function DraftEditor({ action, onDone }: { action: JiraAction; onDone: () => void }) {
  const { t } = useTranslation()
  const revise = useReviseJiraDraft(action.sessionId)
  const r = action.request
  const [summary, setSummary] = useState(str(r, 'summary') ?? '')
  const [text, setText] = useState(
    (action.kind === 'comment' ? str(r, 'body') : str(r, 'description')) ?? '',
  )
  const [error, setError] = useState<string | null>(null)
  const hasSummary = action.kind === 'create' || str(r, 'summary') !== undefined
  const id = `jira-draft-${action.id}`

  const save = () => {
    setError(null)
    const next: Request = { ...r }
    if (hasSummary) next.summary = summary.trim()
    if (action.kind === 'comment') next.body = text
    else if (text.trim() !== '') next.description = text
    else delete next.description
    revise.mutate(
      {
        path: { id: action.sessionId, actionId: action.id },
        body: { request: next as JiraActionRequest },
      },
      {
        onSuccess: onDone,
        onError: (e) => setError(apiErrorMessage(e, t('jira.actions.saveFailed'))),
      },
    )
  }

  return (
    <div className="flex flex-col gap-2">
      {hasSummary && (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-summary`} className="text-xs text-muted-foreground">
            {t('jira.actions.summary')}
          </label>
          <Input
            id={`${id}-summary`}
            value={summary}
            maxLength={255}
            onChange={(e) => setSummary(e.target.value)}
          />
        </div>
      )}
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-text`} className="text-xs text-muted-foreground">
          {action.kind === 'comment' ? t('jira.actions.body') : t('jira.actions.description')}
        </label>
        <Textarea
          id={`${id}-text`}
          rows={8}
          value={text}
          onChange={(e) => setText(e.target.value)}
          className="font-mono text-sm"
        />
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          onClick={save}
          disabled={
            revise.isPending ||
            (hasSummary && summary.trim() === '') ||
            (action.kind === 'comment' && text.trim() === '')
          }
        >
          {revise.isPending && <Spinner data-icon="inline-start" />}
          {t('jira.actions.save')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={onDone}
          disabled={revise.isPending}
        >
          {t('jira.actions.cancel')}
        </Button>
      </div>
    </div>
  )
}

function sendLabel(t: ReturnType<typeof useTranslation>['t'], kind: JiraAction['kind']): string {
  if (kind === 'create') return t('jira.actions.sendCreate')
  if (kind === 'comment') return t('jira.actions.sendComment')
  return t('jira.actions.sendEdit')
}

/** What a change did, once Jira has it. */
function DoneBody({ action }: { action: JiraAction }) {
  const { t } = useTranslation()
  const result = action.result
  if (!result) return null
  if (action.kind === 'transition') {
    return (
      <p className="m-0 text-sm">
        {result.fromStatus ?? '—'} → {result.status ?? '—'}
      </p>
    )
  }
  if (action.kind === 'assign') {
    return (
      <p className="m-0 text-sm">
        {result.assigneeBefore ?? t('jira.actions.nobody')} →{' '}
        {result.assigneeAfter ?? t('jira.actions.nobody')}
      </p>
    )
  }
  if (action.kind === 'edit' && result.changed && result.changed.length > 0) {
    return (
      <p className="m-0 text-xs text-muted-foreground">
        {t('jira.actions.changedFields', { names: result.changed.join(', ') })}
      </p>
    )
  }
  return null
}

/**
 * One change's card. `startEditing` opens a draft straight in its editor: what
 * the draft's own page does (jira-draft-page.tsx), reached from the Telegram
 * card's Edit button.
 */
export function ActionCard({
  action,
  startEditing = false,
}: {
  action: JiraAction
  startEditing?: boolean
}) {
  const { t } = useTranslation()
  const title = useTitle(action)
  const send = useSendJiraDraft(action.sessionId)
  const discard = useDiscardJiraDraft(action.sessionId)
  const [editing, setEditing] = useState(startEditing && action.state === 'draft')
  const [error, setError] = useState<string | null>(null)
  const Icon = ICONS[action.kind]
  const isDraft = action.state === 'draft'
  const busy = send.isPending || discard.isPending || action.state === 'sending'
  const target = action.context?.target ?? null
  const origin = originOf(action)

  const onSend = () => {
    setError(null)
    send.mutate(
      { path: { id: action.sessionId, actionId: action.id }, body: { actor: 'user' } },
      { onError: (e) => setError(apiErrorMessage(e, t('jira.actions.sendFailed'))) },
    )
  }
  const onDiscard = () => {
    setError(null)
    discard.mutate(
      { path: { id: action.sessionId, actionId: action.id }, body: { actor: 'user' } },
      { onError: (e) => setError(apiErrorMessage(e, t('jira.actions.discardFailed'))) },
    )
  }

  return (
    <article
      data-jira-action={action.id}
      data-state={action.state}
      className={
        action.state === 'discarded'
          ? 'flex flex-col gap-2 rounded-lg border border-dashed p-3 text-muted-foreground'
          : 'flex flex-col gap-2 rounded-lg border bg-card p-3'
      }
    >
      <header className="flex min-w-0 flex-wrap items-center gap-2">
        <Icon className="size-4 shrink-0" aria-hidden="true" />
        <h4 className="m-0 min-w-0 text-sm font-medium wrap-anywhere">{title}</h4>
        <StateBadge state={action.state} />
        {action.state === 'done' && action.sentBy === 'user' && (
          <span className="text-xs text-muted-foreground">{t('jira.actions.byYou')}</span>
        )}
      </header>

      {target && action.kind !== 'create' && (
        <p className="m-0 text-xs text-muted-foreground wrap-anywhere">
          <span className="font-mono">{target.key}</span> · {target.summary}
        </p>
      )}

      {action.state !== 'discarded' &&
        (editing ? (
          <DraftEditor action={action} onDone={() => setEditing(false)} />
        ) : action.state === 'done' ? (
          <DoneBody action={action} />
        ) : (
          <DraftBody action={action} />
        ))}

      {action.state === 'done' && action.kind === 'comment' && <DraftBody action={action} />}

      {action.state === 'done' && action.kind === 'create' && origin && (
        <div className="flex flex-wrap gap-2">
          <JiraTaskCopyChip
            sessionId={action.sessionId}
            fileId={action.result?.fileId ?? null}
            origin={origin}
          />
        </div>
      )}

      {action.error && isDraft && !editing && (
        <Alert variant="destructive">
          <AlertDescription className="wrap-anywhere">
            {t('jira.actions.lastError', { error: action.error })}
          </AlertDescription>
        </Alert>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription className="wrap-anywhere">{error}</AlertDescription>
        </Alert>
      )}

      <footer className="flex flex-wrap items-center gap-2">
        {isDraft && !editing && (
          <>
            <Button type="button" size="sm" onClick={onSend} disabled={busy}>
              {send.isPending && <Spinner data-icon="inline-start" />}
              {sendLabel(t, action.kind)}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setEditing(true)}
              disabled={busy}
            >
              {t('jira.actions.edit')}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={onDiscard} disabled={busy}>
              {discard.isPending && <Spinner data-icon="inline-start" />}
              {t('jira.actions.discard')}
            </Button>
          </>
        )}
        {action.state === 'done' && action.result?.commentUrl && (
          <ExternalLink href={action.result.commentUrl}>
            {t('jira.actions.openComment')}
          </ExternalLink>
        )}
        {action.state === 'done' && !action.result?.commentUrl && action.result?.url && (
          <ExternalLink href={action.result.url}>{t('jira.preview.openInJira')}</ExternalLink>
        )}
      </footer>
    </article>
  )
}

/** Sends every draft of the turn, one after another; each card shows how its
 * own send ended. */
function SendAll({ drafts }: { drafts: JiraAction[] }) {
  const { t } = useTranslation()
  const sessionId = drafts[0]?.sessionId ?? ''
  const send = useSendJiraDraft(sessionId)
  const [running, setRunning] = useState(false)

  const run = async () => {
    setRunning(true)
    for (const draft of drafts) {
      try {
        await send.mutateAsync({
          path: { id: draft.sessionId, actionId: draft.id },
          body: { actor: 'user' },
        })
      } catch {
        // The draft keeps its reason, and its card shows it.
      }
    }
    setRunning(false)
  }

  return (
    <div>
      <Button type="button" size="sm" onClick={() => void run()} disabled={running}>
        {running && <Spinner data-icon="inline-start" />}
        {t('jira.actions.sendAll', { count: drafts.length })}
      </Button>
    </div>
  )
}

export function JiraTurnActions({
  sessionId,
  actions,
}: {
  sessionId: string
  actions: readonly JiraAction[]
}) {
  const { t } = useTranslation()
  const opened = actions.filter((a) => a.kind === 'open')
  const changes = actions.filter((a) => a.kind !== 'open')
  const drafts = changes.filter((a) => a.state === 'draft')
  const marked = changes.some(
    (a) =>
      a.state === 'draft' && (a.kind === 'create' || a.kind === 'comment' || a.kind === 'edit'),
  )

  return (
    <section aria-label={t('jira.actions.region')} className="flex flex-col gap-2">
      {opened.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs text-muted-foreground">{t('jira.actions.opened')}</span>
          <div className="flex flex-wrap gap-2">
            {opened.map((action) => {
              const origin = originOf(action)
              return origin ? (
                <JiraTaskCopyChip
                  key={action.id}
                  sessionId={sessionId}
                  fileId={action.result?.fileId ?? null}
                  origin={origin}
                />
              ) : null
            })}
          </div>
        </div>
      )}
      {changes.map((action) => (
        <ActionCard key={action.id} action={action} />
      ))}
      {drafts.length > 1 && <SendAll drafts={drafts} />}
      {marked && <p className="m-0 text-xs text-muted-foreground">{t('jira.actions.mark')}</p>}
    </section>
  )
}
