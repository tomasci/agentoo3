// What the draft says while the agent works: one short line per step, read off
// the transcript messages the worker already publishes.
//
// The web UI summarizes the same messages for its collapsed rows (the backend's
// sessions/titles.ts, and the tool-input view in the frontend), but neither
// fits a chat bubble: titles.ts names the tools without their arguments, and
// the frontend renders arguments in full. So this keeps titles.ts's rules for
// *which* messages matter (a subagent's own chatter is not a step of this
// turn; the delegation call that started it is) and adds the one argument that
// says what a tool call is actually doing.

import { displayAgent } from '@/features/sessions/titles'
import { escapeHtml, truncateText } from './format'

/** The parts of a published transcript message a step is read from. */
export interface StepSource {
  type: string
  parentToolUseId: string | null
  payload: unknown
}

/** How many lines the draft keeps. Older steps scroll off the top. */
export const DRAFT_LINES = 6

/** One line's width. A draft is a glance, not a log. */
const MAX_LINE = 100

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()

/** The end of a path, which is the part that tells files apart. */
function tailOfPath(path: string): string {
  if (path.length <= 48) return path
  const parts = path.split('/').filter(Boolean)
  return `…/${parts.slice(-2).join('/')}`
}

/** `mcp__playwright__browser_click` reads better as `browser_click`. */
const toolLabel = (name: string): string =>
  name.startsWith('mcp__') ? (name.split('__').pop() ?? name) : name

const ICONS: Record<string, string> = {
  Bash: '⚡',
  Read: '📖',
  Edit: '✏️',
  MultiEdit: '✏️',
  Write: '✏️',
  NotebookEdit: '✏️',
  Grep: '🔎',
  Glob: '🔎',
  Task: '🤖',
  Agent: '🤖',
  WebFetch: '🌐',
  WebSearch: '🌐',
  TodoWrite: '📝',
}

/** A tool call as one line: what it is, and the one argument that says what it is doing. */
export function toolLine(name: string, input: unknown): string {
  const args = isRecord(input) ? input : {}
  const icon = ICONS[name] ?? '🔧'

  if (name === 'Task' || name === 'Agent') {
    const who = text(args.subagent_type)
    const what = text(args.description) ?? text(args.prompt)
    const label = who && what ? `${displayAgent(who)}: ${what}` : (what ?? who ?? name)
    return truncateText(`${icon} ${oneLine(label)}`, MAX_LINE)
  }

  let argument: string | undefined
  switch (name) {
    case 'Bash':
      argument = text(args.command) ?? text(args.description)
      break
    case 'Read':
    case 'Edit':
    case 'MultiEdit':
    case 'Write': {
      const path = text(args.file_path)
      argument = path && tailOfPath(path)
      break
    }
    case 'NotebookEdit': {
      const path = text(args.notebook_path)
      argument = path && tailOfPath(path)
      break
    }
    case 'Grep': {
      const pattern = text(args.pattern)
      argument = pattern && `“${pattern}”`
      break
    }
    case 'Glob':
      argument = text(args.pattern)
      break
    case 'WebFetch':
      argument = text(args.url)
      break
    case 'WebSearch':
      argument = text(args.query)
      break
  }
  const label = argument ? `${toolLabel(name)} ${oneLine(argument)}` : toolLabel(name)
  return truncateText(`${icon} ${label}`, MAX_LINE)
}

function contentBlocks(payload: unknown): Record<string, unknown>[] {
  if (!isRecord(payload) || !isRecord(payload.message)) return []
  const content = payload.message.content
  return Array.isArray(content) ? content.filter(isRecord) : []
}

/**
 * The draft lines for one transcript message; empty when it is not a step.
 *
 * A step is something the main thread did: a tool call, a summary of a run of
 * them, or the agent saying what it is about to do. A message from inside a
 * subagent (`parentToolUseId` set) is skipped: the delegation call that started
 * it already has its line, and a subagent can produce hundreds.
 */
export function stepLinesOf(message: StepSource): string[] {
  if (message.parentToolUseId) return []

  if (message.type === 'tool_use_summary') {
    const summary = isRecord(message.payload) ? text(message.payload.summary) : undefined
    return summary ? [truncateText(`✅ ${oneLine(summary)}`, MAX_LINE)] : []
  }

  if (message.type !== 'assistant') return []

  const lines: string[] = []
  for (const block of contentBlocks(message.payload)) {
    if (block.type === 'tool_use') {
      lines.push(toolLine(text(block.name) ?? 'tool', block.input))
    } else if (block.type === 'text') {
      const said = text(block.text)
      if (said) lines.push(truncateText(`💬 ${oneLine(said)}`, MAX_LINE))
    }
  }
  return lines
}

/** Appends `added` to `lines`, dropping a line that repeats the one before it
 * and keeping the newest DRAFT_LINES. */
export function appendSteps(lines: readonly string[], added: readonly string[]): string[] {
  const next = [...lines]
  for (const line of added) {
    if (next[next.length - 1] !== line) next.push(line)
  }
  return next.slice(-DRAFT_LINES)
}

/** The draft body for `lines`, escaped for parse_mode HTML. Empty while there
 * are no steps, which Telegram shows as its own "Thinking…". */
export function renderDraft(lines: readonly string[]): string {
  return lines.map(escapeHtml).join('\n')
}
