import type { ToolCall, ToolResult, TranscriptNode } from './transcript'
import { modelOf, textOf, thinkingOf, toolCallsOf } from './transcript'

/**
 * One row of a work block's trace: a single thing the agent did.
 *
 * Read off the same transcript tree `buildTranscript` makes, but cut finer —
 * that tree has one node per *message*, and a message can carry several tool
 * calls at once, which the trace shows as one row each. Every number on a row
 * is read from what the SDK recorded (the tool's own structured result, the
 * call's arguments), never estimated: where the data is not there, the row
 * simply shows less.
 *
 * Payloads are `unknown` on the wire, so every field here is read defensively
 * and a shape this does not recognise degrades to a row with no meta, never a
 * throw.
 */

export type StepKind =
  | 'command'
  | 'test'
  | 'read'
  | 'search'
  | 'edit'
  | 'write'
  | 'web'
  | 'plan'
  | 'agent'
  | 'shell'
  | 'skill'
  | 'tool'
  | 'thinking'
  | 'text'

/** `unknown`: no result was recorded and the turn is over — an answer that
 * fell outside the loaded window, or a call cut off by a stop. Shown as
 * neither a success nor a failure. */
export type StepStatus = 'running' | 'ok' | 'error' | 'unknown'

/**
 * The i18n key under `sessions.work.step` a row's label renders through,
 * with `target` as its one interpolation: `read` + `src/app.ts` is "Read
 * src/app.ts". Kept as a key rather than a finished string so the model stays
 * pure and the words stay in the locale files.
 */
export type StepLabelKey =
  | 'command'
  | 'read'
  | 'grep'
  | 'glob'
  | 'edit'
  | 'write'
  | 'create'
  | 'fetch'
  | 'webSearch'
  | 'plan'
  | 'taskCreate'
  | 'taskUpdate'
  | 'skill'
  | 'agent'
  | 'pendingAgent'
  | 'shell'
  | 'tool'
  | 'thought'
  | 'said'
  | 'raw'

export type StepMeta =
  | { kind: 'diff'; added: number; removed: number }
  | { kind: 'lines'; count: number }
  | { kind: 'files'; count: number }
  | { kind: 'matches'; count: number }
  | { kind: 'exit'; code: number | null }
  | { kind: 'tests'; passed: boolean }
  | { kind: 'duration'; ms: number }
  | { kind: 'plan'; done: number; total: number }
  | { kind: 'agent'; name: string }

export type StepBody =
  | { kind: 'tool'; call: ToolCall; result: ToolResult | null }
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'task'; node: Extract<TranscriptNode, { kind: 'task' }>; steps: Step[] }
  /** A message in a shape none of the above reads: its payload, verbatim. */
  | { kind: 'raw'; payload: unknown }

export interface Step {
  /** Stable across rebuilds — the tool_use id, a task node's own id, or the
   * message id plus the block's index — so an open row stays open while the
   * trace around it grows. */
  id: string
  kind: StepKind
  label: { key: StepLabelKey; target: string }
  status: StepStatus
  meta: StepMeta | null
  /** The file an edit or write changed, for the block's "N files"; null for
   * anything else, and for a write that failed. */
  file: string | null
  createdAt: string
  /** The model behind the message this step came from — per message, since a
   * subagent can run on a different one. Null for a delegation's own row. */
  model: string | null
  body: StepBody
  /** Changes whenever anything the collapsed row shows changes. The row is
   * memoised on this rather than on `body`, which is a fresh object on every
   * rebuild even when nothing about it moved. */
  signature: string
}

/** What a step builder needs from outside the one node it is looking at. */
export interface StepContext {
  /** Whether the turn is still running: a call with no result yet is then
   * in flight rather than lost. */
  live: boolean
  /** The directory the agent works in, stripped off the front of absolute
   * paths so a row says `src/app.ts`, not the worktree it lives under. */
  workingDir: string | null
  /** How long before a message its own thread's previous message landed,
   * in ms — what "Thought for 4s" is read from. */
  gapMs: (messageId: string) => number | null
  /** tool_use ids that have a delegation group of their own, so the call
   * that spawned it is not listed a second time beside it. */
  grouped: ReadonlySet<string>
}

type Record_ = Record<string, unknown>

const isRecord = (value: unknown): value is Record_ =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined

const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()

/** Long enough for any real command or path; a label is one truncated line
 * anyway, and this only bounds what React has to carry around. */
const MAX_TARGET = 300

const target = (value: string): string => {
  const line = oneLine(value)
  return line.length > MAX_TARGET ? `${line.slice(0, MAX_TARGET)}…` : line
}

/** `/opt/…/worktree/src/app.ts` -> `src/app.ts` when it is under `workingDir`. */
export function displayPath(path: string, workingDir: string | null): string {
  if (workingDir) {
    const root = workingDir.endsWith('/') ? workingDir : `${workingDir}/`
    if (path.startsWith(root)) return path.slice(root.length)
    if (path === workingDir) return '.'
  }
  return path
}

/** `mcp__playwright__browser_click` reads as `browser_click`. */
const toolName = (name: string): string =>
  name.startsWith('mcp__') ? (name.split('__').pop() ?? name) : name

/** The delegation tools: `Agent` today, `Task` in older transcripts. */
const isSpawn = (name: string) => name === 'Agent' || name === 'Task'

const countLines = (text: string): number => {
  if (text === '') return 0
  const lines = text.split('\n')
  // A trailing newline ends the last line, it does not start another.
  return lines.at(-1) === '' ? lines.length - 1 : lines.length
}

/**
 * A command that runs a test suite, by the runner it names. A guess by
 * construction — there is no "this is a test" flag anywhere in the data — so
 * it only ever decides the label of a row ("passed"/"failed" instead of an
 * exit code) and the block's "tests passing", never a status.
 */
const TEST_COMMAND =
  /(^|[\s;&|(])(bunx?\s+(run\s+)?test|npm\s+(run\s+)?test|pnpm\s+(run\s+)?test|yarn\s+(run\s+)?test|npx\s+(vitest|jest|playwright\s+test)|vitest|jest|pytest|py\.test|go\s+test|cargo\s+(nextest|test)|rspec|phpunit|mix\s+test|dotnet\s+test|(\.\/)?gradlew?\s+test|mvn\s+test|make\s+test|tox)\b/

export const isTestCommand = (command: string): boolean => TEST_COMMAND.test(command)

/** Claude Code reports a failed Bash call as "Exit code N" on the result's
 * first line; null when the failure carries no code (a timeout, a kill). */
function exitCodeOf(text: string): number | null {
  const match = /^Exit code (\d+)/.exec(text.trimStart())
  return match ? Number(match[1]) : null
}

/** Added/removed line counts from a `structuredPatch` (Edit, MultiEdit,
 * Write): each hunk's lines carry a `+`, `-` or ` ` prefix. Null when there is
 * no patch to count, which is not the same as a patch that changed nothing. */
function patchCounts(structured: unknown): { added: number; removed: number } | null {
  if (!isRecord(structured) || !Array.isArray(structured.structuredPatch)) return null
  let added = 0
  let removed = 0
  for (const hunk of structured.structuredPatch) {
    if (!isRecord(hunk) || !Array.isArray(hunk.lines)) continue
    for (const line of hunk.lines) {
      if (typeof line !== 'string') continue
      if (line.startsWith('+')) added++
      else if (line.startsWith('-')) removed++
    }
  }
  return { added, removed }
}

/** The same counts off the call's own arguments, for a result that carries
 * no patch: what the agent asked to replace, and with what. */
function editCounts(input: Record_): { added: number; removed: number } | null {
  const oldString = typeof input.old_string === 'string' ? input.old_string : undefined
  const newString = typeof input.new_string === 'string' ? input.new_string : undefined
  if (oldString !== undefined && newString !== undefined) {
    return { added: countLines(newString), removed: countLines(oldString) }
  }
  if (Array.isArray(input.edits)) {
    let added = 0
    let removed = 0
    for (const edit of input.edits) {
      if (!isRecord(edit)) continue
      if (typeof edit.new_string === 'string') added += countLines(edit.new_string)
      if (typeof edit.old_string === 'string') removed += countLines(edit.old_string)
    }
    return { added, removed }
  }
  return null
}

function diffMeta(counts: { added: number; removed: number } | null): StepMeta | null {
  return counts ? { kind: 'diff', added: counts.added, removed: counts.removed } : null
}

const PLAN_STATUSES = ['pending', 'in_progress', 'completed'] as const
export type PlanStatus = (typeof PLAN_STATUSES)[number]

export interface PlanItem {
  id: string | null
  label: string
  activeForm: string | null
  status: PlanStatus
}

const planStatusOf = (value: unknown): PlanStatus =>
  PLAN_STATUSES.includes(value as PlanStatus) ? (value as PlanStatus) : 'pending'

/** A TodoWrite call's whole list, or null when its input is not one. */
export function todosOf(input: unknown): PlanItem[] | null {
  if (!isRecord(input) || !Array.isArray(input.todos)) return null
  return input.todos.filter(isRecord).map((todo) => ({
    id: null,
    label: str(todo.content) ?? '',
    activeForm: str(todo.activeForm) ?? null,
    status: planStatusOf(todo.status),
  }))
}

function toolStatus(result: ToolResult | null, live: boolean): StepStatus {
  if (result) return result.isError ? 'error' : 'ok'
  return live ? 'running' : 'unknown'
}

/** One tool call, as a row. */
export function toolStep(
  call: ToolCall,
  result: ToolResult | null,
  createdAt: string,
  ctx: StepContext,
  model: string | null = null,
): Step {
  const input = isRecord(call.input) ? call.input : {}
  const structured = result?.structured
  const status = toolStatus(result, ctx.live)
  const path = (value: unknown) => {
    const raw = str(value)
    return raw ? displayPath(raw, ctx.workingDir) : ''
  }

  let kind: StepKind = 'tool'
  let label: Step['label'] = { key: 'tool', target: toolName(call.name) }
  let meta: StepMeta | null = null
  let file: string | null = null

  switch (call.name) {
    case 'Bash': {
      const command = str(input.command) ?? str(input.description) ?? ''
      const test = isTestCommand(command)
      kind = test ? 'test' : 'command'
      label = { key: 'command', target: target(command) }
      if (result?.isError) {
        meta = test
          ? { kind: 'tests', passed: false }
          : { kind: 'exit', code: exitCodeOf(result.text) }
      } else if (result && test) {
        meta = { kind: 'tests', passed: true }
      }
      break
    }
    case 'Read': {
      kind = 'read'
      label = { key: 'read', target: path(input.file_path) }
      const file = isRecord(structured) && isRecord(structured.file) ? structured.file : null
      const lines = num(file?.numLines)
      if (lines !== undefined) meta = { kind: 'lines', count: lines }
      else if (result && !result.isError) meta = { kind: 'lines', count: countLines(result.text) }
      break
    }
    case 'Grep': {
      kind = 'search'
      const pattern = str(input.pattern) ?? ''
      const where = path(input.path)
      label = { key: 'grep', target: target(where ? `"${pattern}" ${where}` : `"${pattern}"`) }
      if (isRecord(structured)) {
        const mode = structured.mode
        const lines = num(structured.numLines)
        const matches = num(structured.numMatches)
        const files = num(structured.numFiles)
        if (mode === 'content' && lines !== undefined) meta = { kind: 'lines', count: lines }
        else if (mode === 'count' && matches !== undefined)
          meta = { kind: 'matches', count: matches }
        else if (files !== undefined) meta = { kind: 'files', count: files }
      }
      break
    }
    case 'Glob': {
      kind = 'search'
      label = { key: 'glob', target: target(str(input.pattern) ?? '') }
      const files = isRecord(structured) ? num(structured.numFiles) : undefined
      if (files !== undefined) meta = { kind: 'files', count: files }
      break
    }
    case 'Edit':
    case 'MultiEdit': {
      kind = 'edit'
      label = { key: 'edit', target: path(input.file_path) }
      meta = diffMeta(patchCounts(structured) ?? editCounts(input))
      if (status !== 'error') file = label.target || null
      break
    }
    case 'Write': {
      kind = 'write'
      const created = isRecord(structured) && structured.type === 'create'
      label = { key: created ? 'create' : 'write', target: path(input.file_path) }
      const content = typeof input.content === 'string' ? input.content : undefined
      // A create's patch is empty on some versions; its content is the diff.
      const counts = patchCounts(structured)
      meta = diffMeta(
        counts && (counts.added > 0 || counts.removed > 0 || !created)
          ? counts
          : content !== undefined
            ? { added: countLines(content), removed: 0 }
            : counts,
      )
      if (status !== 'error') file = label.target || null
      break
    }
    case 'NotebookEdit': {
      kind = 'edit'
      label = { key: 'edit', target: path(input.notebook_path) }
      if (status !== 'error') file = label.target || null
      break
    }
    case 'WebFetch':
      kind = 'web'
      label = { key: 'fetch', target: target(str(input.url) ?? '') }
      break
    case 'WebSearch':
      kind = 'web'
      label = { key: 'webSearch', target: target(str(input.query) ?? '') }
      break
    case 'TodoWrite': {
      kind = 'plan'
      label = { key: 'plan', target: '' }
      const todos = todosOf(input)
      if (todos && todos.length > 0) {
        meta = {
          kind: 'plan',
          done: todos.filter((t) => t.status === 'completed').length,
          total: todos.length,
        }
      }
      break
    }
    case 'TaskCreate':
      kind = 'plan'
      label = { key: 'taskCreate', target: target(str(input.subject) ?? '') }
      break
    case 'TaskUpdate': {
      kind = 'plan'
      const id = str(input.taskId) ?? (num(input.taskId) !== undefined ? String(input.taskId) : '')
      const newStatus = str(input.status)
      label = {
        key: 'taskUpdate',
        target: target([id && `#${id}`, str(input.subject), newStatus].filter(Boolean).join(' ')),
      }
      break
    }
    case 'Skill':
      kind = 'skill'
      label = { key: 'skill', target: target(str(input.skill) ?? str(input.command) ?? '') }
      break
    default: {
      if (isSpawn(call.name)) {
        kind = 'agent'
        const who = str(input.subagent_type)
        label = {
          key: 'agent',
          target: target(str(input.description) ?? str(input.prompt) ?? who ?? call.name),
        }
        if (who) meta = { kind: 'agent', name: who.replace(/^agentoo:/, '') }
        break
      }
      // Anything else — an MCP tool, a tool added after this was written:
      // its name, and the one short string argument most likely to say what
      // it was pointed at, when there is an obvious one.
      const hint = ['url', 'query', 'path', 'file_path', 'pattern', 'command', 'name']
        .map((key) => str(input[key]))
        .find((value) => value !== undefined)
      label = {
        key: 'tool',
        target: target(hint ? `${toolName(call.name)} ${hint}` : toolName(call.name)),
      }
    }
  }

  return {
    id: call.id,
    kind,
    label,
    status,
    meta,
    file,
    createdAt,
    model,
    body: { kind: 'tool', call, result },
    signature: `${status}|${metaSignature(meta)}|${label.key}:${label.target}`,
  }
}

function metaSignature(meta: StepMeta | null): string {
  if (!meta) return ''
  return Object.values(meta).join(':')
}

/** The first line of what the agent said, for a row that holds it all. */
function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim() !== '') ?? ''
  // Markdown emphasis and heading marks only get in the way of a one-line
  // preview; the opened row renders the real thing.
  return target(line.replace(/^#+\s*/, '').replace(/[*_`]/g, ''))
}

/**
 * Every row one transcript node contributes, in order. An assistant message
 * gives one row per block it carries (thinking, text, each tool call); a
 * delegation gives one row that holds its own steps. A node that is not work
 * — a turn's bookkeeping result, the CLI's own summary of calls already
 * listed — gives none.
 */
export function stepsOf(node: TranscriptNode, ctx: StepContext): Step[] {
  if (node.kind === 'task') return [taskStep(node, ctx)]
  if (node.kind !== 'event') return []

  const { message } = node
  if (message.type !== 'assistant') return []
  const model = modelOf(message)

  const steps: Step[] = []
  const content = ((message.payload ?? {}) as { message?: { content?: unknown } }).message?.content
  const blocks = Array.isArray(content) ? content : []
  const calls = toolCallsOf(message)
  let callIndex = 0
  let hadToolCall = false

  blocks.forEach((block, index) => {
    if (!isRecord(block)) return
    if (block.type === 'thinking') {
      const text = typeof block.thinking === 'string' ? block.thinking : ''
      if (text.trim() === '') return
      const gap = ctx.gapMs(message.id)
      const meta: StepMeta | null = gap !== null ? { kind: 'duration', ms: gap } : null
      steps.push({
        id: `${message.id}:${index}`,
        kind: 'thinking',
        label: { key: 'thought', target: '' },
        status: 'ok',
        meta,
        file: null,
        createdAt: message.createdAt,
        model,
        body: { kind: 'thinking', text },
        signature: `thinking|${metaSignature(meta)}`,
      })
      return
    }
    if (block.type === 'text') {
      const text = typeof block.text === 'string' ? block.text : ''
      if (text.trim() === '') return
      steps.push({
        id: `${message.id}:${index}`,
        kind: 'text',
        label: { key: 'said', target: firstLine(text) },
        status: 'ok',
        meta: null,
        file: null,
        createdAt: message.createdAt,
        model,
        body: { kind: 'text', text },
        signature: `text|${text.length}`,
      })
      return
    }
    if (block.type === 'tool_use') {
      // Recognised even when it adds no row of its own: a call whose
      // delegation group already shows it is not an unreadable message.
      hadToolCall = true
      const call = calls[callIndex++]
      if (!call || ctx.grouped.has(call.id)) return
      steps.push(toolStep(call, node.results[call.id] ?? null, message.createdAt, ctx, model))
    }
  })

  // A message whose content is not a block array (an unusual shape, or an
  // older payload) still has whatever `textOf`/`thinkingOf` can read off it.
  if (blocks.length === 0) {
    const text = textOf(message)
    const thinking = thinkingOf(message)
    if (thinking) {
      steps.push({
        id: `${message.id}:thinking`,
        kind: 'thinking',
        label: { key: 'thought', target: '' },
        status: 'ok',
        meta: null,
        file: null,
        createdAt: message.createdAt,
        model,
        body: { kind: 'thinking', text: thinking },
        signature: 'thinking|',
      })
    }
    if (text) {
      steps.push({
        id: `${message.id}:text`,
        kind: 'text',
        label: { key: 'said', target: firstLine(text) },
        status: 'ok',
        meta: null,
        file: null,
        createdAt: message.createdAt,
        model,
        body: { kind: 'text', text },
        signature: `text|${text.length}`,
      })
    }
  }
  // The backend titled this message — it judged it worth a row — but nothing
  // above could read it. Its payload is shown as it is rather than dropped:
  // a last resort, as it always was, not the normal case.
  if (steps.length === 0 && !hadToolCall && message.title) {
    steps.push({
      id: `${message.id}:raw`,
      kind: 'tool',
      label: { key: 'raw', target: target(message.title) },
      status: 'ok',
      meta: null,
      file: null,
      createdAt: message.createdAt,
      model,
      body: { kind: 'raw', payload: message.payload },
      signature: 'raw',
    })
  }
  return steps
}

const TASK_STATUS: Record<Extract<TranscriptNode, { kind: 'task' }>['status'], StepStatus> = {
  running: 'running',
  completed: 'ok',
  failed: 'error',
  killed: 'error',
}

function taskStep(node: Extract<TranscriptNode, { kind: 'task' }>, ctx: StepContext): Step {
  const steps = node.children.flatMap((child) => stepsOf(child, ctx))
  // A group this never heard the end of is only running while the turn is.
  const status: StepStatus =
    node.status === 'running' && !ctx.live ? 'unknown' : TASK_STATUS[node.status]
  const shell = node.agent === 'shell'
  const label: Step['label'] = shell
    ? { key: 'shell', target: target(node.command ?? node.title) }
    : node.agent || node.title
      ? { key: 'agent', target: target(node.title || node.agent) }
      : { key: 'pendingAgent', target: '' }
  const meta: StepMeta | null = !shell && node.agent ? { kind: 'agent', name: node.agent } : null
  const childSignature = steps.map((s) => s.status[0]).join('')
  return {
    id: node.id,
    kind: shell ? 'shell' : 'agent',
    label,
    status,
    meta,
    file: null,
    createdAt: node.createdAt,
    model: null,
    body: { kind: 'task', node, steps },
    signature: `${status}|${metaSignature(meta)}|${label.key}:${label.target}|${node.progress ?? ''}|${steps.length}:${childSignature}|${node.prompt ? 1 : 0}`,
  }
}

/** Every step, nested ones included, depth first in order. */
export function flattenSteps(steps: readonly Step[]): Step[] {
  const out: Step[] = []
  const walk = (list: readonly Step[]) => {
    for (const step of list) {
      out.push(step)
      if (step.body.kind === 'task') walk(step.body.steps)
    }
  }
  walk(steps)
  return out
}
