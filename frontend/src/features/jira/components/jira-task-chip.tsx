import { TicketIcon, XIcon } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { StatusDot } from '@/shared/components'
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from '@/shared/ui/attachment'
import { Spinner } from '@/shared/ui/spinner'
import { STATUS_TONE } from '../lib/status'
import type { JiraOrigin, JiraStatusCategory } from '../lib/types'
import { JiraStoredSheet } from './jira-task-preview'

type ChipState = 'saving' | 'done' | 'error' | 'removed'

// The shared `Attachment` knows five states; a task copy being saved is its
// "uploading" (spinner, shimmering title) and a task whose file is gone its
// "idle" (the dashed outline every removed file in the transcript has).
const ATTACHMENT_STATE = {
  saving: 'uploading',
  done: 'done',
  error: 'error',
  removed: 'idle',
} as const

/**
 * A Jira task as a tile, in the same shape as the file tiles beside it — in
 * the transcript, under a message an older version of the app sent it with.
 * (A task attached today is a row of the session's "Used in this session"
 * panel instead, which is why nothing renders the `saving` and `error` states
 * any more.) Wider than a file tile (`w-40`) because the
 * summary is the part that says which task this is: the key alone is a
 * number, and two lines of summary are what makes it recognisable at a glance.
 *
 * Presentational: whoever renders it knows things it cannot (a link row that
 * may have outlived its file), so they say which `state` it is in and what the
 * tile's click and × do, and this only draws it. `onOpen` makes the whole tile a
 * button; `onRemove` adds the × above it (`attachment.tsx` puts actions over
 * the trigger so both stay independently clickable).
 */
export function JiraTaskChip({
  issueKey,
  summary,
  status,
  statusCategory = 'unknown',
  state,
  detail,
  onOpen,
  onRemove,
  removeLabel,
}: {
  issueKey: string
  summary?: string | null
  status?: string | null
  statusCategory?: JiraStatusCategory
  state: ChipState
  /** Replaces the summary — a failure's message, or "file removed". */
  detail?: string
  onOpen?: () => void
  onRemove?: () => void
  removeLabel?: string
}) {
  const { t } = useTranslation()
  const line = detail ?? summary ?? ''

  return (
    <Attachment
      orientation="vertical"
      state={ATTACHMENT_STATE[state]}
      data-jira-key={issueKey}
      className="has-data-[slot=attachment-content]:w-40"
    >
      {/* A strip, not the file tile's square: at this width a square icon
          would be taller than the text that says which task it is. */}
      <AttachmentMedia className="aspect-auto h-10">
        {state === 'saving' ? <Spinner /> : <TicketIcon aria-hidden="true" />}
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle title={issueKey} className="font-mono">
          {issueKey}
        </AttachmentTitle>
        {/* Two lines, not the tile's usual one: see the component comment.
            Always a `title` too, since two lines is still not all of a long
            summary and a failure's message is the one thing here worth
            reading in full. `whitespace-normal!` because the description's own
            `truncate` carries `white-space: nowrap`, and which of the two
            utilities the stylesheet emits last is not something to lean on. */}
        {line && (
          <AttachmentDescription
            title={line}
            className={
              state === 'removed' ? 'whitespace-normal! italic' : 'line-clamp-2 whitespace-normal!'
            }
          >
            {line}
          </AttachmentDescription>
        )}
        {state === 'done' && status && (
          <span className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <StatusDot tone={STATUS_TONE[statusCategory]} />
            <span className="truncate">{status}</span>
          </span>
        )}
      </AttachmentContent>
      {onRemove && (
        <AttachmentActions>
          <AttachmentAction aria-label={removeLabel} onClick={onRemove}>
            <XIcon />
          </AttachmentAction>
        </AttachmentActions>
      )}
      {onOpen && (
        <AttachmentTrigger
          aria-label={t('jira.chip.preview', { key: issueKey })}
          onClick={onOpen}
        />
      )}
    </Attachment>
  )
}

/**
 * A task copy that is saved as a session file, for the transcript (the file
 * linked to a message an older version sent it with). Clicking it
 * opens the stored copy in a sheet — what the agent gets, which is not
 * necessarily what Jira says today.
 *
 * `fileId` is `null` when the message's link row has outlived its file (the
 * attachment was deleted, or garbage-collected): the origin is all that is
 * left then, enough to say which task this was, not enough to open it.
 */
export function JiraTaskCopyChip({
  sessionId,
  fileId,
  origin,
  onRemove,
  removeLabel,
}: {
  sessionId: string
  fileId: string | null
  origin: JiraOrigin
  onRemove?: () => void
  removeLabel?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)

  if (fileId === null) {
    return (
      <JiraTaskChip
        issueKey={origin.key}
        state="removed"
        detail={t('sessions.attachments.removed')}
      />
    )
  }

  return (
    <>
      <JiraTaskChip
        issueKey={origin.key}
        summary={origin.summary}
        status={origin.status}
        statusCategory={origin.statusCategory}
        state="done"
        onOpen={() => setOpen(true)}
        onRemove={onRemove}
        removeLabel={removeLabel}
      />
      <JiraStoredSheet
        open={open}
        onOpenChange={setOpen}
        sessionId={sessionId}
        fileId={fileId}
        origin={origin}
      />
    </>
  )
}
