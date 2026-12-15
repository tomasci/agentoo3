import type { SessionTurn } from '@/shared/api/generated/types/SessionTurn'
import type { SessionMessage } from '../hooks/use-sessions'
import { flattenSteps, type PlanItem, type Step, type StepContext, stepsOf, todosOf } from './steps'
import { type TranscriptNode, turnIdOf } from './transcript'

/**
 * The transcript as the chat shows it: one work block per turn.
 *
 * `buildTranscript` (transcript.ts) still builds the tree — tool calls paired
 * with their results, delegations nested, each turn's closing reply promoted
 * to an answer. This sits on top of it and only regroups: every node a turn
 * produced goes into that turn's block, except the three things a reader must
 * never have to open anything to see — the final answer, a fatal error, and
 * the runner's own notices — which stay in the feed, right under the block.
 *
 * Which turn a node belongs to is read off `turnId`, stamped on every message
 * at write time. Position alone cannot say: a message sent mid-turn is a
 * prompt row sitting in the middle of the running turn's events, and a
 * background task can report after its turn closed. Rows from before
 * `turnId` existed fall back to the rule the Telegram bot already uses for the
 * same question (`turnWindow` in backend/src/features/telegram/bindings.ts):
 * the latest prompt that had started by the time the message was written.
 *
 * A prompt sent while a turn was running does not start one: it is handed to
 * the running turn (`steeredIntoId`), so it comes out with that turn's group,
 * after the block, in the order things were written. It has no turn of its own,
 * which is also why it can never own a node, mark the start of the window or
 * count as the newest work (`ranPrompts` below).
 *
 * Everything here is derived, nothing stored: a reload rebuilds exactly the
 * same blocks from the same messages. Open/closed state is the renderer's.
 */

export type TurnOutcome = NonNullable<SessionTurn['outcome']>

/** `finished` covers every ending that is not worth a warning — including
 * `continuing` and `drained`, which hand over to the next turn as planned. */
export type BlockState = 'running' | 'finished' | 'stopped' | 'failed'

const OUTCOME_STATE: Record<TurnOutcome, BlockState> = {
  completed: 'finished',
  continuing: 'finished',
  drained: 'finished',
  // The backstop's "no branch recorded anything": the turn ran to an end
  // nobody labelled, which is not evidence of a failure.
  unknown: 'finished',
  interrupted: 'stopped',
  stopped_turn_limit: 'stopped',
  stopped_over_budget: 'stopped',
  stopped_api_error: 'failed',
  stopped_execution_error: 'failed',
  failed: 'failed',
  stalled: 'failed',
  stranded: 'failed',
  abandoned: 'failed',
}

export interface BlockStats {
  /** Rows at the top of the trace; a delegation counts once. */
  steps: number
  /** Distinct files an edit or write changed, delegated work included. */
  files: number
  added: number
  removed: number
  /** Whether any step carried a diff at all, so "+0 −0" can be told apart
   * from "nothing recorded". */
  hasDiff: boolean
  /** The last test run's verdict; null when nothing looked like one. */
  tests: 'passed' | 'failed' | null
  errors: number
}

export interface BlockPlan {
  done: number
  total: number
  /** What the agent says it is doing right now (the in-progress item). */
  active: string | null
}

export interface WorkBlock {
  /** The turn's id (its prompt's id), so the block — and whatever its reader
   * opened in it — is the same element from the first step to the verdict,
   * and before and after the prompt itself loads. `head` for rows from before
   * `turnId` whose prompt is above the loaded window. */
  id: string
  /** False when the turn started above the loaded window: what is counted
   * here is only what has loaded. */
  complete: boolean
  state: BlockState
  outcome: TurnOutcome | null
  detail: string | null
  startedAt: string | null
  endedAt: string | null
  steps: Step[]
  stats: BlockStats
  /** The newest step, for the running header. */
  current: Step | null
  plan: BlockPlan | null
}

export type FeedItem =
  | { kind: 'node'; key: string; node: TranscriptNode }
  | { kind: 'block'; key: string; block: WorkBlock }
  /** What the agent did in Jira during the turn, after its answer (see
   * features/jira/components/jira-turn-actions.tsx). */
  | { kind: 'jira'; key: string; turnId: string }
  | {
      kind: 'alert'
      key: string
      tone: 'error' | 'notice'
      text: string
      createdAt: string
    }

export interface FeedInput {
  messages: readonly SessionMessage[]
  nodes: readonly TranscriptNode[]
  turns: readonly SessionTurn[]
  /** The session's own status; a turn with no recorded end is only shown as
   * running while this says something is. */
  sessionStatus: string | null
  workingDir: string | null
  /** Turns that did something in Jira: each gets a `jira` item after its
   * answer. */
  jiraTurns?: ReadonlySet<string>
}

type EventNode = Extract<TranscriptNode, { kind: 'event' }>
type PromptNode = Extract<TranscriptNode, { kind: 'prompt' }>

const HEAD = 'head'

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isNaN(t) ? null : t
}

/** The turn a node names, or null when it carries none. */
function nodeTurnId(node: TranscriptNode): string | null {
  switch (node.kind) {
    case 'event':
      return turnIdOf(node.message)
    case 'task':
    case 'answer':
      return node.turnId
    default:
      return null
  }
}

/** The message text of a runner error/notice row. */
function alertText(node: EventNode): string {
  return String((node.message.payload as { message?: unknown } | null)?.message ?? '')
}

const isAlert = (node: TranscriptNode): node is EventNode =>
  node.kind === 'event' && (node.message.type === 'error' || node.message.type === 'notice')

/** A turn's `result` that says it did not succeed. */
function isFailedResult(node: TranscriptNode): boolean {
  if (node.kind !== 'event' || node.message.type !== 'result') return false
  const payload = (node.message.payload ?? {}) as { is_error?: unknown; subtype?: unknown }
  return (
    payload.is_error === true || (payload.subtype !== undefined && payload.subtype !== 'success')
  )
}

/** How long before each message its own thread last spoke, in ms. A thread
 * is the main conversation or one delegation; the first message of a turn is
 * measured from the turn's start, not from a prompt that may have sat queued. */
function gapsOf(
  messages: readonly SessionMessage[],
  turnStart: (turnId: string) => number | null,
): Map<string, number> {
  const gaps = new Map<string, number>()
  const last = new Map<string, number>()
  let lastAny: number | null = null
  const ordered = [...messages].sort((a, b) => a.seq - b.seq)
  for (const message of ordered) {
    const at = ms(message.createdAt)
    if (at === null) continue
    const thread = message.parentToolUseId ?? ''
    let base = last.get(thread) ?? lastAny
    const turnId = turnIdOf(message)
    const started = turnId ? turnStart(turnId) : null
    if (started !== null && (base === null || base < started)) base = started
    if (message.type === 'assistant' && base !== null && at >= base) gaps.set(message.id, at - base)
    last.set(thread, at)
    lastAny = at
  }
  return gaps
}

/** Delegation tool_use ids in a subtree, so the call that spawned each is
 * not listed again beside the group that already shows it. */
function collectGrouped(nodes: readonly TranscriptNode[], into: Set<string>): void {
  for (const node of nodes) {
    if (node.kind !== 'task') continue
    if (node.id.startsWith('task:')) into.add(node.id.slice('task:'.length))
    collectGrouped(node.children, into)
  }
}

function statsOf(steps: readonly Step[]): BlockStats {
  const all = flattenSteps(steps)
  const files = new Set<string>()
  let added = 0
  let removed = 0
  let hasDiff = false
  let tests: BlockStats['tests'] = null
  let testAt = Number.NEGATIVE_INFINITY
  let errors = 0
  for (const step of all) {
    if (step.file) files.add(step.file)
    if (step.meta?.kind === 'diff') {
      hasDiff = true
      added += step.meta.added
      removed += step.meta.removed
    }
    if (step.kind === 'test' && step.meta?.kind === 'tests') {
      // Latest by time, not by position: delegated work is nested, so a
      // subagent's run can sit earlier in this walk than it happened.
      const at = ms(step.createdAt) ?? Number.NEGATIVE_INFINITY
      if (at >= testAt) {
        testAt = at
        tests = step.meta.passed ? 'passed' : 'failed'
      }
    }
    if (step.status === 'error') errors++
  }
  return { steps: steps.length, files: files.size, added, removed, hasDiff, tests, errors }
}

/** The step written last, nested ones included. */
function currentOf(steps: readonly Step[]): Step | null {
  let best: Step | null = null
  let bestAt = Number.NEGATIVE_INFINITY
  for (const step of flattenSteps(steps)) {
    const at = ms(step.createdAt) ?? Number.NEGATIVE_INFINITY
    if (at >= bestAt) {
      best = step
      bestAt = at
    }
  }
  return best
}

/**
 * Folds one turn's main-thread plan calls into the running list. TodoWrite
 * sends the whole list each time; TaskCreate/TaskUpdate edit it item by item,
 * and the id an update names comes back on the create's structured result.
 * Returns whether the turn touched the plan at all: a block only shows a plan
 * its own turn worked on, not one left over from turns ago.
 */
function foldPlan(steps: readonly Step[], plan: PlanItem[]): boolean {
  let touched = false
  for (const step of steps) {
    if (step.kind !== 'plan' || step.body.kind !== 'tool') continue
    const { call, result } = step.body
    if (result?.isError) continue
    touched = true
    if (call.name === 'TodoWrite') {
      const todos = todosOf(call.input)
      if (todos) plan.splice(0, plan.length, ...todos)
      continue
    }
    const input = (call.input ?? {}) as Record<string, unknown>
    if (call.name === 'TaskCreate') {
      const structured = result?.structured as { task?: { id?: unknown } } | undefined
      const id = structured?.task?.id
      plan.push({
        id: typeof id === 'string' || typeof id === 'number' ? String(id) : null,
        label: typeof input.subject === 'string' ? input.subject : '',
        activeForm: typeof input.activeForm === 'string' ? input.activeForm : null,
        status: 'pending',
      })
      continue
    }
    if (call.name === 'TaskUpdate') {
      const id = input.taskId
      const key = typeof id === 'string' || typeof id === 'number' ? String(id) : null
      const at = key === null ? -1 : plan.findIndex((item) => item.id === key)
      const item = plan[at]
      if (!item) continue
      if (input.status === 'deleted') {
        plan.splice(at, 1)
        continue
      }
      if (
        input.status === 'pending' ||
        input.status === 'in_progress' ||
        input.status === 'completed'
      ) {
        item.status = input.status
      }
      if (typeof input.subject === 'string') item.label = input.subject
      if (typeof input.activeForm === 'string') item.activeForm = input.activeForm
    }
  }
  return touched
}

function planOf(plan: readonly PlanItem[]): BlockPlan | null {
  if (plan.length === 0) return null
  const active = plan.find((item) => item.status === 'in_progress')
  return {
    done: plan.filter((item) => item.status === 'completed').length,
    total: plan.length,
    active: active ? active.activeForm || active.label || null : null,
  }
}

interface Group {
  id: string
  nodes: TranscriptNode[]
}

export function buildFeed(input: FeedInput): FeedItem[] {
  const { nodes, turns, sessionStatus, workingDir } = input
  const turnsById = new Map(turns.map((turn) => [turn.id, turn]))

  const prompts = nodes.filter((node): node is PromptNode => node.kind === 'prompt')
  const promptById = new Map(prompts.map((p) => [p.id, p]))
  const promptIds = new Set(promptById.keys())
  // The prompts that started a turn, or wait to. Left out: one handed to a
  // running turn, and one that was never read because the run stopped — neither
  // has a turn, so neither can own a message written after it.
  const ranPrompts = prompts.filter((p) => p.steeredIntoId === null && p.delivery !== 'unread')
  // Newest first, for the legacy owner lookup below.
  const promptsDesc = [...ranPrompts].sort((a, b) => b.seq - a.seq)
  // Handed-over prompts by the turn they went into, in the order they were
  // written.
  const steeredByHost = new Map<string, PromptNode[]>()
  for (const prompt of prompts) {
    if (prompt.steeredIntoId === null) continue
    const list = steeredByHost.get(prompt.steeredIntoId)
    if (list) list.push(prompt)
    else steeredByHost.set(prompt.steeredIntoId, [prompt])
  }
  // Rows with no `turnId` are only ever old ones, so the pending state that
  // matters is today's: a prompt still waiting cannot own anything.
  const pendingIds = new Set(
    input.messages.filter((m) => m.type === 'prompt' && m.pending).map((m) => m.id),
  )

  /** The legacy rule: the newest earlier prompt that had started by then. */
  const legacyOwner = (node: TranscriptNode): string | null => {
    const at = ms(node.createdAt)
    for (const prompt of promptsDesc) {
      if (prompt.seq >= node.seq) continue
      if (pendingIds.has(prompt.id)) continue
      const started = ms(turnsById.get(prompt.id)?.startedAt)
      if (started !== null && at !== null && started > at) continue
      return prompt.id
    }
    return null
  }

  // Which group each top-level node goes to, in transcript order.
  const groups = new Map<string, Group>()
  const ownerOf = new Map<TranscriptNode, string>()
  let firstPromptSeq = Number.POSITIVE_INFINITY
  for (const prompt of ranPrompts) firstPromptSeq = Math.min(firstPromptSeq, prompt.seq)

  for (const node of nodes) {
    if (node.kind === 'prompt' || node.kind === 'compactContext') continue
    let owner = nodeTurnId(node) ?? legacyOwner(node)
    // Old rows above the first prompt in the window: the tail of a turn whose
    // prompt has not loaded. Grouped rather than strewn about loose, like a
    // turn named by `turnId` would be.
    if (owner === null && node.seq < firstPromptSeq) owner = HEAD
    if (owner === null) continue
    ownerOf.set(node, owner)
    let group = groups.get(owner)
    if (!group) {
      group = { id: owner, nodes: [] }
      groups.set(owner, group)
    }
    group.nodes.push(node)
  }

  // A turn that has started (or ended) but written nothing yet still gets a
  // block: "Working" from the moment a worker claims the prompt, and a turn
  // stopped before its first step keeps the header that says why.
  for (const prompt of prompts) {
    const turn = turnsById.get(prompt.id)
    if (!turn || groups.has(prompt.id)) continue
    if (turn.startedAt || turn.endedAt) groups.set(prompt.id, { id: prompt.id, nodes: [] })
  }

  // Only one turn runs at a time, so only the newest one that started can be.
  let newestStartedId: string | null = null
  let newestStartedAt = Number.NEGATIVE_INFINITY
  for (const turn of turns) {
    const at = ms(turn.startedAt)
    if (at !== null && at >= newestStartedAt) {
      newestStartedAt = at
      newestStartedId = turn.id
    }
  }
  const sessionBusy = sessionStatus === 'running' || sessionStatus === 'queued'
  // The newest group by position, for legacy turns with nothing recorded.
  const lastGroupId = [...groups.keys()].at(-1) ?? null

  const gaps = gapsOf(input.messages, (turnId) => ms(turnsById.get(turnId)?.startedAt))
  const plan: PlanItem[] = []

  const blockFor = (group: Group): { block: WorkBlock | null; after: FeedItem[] } => {
    const turn = group.id === HEAD ? undefined : turnsById.get(group.id)
    let state: BlockState
    if (turn?.endedAt) {
      // `?? 'finished'`: the stream lets through an outcome a newer backend
      // added (streamed-message.ts), and not knowing it is no reason to
      // call the turn a failure.
      state = (turn.outcome && OUTCOME_STATE[turn.outcome]) ?? 'finished'
    } else if (turn?.startedAt) {
      state = sessionBusy && turn.id === newestStartedId ? 'running' : 'finished'
    } else {
      // Nothing recorded (an old row, or a backend from before turns were
      // reported): running only if this is the newest work and the session
      // says something is running.
      state = sessionStatus === 'running' && group.id === lastGroupId ? 'running' : 'finished'
      if (state === 'finished' && group.nodes.some(isFailedResult)) state = 'failed'
    }
    const live = state === 'running'

    const grouped = new Set<string>()
    collectGrouped(group.nodes, grouped)
    const ctx: StepContext = {
      live,
      workingDir,
      gapMs: (id) => gaps.get(id) ?? null,
      grouped,
    }

    const answers = group.nodes.filter(
      (n): n is Extract<TranscriptNode, { kind: 'answer' }> => n.kind === 'answer',
    )
    // The reply that closes the turn. An earlier one — a turn the engine ran
    // more than once — is part of the work, and listed as what it said.
    const final = answers.at(-1) ?? null

    const steps: Step[] = []
    const after: FeedItem[] = []
    for (const node of group.nodes) {
      if (node === final) {
        after.push({ kind: 'node', key: node.id, node })
        continue
      }
      if (isAlert(node)) {
        after.push({
          kind: 'alert',
          key: node.id,
          tone: node.message.type === 'error' ? 'error' : 'notice',
          text: alertText(node),
          createdAt: node.createdAt,
        })
        continue
      }
      if (node.kind === 'answer') {
        steps.push({
          id: node.id,
          kind: 'text',
          label: { key: 'said', target: node.text.split('\n')[0]?.trim() ?? '' },
          status: 'ok',
          meta: null,
          file: null,
          createdAt: node.createdAt,
          model: node.model,
          body: { kind: 'text', text: node.text },
          signature: `text|${node.text.length}`,
        })
        continue
      }
      steps.push(...stepsOf(node, ctx))
    }

    const touched = foldPlan(steps, plan)
    const complete = group.id !== HEAD && promptIds.has(group.id)

    // A finished turn that did nothing worth listing — a Talk reply, say —
    // gets no block: an empty "Worked for 2s" above the answer says nothing.
    // Anything that ended badly keeps one, since its header is where the
    // reason is. So does one still running, however little it has done yet.
    if (steps.length === 0 && state === 'finished') {
      return { block: null, after }
    }

    // A recorded turn is taken at its word: one that never started (a prompt
    // the reconciler gave up on while it waited) has no duration to show, and
    // the time it sat in the queue is not one. Only an old row with nothing
    // recorded is estimated — from the prompt's own time, which misses at most
    // a queue wait, where the first step would miss everything before it.
    const lastNode = group.nodes.at(-1)
    const startedAt = turn
      ? turn.startedAt
      : (promptById.get(group.id)?.createdAt ?? group.nodes[0]?.createdAt ?? null)
    const endedAt = turn
      ? turn.endedAt
      : state === 'running'
        ? null
        : (final?.createdAt ?? lastNode?.createdAt ?? null)

    return {
      block: {
        id: group.id,
        complete,
        state,
        outcome: turn?.outcome ?? null,
        detail: turn?.detail ?? null,
        startedAt,
        endedAt,
        steps,
        stats: statsOf(steps),
        current: currentOf(steps),
        plan: touched ? planOf(plan) : null,
      },
      after,
    }
  }

  const feed: FeedItem[] = []
  const emitted = new Set<string>()
  const emitGroup = (id: string) => {
    if (emitted.has(id)) return
    emitted.add(id)
    const group = groups.get(id)
    const steered = steeredByHost.get(id) ?? []
    if (!group && steered.length === 0) return
    const { block, after } = group ? blockFor(group) : { block: null, after: [] as FeedItem[] }
    if (block) feed.push({ kind: 'block', key: `block:${block.id}`, block })
    // Sorted in with the answer and the alerts by `seq`, below: a message the
    // reader added mid-turn reads before the answer that follows it.
    for (const prompt of steered) after.push({ kind: 'node', key: prompt.id, node: prompt })
    // In the order they were written: a notice about the next attempt comes
    // after the answer it follows, an error before nothing.
    after.sort((a, b) => seqOfItem(a) - seqOfItem(b))
    feed.push(...after)
    if (input.jiraTurns?.has(id)) feed.push({ kind: 'jira', key: `jira:${id}`, turnId: id })
  }
  const seqOf = new Map(nodes.map((n) => [n.id, n.seq]))
  const seqOfItem = (item: FeedItem): number =>
    item.kind === 'block' ? -1 : (seqOf.get(item.key) ?? Number.MAX_SAFE_INTEGER)

  for (const node of nodes) {
    if (node.kind === 'compactContext') {
      feed.push({ kind: 'node', key: node.id, node })
      continue
    }
    if (node.kind === 'prompt') {
      if (node.steeredIntoId !== null) {
        // Comes out with its host's group (see `emitGroup`), which is already
        // out by now — unless the host's own prompt is above the window, where
        // the group has not been asked for yet and this is the first thing
        // that names it.
        if (!promptIds.has(node.steeredIntoId)) emitGroup(node.steeredIntoId)
        continue
      }
      feed.push({ kind: 'node', key: node.id, node })
      emitGroup(node.id)
      continue
    }
    const owner = ownerOf.get(node)
    if (owner !== undefined) {
      // A turn whose prompt is in the window comes out right under it; one
      // whose prompt is not comes out where its first node is — the top.
      if (!promptIds.has(owner)) emitGroup(owner)
      continue
    }
    // Written outside any turn and not before the first prompt: shown as it
    // always was, on its own.
    if (isAlert(node)) {
      feed.push({
        kind: 'alert',
        key: node.id,
        tone: node.message.type === 'error' ? 'error' : 'notice',
        text: alertText(node),
        createdAt: node.createdAt,
      })
      continue
    }
    feed.push({ kind: 'node', key: node.id, node })
  }
  return feed
}
