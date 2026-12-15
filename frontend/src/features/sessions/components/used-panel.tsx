import {
  FileIcon,
  ImageIcon,
  PanelRightCloseIcon,
  PanelRightIcon,
  TicketIcon,
  TriangleAlertIcon,
  XIcon,
} from 'lucide-react'
import { type ReactElement, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { type JiraOrigin, JiraStoredSheet } from '@/features/jira'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { toast } from '@/shared/components'
import { cn } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/shared/ui/drawer'
import { Item, ItemContent, ItemMedia } from '@/shared/ui/item'
import { Spinner } from '@/shared/ui/spinner'
import { type SessionFile, useDeleteSessionFile } from '../hooks/use-session-files'
import type { UsedPanelState } from '../hooks/use-used-panel'
import { sessionFileUrl } from '../lib/attachments'
import type { UsedGroup, UsedGroupRows, UsedRow } from '../lib/used-files'
import { AttachmentLightbox } from './attachment-lightbox'

// Spelled out as literals, not assembled from the group name, so the i18n
// parity tests (and a grep) can still find every key in this file.
const GROUP_LABEL = {
  tasks: 'sessions.usedPanel.groupTasks',
  images: 'sessions.usedPanel.groupImages',
  files: 'sessions.usedPanel.groupFiles',
} as const satisfies Record<UsedGroup, string>

const GROUP_ICON = {
  tasks: TicketIcon,
  images: ImageIcon,
  files: FileIcon,
} as const satisfies Record<UsedGroup, typeof FileIcon>

/** What a click on a row opens. A plain file is not here: it downloads, which
 * is a link and not a viewer. */
type Viewing =
  | { kind: 'image'; file: SessionFile }
  | { kind: 'task'; file: SessionFile; origin: JiraOrigin }

/**
 * The × at the right edge of a row. `always` for the ones that are the only
 * thing to do with a row in that state (cancel, dismiss); the rest wait for
 * hover or focus, except on a touch screen, which has no hover to find them
 * with. The button is in the tab order either way, so a keyboard reader reaches
 * it and then sees it.
 */
function RowAction({
  label,
  onClick,
  always = false,
}: {
  label: string
  onClick: () => void
  always?: boolean
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      onClick={onClick}
      // Centred with auto margins between `inset-y-0`, not a translate: the
      // button's own pressed state is a `translate-y`, which would replace a
      // centring one for as long as the press lasts and make it jump.
      className={cn(
        'absolute inset-y-0 right-1 my-auto pointer-coarse:size-9',
        !always &&
          'opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100',
      )}
    >
      <XIcon />
    </Button>
  )
}

/**
 * One row: an icon and one line of text that ends in an ellipsis rather than
 * wrapping — the panel is 16rem wide and a session's files have long names —
 * with the full text in `title`.
 *
 * What the row does depends on where the file is in its life, and exactly one
 * of these is true of it:
 *
 * - uploading, or a Jira task being saved: progress and a cancel, nothing to
 *   open yet;
 * - failed: the reason, and a dismiss;
 * - the file is there but its bytes are not (`unavailable`): greyed, and not
 *   clickable — there is nothing to show — though it can still be removed;
 * - ready: a button that opens it (an image in the lightbox, a task in its
 *   sheet) or, for any other file, a link that downloads it.
 *
 * The × is a sibling of the row's own control rather than a child, since a
 * button cannot sit inside a button or a link.
 */
function UsedRowItem({
  sessionId,
  row,
  removing,
  onActivate,
  onCancel,
  onDismiss,
  onRemove,
}: {
  sessionId: string
  row: UsedRow
  removing: boolean
  onActivate: (viewing?: Viewing) => void
  onCancel: (id: string) => void
  onDismiss: (id: string) => void
  onRemove: (row: UsedRow) => void
}) {
  const { t } = useTranslation()
  const { file, upload } = row
  const Icon = GROUP_ICON[row.group]
  const isTask = row.group === 'tasks'

  const reason =
    row.state === 'failed' && upload
      ? upload.precheckFailed
        ? t('sessions.attachments.tooLargeForSession')
        : apiErrorMessage(
            upload.error,
            isTask ? t('jira.chip.saveFailed') : t('sessions.attachments.uploadFailed'),
          )
      : null
  const title = reason
    ? `${row.label}: ${reason}`
    : row.state === 'unavailable'
      ? `${row.label} — ${t('sessions.usedPanel.unavailable')}`
      : row.label

  // The same markup for every state, so they all truncate the same way:
  // `min-w-0` on the content and `truncate` on the text are both needed — a
  // flex item will not shrink below its content without the first, and will
  // not ellipsize without the second.
  const content = (
    <>
      <ItemMedia variant="icon">
        {row.state === 'uploading' ? (
          <Spinner aria-hidden="true" />
        ) : row.state === 'failed' ? (
          <TriangleAlertIcon aria-hidden="true" className="text-destructive" />
        ) : (
          <Icon aria-hidden="true" />
        )}
      </ItemMedia>
      <ItemContent className="min-w-0">
        <span data-slot="used-row-text" className="truncate">
          {reason ? (
            <>
              <span className="font-medium">{row.label}</span>{' '}
              <span className="text-destructive">{reason}</span>
            </>
          ) : (
            row.label
          )}
        </span>
      </ItemContent>
      {row.state === 'uploading' && upload && (
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {upload.jiraKey ? t('jira.chip.saving') : `${upload.progress}%`}
        </span>
      )}
    </>
  )

  // `pr-9`: room for the × beside the row, so the text never runs under it.
  const className = 'min-w-0 flex-nowrap gap-2 py-1.5 pr-9 pl-2 text-left'
  const interactive = `${className} hover:bg-muted`
  const shared = { size: 'xs', title, 'data-state': row.state } as const

  let control: ReactElement
  if (row.state !== 'ready' || !file) {
    // Not a control: nothing to do with a file that is still on its way, one
    // that failed, or one whose bytes are gone.
    control = (
      <Item {...shared} className={cn(className, row.state === 'unavailable' && 'opacity-60')}>
        {content}
      </Item>
    )
  } else if (file.origin?.kind === 'jira') {
    const origin = file.origin
    control = (
      <Item
        {...shared}
        className={interactive}
        render={
          <button
            type="button"
            aria-label={t('sessions.attachments.preview', { name: row.label })}
            onClick={() => onActivate({ kind: 'task', file, origin })}
          />
        }
      >
        {content}
      </Item>
    )
  } else if (row.group === 'images') {
    control = (
      <Item
        {...shared}
        className={interactive}
        render={
          <button
            type="button"
            aria-label={t('sessions.attachments.preview', { name: row.label })}
            onClick={() => onActivate({ kind: 'image', file })}
          />
        }
      >
        {content}
      </Item>
    )
  } else {
    control = (
      <Item
        {...shared}
        className={interactive}
        render={
          <a
            href={sessionFileUrl(sessionId, file.id)}
            download={file.originalFilename}
            aria-label={t('sessions.attachments.download', { name: row.label })}
            // No viewer, but still a tap on a row: a drawer closes on it.
            onClick={() => onActivate()}
          />
        }
      >
        {content}
      </Item>
    )
  }

  let action: ReactElement | null = null
  if (row.state === 'uploading' && upload) {
    action = (
      <RowAction
        always
        label={
          upload.jiraKey
            ? t('sessions.usedPanel.cancelTask', { key: upload.jiraKey })
            : t('sessions.attachments.cancel', { name: row.label })
        }
        onClick={() => onCancel(upload.id)}
      />
    )
  } else if (row.state === 'failed' && upload) {
    action = (
      <RowAction
        always
        label={t('sessions.usedPanel.dismiss', { name: row.label })}
        onClick={() => onDismiss(upload.id)}
      />
    )
  } else if (file) {
    action = removing ? (
      <Spinner aria-hidden="true" className="absolute inset-y-0 right-3 my-auto" />
    ) : (
      <RowAction
        label={t('sessions.usedPanel.remove', { name: row.label })}
        onClick={() => onRemove(row)}
      />
    )
  }

  return (
    <li data-row-key={row.key} className="group/row relative">
      {control}
      {action}
    </li>
  )
}

/** The groups, headed and counted. A group with nothing in it is not there at
 * all — `usedGroups` never returns one — so no heading ever sits over an empty
 * list. */
function UsedGroups({
  idPrefix,
  groups,
  sessionId,
  removing,
  onActivate,
  onCancel,
  onDismiss,
  onRemove,
}: {
  idPrefix: string
  groups: readonly UsedGroupRows[]
  sessionId: string
  removing: ReadonlySet<string>
  onActivate: (viewing?: Viewing) => void
  onCancel: (id: string) => void
  onDismiss: (id: string) => void
  onRemove: (row: UsedRow) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-1">
      {groups.map(({ group, rows }) => {
        const headingId = `${idPrefix}-${group}`
        return (
          <section key={group} aria-labelledby={headingId} data-group={group}>
            <h3
              id={headingId}
              className="flex items-center justify-between gap-2 px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground"
            >
              <span>{t(GROUP_LABEL[group])}</span>
              <span className="tabular-nums">{rows.length}</span>
            </h3>
            <ul className="flex flex-col">
              {rows.map((row) => (
                <UsedRowItem
                  key={row.key}
                  sessionId={sessionId}
                  row={row}
                  removing={row.file !== null && removing.has(row.file.id)}
                  onActivate={onActivate}
                  onCancel={onCancel}
                  onDismiss={onDismiss}
                  onRemove={onRemove}
                />
              ))}
            </ul>
          </section>
        )
      })}
    </div>
  )
}

/**
 * The header button that shows and hides the list: a side panel on a wide
 * screen, a drawer on a narrow one — the same list either way.
 *
 * Not there at all while the session has nothing in it. Its label carries the
 * count, and, only while the list is out of sight, what it has to say about
 * uploads: a spinner while one is in flight and a dot once one has failed. With
 * the list showing, its rows say it themselves.
 */
export function UsedPanelToggle({ panel }: { panel: UsedPanelState }) {
  const { t } = useTranslation()
  if (panel.empty) return null
  const { showing } = panel
  const uploading = !showing && panel.uploading
  const failed = !showing && panel.failed
  const label = [
    t('sessions.usedPanel.toggleLabel', { count: panel.count }),
    uploading && t('sessions.usedPanel.statusUploading'),
    failed && t('sessions.usedPanel.statusFailed'),
  ]
    .filter(Boolean)
    .join(', ')

  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="relative gap-1 px-2"
      aria-label={label}
      aria-expanded={showing}
      aria-controls={showing ? panel.panelId : undefined}
      onClick={panel.toggle}
    >
      <PanelRightIcon aria-hidden="true" />
      <span className="text-xs tabular-nums">{panel.count}</span>
      {uploading && <Spinner aria-hidden="true" className="size-3.5" />}
      {failed && (
        <span
          data-slot="used-panel-error-dot"
          aria-hidden="true"
          className="absolute top-0.5 right-0.5 size-2 rounded-full bg-destructive"
        />
      )}
    </Button>
  )
}

/**
 * "Used in this session": every file the agents in this session can use, wherever
 * it came from — uploaded here, picked from Jira, a copy the agent made itself —
 * plus this tab's uploads and task saves still in flight. Attaching puts a file
 * here at once; there is no tray and nothing waits for a message.
 *
 * On a wide screen a 16rem `<aside>` beside the transcript (collapsible, and
 * remembered — `usedPanelOpenAtom`); on a narrow one the same list in a bottom
 * drawer the header button opens, because there is no room beside the
 * transcript and a second column would only squeeze it. Not
 * `shared/ui/sidebar.tsx`'s `Sidebar`: that one shares its open state, and its
 * Ctrl/Cmd+B shortcut, with the left navigation.
 *
 * One viewer serves every row: an image opens in the lightbox, a task in its
 * sheet, anything else downloads. It lives here, above the list, not in the
 * drawer — the drawer is gone once it closes, and a tap on a row closes it
 * first and only then opens the viewer, so two modals are never stacked.
 */
export function UsedInSession({
  sessionId,
  panel,
  onCancel,
  onDismiss,
}: {
  sessionId: string
  panel: UsedPanelState
  onCancel: (id: string) => void
  onDismiss: (id: string) => void
}) {
  const { t } = useTranslation()
  const deleteFile = useDeleteSessionFile(sessionId)
  // Files whose removal has been asked for and not answered. A set, not the
  // mutation's own `variables`, which only remembers the latest call: two ×
  // pressed in a row must both show as busy.
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set())
  const [viewing, setViewing] = useState<Viewing | null>(null)
  const [viewerOpen, setViewerOpen] = useState(false)
  // What a drawer tap asked to open, while the drawer is still closing.
  const [opensAfterClose, setOpensAfterClose] = useState<Viewing | null>(null)

  if (panel.empty) return null

  const show = (next: Viewing) => {
    setViewing(next)
    setViewerOpen(true)
  }
  const onActivate = (next?: Viewing) => {
    if (panel.wide) {
      if (next) show(next)
      return
    }
    if (next) setOpensAfterClose(next)
    panel.setDrawerOpen(false)
  }

  // `mutateAsync`, not `mutate` with per-call callbacks: those only fire for
  // the latest call on a `useMutation`, so a second × pressed while the first
  // removal is still in flight would leave the first row spinning forever.
  const onRemove = async (row: UsedRow) => {
    const { file, upload } = row
    if (!file) return
    setRemoving((prev) => new Set(prev).add(file.id))
    try {
      await deleteFile.mutateAsync({ path: { id: sessionId, fileId: file.id } })
      // A finished upload this tab is still showing from its own answer goes
      // too, or it would stand in for the file it just deleted.
      if (upload) onDismiss(upload.id)
    } catch (error) {
      toast.add({
        title: t('sessions.usedPanel.removeFailed', { name: row.label }),
        description: apiErrorMessage(error, ''),
        type: 'error',
      })
    } finally {
      setRemoving((prev) => {
        const next = new Set(prev)
        next.delete(file.id)
        return next
      })
    }
  }

  const list = (idPrefix: string) => (
    <UsedGroups
      idPrefix={idPrefix}
      groups={panel.groups}
      sessionId={sessionId}
      removing={removing}
      onActivate={onActivate}
      onCancel={onCancel}
      onDismiss={onDismiss}
      onRemove={onRemove}
    />
  )

  return (
    <>
      {panel.wide ? (
        panel.showing && (
          <aside
            id={panel.panelId}
            aria-label={t('sessions.usedPanel.title')}
            className="flex min-h-0 w-64 shrink-0 flex-col rounded-lg border"
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b py-1.5 pr-1.5 pl-3">
              <h2 className="min-w-0 truncate text-sm font-medium">
                {t('sessions.usedPanel.title')}
              </h2>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('sessions.usedPanel.collapse')}
                title={t('sessions.usedPanel.collapse')}
                onClick={() => panel.setOpen(false)}
              >
                <PanelRightCloseIcon />
              </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain p-1.5">
              {list(`${panel.panelId}-group`)}
            </div>
          </aside>
        )
      ) : (
        <Drawer
          open={panel.drawerOpen}
          onOpenChange={panel.setDrawerOpen}
          showSwipeHandle
          // After the closing animation, not at the tap: the viewer is a
          // modal of its own and must not open over a drawer still leaving.
          onOpenChangeComplete={(open) => {
            if (open || !opensAfterClose) return
            show(opensAfterClose)
            setOpensAfterClose(null)
          }}
        >
          <DrawerContent id={panel.panelId}>
            <DrawerHeader>
              <DrawerTitle>{t('sessions.usedPanel.title')}</DrawerTitle>
            </DrawerHeader>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-2 pt-2 pb-[calc(env(safe-area-inset-bottom)+1rem)]">
              {list(`${panel.panelId}-drawer`)}
            </div>
          </DrawerContent>
        </Drawer>
      )}
      {viewing?.kind === 'image' && (
        <AttachmentLightbox
          filename={viewing.file.originalFilename}
          src={sessionFileUrl(sessionId, viewing.file.id)}
          open={viewerOpen}
          onOpenChange={setViewerOpen}
        />
      )}
      {viewing?.kind === 'task' && (
        <JiraStoredSheet
          open={viewerOpen}
          onOpenChange={setViewerOpen}
          sessionId={sessionId}
          fileId={viewing.file.id}
          origin={viewing.origin}
        />
      )}
    </>
  )
}
