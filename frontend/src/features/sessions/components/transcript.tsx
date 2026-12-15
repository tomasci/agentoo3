import { Link } from '@tanstack/react-router'
import {
  BanIcon,
  CheckIcon,
  ChevronRightIcon,
  CodeIcon,
  FileIcon,
  FileXIcon,
  FoldVerticalIcon,
  MessageSquareIcon,
  OctagonXIcon,
  TriangleAlertIcon,
} from 'lucide-react'
import { memo, type ReactNode, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { type JiraAction, JiraTaskCopyChip, JiraTurnActions } from '@/features/jira'
import { formatBytes } from '@/features/system'
import type { SessionTurn } from '@/shared/api/generated/types/SessionTurn'
import { Code, CopyButton, Markdown, StatusBadge, type Tone } from '@/shared/components'
import { cn } from '@/shared/lib/utils'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import {
  Attachment,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from '@/shared/ui/attachment'
import { Badge } from '@/shared/ui/badge'
import { Button } from '@/shared/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/shared/ui/collapsible'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/shared/ui/empty'
import { Spinner } from '@/shared/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/shared/ui/tooltip'
import type { SessionMessage, TurnMode } from '../hooks/use-sessions'
import { attachmentDescription, isInlineImage, sessionFileUrl } from '../lib/attachments'
import { formatTime } from '../lib/format'
import type { ModeDecision } from '../lib/prompt-mode'
import {
  buildTranscript,
  type MessageFile,
  modelOf,
  type PromptDelivery,
  runAsCodeCandidate,
  type ToolResult,
  type TranscriptNode,
  textOf,
  thinkingOf,
  toolCallsOf,
} from '../lib/transcript'
import { buildFeed } from '../lib/turns'
import { AttachmentLightbox } from './attachment-lightbox'
import { Timestamp } from './timestamp'
import { ToolInput, ToolResultView } from './tool-views'
import { WorkBlockCard } from './work-block'

type TaskStatus = Extract<TranscriptNode, { kind: 'task' }>['status']

// A task starts 'running' (accent) and stays that way until a task_updated or
// task_notification resolves it — 'completed' gets its own 'success' tone
// rather than reusing the untoned 'neutral' look: a badge that carries no
// colour at all reads as "nothing observed yet", which is exactly what a task
// this code has simply never heard the end of also looks like. A clean finish
// should look like one.
const TASK_TONE: Record<TaskStatus, Tone> = {
  running: 'accent',
  completed: 'success',
  failed: 'danger',
  killed: 'danger',
}

/** How long a compacted-context summary may be before it is folded to a few
 * screen lines behind a "Show more". Counted in characters, like
 * `RESULT_CLAMP`, but the fold itself is a height cap (`max-h-80` below)
 * rather than a slice of the text: this is markdown, and cutting it mid-list
 * or mid-fence would render something other than what the summary says. A
 * summary just over the limit that fits the cap anyway shows an idle button —
 * the cheaper mistake than measuring the rendered height on every render. */
const SUMMARY_CLAMP = 1500

/**
 * A row that is a heading until you open it — every task/event node in the
 * transcript renders through this. Composed straight from `ui/collapsible`
 * (unstyled by design) rather than a shared pattern: the badge/note/meta
 * trailing slots here are specific to a transcript row, not a general
 * disclosure API.
 */
function TranscriptDisclosure({
  title,
  badge,
  note,
  meta,
  children,
}: {
  title: ReactNode
  badge?: { label: string; tone: Tone }
  note?: ReactNode
  meta?: ReactNode
  children: ReactNode
}) {
  return (
    <Collapsible className="min-w-0 overflow-hidden rounded-md border bg-background">
      <CollapsibleTrigger className="group flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90"
        />
        {badge && <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>}
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {note && (
          <span className="max-w-[40%] shrink-0 truncate text-xs text-muted-foreground">
            {note}
          </span>
        )}
        {meta && (
          // Capped like `note` above: an event's meta can carry a long model id, and
          // without a cap it refuses to shrink and squeezes the title to 0px.
          <span className="max-w-[40%] shrink-0 truncate text-[0.6875rem] text-muted-foreground tabular-nums">
            {meta}
          </span>
        )}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="grid grid-cols-1 gap-3 border-t p-3">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  )
}

function MessageBody({
  message,
  results,
}: {
  message: SessionMessage
  /** This message's own tool calls, paired with what they returned, keyed by
   * tool_use_id — empty for a message with no calls, or whose call has not
   * been answered yet. */
  results: Record<string, ToolResult>
}) {
  const { t } = useTranslation()
  const text = textOf(message)
  const thinking = thinkingOf(message)
  const tools = toolCallsOf(message)
  const error =
    message.type === 'error'
      ? String((message.payload as { message?: unknown })?.message ?? '')
      : ''
  // The runner's own note about something that happened between turns —
  // background work lost when a turn closed, a continuation being sent. Same
  // payload shape as an error but deliberately not the destructive variant:
  // it is reporting a recovery, not a failure.
  const notice =
    message.type === 'notice'
      ? String((message.payload as { message?: unknown })?.message ?? '')
      : ''

  if (!text && !thinking && !error && !notice && tools.length === 0) {
    // Nothing recognised. The payload is a last resort, not the normal case.
    return (
      <Code block wrap>
        {JSON.stringify(message.payload, null, 2)}
      </Code>
    )
  }

  return (
    <>
      {error && (
        <Alert variant="destructive">
          <OctagonXIcon />
          {/* The runner's own message, not markdown and not ours to shorten —
              wrap it ourselves rather than let an unbroken run in it widen
              the card. */}
          <AlertDescription className="wrap-anywhere">{error}</AlertDescription>
        </Alert>
      )}
      {notice && (
        <Alert role="status">
          <TriangleAlertIcon />
          <AlertDescription className="wrap-anywhere">{notice}</AlertDescription>
        </Alert>
      )}
      {/* Agent output is markdown, and reads as noise without it. The copy
          button sits beside the rendered body rather than in the
          `CollapsibleTrigger` above — a button nested inside a trigger
          button is invalid HTML — so `min-w-0` on the markdown's own flex
          item keeps a long reply from pushing the button out of the row
          instead of wrapping. */}
      {text && (
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <Markdown compact>{text}</Markdown>
          </div>
          <CopyButton value={text} compact />
        </div>
      )}
      {thinking && (
        <div className="border-l-2 pl-3 text-muted-foreground italic">
          <span className="mb-2 block text-[0.6875rem] font-normal not-italic uppercase tracking-wide">
            {t('sessions.transcript.thinking')}
          </span>
          <Markdown compact>{thinking}</Markdown>
        </div>
      )}
      {tools.map((tool) => {
        const result = results[tool.id]
        return (
          <div key={tool.id} className="grid grid-cols-1 gap-2">
            {/* Not model prose, so `Markdown`'s own wrapping rule never covers
                it — but an MCP tool name (`mcp__server__tool`) is a single
                unbroken token up to 128 characters, so this is the one label
                left that could still push the row wider than the viewport. */}
            <span className="wrap-anywhere font-mono text-sm text-primary">{tool.name}</span>
            <ToolInput input={tool.input} />
            {result && <ToolResultView result={result} />}
          </div>
        )
      })}
    </>
  )
}

/** A `MessageFile` entry once every field the wire lets go null is actually
 * present — the shape `AttachmentItem` below needs to render something real. */
interface ReadyAttachment {
  id: string
  originalFilename: string
  mimeType: string
  sizeBytes: number
}

/** Narrows one `message.files` entry to `ReadyAttachment`, or `null` for
 * anything the "file removed" placeholder has to cover instead: a
 * hard-deleted file (`id`/`mimeType`/`sizeBytes`/`status` all null together),
 * or one merely flipped to `missing`/`unreadable` by a GC pass that has not
 * (yet) deleted its row. */
function readyAttachment(file: MessageFile): ReadyAttachment | null {
  if (
    file.status !== 'ready' ||
    file.id === null ||
    file.mimeType === null ||
    file.sizeBytes === null
  ) {
    return null
  }
  // originalFilename is nullable on the wire independently of the rest, but
  // the one case the schema names for that — a link written before the
  // column existed, whose file has since also disappeared — already fails
  // the `status !== 'ready'` check above, so this is a fallback for an
  // invariant break, not a path this app expects to take.
  return {
    id: file.id,
    originalFilename: file.originalFilename ?? file.id,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
  }
}

/**
 * One file an older prompt carried, as a vertical tile. An image gets a thumbnail whose `AttachmentTrigger` opens the
 * shared lightbox (`attachment-lightbox.tsx`); anything else gets a trigger
 * rendered as a real `<a download>` at the hand-built download route
 * (`lib/attachments.ts` — the OpenAPI router does not carry this one, see its
 * own comment for why). Either way the trigger overlays the whole tile
 * (`attachment.tsx`'s own `absolute inset-0`), so the filename and size
 * beside it are still part of what the control announces, without wrapping
 * the tile in a second, redundant `<button>`/`<a>` of our own.
 */
function AttachmentItem({ sessionId, file }: { sessionId: string; file: ReadyAttachment }) {
  const { t } = useTranslation()
  // Flips true only if the browser itself fails to load the thumbnail — a
  // GC race between the file list request and the download, say. Never
  // trusted as the sole signal that a file is gone (see `readyAttachment`
  // above); this only ever guards against a broken `<img>`, which the "never
  // a broken image" acceptance criterion is explicitly about.
  const [broken, setBroken] = useState(false)
  const url = sessionFileUrl(sessionId, file.id)
  const isImage = isInlineImage(file.mimeType) && !broken

  return (
    <Attachment orientation="vertical" state="done">
      <AttachmentMedia variant={isImage ? 'image' : 'icon'}>
        {isImage ? (
          <img src={url} alt={file.originalFilename} onError={() => setBroken(true)} />
        ) : (
          <FileIcon aria-hidden="true" />
        )}
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle title={file.originalFilename}>{file.originalFilename}</AttachmentTitle>
        <AttachmentDescription>
          {attachmentDescription(file.originalFilename, formatBytes(file.sizeBytes))}
        </AttachmentDescription>
      </AttachmentContent>
      {isImage ? (
        <AttachmentLightbox
          filename={file.originalFilename}
          src={url}
          triggerLabel={t('sessions.attachments.preview', { name: file.originalFilename })}
        />
      ) : (
        <AttachmentTrigger
          render={
            <a
              href={url}
              download={file.originalFilename}
              aria-label={t('sessions.attachments.download', { name: file.originalFilename })}
            />
          }
        />
      )}
    </Attachment>
  )
}

/**
 * The attachments a `prompt` node carried — read straight off `message.files`,
 * resolved server-side from `message_files` (see `buildTranscript`). No
 * in-memory pairing and no second fetch: a reload, a second tab and a prompt
 * loaded from history all render from the exact same data a live send does.
 */
function PromptAttachments({ sessionId, files }: { sessionId: string; files: MessageFile[] }) {
  const { t } = useTranslation()

  return (
    <AttachmentGroup className="mt-2">
      {files.map((file, i) => {
        const ready = readyAttachment(file)
        // A Jira task's copy is a file like any other, told apart by its
        // origin — which the link row keeps even after the file is gone, so a
        // removed task still says which task it was (`JiraTaskCopyChip` with no
        // file id) instead of the generic "file removed".
        if (file.origin?.kind === 'jira') {
          return (
            <JiraTaskCopyChip
              key={ready?.id ?? `removed-${i}`}
              sessionId={sessionId}
              fileId={ready?.id ?? null}
              origin={file.origin}
            />
          )
        }
        if (!ready) {
          return (
            <Attachment key={file.id ?? `removed-${i}`} orientation="vertical" state="idle">
              <AttachmentMedia>
                <FileXIcon aria-hidden="true" />
              </AttachmentMedia>
              <AttachmentContent>
                <AttachmentTitle className="italic">
                  {t('sessions.attachments.removed')}
                </AttachmentTitle>
              </AttachmentContent>
            </Attachment>
          )
        }
        return <AttachmentItem key={ready.id} sessionId={sessionId} file={ready} />
      })}
    </AttachmentGroup>
  )
}

/**
 * The summary a compacted session starts from (`compactContext` node).
 *
 * Visually apart from a prompt or a reply — dashed outline, muted surface —
 * because it is neither: nobody typed it and the agent did not say it in this
 * session, it is the previous session's conversation, condensed, handed to
 * the agent once at the start. The note at the bottom says exactly that, since
 * "why did the agent know all this" is the question the card exists to answer.
 *
 * The source link is only a link when the payload named a session and the
 * page supplied a project to resolve it in; otherwise the label is plain text
 * rather than an anchor to nowhere.
 */
function CompactContextCard({
  node,
  projectId,
}: {
  node: Extract<TranscriptNode, { kind: 'compactContext' }>
  projectId: string
}) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const folded = node.summary.length > SUMMARY_CLAMP && !expanded
  const time = formatTime(node.createdAt) && (
    <Timestamp
      createdAt={node.createdAt}
      className="text-[0.6875rem] text-muted-foreground tabular-nums"
    />
  )
  const sourceLabel =
    node.sourceTitle ??
    (node.sourceSessionId
      ? t('sessions.untitled', { id: node.sourceSessionId.slice(0, 8) })
      : t('sessions.compact.contextSourceFallback'))

  return (
    <div className="grid grid-cols-1 gap-2 rounded-lg border border-dashed bg-muted/40 px-3 py-2">
      <div className="flex items-center gap-2">
        <FoldVerticalIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <h2 className="min-w-0 flex-1 text-sm font-medium wrap-anywhere">
          {t('sessions.compact.contextHeading')}
        </h2>
        {time}
        {node.summary && <CopyButton value={node.summary} compact />}
      </div>
      <p className="m-0 text-xs text-muted-foreground wrap-anywhere">
        {t('sessions.compact.contextSource')}:{' '}
        {projectId && node.sourceSessionId ? (
          <Link
            to="/projects/$projectId/sessions/$sessionId"
            params={{ projectId, sessionId: node.sourceSessionId }}
            className="font-medium text-primary underline underline-offset-4 hover:no-underline"
          >
            {sourceLabel}
          </Link>
        ) : (
          <span className="font-medium text-foreground">{sourceLabel}</span>
        )}
      </p>
      {node.summary ? (
        <>
          <div className={folded ? 'min-w-0 max-h-80 overflow-y-hidden' : 'min-w-0'}>
            <Markdown compact>{node.summary}</Markdown>
          </div>
          {node.summary.length > SUMMARY_CLAMP && (
            <Button
              variant="ghost"
              size="sm"
              className="justify-self-start"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? t('sessions.transcript.showLess') : t('sessions.transcript.showMore')}
            </Button>
          )}
        </>
      ) : (
        <p className="m-0 text-sm text-muted-foreground italic">
          {t('sessions.compact.contextEmpty')}
        </p>
      )}
      <p className="m-0 text-xs text-muted-foreground">{t('sessions.compact.contextNote')}</p>
    </div>
  )
}

// The tooltip trigger around an Auto badge: the focus ring follows the badge's
// own pill shape.
const MODE_BADGE_TRIGGER =
  'w-fit rounded-4xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50'

/**
 * The badge beside a prompt's "you" label, saying how the agent was asked to
 * treat it. Only what is worth saying gets one: a message sent as Code by hand
 * is the ordinary case and stays unlabelled, so the transcript does not grow a
 * "Code" tag on every message of every session.
 *
 * Talk picked by hand is a bare badge. The three Auto states each carry an
 * explanation — still undecided, what it chose and why, or that the call
 * failed and the turn ran as Talk — and that explanation is a tooltip on a
 * focusable badge, so keyboard and touch readers can reach it, the trade
 * `telegram/allowed-user-row.tsx` makes for its "unreachable" badge. The same
 * text is also a description of the badge for a screen reader (the tooltip
 * only exists while open), the way `app/status-bar.tsx` does it.
 */
function PromptModeBadge({ mode, decision }: { mode: TurnMode; decision: ModeDecision | null }) {
  const { t } = useTranslation()
  const descriptionId = useId()

  let label: string
  let tooltip: string
  if (mode === 'auto') {
    label = t('sessions.turnMode.autoPending')
    tooltip = t('sessions.turnMode.autoPendingTooltip')
  } else if (decision) {
    // An empty reason is legitimate (the router is asked for one, not made to
    // give one), and "Auto chose Code: " with nothing after it reads as cut off.
    const reason = decision.reason || t('sessions.turnMode.noReason')
    if (mode === 'code') {
      label = t('sessions.turnMode.codeAuto')
      tooltip = t('sessions.turnMode.autoChoseCode', { reason })
    } else {
      label = t('sessions.turnMode.qaAuto')
      tooltip =
        decision.verdict === 'failed'
          ? t('sessions.turnMode.autoFailed', { reason })
          : t('sessions.turnMode.autoChoseTalk', { reason })
    }
  } else if (mode === 'qa') {
    return <Badge variant="secondary">{t('sessions.turnMode.qa')}</Badge>
  } else {
    return null
  }

  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            // A read-only badge with nothing to activate, made focusable only
            // so its tooltip opens on focus.
            // biome-ignore lint/a11y/noNoninteractiveTabindex: see above
            <span tabIndex={0} aria-describedby={descriptionId} className={MODE_BADGE_TRIGGER} />
          }
        >
          <Badge variant="secondary">{label}</Badge>
        </TooltipTrigger>
        <TooltipContent>{tooltip}</TooltipContent>
      </Tooltip>
      <span id={descriptionId} className="sr-only">
        {tooltip}
      </span>
    </>
  )
}

/**
 * Where a message sent while a turn was running stands — the one line under it
 * that says whether the agent has read it. `steering` is in transit (a spinner:
 * it will change as soon as the turn reads it); `delivered` is read, inside the
 * turn it was handed to; `unread` is final — the run was stopped first, so it
 * stays in the history and never runs on its own. The last is also what a
 * message that was waiting behind the turn (a different mode) shows once Stop
 * is pressed.
 */
function DeliveryNote({ delivery }: { delivery: PromptDelivery }) {
  const { t } = useTranslation()
  return (
    <span
      data-delivery={delivery}
      className={cn(
        'mt-1.5 flex items-center gap-1.5 text-xs',
        delivery === 'unread' ? 'text-destructive' : 'text-muted-foreground',
      )}
    >
      {delivery === 'steering' ? (
        <Spinner aria-hidden="true" className="size-3" />
      ) : delivery === 'delivered' ? (
        <CheckIcon aria-hidden="true" className="size-3 shrink-0" />
      ) : (
        <BanIcon aria-hidden="true" className="size-3 shrink-0" />
      )}
      {delivery === 'steering'
        ? t('sessions.steering.sending')
        : delivery === 'delivered'
          ? t('sessions.steering.delivered')
          : t('sessions.steering.unread')}
    </span>
  )
}

/**
 * "Run as Code", under the prompt Auto decided to treat as Talk: sends the same
 * text again with the agent allowed to change things. The control is a plain
 * button inside a focusable tooltip trigger, so the explanation still opens
 * while the button is disabled and the button is never remounted — and focus
 * never lost — by the click that disables it (the shape
 * `compact-session-button.tsx` documents).
 */
function RunAsCodeButton({ onRun, disabled }: { onRun: () => void; disabled: boolean }) {
  const { t } = useTranslation()
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={disabled ? 0 : undefined}
            className="inline-flex rounded-lg focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          />
        }
      >
        <Button type="button" variant="outline" size="xs" disabled={disabled} onClick={onRun}>
          <CodeIcon data-icon="inline-start" aria-hidden="true" />
          {t('sessions.turnMode.runAsCode')}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{t('sessions.turnMode.runAsCodeTooltip')}</TooltipContent>
    </Tooltip>
  )
}

function Node({
  node,
  sessionId,
  projectId,
  runAsCode,
}: {
  node: TranscriptNode
  sessionId: string
  projectId: string
  /** Set on the one prompt that offers "Run as Code" (see
   * `runAsCodeCandidate`), and on nothing else. */
  runAsCode?: { onRun: () => void; disabled: boolean }
}) {
  const { t } = useTranslation()

  if (node.kind === 'prompt') {
    // Gates the time/copy group the same way the answer branch below gates
    // its own meta span: an unparsable createdAt and an empty, attachment-only
    // prompt must produce no second, empty span next to the "you" label.
    const promptTime = formatTime(node.createdAt) && (
      <Timestamp
        createdAt={node.createdAt}
        className="text-[0.6875rem] text-muted-foreground tabular-nums"
      />
    )
    // Handed to a turn that was already running: the same bubble, tighter, since
    // it is a line added to someone else's turn and not the start of one. No
    // mode badge — it has no mode of its own to explain, it went into the
    // host's. Likewise a message that was never read and so never decided.
    const steered = node.steeredIntoId !== null
    const showModeBadge = !steered && !(node.delivery === 'unread' && node.mode === 'auto')
    return (
      <div
        className={cn(
          'ml-auto max-w-[min(46rem,100%)] rounded-lg border bg-primary/5 px-3 py-2 wrap-anywhere',
          steered && 'py-1.5',
        )}
      >
        <span className="mb-1 flex items-baseline justify-between gap-2">
          <span className="flex items-center gap-1.5">
            <span className="text-[0.6875rem] text-muted-foreground uppercase tracking-wide">
              {t('sessions.transcript.you')}
            </span>
            {showModeBadge && <PromptModeBadge mode={node.mode} decision={node.modeDecision} />}
          </span>
          {(promptTime || node.text) && (
            <span className="flex items-center gap-1.5">
              {promptTime}
              {node.text && <CopyButton value={node.text} compact />}
            </span>
          )}
        </span>
        {/* The composer writes markdown now (markdown-editor.tsx), so the
            prompt renders through the same component as a reply instead of
            as plain text. `breaks` is on here, and only here: the composer's
            live preview shows one Enter as one line, but CommonMark folds a
            single newline into a space, which would otherwise collapse a
            multi-line prompt into one paragraph on send. No
            `whitespace-pre-wrap` on the bubble any more either — react-markdown
            emits its own `\n` text nodes between block elements, which
            `pre-wrap` turned into stray blank lines. */}
        {node.text && (
          <Markdown breaks compact={steered}>
            {node.text}
          </Markdown>
        )}
        {node.files.length > 0 && <PromptAttachments sessionId={sessionId} files={node.files} />}
        {node.delivery && <DeliveryNote delivery={node.delivery} />}
        {runAsCode && (
          <div className="mt-2 flex justify-end">
            <RunAsCodeButton onRun={runAsCode.onRun} disabled={runAsCode.disabled} />
          </div>
        )}
      </div>
    )
  }

  // The turn's closing reply: open, full size, and the thing you came to read.
  if (node.kind === 'answer') {
    const time = formatTime(node.createdAt) && (
      <Timestamp
        createdAt={node.createdAt}
        className="text-[0.6875rem] text-muted-foreground tabular-nums"
      />
    )
    // markAnswers only ever promotes a message that has text (see its own
    // comment), so this answer always has something for the copy button to
    // copy, and the condition below is effectively always true. It stays
    // explicit anyway, for the same reason the old time-or-model check did:
    // an always-rendered meta span would itself be a second child of the
    // answer's single-column grid even with nothing visible inside it.
    return (
      <div className="grid grid-cols-1 gap-1 rounded-lg border bg-background px-3 py-2">
        {(time || node.model || node.text) && (
          <span className="flex items-center justify-self-end gap-2">
            {time}
            {node.model && (
              // A model id is one unbroken token with no spaces to wrap at
              // on its own.
              <span
                className="wrap-anywhere text-[0.6875rem] text-muted-foreground"
                title={t('sessions.transcript.model', { model: node.model })}
              >
                {node.model}
              </span>
            )}
            {node.text && <CopyButton value={node.text} compact />}
          </span>
        )}
        <Markdown>{node.text}</Markdown>
      </div>
    )
  }

  if (node.kind === 'compactContext') {
    return <CompactContextCard node={node} projectId={projectId} />
  }

  // The disclosure only renders its meta slot when this is truthy, so an
  // unparsable createdAt must produce undefined here, not an element that
  // renders empty.
  const time = formatTime(node.createdAt) && <Timestamp createdAt={node.createdAt} />

  if (node.kind === 'event') {
    // Absent from most rows (a tool_result, a system frame) — only an
    // `assistant`/`user` message names the model that produced it.
    const model = modelOf(node.message)
    // Either, not `time` alone: gating on the timestamp only meant a row with
    // a real model but an unparsable createdAt lost the model along with it —
    // the same "nothing to show" rule as the answer branch above, which
    // already renders on `time || node.model`.
    const meta = (time || model) && (
      <>
        {time}
        {model && (
          <span className="ml-2" title={t('sessions.transcript.model', { model })}>
            {model}
          </span>
        )}
      </>
    )
    return (
      <TranscriptDisclosure title={node.message.title ?? ''} meta={meta}>
        <MessageBody message={node.message} results={node.results} />
      </TranscriptDisclosure>
    )
  }

  // A group whose own task_started has not loaded yet, and that has not
  // picked up an agent from a task_progress ping either (see buildTranscript):
  // nothing here is a guess, so it gets a neutral badge and a translated
  // placeholder rather than an accent-toned row claiming to be running
  // something specific it has no basis for naming.
  const pending = !node.agent
  const pendingLabel = t('sessions.transcript.pendingTask')

  return (
    <TranscriptDisclosure
      title={node.title || pendingLabel}
      badge={{
        label: node.agent || pendingLabel,
        tone: pending ? 'neutral' : TASK_TONE[node.status],
      }}
      // Live progress, but only while it means something: on a finished task the
      // last ping is just whatever it happened to be doing when it stopped.
      note={node.status === 'running' ? node.progress : null}
      meta={time}
    >
      {/* The instruction the orchestrator wrote. Shown first and in full: it is
          the only place the delegation is visible. */}
      {node.prompt && (
        <div className="rounded-sm border bg-muted p-3">
          <span className="mb-2 block text-[0.6875rem] text-muted-foreground uppercase tracking-wide">
            {t('sessions.transcript.delegatedPrompt', { agent: node.agent })}
          </span>
          <Markdown compact>{node.prompt}</Markdown>
        </div>
      )}
      {/* A backgrounded Bash call, not a delegation: no prompt, and no child
          messages either, so this is the only thing the row has to show. */}
      {node.command && (
        <div className="rounded-sm border bg-muted p-3">
          <span className="mb-2 block text-[0.6875rem] text-muted-foreground uppercase tracking-wide">
            {t('sessions.transcript.command')}
          </span>
          <Code block wrap>
            {node.command}
          </Code>
        </div>
      )}
      {node.children.length > 0 && (
        <div className="ml-2 grid grid-cols-1 gap-2 border-l-2 pl-3">
          {node.children.map((child) => (
            <Node key={child.id} node={child} sessionId={sessionId} projectId={projectId} />
          ))}
        </div>
      )}
    </TranscriptDisclosure>
  )
}

const NO_TURNS: SessionTurn[] = []
const NO_JIRA_ACTIONS: readonly JiraAction[] = []

/** A runner error or notice, outside any block: the one thing about a turn
 * nobody should have to open anything to see. */
function FeedAlert({ tone, text }: { tone: 'error' | 'notice'; text: string }) {
  if (tone === 'error') {
    return (
      <Alert variant="destructive">
        <OctagonXIcon />
        {/* The runner's own message, not markdown and not ours to shorten. */}
        <AlertDescription className="wrap-anywhere">{text}</AlertDescription>
      </Alert>
    )
  }
  // Same payload shape as an error but deliberately not the destructive
  // variant: it is reporting a recovery, not a failure.
  return (
    <Alert role="status">
      <TriangleAlertIcon />
      <AlertDescription className="wrap-anywhere">{text}</AlertDescription>
    </Alert>
  )
}

function TranscriptView({
  messages,
  turns = NO_TURNS,
  sessionStatus = null,
  workingDir = null,
  sessionId = '',
  projectId = '',
  onRunAsCode,
  runAsCodeDisabled = false,
  onLoadOlder,
  loadingOlder = false,
  jiraActions = NO_JIRA_ACTIONS,
}: {
  messages: SessionMessage[]
  /** What the loaded pages and the stream know about each turn — its start,
   * end and outcome (see `mergeTurns`). Without it every block is judged
   * from the messages alone, as for a session from before turns were
   * recorded. */
  turns?: SessionTurn[]
  /** The session's own status: a turn with no recorded end only reads as
   * running while this says something is. */
  sessionStatus?: string | null
  /** The directory the agent works in, so the trace shows paths relative to
   * it. */
  workingDir?: string | null
  sessionId?: string
  /** Only a compacted-context card needs it, to link back to the source
   * session; without one that card shows the source's name as plain text. */
  projectId?: string
  /** Offers "Run as Code" on the operator's latest message, when Auto decided
   * it as Talk. Passed only once that message's turn is over, so leaving it
   * out is how the page says "not now". Must be a stable function: this
   * component is memoised, and a new one per render would undo that. */
  onRunAsCode?: (text: string) => void
  /** Greys the button out while a send is in flight. */
  runAsCodeDisabled?: boolean
  /** Loads the page before the window, for a block whose turn started above
   * it — only ever a turn longer than the backend's largest page, since every
   * other page arrives as whole turns. Must be stable, for the same reason as
   * `onRunAsCode`. */
  onLoadOlder?: () => void
  loadingOlder?: boolean
  /** The session's Jira actions (useJiraActions), shown under the turn that
   * made each. Must keep its identity between renders while unchanged, as
   * React Query's own data does: it is a dependency of the feed below. */
  jiraActions?: readonly JiraAction[]
}) {
  const { t } = useTranslation()
  const jiraByTurn = useMemo(() => {
    const byTurn = new Map<string, JiraAction[]>()
    for (const action of jiraActions) {
      if (!action.turnId) continue
      const list = byTurn.get(action.turnId)
      if (list) list.push(action)
      else byTurn.set(action.turnId, [action])
    }
    return byTurn
  }, [jiraActions])
  const jiraTurns = useMemo(() => new Set(jiraByTurn.keys()), [jiraByTurn])
  // Keyed on the array identity, which React Query keeps stable between
  // fetches: rebuilding the tree is O(every message in the session), and it was
  // running on every render rather than only when a message arrived.
  const nodes = useMemo(() => buildTranscript(messages), [messages])
  const feed = useMemo(
    () => buildFeed({ messages, nodes, turns, sessionStatus, workingDir, jiraTurns }),
    [messages, nodes, turns, sessionStatus, workingDir, jiraTurns],
  )
  const runAsCodeId = useMemo(
    () => (onRunAsCode ? runAsCodeCandidate(nodes) : null),
    [nodes, onRunAsCode],
  )

  if (nodes.length === 0) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <MessageSquareIcon />
          </EmptyMedia>
          <EmptyTitle>{t('sessions.transcript.empty')}</EmptyTitle>
          <EmptyDescription>{t('sessions.transcript.emptyDescription')}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  return (
    <div className="grid grid-cols-1 gap-2">
      {feed.map((item) => (
        // No `content-visibility` here any more. It bounded the layout cost
        // of the composer's own JS auto-grow, which ran on every keystroke;
        // the composer now auto-grows with CSS `field-sizing: content`
        // (shared/ui/textarea.tsx), so there is nothing left recomputing
        // layout that often for this to bound. What it cost instead: a
        // never-rendered row reported a flat 6rem guess, so scrolling up
        // through unseen history grew content *above* the reader as each row
        // resolved to its real height — engines with scroll anchoring
        // (Chrome, Firefox) silently absorbed that, but it is exactly the
        // "flickers and jumps" a reader without one sees. The wrapper itself
        // stays: `data-transcript-row` is the contract session-page.tsx's
        // scroll-position compensation selects on inside the scroll
        // container, one per top-level item, in document order, and only a
        // top-level item ever carries it.
        <div key={item.key} data-transcript-row="">
          {item.kind === 'block' ? (
            <WorkBlockCard
              block={item.block}
              sessionId={sessionId}
              onLoadOlder={item.block.complete ? undefined : onLoadOlder}
              loadingOlder={loadingOlder}
            />
          ) : item.kind === 'alert' ? (
            <FeedAlert tone={item.tone} text={item.text} />
          ) : item.kind === 'jira' ? (
            <JiraTurnActions sessionId={sessionId} actions={jiraByTurn.get(item.turnId) ?? []} />
          ) : (
            <Node
              node={item.node}
              sessionId={sessionId}
              projectId={projectId}
              runAsCode={
                onRunAsCode && item.node.kind === 'prompt' && item.node.id === runAsCodeId
                  ? {
                      onRun: () =>
                        onRunAsCode(
                          (item.node as Extract<TranscriptNode, { kind: 'prompt' }>).text,
                        ),
                      disabled: runAsCodeDisabled,
                    }
                  : undefined
              }
            />
          )}
        </div>
      ))}
    </div>
  )
}

/**
 * Memoised because the composer's `text` state lives in the same component that
 * renders this one, so every keystroke re-rendered the whole transcript — an
 * entire tree rebuild plus every row, synchronously, per character. The
 * controlled textarea could not keep up and silently dropped the keystrokes
 * typed during the render, progressively worse the longer the session got.
 */
export const Transcript = memo(TranscriptView)
