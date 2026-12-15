import { Link } from '@tanstack/react-router'
import {
  ArrowLeftIcon,
  EyeIcon,
  InboxIcon,
  SearchIcon,
  TriangleAlertIcon,
  XIcon,
} from 'lucide-react'
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { useIsMobile } from '@/shared/hooks/use-mobile'
import { cn } from '@/shared/lib/utils'
import { Badge } from '@/shared/ui/badge'
import { Button, buttonVariants } from '@/shared/ui/button'
import { Checkbox } from '@/shared/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/shared/ui/dialog'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/shared/ui/empty'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/shared/ui/input-group'
import { Skeleton } from '@/shared/ui/skeleton'
import { Spinner } from '@/shared/ui/spinner'
import { ToggleGroup, ToggleGroupItem } from '@/shared/ui/toggle-group'
import { useDebouncedValue } from '../hooks/use-debounced-value'
import { type JiraIssueSummary, type JiraIssueTab, useJiraIssues } from '../hooks/use-jira'
import { type JiraFailureKind, jiraFailureKind, serverErrorMessage } from '../lib/errors'
import { JiraStatusBadge } from './jira-status-badge'
import { JiraLivePreview } from './jira-task-preview'

/** How long the search box holds still before it asks Jira. Short enough to
 * feel live, long enough that typing a key (`AB-1234`) is one request, not
 * seven. */
const SEARCH_DEBOUNCE_MS = 250

/** The pane's own, shorter wait: arrowing down the list should not fire a
 * request per row passed, only for the one the highlight comes to rest on. */
const PREVIEW_DEBOUNCE_MS = 200

const TABS: { value: JiraIssueTab; label: string }[] = [
  { value: 'mine', label: 'jira.picker.tabs.mine' },
  { value: 'recent', label: 'jira.picker.tabs.recent' },
  { value: 'all', label: 'jira.picker.tabs.all' },
]

const isTab = (value: string): value is JiraIssueTab => TABS.some((tab) => tab.value === value)

// An option's DOM id, for `aria-activedescendant` and for scrolling to it.
// Issue keys are letters, digits, `-` and `_`, all valid in an id.
const optionIdOf = (baseId: string, key: string) => `${baseId}-${key}`

// Spelled out as literals rather than assembled from the kind or the tab, so a
// grep (and the i18n parity test) can still find every key this file uses.
const FAILURE_TEXT = {
  notConfigured: {
    title: 'jira.picker.errors.notConfigured',
    description: 'jira.picker.errors.notConfiguredDescription',
  },
  rejected: {
    title: 'jira.picker.errors.rejected',
    description: 'jira.picker.errors.rejectedDescription',
  },
  unreachable: {
    title: 'jira.picker.errors.unreachable',
    description: 'jira.picker.errors.unreachableDescription',
  },
  other: {
    title: 'jira.picker.errors.other',
    description: 'jira.picker.errors.otherDescription',
  },
} as const satisfies Record<JiraFailureKind, { title: string; description: string }>

const EMPTY_TEXT = {
  mine: { title: 'jira.picker.empty.mine', description: 'jira.picker.empty.mineDescription' },
  recent: { title: 'jira.picker.empty.recent', description: 'jira.picker.empty.recentDescription' },
  all: { title: 'jira.picker.empty.all', description: 'jira.picker.empty.allDescription' },
} as const satisfies Record<JiraIssueTab, { title: string; description: string }>

function ListSkeleton() {
  return (
    <div className="flex flex-col gap-1 p-2" aria-hidden="true">
      {Array.from({ length: 6 }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed run of identical placeholders, never reordered
        <div key={i} className="flex items-start gap-3 px-3 py-2">
          <Skeleton className="mt-0.5 size-4 rounded-[4px]" />
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        </div>
      ))}
    </div>
  )
}

/**
 * One row of the list. An `option` of the list's `listbox`, not a control of
 * its own: the list holds the focus and moves a highlight through the rows
 * (`aria-activedescendant`), so the keyboard — arrows, Space, Enter — is
 * handled once, there, and a click here only has to say which row it was. The
 * checkbox is the same: a picture of the row's selected state, not a second
 * thing to tab to.
 *
 * A task already attached to the session shows ticked and cannot be ticked
 * off here: attaching it again would only hand back the same copy, and taking
 * it out is the session panel's job.
 */
function IssueRow({
  id,
  issue,
  selected,
  attached,
  active,
  onClick,
  onPreview,
}: {
  id: string
  issue: JiraIssueSummary
  selected: boolean
  attached: boolean
  active: boolean
  onClick: () => void
  onPreview: () => void
}) {
  const { t } = useTranslation()
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the listbox this is an option of owns the keyboard (arrows, Space, Enter, via aria-activedescendant); a click is the pointer's way to the same toggle
    <div
      id={id}
      role="option"
      tabIndex={-1}
      aria-selected={selected || attached}
      aria-disabled={attached || undefined}
      data-active={active || undefined}
      data-key={issue.key}
      onClick={onClick}
      className={cn(
        'flex cursor-default items-start gap-3 rounded-lg px-3 py-2 select-none',
        'hover:bg-muted/60 data-active:bg-muted',
        attached && 'opacity-70',
      )}
    >
      <Checkbox
        checked={selected || attached}
        disabled={attached}
        tabIndex={-1}
        aria-hidden="true"
        className="pointer-events-none mt-0.5"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-baseline gap-2">
          <span className="shrink-0 font-mono text-xs font-medium">{issue.key}</span>
          <span className="min-w-0 truncate text-sm" title={issue.summary}>
            {issue.summary}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <JiraStatusBadge status={issue.status} category={issue.statusCategory} />
          {issue.issueType && <span>{issue.issueType}</span>}
          {issue.assignee && <span className="truncate">{issue.assignee}</span>}
          {attached && <Badge variant="secondary">{t('jira.picker.inSession')}</Badge>}
        </div>
      </div>
      {/* The preview pane sits beside the list from `md` up; below that there
          is no room for both, so each row carries its own way to swap the list
          for the preview. */}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="-my-0.5 shrink-0 md:hidden"
        aria-label={t('jira.picker.previewRow', { key: issue.key })}
        onClick={(e) => {
          e.stopPropagation()
          onPreview()
        }}
      >
        <EyeIcon />
      </Button>
    </div>
  )
}

/** What replaces the list when the request itself failed. Each of the four
 * causes the API documents (project not set up, token refused, Jira down,
 * anything else) has a different next step, so each gets its own. */
function ListError({
  error,
  projectId,
  onRetry,
  onNavigate,
}: {
  error: unknown
  projectId: string
  onRetry: () => void
  onNavigate?: () => void
}) {
  const { t } = useTranslation()
  const kind = jiraFailureKind(error)
  const text = FAILURE_TEXT[kind]

  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <TriangleAlertIcon />
        </EmptyMedia>
        <EmptyTitle>{t(text.title)}</EmptyTitle>
        <EmptyDescription>{serverErrorMessage(error) ?? t(text.description)}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        {kind === 'notConfigured' && (
          <Link
            to="/projects/$projectId/settings"
            params={{ projectId }}
            onClick={onNavigate}
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            {t('jira.picker.errors.openProjectSettings')}
          </Link>
        )}
        {kind === 'rejected' && (
          <Link
            to="/jira"
            onClick={onNavigate}
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            {t('jira.picker.errors.openJiraSettings')}
          </Link>
        )}
        {kind !== 'notConfigured' && (
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {t('jira.retry')}
          </Button>
        )}
      </EmptyContent>
    </Empty>
  )
}

/**
 * The picker's body is drawn in two places — the composer's dialog and the
 * Telegram page — and the parts that differ are only the three that belong to a
 * shell: the title, the description and the footer. A Base UI `DialogTitle`
 * (and `DialogDescription`) needs the dialog's context to register itself, so
 * on the page they are the plain elements with the same look. Everything else
 * — search, tabs, list, preview, keyboard — is one implementation, so a change
 * to any of it lands in both.
 */
export type JiraTaskPickerVariant = 'dialog' | 'page'

function PickerHeader({
  variant,
  className,
  children,
}: {
  variant: JiraTaskPickerVariant
  className?: string
  children: ReactNode
}) {
  return variant === 'dialog' ? (
    // `pr-12`: room for the dialog's own close button in the corner.
    <DialogHeader className={cn('gap-3 border-b p-4 pr-12', className)}>{children}</DialogHeader>
  ) : (
    <div
      data-slot="jira-picker-header"
      className={cn('flex flex-col gap-3 border-b p-4', className)}
    >
      {children}
    </div>
  )
}

function PickerTitle({
  variant,
  children,
}: {
  variant: JiraTaskPickerVariant
  children: ReactNode
}) {
  return variant === 'dialog' ? (
    <DialogTitle>{children}</DialogTitle>
  ) : (
    <h1 data-slot="jira-picker-title" className="font-heading text-base leading-none font-medium">
      {children}
    </h1>
  )
}

function PickerDescription({
  variant,
  children,
}: {
  variant: JiraTaskPickerVariant
  children: ReactNode
}) {
  return variant === 'dialog' ? (
    <DialogDescription className="sr-only">{children}</DialogDescription>
  ) : (
    <p className="sr-only">{children}</p>
  )
}

function PickerFooter({
  variant,
  children,
}: {
  variant: JiraTaskPickerVariant
  children: ReactNode
}) {
  return variant === 'dialog' ? (
    <DialogFooter className="mx-0 mb-0 rounded-b-none md:rounded-b-xl">{children}</DialogFooter>
  ) : (
    <div
      data-slot="jira-picker-footer"
      className="flex flex-col-reverse gap-2 border-t bg-muted/50 p-4 sm:flex-row sm:justify-end"
    >
      {children}
    </div>
  )
}

/**
 * The picker's whole body, shared by `JiraTaskPicker` below (the composer's
 * dialog) and the Telegram page (`JiraAttachPage`). Split from the dialog so
 * that everything stateful — the search text, the tab, the ticked rows — lives
 * only while its shell is mounted: closing the dialog, by Cancel, Escape or
 * Attach, throws it all away, and the next open starts clean without a reset to
 * forget to call.
 *
 * Two panes from `md` up (the list, and the highlighted row's preview beside
 * it); below that a single full-screen pane at a time, the list by default and
 * the preview behind a row's eye button, with a Back button over it.
 *
 * What happens after Attach is the shell's: the body only hands over the ticked
 * keys (`onAttach`), the dialog closes itself, the page swaps this for the
 * outcome. It renders as a column that fills its parent (`flex-1`/`min-h-0`
 * panes between a header and a footer), so the shell must be a flex column of
 * a definite height.
 */
export function JiraTaskPickerBody({
  variant,
  projectId,
  attachedKeys,
  onAttach,
  onCancel,
  onNavigate,
}: {
  variant: JiraTaskPickerVariant
  projectId: string
  /** Keys of the Jira tasks already attached to the session, wherever they
   * were attached from. */
  attachedKeys: ReadonlySet<string>
  /** The ticked keys, in the order they were ticked. */
  onAttach: (keys: string[]) => void
  /** Cancel in the footer. */
  onCancel: () => void
  /** A link out of the body (the settings pages an error state offers) was
   * followed; the dialog closes itself, the page has nothing to do. */
  onNavigate?: () => void
}) {
  const { t } = useTranslation()
  const isMobile = useIsMobile()
  const baseId = useId()
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)

  const [search, setSearch] = useState('')
  const [tab, setTab] = useState<JiraIssueTab>('mine')
  // Keyed by issue key, not by row: the ticks have to outlive the rows they
  // were made on, which are gone the moment the search or the tab changes.
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [mobilePreview, setMobilePreview] = useState(false)

  // What was typed, trimmed and held still — the request's text, and also
  // whether the tabs mean anything: with text in the box the server searches
  // the whole scope and ignores the tab.
  const typed = search.trim()
  const query = useDebouncedValue(typed, SEARCH_DEBOUNCE_MS, (value) => value === '')
  const searching = typed !== ''

  const issues = useJiraIssues(projectId, query, tab)
  const { fetchNextPage, hasNextPage, isFetchingNextPage, isPlaceholderData } = issues
  const rows = useMemo(() => {
    // Cursor pages can overlap when something changes in Jira between two
    // requests; a key must appear once or the list would carry duplicate ids.
    const byKey = new Map<string, JiraIssueSummary>()
    for (const page of issues.data?.pages ?? []) {
      for (const issue of page.issues) if (!byKey.has(issue.key)) byKey.set(issue.key, issue)
    }
    return [...byKey.values()]
  }, [issues.data])

  const activeIssue = rows.find((row) => row.key === activeKey) ?? rows[0]

  // The pane follows the highlight, but only once it has rested on a row —
  // and exists at all only where it is on screen: always from `md` up, on a
  // phone only after a row's eye button.
  const settledKey = useDebouncedValue(activeIssue?.key ?? null, PREVIEW_DEBOUNCE_MS)
  const showPreview = !isMobile || mobilePreview
  const previewIssue = showPreview ? activeIssue : undefined

  // Keeps the highlighted row on screen as the arrows move it. Optional call:
  // not every DOM this runs under implements `scrollIntoView`.
  useEffect(() => {
    if (!activeIssue) return
    document.getElementById(optionIdOf(baseId, activeIssue.key))?.scrollIntoView?.({
      block: 'nearest',
    })
  }, [activeIssue, baseId])

  // Infinite scroll: asks for the next page when the marker under the last row
  // scrolls into view. The observer is made anew after every page
  // (`isFetchingNextPage` flipping is what re-runs this) because an observer
  // only reports *changes* — a short page that leaves the marker still in view
  // would never be reported again. The button inside is the same request for
  // anyone the observer does not reach (no IntersectionObserver at all, or the
  // keyboard).
  useEffect(() => {
    const marker = sentinelRef.current
    if (
      !marker ||
      !hasNextPage ||
      isFetchingNextPage ||
      isPlaceholderData ||
      typeof IntersectionObserver === 'undefined'
    ) {
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void fetchNextPage()
      },
      { root: listRef.current, rootMargin: '0px 0px 160px 0px' },
    )
    observer.observe(marker)
    return () => observer.disconnect()
  }, [hasNextPage, isFetchingNextPage, isPlaceholderData, fetchNextPage])

  const toggle = useCallback(
    (key: string) => {
      if (attachedKeys.has(key)) return
      setSelected((prev) => {
        const next = new Set(prev)
        if (!next.delete(key)) next.add(key)
        return next
      })
    },
    [attachedKeys],
  )

  // Enter in the list: the ticked rows, or — with nothing ticked — just the
  // highlighted one, so "arrow to it, Enter" is a complete gesture.
  const attach = (keys: string[]) => {
    if (keys.length === 0) return
    onAttach(keys)
  }
  const attachFromList = () => {
    if (selected.size > 0) attach([...selected])
    else if (activeIssue && !attachedKeys.has(activeIssue.key)) attach([activeIssue.key])
  }

  const move = (delta: number | 'first' | 'last') => {
    if (rows.length === 0) return
    const current = activeIssue ? rows.indexOf(activeIssue) : 0
    const index =
      delta === 'first'
        ? 0
        : delta === 'last'
          ? rows.length - 1
          : Math.min(rows.length - 1, Math.max(0, current + delta))
    setActiveKey(rows[index]?.key ?? null)
  }

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Only the list's own focus: a key pressed on a row's eye button is that
    // button's, and Enter there must not also attach.
    if (event.target !== event.currentTarget) return
    switch (event.key) {
      case 'ArrowDown':
        move(1)
        break
      case 'ArrowUp':
        // Off the top of the list is the search box, the way a combobox's
        // list hands back to its input.
        if (!activeIssue || rows.indexOf(activeIssue) === 0) searchRef.current?.focus()
        else move(-1)
        break
      case 'Home':
        move('first')
        break
      case 'End':
        move('last')
        break
      case ' ':
        if (activeIssue) toggle(activeIssue.key)
        break
      case 'Enter':
        attachFromList()
        break
      default:
        return
    }
    event.preventDefault()
  }

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Enter that confirms an IME candidate is not the reader pressing Enter.
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      listRef.current?.focus()
    } else if (event.key === 'Enter') {
      // Never "attach whatever is first": the list updates as you type, so by
      // the time Enter lands that row may not be the one that was meant.
      event.preventDefault()
      if (selected.size > 0) attach([...selected])
      else listRef.current?.focus()
    }
  }

  const showError = issues.isError
  const showSkeleton = issues.isPending
  const showEmpty = !showError && !showSkeleton && rows.length === 0

  return (
    <>
      <PickerHeader variant={variant}>
        <PickerTitle variant={variant}>{t('jira.picker.title')}</PickerTitle>
        <PickerDescription variant={variant}>{t('jira.picker.description')}</PickerDescription>

        {/* Back, in place of the search and the tabs, while a phone shows the
            preview; the pane it goes back to is the list those two drive. */}
        {mobilePreview && (
          <div className="flex items-center gap-2 md:hidden">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setMobilePreview(false)}
            >
              <ArrowLeftIcon data-icon="inline-start" aria-hidden="true" />
              {t('jira.picker.back')}
            </Button>
            {activeIssue && !attachedKeys.has(activeIssue.key) && (
              <Button
                type="button"
                variant={selected.has(activeIssue.key) ? 'secondary' : 'default'}
                size="sm"
                aria-pressed={selected.has(activeIssue.key)}
                onClick={() => toggle(activeIssue.key)}
              >
                {selected.has(activeIssue.key)
                  ? t('jira.picker.deselect')
                  : t('jira.picker.select')}
              </Button>
            )}
          </div>
        )}
        <div className={cn('flex flex-col gap-3', mobilePreview && 'max-md:hidden')}>
          <InputGroup>
            <InputGroupAddon align="inline-start">
              <SearchIcon aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              ref={searchRef}
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={onSearchKeyDown}
              placeholder={t('jira.picker.searchPlaceholder')}
              aria-label={t('jira.picker.searchLabel')}
              autoComplete="off"
              spellCheck={false}
              // A native search field draws its own clear control, a second one
              // beside ours.
              className="[&::-webkit-search-cancel-button]:appearance-none"
            />
            {search !== '' && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="icon-xs"
                  aria-label={t('jira.picker.clearSearch')}
                  onClick={() => {
                    setSearch('')
                    searchRef.current?.focus()
                  }}
                >
                  <XIcon />
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </InputGroup>

          {/* Dimmed and disabled, not hidden, while there is text: the tabs are
              still the way back, and a control that vanishes and reappears
              reads as the layout shifting. */}
          <ToggleGroup
            aria-label={t('jira.picker.tabsLabel')}
            variant="outline"
            size="sm"
            spacing={0}
            value={[tab]}
            disabled={searching}
            onValueChange={(next) => {
              // Pressing the selected tab again reports an empty list; taken
              // at face value that would leave no tab at all.
              const picked = next[0]
              if (picked !== undefined && isTab(picked)) setTab(picked)
            }}
          >
            {TABS.map((item) => (
              <ToggleGroupItem
                key={item.value}
                value={item.value}
                className="text-xs aria-pressed:text-foreground"
              >
                {t(item.label)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
      </PickerHeader>

      {/* `grid-rows-[minmax(0,1fr)]`: without it the single row is as tall as
          its content, and the list would grow past the dialog instead of
          scrolling inside its own pane. `grid-cols-[minmax(0,1fr)]` is the same
          fix sideways for the one-pane layout below `md`: an implicit column is
          `auto`, as wide as the longest unwrapped summary, so titles never
          truncated and each row's preview button was pushed past the edge. */}
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
        <div className={cn('flex min-h-0 flex-col md:border-r', mobilePreview && 'max-md:hidden')}>
          {showError ? (
            <ListError
              error={issues.error}
              projectId={projectId}
              onRetry={() => void issues.refetch()}
              onNavigate={onNavigate}
            />
          ) : showSkeleton ? (
            <ListSkeleton />
          ) : showEmpty ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <InboxIcon />
                </EmptyMedia>
                <EmptyTitle>
                  {searching ? t('jira.picker.noResults') : t(EMPTY_TEXT[tab].title)}
                </EmptyTitle>
                <EmptyDescription>
                  {searching
                    ? t('jira.picker.noResultsDescription', { query: typed })
                    : t(EMPTY_TEXT[tab].description)}
                </EmptyDescription>
              </EmptyHeader>
              {!searching && tab !== 'all' && (
                <EmptyContent>
                  <Button type="button" variant="outline" size="sm" onClick={() => setTab('all')}>
                    {t('jira.picker.showAll')}
                  </Button>
                </EmptyContent>
              )}
            </Empty>
          ) : (
            // A listbox the keyboard drives from one place; its rows are the
            // options (`IssueRow`). `aria-busy` while the next query loads over
            // the previous rows, which stay up, dimmed, rather than blinking
            // out between keystrokes.
            <div
              ref={listRef}
              role="listbox"
              tabIndex={0}
              aria-label={t('jira.picker.listLabel')}
              aria-multiselectable="true"
              aria-busy={isPlaceholderData}
              aria-activedescendant={activeIssue ? optionIdOf(baseId, activeIssue.key) : undefined}
              onKeyDown={onListKeyDown}
              className={cn(
                'min-h-0 flex-1 overflow-y-auto p-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset',
                isPlaceholderData && 'opacity-60',
              )}
            >
              {rows.map((issue) => (
                <IssueRow
                  key={issue.key}
                  id={optionIdOf(baseId, issue.key)}
                  issue={issue}
                  selected={selected.has(issue.key)}
                  attached={attachedKeys.has(issue.key)}
                  active={issue.key === activeIssue?.key}
                  onClick={() => {
                    setActiveKey(issue.key)
                    toggle(issue.key)
                  }}
                  onPreview={() => {
                    setActiveKey(issue.key)
                    setMobilePreview(true)
                  }}
                />
              ))}
              {hasNextPage && (
                <div ref={sentinelRef} className="flex justify-center py-2">
                  {isFetchingNextPage ? (
                    <Spinner aria-label={t('common.loading')} />
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => void fetchNextPage()}
                    >
                      {t('jira.picker.loadMore')}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div
          className={cn('min-h-0 flex-col p-4 md:flex', mobilePreview ? 'flex' : 'max-md:hidden')}
        >
          {previewIssue ? (
            <JiraLivePreview
              projectId={projectId}
              summary={previewIssue}
              enabled={settledKey === previewIssue.key}
            />
          ) : (
            <p className="m-auto text-sm text-muted-foreground">{t('jira.picker.previewEmpty')}</p>
          )}
        </div>
      </div>

      <PickerFooter variant={variant}>
        <Button type="button" variant="outline" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button type="button" disabled={selected.size === 0} onClick={() => attach([...selected])}>
          {selected.size > 0
            ? t('jira.picker.attachCount', { count: selected.size })
            : t('jira.picker.attach')}
        </Button>
      </PickerFooter>
    </>
  )
}

/**
 * Pick Jira tasks to attach to the session. Opens over the session from the
 * composer's `+` menu; "Attach" hands the ticked keys to `onAttach` (which
 * saves each one as a session file, there and then) and closes.
 *
 * Search and the three lists all show the same rows, and the ticks outlive both
 * — a task found by search can be ticked, then the tab switched, then another
 * ticked there, and one Attach takes them all.
 *
 * Full-screen on a phone, a centred two-pane dialog from `md` up (`h-dvh` /
 * `max-w-5xl` below). `p-0 gap-0` hand the whole box to the three parts inside
 * — header, panes, footer — which each draw their own borders and padding.
 */
export function JiraTaskPicker({
  projectId,
  open,
  onOpenChange,
  attachedKeys,
  onAttach,
}: {
  projectId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Keys of the Jira tasks already attached to the session — being saved by
   * this tab, saved, or attached from anywhere else. */
  attachedKeys: ReadonlySet<string>
  onAttach: (keys: string[]) => void
}) {
  const close = () => onOpenChange(false)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="top-0 left-0 flex h-dvh max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none p-0 sm:max-w-none md:top-1/2 md:left-1/2 md:h-[min(42rem,calc(100dvh-4rem))] md:max-w-5xl md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-xl">
        <JiraTaskPickerBody
          variant="dialog"
          projectId={projectId}
          attachedKeys={attachedKeys}
          onAttach={(keys) => {
            onAttach(keys)
            close()
          }}
          onCancel={close}
          onNavigate={close}
        />
      </DialogContent>
    </Dialog>
  )
}
