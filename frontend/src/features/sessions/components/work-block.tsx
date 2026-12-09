import type { TFunction } from 'i18next'
import {
  BotIcon,
  BrainIcon,
  ChevronRightIcon,
  FilePenIcon,
  FilePlusIcon,
  FileTextIcon,
  FlaskConicalIcon,
  GlobeIcon,
  ListTodoIcon,
  type LucideIcon,
  MessageSquareTextIcon,
  SearchIcon,
  SparklesIcon,
  TerminalIcon,
  WrenchIcon,
} from 'lucide-react'
import { memo, useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Code, CopyButton, Markdown, StatusDot, type Tone } from '@/shared/components'
import { diffLines } from '@/shared/lib/line-diff'
import { cn } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/shared/ui/collapsible'
import { Progress } from '@/shared/ui/progress'
import { Spinner } from '@/shared/ui/spinner'
import { formatTime } from '../lib/format'
import type { Step, StepKind, StepMeta } from '../lib/steps'
import type { ToolCall, ToolResult } from '../lib/transcript'
import type { BlockState, TurnOutcome, WorkBlock } from '../lib/turns'
import { Timestamp } from './timestamp'
import { RESULT_CLAMP, ToolInput, ToolResultView } from './tool-views'

/**
 * One turn's work, folded into a single block under the prompt that started
 * it (see lib/turns.ts for what goes in and what stays out).
 *
 * Collapsed by default in every state. The header is the whole story for a
 * reader who does not care how: running with the latest step, or how long it
 * took and what it changed. Opening it lists every step; opening a step shows
 * what it ran and what came back. Each of those is open or closed on its own —
 * opening one row never closes another — and stays that way while new steps
 * stream in and when the turn finishes, because every key here (the block's
 * turn id, each row's tool_use id) is the same from the first event to the
 * last.
 */

/** Rows rendered before older ones fold behind "Show N earlier steps". The
 * rows themselves are one line each and their details only mount when
 * opened, so this bounds a turn of thousands of steps, not a normal one. */
export const TRACE_WINDOW = 150

/** How long a diff may run before it folds behind "Show more". */
const PATCH_CLAMP = 400

/** Above this many cells the line diff of an edit's arguments is not worth
 * computing in the browser (it is O(n·m)); the arguments show as they are. */
const DIFF_CELL_LIMIT = 250_000

/**
 * Open/closed state, per block and per row. Remembered for the life of the
 * page — so switching tabs and back, or a row unmounting behind "Show N
 * earlier steps", does not lose what the reader opened — but not stored
 * anywhere: it is the reader's view, not the transcript's data.
 */
const remembered = new Map<string, boolean>()

/** Forgets every remembered open block and row. For tests, which mount many
 * transcripts in one page and reuse ids between them. */
export function forgetOpenState(): void {
  remembered.clear()
}

/**
 * `sessionId` scopes the memory, and an empty one (a transcript rendered with
 * no session behind it) turns it off — there is nothing to come back to.
 */
function useRememberedOpen(sessionId: string, key: string): [boolean, (open: boolean) => void] {
  const scoped = sessionId ? `${sessionId}:${key}` : null
  const [open, setOpen] = useState(() => (scoped ? (remembered.get(scoped) ?? false) : false))
  const set = useCallback(
    (next: boolean) => {
      if (scoped) remembered.set(scoped, next)
      setOpen(next)
    },
    [scoped],
  )
  return [open, set]
}

/** Now, re-read every second while `active`. One clock per running block (and
 * per running row) rather than one for the page, so a finished transcript
 * renders nothing on a timer at all. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [active])
  return now
}

const parse = (iso: string | null): number | null => {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : t
}

/** `0:06`, `2:14`, `1:02:03` — a running clock. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** `14s`, `2m 14s`, `1h 2m` — a finished duration, in the reader's language. */
export function formatDuration(t: TFunction, ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return t('sessions.work.duration.hours', { h, m })
  if (m > 0) return t('sessions.work.duration.minutes', { m, s })
  return t('sessions.work.duration.seconds', { s })
}

const ICONS: Record<StepKind, LucideIcon> = {
  command: TerminalIcon,
  test: FlaskConicalIcon,
  read: FileTextIcon,
  search: SearchIcon,
  edit: FilePenIcon,
  write: FilePlusIcon,
  web: GlobeIcon,
  plan: ListTodoIcon,
  agent: BotIcon,
  shell: TerminalIcon,
  skill: SparklesIcon,
  tool: WrenchIcon,
  thinking: BrainIcon,
  text: MessageSquareTextIcon,
}

/** Rows whose label is code — a command, a path, a pattern — in mono. */
const MONO: ReadonlySet<StepKind> = new Set([
  'command',
  'test',
  'read',
  'search',
  'edit',
  'write',
  'shell',
])

/** A step's one-line label. Every key is a literal so the locale parity test
 * can see it (tests/i18n-work-block-parity.test.ts). */
export function stepLabel(t: TFunction, step: Pick<Step, 'label' | 'meta'>): string {
  const { key, target } = step.label
  switch (key) {
    case 'command':
      return target
    case 'read':
      return t('sessions.work.step.read', { target })
    case 'grep':
      return t('sessions.work.step.grep', { target })
    case 'glob':
      return t('sessions.work.step.glob', { target })
    case 'edit':
      return t('sessions.work.step.edit', { target })
    case 'write':
      return t('sessions.work.step.write', { target })
    case 'create':
      return t('sessions.work.step.create', { target })
    case 'fetch':
      return t('sessions.work.step.fetch', { target })
    case 'webSearch':
      return t('sessions.work.step.webSearch', { target })
    case 'plan':
      return t('sessions.work.step.plan')
    case 'taskCreate':
      return t('sessions.work.step.taskCreate', { target })
    case 'taskUpdate':
      return t('sessions.work.step.taskUpdate', { target })
    case 'skill':
      return t('sessions.work.step.skill', { target })
    case 'agent':
      return target
    case 'pendingAgent':
      return t('sessions.transcript.pendingTask')
    case 'shell':
      return target
    case 'tool':
      return target
    case 'thought':
      return step.meta?.kind === 'duration' && step.meta.ms >= 1000
        ? t('sessions.work.step.thoughtFor', { duration: formatDuration(t, step.meta.ms) })
        : t('sessions.work.step.thought')
    case 'said':
      return target
    case 'raw':
      return target
  }
}

/** `+86`, `+3 −1`: lines added and removed, the removal only when there was
 * one — the same on a row and in the block's summary. */
const diffText = (added: number, removed: number): string =>
  removed > 0 ? `+${added} −${removed}` : `+${added}`

/** The right-hand side of a row: what the step amounted to. */
function metaLabel(t: TFunction, meta: StepMeta): string | null {
  switch (meta.kind) {
    case 'diff':
      return diffText(meta.added, meta.removed)
    case 'lines':
      return t('sessions.work.meta.lines', { count: meta.count })
    case 'files':
      return t('sessions.work.meta.files', { count: meta.count })
    case 'matches':
      return t('sessions.work.meta.matches', { count: meta.count })
    case 'exit':
      return meta.code === null
        ? t('sessions.work.meta.failed')
        : t('sessions.work.meta.exit', { code: meta.code })
    case 'tests':
      return meta.passed ? t('sessions.work.meta.passed') : t('sessions.work.meta.failed')
    case 'plan':
      return t('sessions.work.meta.plan', { done: meta.done, total: meta.total })
    case 'agent':
      return meta.name
    case 'duration':
      // Already in the label ("Thought for 4s").
      return null
  }
}

const STATE_TONE: Record<BlockState, Tone> = {
  running: 'accent',
  finished: 'success',
  stopped: 'warning',
  failed: 'danger',
}

function outcomeLabel(t: TFunction, outcome: TurnOutcome | null): string | null {
  switch (outcome) {
    case 'interrupted':
      return t('sessions.work.outcome.interrupted')
    case 'stopped_turn_limit':
      return t('sessions.work.outcome.turnLimit')
    case 'stopped_over_budget':
      return t('sessions.work.outcome.overBudget')
    case 'stopped_api_error':
      return t('sessions.work.outcome.apiError')
    case 'stopped_execution_error':
      return t('sessions.work.outcome.executionError')
    case 'stalled':
      return t('sessions.work.outcome.stalled')
    case 'stranded':
      return t('sessions.work.outcome.stranded')
    case 'abandoned':
      return t('sessions.work.outcome.abandoned')
    case 'failed':
      return t('sessions.work.outcome.failed')
    default:
      return null
  }
}

/** A live "12s" beside a running step, once it has been running long enough
 * for the number to say something. */
function LiveElapsed({ since }: { since: string }) {
  const now = useNow(true)
  const start = parse(since)
  if (start === null) return null
  const elapsed = now - start
  if (elapsed < 3000) return null
  return <span className="tabular-nums">{formatClock(elapsed)}</span>
}

/** A `structuredPatch` as the unified diff it is, in the same add/remove
 * tints `SuggestionDiff` (features/library) uses. */
function PatchView({ hunks }: { hunks: { header: string; lines: string[] }[] }) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const total = hunks.reduce((n, h) => n + h.lines.length + 1, 0)
  const long = total > PATCH_CLAMP
  let budget = expanded || !long ? Number.POSITIVE_INFINITY : PATCH_CLAMP
  return (
    <div className="grid grid-cols-1 gap-1">
      <div
        // A closed meaning scale, as in SuggestionDiff: add/remove tints are
        // not decoration and must not follow the reader's accent colour.
        data-fixed-tone=""
        className="max-h-[30rem] overflow-auto rounded-md border font-mono text-xs leading-relaxed"
      >
        {hunks.map((hunk, h) => {
          if (budget <= 0) return null
          budget--
          const shown = hunk.lines.slice(0, Math.max(0, budget))
          budget -= shown.length
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: hunks never reorder
            <div key={h}>
              <div className="bg-muted px-3 py-0.5 text-muted-foreground">{hunk.header}</div>
              {shown.map((line, i) => {
                const sign = line[0]
                return (
                  <div
                    // biome-ignore lint/suspicious/noArrayIndexKey: a patch is fixed once written
                    key={i}
                    className={cn(
                      'flex gap-2 px-3 whitespace-pre-wrap',
                      sign === '+' && 'bg-primary/10',
                      sign === '-' && 'bg-destructive/10',
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className="w-3 shrink-0 select-none text-muted-foreground"
                    >
                      {sign === '+' || sign === '-' ? sign : ''}
                    </span>
                    <span className="min-w-0 flex-1 wrap-anywhere">{line.slice(1)}</span>
                  </div>
                )
              })}
            </div>
          )
        })}
      </div>
      {long && (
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
    </div>
  )
}

type Hunk = { header: string; lines: string[] }

/** The hunks of a tool result's `structuredPatch`, or null without one. */
function hunksOf(structured: unknown): Hunk[] | null {
  const patch = (structured as { structuredPatch?: unknown } | null)?.structuredPatch
  if (!Array.isArray(patch) || patch.length === 0) return null
  const hunks: Hunk[] = []
  for (const raw of patch) {
    if (!raw || typeof raw !== 'object') continue
    const hunk = raw as Record<string, unknown>
    if (!Array.isArray(hunk.lines)) continue
    const n = (v: unknown) => (typeof v === 'number' ? v : 0)
    hunks.push({
      header: `@@ -${n(hunk.oldStart)},${n(hunk.oldLines)} +${n(hunk.newStart)},${n(hunk.newLines)} @@`,
      lines: hunk.lines.filter((l): l is string => typeof l === 'string'),
    })
  }
  return hunks.length > 0 ? hunks : null
}

/** An edit's own arguments as a diff, for a result that carries no patch. */
function argumentHunks(input: Record<string, unknown>): Hunk[] | null {
  const pairs: [string, string][] = []
  if (typeof input.old_string === 'string' && typeof input.new_string === 'string') {
    pairs.push([input.old_string, input.new_string])
  } else if (Array.isArray(input.edits)) {
    for (const edit of input.edits) {
      const e = edit as Record<string, unknown> | null
      if (typeof e?.old_string === 'string' && typeof e?.new_string === 'string') {
        pairs.push([e.old_string, e.new_string])
      }
    }
  }
  if (pairs.length === 0) return null
  const hunks: Hunk[] = []
  for (const [before, after] of pairs) {
    const cells = (before.split('\n').length + 1) * (after.split('\n').length + 1)
    if (cells > DIFF_CELL_LIMIT) return null
    hunks.push({
      header: '@@',
      lines: diffLines(before, after).map(
        (line) => `${line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '}${line.text}`,
      ),
    })
  }
  return hunks
}

function ToolDetail({ call, result }: { call: ToolCall; result: ToolResult | null }) {
  const input = (call.input && typeof call.input === 'object' ? call.input : {}) as Record<
    string,
    unknown
  >
  const errored = result?.isError === true
  const resultView = result && (result.text || errored) ? <ToolResultView result={result} /> : null

  switch (call.name) {
    case 'Bash': {
      const command = typeof input.command === 'string' ? input.command : ''
      return (
        <>
          {command && (
            <Code block wrap>
              {command}
            </Code>
          )}
          {resultView}
        </>
      )
    }
    case 'Read':
    case 'Grep':
    case 'Glob':
      // The path or pattern is the row's own label; what came back is the
      // point. The arguments only while nothing has come back yet.
      return resultView ?? <ToolInput input={call.input} />
    case 'Edit':
    case 'MultiEdit':
    case 'Write': {
      if (errored) return resultView
      const hunks = hunksOf(result?.structured) ?? argumentHunks(input)
      if (hunks) return <PatchView hunks={hunks} />
      if (call.name === 'Write' && typeof input.content === 'string') {
        const long = input.content.length > RESULT_CLAMP
        return (
          <Code block wrap copyValue={input.content}>
            {long ? `${input.content.slice(0, RESULT_CLAMP)}…` : input.content}
          </Code>
        )
      }
      return <ToolInput input={call.input} />
    }
    default:
      return (
        <>
          <ToolInput input={call.input} />
          {resultView}
        </>
      )
  }
}

function TaskDetail({
  step,
  sessionId,
  live,
}: {
  step: Step & { body: { kind: 'task' } }
  sessionId: string
  live: boolean
}) {
  const { t } = useTranslation()
  const { node, steps } = step.body
  return (
    <>
      {node.prompt && (
        <div className="rounded-sm border bg-muted p-3">
          <span className="mb-2 block text-[0.6875rem] text-muted-foreground uppercase tracking-wide">
            {t('sessions.transcript.delegatedPrompt', { agent: node.agent })}
          </span>
          <Markdown compact>{node.prompt}</Markdown>
        </div>
      )}
      {node.command && (
        <Code block wrap>
          {node.command}
        </Code>
      )}
      {node.status === 'running' && live && node.progress && (
        <p className="m-0 text-xs text-muted-foreground wrap-anywhere">{node.progress}</p>
      )}
      {steps.length > 0 && <TraceList steps={steps} sessionId={sessionId} live={live} nested />}
    </>
  )
}

/**
 * When the step happened, and which model took it — kept off the one-line row
 * so the trace stays a list of what was done, and shown first once a row is
 * opened. Renders nothing when there is neither (an unparsable time, and a
 * delegation, which has no model of its own).
 */
function StepCaption({ step }: { step: Step }) {
  const { t } = useTranslation()
  const time = formatTime(step.createdAt)
  if (!time && !step.model) return null
  return (
    <div
      data-step-caption=""
      className="flex flex-wrap items-center gap-2 text-[0.6875rem] text-muted-foreground"
    >
      {time && <Timestamp createdAt={step.createdAt} className="tabular-nums" />}
      {step.model && (
        // A model id is one unbroken token.
        <span
          className="wrap-anywhere"
          title={t('sessions.transcript.model', { model: step.model })}
        >
          {step.model}
        </span>
      )}
    </div>
  )
}

function StepDetail({ step, sessionId, live }: { step: Step; sessionId: string; live: boolean }) {
  return (
    <>
      <StepCaption step={step} />
      <StepBodyView step={step} sessionId={sessionId} live={live} />
    </>
  )
}

function StepBodyView({ step, sessionId, live }: { step: Step; sessionId: string; live: boolean }) {
  const { body } = step
  switch (body.kind) {
    case 'text':
      return (
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <Markdown compact>{body.text}</Markdown>
          </div>
          <CopyButton value={body.text} compact />
        </div>
      )
    case 'thinking':
      return (
        <div className="border-l-2 pl-3 text-muted-foreground italic">
          <Markdown compact>{body.text}</Markdown>
        </div>
      )
    case 'tool':
      return <ToolDetail call={body.call} result={body.result} />
    case 'raw':
      return (
        <Code block wrap>
          {JSON.stringify(body.payload, null, 2)}
        </Code>
      )
    case 'task':
      return (
        <TaskDetail
          step={step as Step & { body: { kind: 'task' } }}
          sessionId={sessionId}
          live={live}
        />
      )
  }
}

/**
 * One row of the trace. Memoised on the step's `signature` (lib/steps.ts),
 * not on the step object — that is rebuilt for every arrival — so a new step
 * at the bottom re-renders the bottom, not every row above it. An open row
 * stays open: its state is keyed on the step id, which never changes.
 */
const TraceRow = memo(
  function TraceRow({ step, sessionId, live }: { step: Step; sessionId: string; live: boolean }) {
    const { t } = useTranslation()
    const [open, setOpen] = useRememberedOpen(sessionId, `step:${step.id}`)
    const Icon = ICONS[step.kind]
    const running = step.status === 'running'
    const error = step.status === 'error'
    const label = stepLabel(t, step)
    const meta = step.meta ? metaLabel(t, step.meta) : null

    return (
      // `data-transcript-anchor`: what session-page.tsx's scroll compensation
      // may hold on to inside an open block — see `pickAnchor` there.
      <li data-transcript-anchor="" className="min-w-0 animate-in fade-in-0 duration-300">
        <Collapsible open={open} onOpenChange={setOpen} className="min-w-0">
          <CollapsibleTrigger
            // The whole label on hover: the row itself is cut to one line.
            title={label}
            className={cn(
              'group flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
              open && 'bg-muted',
            )}
          >
            <Icon
              aria-hidden="true"
              className={cn('size-3.5 shrink-0 text-muted-foreground', error && 'text-destructive')}
            />
            <span
              className={cn(
                'min-w-0 flex-1 truncate',
                MONO.has(step.kind) && 'font-mono text-xs',
                step.kind === 'thinking' && 'text-muted-foreground italic',
              )}
            >
              {label}
            </span>
            {running ? (
              <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                <LiveElapsed since={step.createdAt} />
                <Spinner className="size-3" aria-label={t('sessions.work.running')} />
              </span>
            ) : (
              meta && (
                <span
                  className={cn(
                    'max-w-[40%] shrink-0 truncate text-xs text-muted-foreground tabular-nums',
                    error && 'text-destructive',
                  )}
                >
                  {meta}
                </span>
              )
            )}
            <ChevronRightIcon
              aria-hidden="true"
              className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90"
            />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="ml-5 grid min-w-0 grid-cols-1 gap-2 py-2 pr-1 pl-2">
              <StepDetail step={step} sessionId={sessionId} live={live} />
            </div>
          </CollapsibleContent>
        </Collapsible>
      </li>
    )
  },
  (a, b) =>
    a.step.id === b.step.id &&
    a.step.signature === b.step.signature &&
    a.sessionId === b.sessionId &&
    a.live === b.live,
)

function TraceList({
  steps,
  sessionId,
  live,
  nested = false,
}: {
  steps: readonly Step[]
  sessionId: string
  live: boolean
  nested?: boolean
}) {
  const { t } = useTranslation()
  const [showAll, setShowAll] = useState(false)
  const hidden = showAll ? 0 : Math.max(0, steps.length - TRACE_WINDOW)
  const shown = hidden > 0 ? steps.slice(hidden) : steps
  return (
    <div className={cn('grid min-w-0 grid-cols-1 gap-1', nested && 'border-l-2 pl-2')}>
      {hidden > 0 && (
        <Button
          variant="ghost"
          size="sm"
          className="justify-self-start"
          onClick={() => setShowAll(true)}
        >
          {t('sessions.work.showEarlier', { count: hidden })}
        </Button>
      )}
      <ul className="m-0 grid min-w-0 list-none grid-cols-1 gap-0.5 p-0">
        {shown.map((step) => (
          <TraceRow key={step.id} step={step} sessionId={sessionId} live={live} />
        ))}
      </ul>
    </div>
  )
}

/** The header's summary of a finished turn: "11 steps · 3 files · +96 −4 ·
 * tests passing", each part only when there is something to say. */
function summaryParts(t: TFunction, block: WorkBlock): string[] {
  const { stats } = block
  const parts: string[] = []
  parts.push(
    block.complete
      ? t('sessions.work.steps', { count: stats.steps })
      : t('sessions.work.stepsAtLeast', { count: stats.steps }),
  )
  if (stats.files > 0) parts.push(t('sessions.work.files', { count: stats.files }))
  if (stats.hasDiff && (stats.added > 0 || stats.removed > 0)) {
    parts.push(diffText(stats.added, stats.removed))
  }
  if (stats.tests === 'passed') parts.push(t('sessions.work.testsPassing'))
  if (stats.tests === 'failed') parts.push(t('sessions.work.testsFailing'))
  return parts
}

interface HeaderText {
  title: string
  /** The current step while running; what the turn amounted to after. */
  summary: string
  /** Whether `summary` is code (a command, a path), set in mono. */
  mono: boolean
  /** Counters on the right while running: plan, steps, clock. */
  side: string | null
}

function headerText(t: TFunction, block: WorkBlock, now: number): HeaderText {
  const start = parse(block.startedAt)
  const end = parse(block.endedAt)
  const took = start !== null && end !== null && end >= start ? end - start : null

  if (block.state === 'running') {
    const count = block.complete
      ? t('sessions.work.steps', { count: block.stats.steps })
      : t('sessions.work.stepsAtLeast', { count: block.stats.steps })
    return {
      title: t('sessions.work.working'),
      summary: block.current ? stepLabel(t, block.current) : t('sessions.work.starting'),
      mono: block.current !== null && MONO.has(block.current.kind),
      side: [
        block.plan &&
          t('sessions.work.meta.plan', { done: block.plan.done, total: block.plan.total }),
        count,
        start !== null ? formatClock(now - start) : null,
      ]
        .filter(Boolean)
        .join(' · '),
    }
  }

  const duration = took !== null ? formatDuration(t, took) : null
  let title: string
  if (block.state === 'failed') {
    title = duration ? t('sessions.work.failedAfter', { duration }) : t('sessions.work.failed')
  } else if (block.state === 'stopped') {
    title = duration ? t('sessions.work.stoppedAfter', { duration }) : t('sessions.work.stopped')
  } else {
    title = duration ? t('sessions.work.workedFor', { duration }) : t('sessions.work.worked')
  }
  const reason =
    block.state === 'failed' || block.state === 'stopped'
      ? (block.detail ?? outcomeLabel(t, block.outcome))
      : null
  return {
    title,
    summary: [reason, ...summaryParts(t, block)].filter(Boolean).join(' · '),
    mono: false,
    side: null,
  }
}

function WorkBlockView({
  block,
  sessionId,
  onLoadOlder,
  loadingOlder = false,
}: {
  block: WorkBlock
  sessionId: string
  /** Fetches the page before the loaded window, for a block whose turn
   * started above it. Absent when there is nothing older to fetch. */
  onLoadOlder?: () => void
  loadingOlder?: boolean
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useRememberedOpen(sessionId, `block:${block.id}`)
  const running = block.state === 'running'
  const now = useNow(running)
  const plan = running ? block.plan : null
  const header = headerText(t, block, now)

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="min-w-0 overflow-hidden rounded-lg border bg-background"
      // Names the block and its state for anything outside that needs to find
      // it (tests, the page's own scroll logic) without reading class names.
      data-work-block={block.state}
    >
      <CollapsibleTrigger
        // All of it on hover: the summary is cut to what fits.
        title={`${header.title} · ${header.summary}`}
        className="group flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <StatusDot tone={STATE_TONE[block.state]} pulse={running} />
        <span className="shrink-0 font-medium">{header.title}</span>
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-muted-foreground',
            header.mono && 'font-mono text-xs',
          )}
        >
          {header.summary}
        </span>
        {header.side && (
          // Off on the narrowest screens, where the summary needs the room;
          // the same counts are in the trace once it is opened.
          <span className="hidden shrink-0 text-xs text-muted-foreground tabular-nums sm:inline">
            {header.side}
          </span>
        )}
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90"
        />
      </CollapsibleTrigger>
      {plan && plan.total > 0 && (
        <Progress
          value={Math.round((plan.done / plan.total) * 100)}
          aria-label={t('sessions.work.meta.plan', { done: plan.done, total: plan.total })}
          className="px-3 pb-2"
        />
      )}
      <CollapsibleContent>
        <div className="grid min-w-0 grid-cols-1 gap-2 border-t p-2">
          {!block.complete && (
            <div className="flex flex-wrap items-center gap-2 px-2 text-xs text-muted-foreground">
              <span>{t('sessions.work.earlierNotLoaded')}</span>
              {onLoadOlder && (
                <Button variant="ghost" size="xs" onClick={onLoadOlder} disabled={loadingOlder}>
                  {loadingOlder && <Spinner data-icon="inline-start" aria-hidden="true" />}
                  {t('sessions.work.loadEarlier')}
                </Button>
              )}
            </div>
          )}
          {block.steps.length > 0 ? (
            <TraceList steps={block.steps} sessionId={sessionId} live={running} />
          ) : (
            <p className="m-0 px-2 text-xs text-muted-foreground">
              {running ? t('sessions.work.starting') : t('sessions.work.noSteps')}
            </p>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

export const WorkBlockCard = memo(WorkBlockView)
