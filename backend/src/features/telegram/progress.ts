// What the status message of a running turn says, and what it turns into when
// the turn ends.
//
// Two halves, both pure. The reducer (`applyMessage`) folds the session's
// transcript messages, one at a time, into a `ProgressState`: the steps taken,
// the helper agents and background tasks, the agent's own plan, and what it was
// last thinking. The renderers (`renderStatus`, `renderSummary`) turn a state
// into Telegram HTML. Neither touches a clock, a client or the database: the
// caller passes `now`, so the same messages always give the same message, and a
// bot that restarts mid-turn can rebuild exactly what it was showing by
// replaying the transcript (`replayProgress`).
//
// The inputs are the same transcript messages the web UI parses; its
// `transcript.ts` is the reference for how a `task_started` / `task_progress` /
// `task_notification` links to the delegation that spawned it. Payloads are
// untrusted (`unknown` on the wire), so every field is read defensively and an
// unexpected shape means "nothing to show", never a throw.

import { displayAgent } from '@/features/sessions/titles'
import { escapeHtml, truncateText } from './format'
import { type Locale, t } from './i18n'
import { outcomeLine } from './outcome'
import { contentBlocks, isRecord, oneLine, summaryLine, text, toolLine } from './steps'

/** The live message is kept under this, well inside Telegram's 4096. */
export const STATUS_BUDGET = 3_500
/** The summary may use more: its log is what fills the message. */
export const SUMMARY_BUDGET = 4_000

/** Steps kept in memory. The count keeps going; only the oldest lines go. */
const MAX_STORED_STEPS = 300
const RECENT_STEPS = 5
const MAX_THOUGHT_CHARS = 220
const MAX_STORED_THOUGHT_CHARS = 600
/** Helper agents listed by name; more than this and the rest are only counted. */
const MAX_AGENT_LINES = 5
const MAX_BACKGROUND_LINES = 3
const MAX_DETAIL_CHARS = 200

// --- the state -------------------------------------------------------------------

/** The parts of a published transcript message the reducer reads. */
export interface ProgressMessage {
  seq: number
  type: string
  /** Set when the message came from inside a subagent: the `tool_use` id of the
   * delegation call that started it. */
  parentToolUseId: string | null
  payload: unknown
  /** ISO. Absent for a message that has not been stored (tests); `applyMessage`'s
   * `at` stands in. */
  createdAt?: string
}

export type AgentStatus = 'running' | 'completed' | 'failed' | 'stopped'

/** A helper agent, keyed by the `tool_use` id of the call that spawned it. */
export interface AgentProgress {
  id: string
  /** `architect`, not `agentoo:architect`. Null when nothing named it. */
  name: string | null
  description: string | null
  startedAt: number | null
  endedAt: number | null
  status: AgentStatus
  /** The latest progress line the engine reported for it. */
  summary: string | null
  /** True when it runs on past the call that spawned it, so that call's result
   * is a receipt and not the agent's end. */
  background: boolean
}

/** A shell command the agent put in the background. Not an agent. */
export interface BackgroundTask {
  id: string
  command: string
  startedAt: number | null
  endedAt: number | null
  status: AgentStatus
}

export type PlanStatus = 'pending' | 'in_progress' | 'completed'

/** One entry of the agent's own task list. */
export interface PlanItem {
  /** The id TaskUpdate names it by; null when it could not be learned. */
  id: string | null
  /** The `tool_use` that created it (TaskCreate), until its result names the id. */
  toolUseId: string | null
  label: string
  /** "Running the tests": how it reads while in progress. */
  activeForm: string | null
  status: PlanStatus
}

export interface Step {
  line: string
  /** The helper agent it was done by, or null for the main thread. */
  agentId: string | null
}

export interface Thought {
  text: string
  agentId: string | null
}

type TaskLink = { kind: 'agent' | 'bash'; key: string }

export interface ProgressState {
  /** ms. The first message's time unless the caller says otherwise. */
  startedAt: number | null
  /** ms. The newest message folded in: when a turn that ended unseen ended. */
  lastAt: number | null
  /** Bumped whenever something the message shows changed. A message that
   * changes nothing visible (a tool result, a ping) leaves it alone, which is
   * how a caller knows an edit is not worth making. */
  revision: number
  steps: Step[]
  /** Every step taken, including those no longer in `steps`. */
  stepCount: number
  agents: Record<string, AgentProgress>
  agentOrder: string[]
  background: Record<string, BackgroundTask>
  backgroundOrder: string[]
  /** `task_id` -> what it is, so the events that carry only a task id (an
   * update, a notification) can find their agent or command. */
  tasks: Record<string, TaskLink>
  /** The agent's own list. Null until it has made one. */
  plan: PlanItem[] | null
  /** TaskCreate / TaskList calls whose result has not arrived yet. */
  planCalls: Record<string, 'create' | 'list'>
  thought: Thought | null
  /** Top-level `result` messages seen: one per run of the engine. */
  results: number
}

export function createProgress(startedAt: number | null = null): ProgressState {
  return {
    startedAt,
    lastAt: null,
    revision: 0,
    steps: [],
    stepCount: 0,
    agents: {},
    agentOrder: [],
    background: {},
    backgroundOrder: [],
    tasks: {},
    plan: null,
    planCalls: {},
    thought: null,
    results: 0,
  }
}

// --- reading the messages ----------------------------------------------------------

/** The delegation tools. `Agent` today, `Task` in older transcripts. */
const isSpawn = (name: string): boolean => name === 'Agent' || name === 'Task'

/** The agent's own bookkeeping. It is shown as the plan, not logged as work. */
const PLAN_TOOLS = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'])

const PLAN_STATUSES: readonly string[] = ['pending', 'in_progress', 'completed']

const planStatusOf = (value: unknown): PlanStatus =>
  typeof value === 'string' && PLAN_STATUSES.includes(value) ? (value as PlanStatus) : 'pending'

/** A task id as the engine writes it: a string, or a number in a structured result. */
const idOf = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== ''
    ? value.trim()
    : typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : null

/** A tool result's own `content`: a string, or text blocks. */
function resultTextOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is { type: string; text: string } => isRecord(b) && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

const NOTIFICATION_STATUS: Record<string, AgentStatus> = {
  completed: 'completed',
  failed: 'failed',
  stopped: 'stopped',
}

/** What a `task_updated` patch can say about how a task ended. */
const PATCH_STATUS: Record<string, AgentStatus> = {
  completed: 'completed',
  failed: 'failed',
  killed: 'stopped',
}

const agentNameOf = (raw: unknown): string | null => {
  const name = text(raw)
  return name ? displayAgent(name.trim()) : null
}

/** Folds one message into a state, writing to copies so the one passed in is
 * never changed. */
class Fold {
  readonly w: ProgressState
  readonly at: number | null
  visible = false
  private ownsAgents = false
  private readonly ownedAgents = new Set<string>()
  private ownsBackground = false
  private readonly ownedBackground = new Set<string>()
  private ownsTasks = false
  private ownsPlanCalls = false

  constructor(base: ProgressState, at: number | null) {
    this.w = { ...base }
    this.at = at
    if (at !== null) {
      this.w.lastAt = base.lastAt === null ? at : Math.max(base.lastAt, at)
      if (base.startedAt === null) {
        this.w.startedAt = at
        this.visible = true
      }
    }
  }

  finish(): ProgressState {
    if (this.visible) this.w.revision += 1
    return this.w
  }

  addStep(line: string, agentId: string | null): void {
    this.w.steps = [...this.w.steps, { line, agentId }].slice(-MAX_STORED_STEPS)
    this.w.stepCount += 1
    this.visible = true
  }

  setThought(raw: string, agentId: string | null): void {
    const next = truncateText(oneLine(raw), MAX_STORED_THOUGHT_CHARS)
    const current = this.w.thought
    if (current && current.text === next && current.agentId === agentId) return
    this.w.thought = { text: next, agentId }
    this.visible = true
  }

  /** The agent for `id`, as a copy this fold may change; created when missing
   * and `create` is given. */
  agent(id: string, create = false): AgentProgress | undefined {
    if (!this.ownsAgents) {
      this.w.agents = { ...this.w.agents }
      this.ownsAgents = true
    }
    const current = this.w.agents[id]
    if (!current) {
      if (!create) return undefined
      const made: AgentProgress = {
        id,
        name: null,
        description: null,
        startedAt: this.at,
        endedAt: null,
        status: 'running',
        summary: null,
        background: false,
      }
      this.w.agents[id] = made
      this.w.agentOrder = [...this.w.agentOrder, id]
      this.ownedAgents.add(id)
      this.visible = true
      return made
    }
    if (!this.ownedAgents.has(id)) {
      this.w.agents[id] = { ...current }
      this.ownedAgents.add(id)
    }
    return this.w.agents[id]
  }

  backgroundTask(id: string, command?: string): BackgroundTask | undefined {
    if (!this.ownsBackground) {
      this.w.background = { ...this.w.background }
      this.ownsBackground = true
    }
    const current = this.w.background[id]
    if (!current) {
      if (command === undefined) return undefined
      const made: BackgroundTask = {
        id,
        command,
        startedAt: this.at,
        endedAt: null,
        status: 'running',
      }
      this.w.background[id] = made
      this.w.backgroundOrder = [...this.w.backgroundOrder, id]
      this.ownedBackground.add(id)
      this.visible = true
      return made
    }
    if (!this.ownedBackground.has(id)) {
      this.w.background[id] = { ...current }
      this.ownedBackground.add(id)
    }
    return this.w.background[id]
  }

  link(taskId: string | undefined, link: TaskLink): void {
    if (!taskId) return
    if (!this.ownsTasks) {
      this.w.tasks = { ...this.w.tasks }
      this.ownsTasks = true
    }
    this.w.tasks[taskId] = link
  }

  planCall(toolUseId: string, kind: 'create' | 'list' | null): void {
    if (!this.ownsPlanCalls) {
      this.w.planCalls = { ...this.w.planCalls }
      this.ownsPlanCalls = true
    }
    if (kind === null) delete this.w.planCalls[toolUseId]
    else this.w.planCalls[toolUseId] = kind
  }

  setPlan(plan: PlanItem[] | null): void {
    this.w.plan = plan && plan.length > 0 ? plan : null
    this.visible = true
  }

  /** `agent` or `command` has ended, unless it already had. */
  end(entry: { status: AgentStatus; endedAt: number | null }, status: AgentStatus): void {
    if (entry.status !== 'running') return
    entry.status = status
    entry.endedAt = this.at
    this.visible = true
  }
}

function onPlanTool(d: Fold, name: string, id: string | undefined, input: unknown): void {
  const args = isRecord(input) ? input : {}
  switch (name) {
    case 'TodoWrite': {
      // The whole list every time, so the latest call is the list.
      const todos = Array.isArray(args.todos) ? args.todos : []
      const items: PlanItem[] = []
      for (const todo of todos) {
        if (!isRecord(todo)) continue
        const label = text(todo.content) ?? text(todo.activeForm)
        if (!label) continue
        items.push({
          id: null,
          toolUseId: null,
          label: oneLine(label),
          activeForm: text(todo.activeForm) ? oneLine(todo.activeForm as string) : null,
          status: planStatusOf(todo.status),
        })
      }
      d.setPlan(items)
      return
    }
    case 'TaskCreate': {
      const subject = text(args.subject)
      if (!subject) return
      d.setPlan([
        ...(d.w.plan ?? []),
        {
          id: null,
          toolUseId: id ?? null,
          label: oneLine(subject),
          activeForm: text(args.activeForm) ? oneLine(args.activeForm as string) : null,
          status: 'pending',
        },
      ])
      if (id) d.planCall(id, 'create')
      return
    }
    case 'TaskUpdate': {
      const taskId = idOf(args.taskId)
      const plan = d.w.plan
      if (taskId === null || !plan) return
      const at = plan.findIndex((item) => item.id === taskId)
      if (at < 0) return // a task made before this turn, which this turn has not listed
      const current = plan[at] as PlanItem
      if (args.status === 'deleted') {
        d.setPlan(plan.filter((_, i) => i !== at))
        return
      }
      const next: PlanItem = {
        ...current,
        label: text(args.subject) ? oneLine(args.subject as string) : current.label,
        activeForm: text(args.activeForm) ? oneLine(args.activeForm as string) : current.activeForm,
        status:
          typeof args.status === 'string' && PLAN_STATUSES.includes(args.status)
            ? (args.status as PlanStatus)
            : current.status,
      }
      d.setPlan(plan.map((item, i) => (i === at ? next : item)))
      return
    }
    case 'TaskList':
      if (id) d.planCall(id, 'list')
      return
    // TaskGet reads one task: nothing about the list changes.
  }
}

function onToolUse(d: Fold, block: Record<string, unknown>, parent: string | null): void {
  const name = text(block.name) ?? 'tool'
  const id = text(block.id)
  if (PLAN_TOOLS.has(name)) {
    // Only the main thread's list is *the* plan: a subagent's own list would
    // overwrite it with one that is about something else.
    if (!parent) onPlanTool(d, name, id, block.input)
    return
  }
  d.addStep(toolLine(name, block.input), parent)

  if (isSpawn(name) && id) {
    const input = isRecord(block.input) ? block.input : {}
    const agent = d.agent(id, true)
    if (!agent) return
    agent.name ??= agentNameOf(input.subagent_type) ?? agentNameOf(input.name)
    const what = text(input.description) ?? text(input.prompt)
    agent.description ??= what ? truncateText(oneLine(what), 200) : null
    if (input.run_in_background === true) agent.background = true
  }
}

function onAssistant(d: Fold, message: ProgressMessage): void {
  const parent = message.parentToolUseId
  for (const block of contentBlocks(message.payload)) {
    if (block.type === 'tool_use') {
      onToolUse(d, block, parent)
    } else if (block.type === 'thinking') {
      // Empty for a block that is only a signature, and absent for
      // `redacted_thinking`, which is another type altogether: neither has
      // words to show.
      const said = text(block.thinking)
      if (said) d.setThought(said, parent)
    } else if (block.type === 'text') {
      const said = text(block.text)
      if (said) d.setThought(said, parent)
    }
  }
}

/** The id TaskCreate's result names the new task by. */
function createdTaskId(structured: unknown, answer: string): string | null {
  if (isRecord(structured) && isRecord(structured.task)) {
    const id = idOf(structured.task.id)
    if (id !== null) return id
  }
  const match = /#(\d+)\b/.exec(answer)
  return match ? (match[1] as string) : null
}

function onToolResult(d: Fold, block: Record<string, unknown>, structured: unknown): void {
  const id = text(block.tool_use_id)
  if (!id) return
  const failed = block.is_error === true

  if (d.w.agents[id]) {
    const agent = d.agent(id)
    if (agent) {
      // A background agent's call answers at once with a receipt; its end is
      // the task_notification that follows.
      const receipt =
        isRecord(structured) && structured.status === 'async_launched' ? true : agent.background
      if (failed) d.end(agent, 'failed')
      else if (!receipt) d.end(agent, 'completed')
    }
  }

  const call = d.w.planCalls[id]
  if (call === 'create') {
    const taskId = createdTaskId(structured, resultTextOf(block.content))
    const plan = d.w.plan
    if (taskId !== null && plan) {
      d.setPlan(plan.map((item) => (item.toolUseId === id ? { ...item, id: taskId } : item)))
    }
    d.planCall(id, null)
  } else if (call === 'list') {
    if (isRecord(structured) && Array.isArray(structured.tasks)) {
      const before = d.w.plan ?? []
      const items: PlanItem[] = []
      for (const task of structured.tasks) {
        if (!isRecord(task)) continue
        const taskId = idOf(task.id)
        const label = text(task.subject)
        if (!label) continue
        const known = taskId === null ? undefined : before.find((item) => item.id === taskId)
        items.push({
          id: taskId,
          toolUseId: known?.toolUseId ?? null,
          label: oneLine(label),
          activeForm: known?.activeForm ?? null,
          status: planStatusOf(task.status),
        })
      }
      d.setPlan(items)
    }
    d.planCall(id, null)
  }
}

function onUser(d: Fold, message: ProgressMessage): void {
  const results = contentBlocks(message.payload).filter(
    (block) => block.type === 'tool_result' && typeof block.tool_use_id === 'string',
  )
  // The structured twin of a result sits on the message, not the block, so it
  // can be matched to a call only when the message answers exactly one.
  const structured =
    results.length === 1 && isRecord(message.payload) ? message.payload.tool_use_result : undefined
  for (const block of results) onToolResult(d, block, structured)
}

function onTaskStarted(d: Fold, p: Record<string, unknown>): void {
  // Housekeeping the engine runs for itself, which the SDK flags so that hosts
  // can keep it out.
  if (p.ambient === true || p.skip_transcript === true) return
  const taskId = text(p.task_id)
  const toolUseId = text(p.tool_use_id)
  const description = text(p.description)
  const command = text(p.command)

  // A shell command has the same event as an agent but no subagent_type, and
  // its description *is* the command.
  if (text(p.task_type) === 'local_bash' || command !== undefined) {
    const key = taskId ?? toolUseId
    const shown = command ?? description
    if (!key || !shown) return
    const task = d.backgroundTask(key, truncateText(oneLine(shown), 200))
    if (task) task.startedAt ??= d.at
    d.link(taskId, { kind: 'bash', key })
    return
  }

  // An agent with no spawning call has nothing to be listed under.
  if (!toolUseId) return
  const agent = d.agent(toolUseId, true)
  if (!agent) return
  agent.name ??= agentNameOf(p.subagent_type)
  agent.description ??= description ? truncateText(oneLine(description), 200) : null
  agent.startedAt ??= d.at
  if (p.is_backgrounded === true) agent.background = true
  d.link(taskId, { kind: 'agent', key: toolUseId })
}

/** The agent or background task an event is about, by `tool_use_id` or `task_id`. */
function target(d: Fold, p: Record<string, unknown>): TaskLink | undefined {
  const toolUseId = text(p.tool_use_id)
  if (toolUseId && d.w.agents[toolUseId]) return { kind: 'agent', key: toolUseId }
  const taskId = text(p.task_id)
  if (taskId) return d.w.tasks[taskId]
  return undefined
}

function onTaskProgress(d: Fold, p: Record<string, unknown>): void {
  const link = target(d, p)
  if (link?.kind !== 'agent') return
  const agent = d.agent(link.key)
  if (!agent) return
  const said = text(p.summary) ?? text(p.last_tool_name)
  if (!said || agent.summary === oneLine(said)) return
  agent.summary = truncateText(oneLine(said), 200)
  d.visible = true
}

function onTaskNotification(d: Fold, p: Record<string, unknown>): void {
  const link = target(d, p)
  const status = NOTIFICATION_STATUS[text(p.status) ?? '']
  if (!link || !status) return
  if (link.kind === 'agent') {
    const agent = d.agent(link.key)
    if (!agent) return
    // Authoritative: it overrides the call's own result, which for a
    // background agent was only a receipt.
    agent.status = status
    agent.endedAt ??= d.at
    const said = text(p.summary)
    if (said) agent.summary = truncateText(oneLine(said), 200)
  } else {
    const task = d.backgroundTask(link.key)
    if (!task) return
    task.status = status
    task.endedAt ??= d.at
  }
  d.visible = true
}

function onTaskUpdated(d: Fold, p: Record<string, unknown>): void {
  const link = target(d, p)
  const patch = isRecord(p.patch) ? p.patch : {}
  if (!link) return
  const status = PATCH_STATUS[text(patch.status) ?? '']
  if (link.kind === 'agent') {
    const agent = d.agent(link.key)
    if (!agent) return
    if (patch.is_backgrounded === true) agent.background = true
    if (status) d.end(agent, status)
  } else if (status) {
    const task = d.backgroundTask(link.key)
    if (task) d.end(task, status)
  }
}

function onSystem(d: Fold, message: ProgressMessage): void {
  if (!isRecord(message.payload)) return
  const p = message.payload
  switch (text(p.subtype)) {
    case 'task_started':
      onTaskStarted(d, p)
      break
    case 'task_progress':
      onTaskProgress(d, p)
      break
    case 'task_notification':
      onTaskNotification(d, p)
      break
    case 'task_updated':
      onTaskUpdated(d, p)
      break
  }
}

export interface ApplyOptions {
  /** ms. The time of a message that carries no `createdAt`. */
  at?: number
}

/**
 * `state` with `message` folded in. Returns a new state and leaves `state`
 * alone; `revision` is bumped only when what the status message shows changed.
 *
 * Messages are expected oldest first, and each exactly once: nothing here
 * remembers which it has seen. A caller that replays and also follows live
 * events dedupes on `seq` (outbound.ts does).
 */
export function applyMessage(
  state: ProgressState,
  message: ProgressMessage,
  opts: ApplyOptions = {},
): ProgressState {
  const parsed = message.createdAt ? Date.parse(message.createdAt) : Number.NaN
  const d = new Fold(state, Number.isFinite(parsed) ? parsed : (opts.at ?? null))
  switch (message.type) {
    case 'assistant':
      onAssistant(d, message)
      break
    case 'user':
      onUser(d, message)
      break
    case 'system':
      onSystem(d, message)
      break
    case 'tool_use_summary': {
      const said = isRecord(message.payload) ? text(message.payload.summary) : undefined
      if (said) d.addStep(summaryLine(said), message.parentToolUseId)
      break
    }
    case 'result':
      if (!message.parentToolUseId) d.w.results += 1
      break
  }
  return d.finish()
}

/**
 * The state after `messages`, oldest first: how a status message is rebuilt
 * after a restart. `stopAfterResults` ends the replay at that many top-level
 * `result` messages, which is how a turn that ended while nobody watched is cut
 * from the turns that came after it (a transcript has no other marker of where
 * a turn stops; the caller counts the runs the turn took).
 */
export function replayProgress(
  messages: readonly ProgressMessage[],
  opts: { startedAt?: number | null; stopAfterResults?: number; at?: number } = {},
): ProgressState {
  let state = createProgress(opts.startedAt ?? null)
  for (const message of messages) {
    state = applyMessage(state, message, opts.at === undefined ? {} : { at: opts.at })
    if (
      opts.stopAfterResults !== undefined &&
      message.type === 'result' &&
      !message.parentToolUseId &&
      state.results >= opts.stopAfterResults
    ) {
      break
    }
  }
  return state
}

// --- rendering ---------------------------------------------------------------------

/** `m:ss`, or `h:mm:ss` from an hour on. Never negative: the clocks of the bot
 * and the database need not agree to the second. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const ss = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

const esc = escapeHtml

const agentLabel = (state: ProgressState, id: string | null, locale: Locale): string | null => {
  if (id === null) return null
  return state.agents[id]?.name ?? t(locale, 'progress.agent')
}

/** ` (architect)` after a line done by a helper agent. */
const tagOf = (state: ProgressState, id: string | null, locale: Locale): string => {
  const label = agentLabel(state, id, locale)
  return label === null ? '' : ` (${esc(label)})`
}

const stepHtml = (state: ProgressState, step: Step, locale: Locale): string =>
  `${esc(step.line)}${tagOf(state, step.agentId, locale)}`

function planDone(plan: readonly PlanItem[]): number {
  return plan.filter((item) => item.status === 'completed').length
}

/** `📋 Plan 3/7 (43%)`, and what is in progress. The percentage is the list's
 * own done/total and nothing else. */
function planLine(state: ProgressState, locale: Locale): string | null {
  const plan = state.plan
  if (!plan || plan.length === 0) return null
  const done = planDone(plan)
  const percent = Math.round((done / plan.length) * 100)
  let line = `📋 ${esc(t(locale, 'progress.plan'))} ${done}/${plan.length} (${percent}%)`
  const current = plan.find((item) => item.status === 'in_progress')
  if (current) line += ` · ${esc(truncateText(current.activeForm ?? current.label, 90))}`
  return line
}

/** `2 running · 1 done`: only the kinds there are any of. */
function countsOf(items: readonly { status: AgentStatus }[], locale: Locale): string {
  const n = (status: AgentStatus) => items.filter((item) => item.status === status).length
  return (
    [
      ['progress.running', n('running')],
      ['progress.done', n('completed')],
      ['progress.failed', n('failed')],
      ['progress.stopped', n('stopped')],
    ] as const
  )
    .filter(([, count]) => count > 0)
    .map(([key, count]) => esc(t(locale, key, { n: count })))
    .join(' · ')
}

const STATUS_ICON: Record<AgentStatus, string> = {
  running: '•',
  completed: '✓',
  failed: '✗',
  stopped: '⏹',
}

function agentLine(agent: AgentProgress, locale: Locale, now: number): string {
  const what = agent.description ? truncateText(oneLine(agent.description), 60) : null
  const doing =
    agent.status === 'running' && agent.summary ? truncateText(oneLine(agent.summary), 60) : null
  const time =
    agent.startedAt === null ? null : formatElapsed((agent.endedAt ?? now) - agent.startedAt)
  const middle = [what, doing].filter((part): part is string => part !== null).join(' — ')
  const parts = [agent.name ?? t(locale, 'progress.agent'), middle, time ?? '']
    .filter((part) => part !== '')
    .map(esc)
  return `   ${STATUS_ICON[agent.status]} ${parts.join(' · ')}`
}

/** The agents block as candidates, fullest first: the header with every line
 * that may be listed, then with fewer, then the header alone. */
function agentsBlock(state: ProgressState, locale: Locale, now: number): string[] {
  const agents = state.agentOrder.flatMap((id) => (state.agents[id] ? [state.agents[id]] : []))
  if (agents.length === 0) return []
  const header = `🤖 ${esc(t(locale, 'progress.agents'))}: ${countsOf(agents, locale)}`

  const byStart = (a: AgentProgress, b: AgentProgress) => (a.startedAt ?? 0) - (b.startedAt ?? 0)
  const running = agents.filter((agent) => agent.status === 'running').sort(byStart)
  const finished = agents.filter((agent) => agent.status !== 'running')
  // Everything is listed while it all fits; past that the finished ones are
  // only in the count, so the lines left are the ones still working.
  const listed =
    agents.length <= MAX_AGENT_LINES ? [...running, ...finished] : running.slice(0, MAX_AGENT_LINES)
  const lines = listed.map((agent) => agentLine(agent, locale, now))
  if (agents.length > MAX_AGENT_LINES && running.length > MAX_AGENT_LINES) {
    lines.push(
      `   ${esc(t(locale, 'progress.moreRunning', { n: running.length - MAX_AGENT_LINES }))}`,
    )
  }
  return upTo(lines.length).map((n) => [header, ...lines.slice(0, n)].join('\n'))
}

function backgroundBlock(state: ProgressState, locale: Locale, now: number): string[] {
  const tasks = state.backgroundOrder.flatMap((id) =>
    state.background[id] ? [state.background[id]] : [],
  )
  if (tasks.length === 0) return []
  const header = `🖥 ${esc(t(locale, 'progress.background'))}: ${countsOf(tasks, locale)}`
  const running = tasks.filter((task) => task.status === 'running')
  const lines = running.slice(0, MAX_BACKGROUND_LINES).map((task) => {
    const time = task.startedAt === null ? '' : ` · ${formatElapsed(now - task.startedAt)}`
    return `   • ${esc(truncateText(task.command, 70))}${time}`
  })
  if (running.length > MAX_BACKGROUND_LINES) {
    lines.push(
      `   ${esc(t(locale, 'progress.moreRunning', { n: running.length - MAX_BACKGROUND_LINES }))}`,
    )
  }
  return upTo(lines.length).map((n) => [header, ...lines.slice(0, n)].join('\n'))
}

/** `[n, n-1, ..., 0]`: how many of a block's lines to try, most first. */
const upTo = (n: number): number[] => Array.from({ length: n + 1 }, (_, i) => n - i)

function thoughtBlock(state: ProgressState, locale: Locale): string[] {
  const thought = state.thought
  if (!thought) return []
  const tag = tagOf(state, thought.agentId, locale)
  return [MAX_THOUGHT_CHARS, 100].map(
    (max) => `💭 <i>${esc(truncateText(thought.text, max))}</i>${tag}`,
  )
}

function recentBlock(state: ProgressState, locale: Locale): string[] {
  const lines = state.steps.slice(-RECENT_STEPS).map((step) => stepHtml(state, step, locale))
  if (lines.length === 0) return []
  const title = `<b>${esc(t(locale, 'progress.recent'))}</b>`
  // All of them first, then fewer from the top: the newest step is the one
  // worth keeping.
  return lines.map((_, dropped) => [title, ...lines.slice(dropped)].join('\n'))
}

/**
 * Puts the blocks in order, each in the fullest form that still fits `budget`;
 * a block that fits in none is left out. The first block (the header) is
 * short enough to always be in.
 */
function assemble(blocks: readonly (readonly string[])[], budget: number): string {
  const out: string[] = []
  let length = 0
  for (const candidates of blocks) {
    const room = budget - length - (out.length > 0 ? 1 : 0)
    const pick = candidates.find((candidate) => candidate !== '' && candidate.length <= room)
    if (pick === undefined) continue
    length += (out.length > 0 ? 1 : 0) + pick.length
    out.push(pick)
  }
  return out.join('\n')
}

export interface StatusOptions {
  locale: Locale
  /** ms. */
  now: number
  /** False leaves the 💭 line out; everything else is the same. */
  showThoughts: boolean
}

/**
 * The live message: how long it has run and how many steps it has taken, the
 * agent's plan, its helper agents and background tasks, what it was last
 * thinking, and its last few steps. A section with nothing to say is left out,
 * and the whole is held under STATUS_BUDGET by dropping the least important
 * lines first.
 */
export function renderStatus(state: ProgressState, opts: StatusOptions): string {
  const { locale, now } = opts
  const header = [
    `⏳ <b>${esc(t(locale, 'progress.working'))}</b>`,
    state.startedAt === null ? '' : formatElapsed(now - state.startedAt),
    state.stepCount > 0 ? esc(t(locale, 'progress.stepsCount', { n: state.stepCount })) : '',
  ]
    .filter((part) => part !== '')
    .join(' · ')
  const plan = planLine(state, locale)

  return assemble(
    [
      [header],
      plan === null ? [] : [plan],
      agentsBlock(state, locale, now),
      backgroundBlock(state, locale, now),
      opts.showThoughts === false ? [] : thoughtBlock(state, locale),
      recentBlock(state, locale),
    ],
    STATUS_BUDGET,
  )
}

export interface SummaryOptions {
  locale: Locale
  /** ms. When the turn ended: the clock for a turn that just did, the last
   * message's time (`state.lastAt`) for one that ended while the bot was away. */
  now: number
  /** The turn's verdict (`turn_outcome`), or null when it is not known. */
  outcome: string | null
  /** The sentence the worker wrote about how it ended. */
  detail?: string | null
}

function summaryHeadline(
  locale: Locale,
  outcome: string | null,
  /** Null when the turn's start is not known: no duration is better than a
   * made-up `0:00`. */
  time: string | null,
  detail: string | null,
): { line: string; detail: string | null } {
  const timed = (key: 'done' | 'failed' | 'stopped'): string =>
    time === null ? t(locale, `summary.${key}Untimed`) : t(locale, `summary.${key}`, { time })
  switch (outcome) {
    case 'completed':
    case 'drained':
    case 'continuing':
      return { line: timed('done'), detail: null }
    case 'interrupted':
      return { line: timed('stopped'), detail }
    case 'failed':
      return { line: timed('failed'), detail }
    default: {
      // The limits, an API error, a stalled or abandoned turn: the same words
      // the answer's own header uses, with how long it ran. Its detail goes on
      // a line of its own rather than in the middle of this one.
      const words = outcomeLine(locale, outcome, null) ?? t(locale, 'outcome.unknown')
      return { line: time === null ? words : `${words} · ${time}`, detail }
    }
  }
}

/**
 * What the status message becomes when the turn ends: how it ended and how
 * long it took, the plan as it stood, and every step in an expandable
 * quotation. When the log does not fit, its oldest steps are dropped and a line
 * says how many, so the whole message stays within Telegram's limit. No thought
 * line: whatever the agent was thinking is not what the turn was about.
 */
export function renderSummary(state: ProgressState, opts: SummaryOptions): string {
  const { locale } = opts
  const time = state.startedAt === null ? null : formatElapsed(opts.now - state.startedAt)
  const why = opts.detail?.replace(/\s+/g, ' ').trim() || null
  const headline = summaryHeadline(locale, opts.outcome, time, why)

  const counts = [
    state.agentOrder.length > 0
      ? esc(t(locale, 'summary.agents', { n: state.agentOrder.length }))
      : '',
    state.stepCount > 0 ? esc(t(locale, 'progress.stepsCount', { n: state.stepCount })) : '',
  ].filter((part) => part !== '')
  const head: string[] = [[esc(headline.line), ...counts].join(' · ')]
  if (headline.detail) head.push(`<i>${esc(truncateText(headline.detail, MAX_DETAIL_CHARS))}</i>`)
  const plan = planLine(state, locale)
  if (plan !== null) head.push(plan)
  const headHtml = head.join('\n')

  if (state.steps.length === 0) return headHtml

  const open = '<blockquote expandable>'
  const close = '</blockquote>'
  const lines = state.steps.map((step) => stepHtml(state, step, locale))
  const earlier = (n: number) => esc(t(locale, 'progress.earlier', { n }))
  const room = SUMMARY_BUDGET - headHtml.length - 1 - open.length - close.length

  const kept: string[] = []
  const everything = lines.join('\n').length
  if (state.stepCount === lines.length && everything <= room) {
    kept.push(...lines)
  } else {
    // Newest first, with room set aside for the line that counts the rest.
    let left = room - earlier(state.stepCount).length - 1
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i] as string
      if (line.length + 1 > left) break
      kept.unshift(line)
      left -= line.length + 1
    }
  }
  const hidden = state.stepCount - kept.length
  const body = hidden > 0 ? [earlier(hidden), ...kept] : kept
  return `${headHtml}\n${open}${body.join('\n')}${close}`
}
