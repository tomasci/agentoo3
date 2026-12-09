// Atlassian Document Format (ADF) to Markdown.
//
// Jira Cloud's v3 API returns a description or a comment as a JSON tree, not
// text. The agent reads Markdown, so this walks the tree and writes it out. Pure:
// no I/O, and the same tree always gives the same bytes, which is what lets an
// unchanged Jira task produce an identical file (and so be recognised as one the
// session already has, see issues.ts).
//
// The input is Jira's, written by anyone on the team, and read here as untrusted
// JSON: every access is guarded, an unknown node renders as its children (or its
// text) instead of throwing, and nothing in the tree is ever executed or fetched.
// A task that renders badly must not be a task that cannot be attached.
//
// Plain text is escaped as little as will do. A description full of `\_` and
// `\[` reads worse to the model than the original, so only what would change
// the structure is escaped: emphasis markers, backticks, a `<` that could open a
// tag, and anything at the start of a line that would turn a paragraph into a
// heading, a quote or a rule.

interface AdfNode {
  type?: unknown
  text?: unknown
  attrs?: unknown
  marks?: unknown
  content?: unknown
}

export interface AdfOptions {
  /** Added to every heading's level (capped at 6). A description sits under the
   * document's own `## Description`, so its `# Heading` must not outrank that. */
  headingOffset?: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const attrsOf = (node: AdfNode): Record<string, unknown> => (isRecord(node.attrs) ? node.attrs : {})

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

/** `value` if it is an address worth linking to. The description is another
 * person's, and the text this makes is shown in the app as well as read by the
 * agent: a `javascript:` or `data:` target is not a link anyone meant to offer. */
const linkable = (value: unknown): string | undefined => {
  const url = str(value)
  return url && /^(https?:\/\/|mailto:)/i.test(url) ? url : undefined
}

function childrenOf(node: AdfNode): AdfNode[] {
  return Array.isArray(node.content) ? node.content.filter(isRecord) : []
}

/** Nodes that live inside a line of text; everything else is a block. */
const INLINE_TYPES = new Set([
  'text',
  'hardBreak',
  'mention',
  'emoji',
  'inlineCard',
  'date',
  'status',
  'mediaInline',
  'inlineExtension',
])

const isInline = (node: AdfNode): boolean => INLINE_TYPES.has(String(node.type))

const LIST_TYPES = new Set(['bulletList', 'orderedList', 'taskList', 'decisionList'])

// --- escaping --------------------------------------------------------------------

/** What would change the meaning of plain text in the middle of a line. */
function escapeInline(text: string): string {
  return (
    text
      // A backslash only matters before punctuation, where it would swallow the
      // next character as an escape. `C:\temp` is left alone.
      .replace(/\\(?=[!-/:-@[-`{-~])/g, '\\\\')
      .replace(/[*`]/g, '\\$&')
      // Underscores are emphasis only at a word edge; `snake_case` is not.
      .replace(/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, '\\_')
      .replace(/~~/g, '\\~\\~')
      // `<` opens an HTML tag or an autolink only before one of these.
      .replace(/<(?=[A-Za-z/!?])/g, '\\<')
  )
}

/** One line of a paragraph with whatever would make it start a different kind of
 * block made harmless: a heading, a quote, a rule (or the underline that turns
 * the line above it into a heading). Applied to each line of the finished
 * paragraph, since a hard break starts a line as surely as the paragraph does.
 *
 * Lists are left alone on purpose. Someone who typed "- item" into a Jira
 * description meant a list, and reads it as one.
 */
function escapeLineStart(line: string): string {
  return line
    .replace(/^(\s*)(#{1,6})(?=\s|$)/, '$1\\$2')
    .replace(/^(\s*)>/, '$1\\>')
    .replace(/^(\s*)([-=_]{3,})\s*$/, (_, space: string, run: string) => `${space}\\${run}`)
}

// --- marks -----------------------------------------------------------------------

interface Mark {
  type: string
  attrs: Record<string, unknown>
}

function marksOf(node: AdfNode): Mark[] {
  if (!Array.isArray(node.marks)) return []
  return node.marks
    .filter(isRecord)
    .map((m) => ({ type: String(m.type), attrs: isRecord(m.attrs) ? m.attrs : {} }))
}

/** `inner` wrapped in `marker`, with any space at its edges moved outside: a
 * Markdown emphasis run cannot start or end with one, so `** bold **` is not bold. */
function wrapEmphasis(inner: string, marker: string): string {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)
  const [, lead = '', core = '', tail = ''] = match ?? []
  return core === '' ? inner : `${lead}${marker}${core}${marker}${tail}`
}

function codeSpan(text: string): string {
  // The fence is one backtick longer than the longest run inside the code.
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(longest + 1)
  // Padded when the code touches a fence, or has a space at both ends (which a
  // Markdown parser would strip as the padding it is).
  const pad =
    text.startsWith('`') || text.endsWith('`') || (/^ .* $/.test(text) && text.trim() !== '')
      ? ' '
      : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

function renderText(node: AdfNode): string {
  const raw = typeof node.text === 'string' ? node.text : ''
  if (raw === '') return ''
  const marks = marksOf(node)
  const has = (type: string) => marks.some((m) => m.type === type)
  const link = marks.find((m) => m.type === 'link')

  // Marks are applied in a fixed order, innermost first, whatever order the tree
  // lists them in: the same text with the same marks is the same bytes.
  let out = has('code') ? codeSpan(raw) : escapeInline(raw)
  if (has('em')) out = wrapEmphasis(out, '*')
  if (has('strong')) out = wrapEmphasis(out, '**')
  if (has('strike')) out = wrapEmphasis(out, '~~')
  const href = linkable(link?.attrs.href)
  if (href) {
    // Brackets in the label would end it early; parentheses in the address, a space
    // anywhere in it, would end the destination.
    const label = out.replace(/[[\]]/g, '\\$&')
    const target = /[\s()<>]/.test(href) ? `<${href.replace(/[<>]/g, encodeURIComponent)}>` : href
    out = `[${label}](${target})`
  }
  // underline, textColor, backgroundColor, subsup, alignment, indentation,
  // border: formatting with no Markdown form, and no loss of meaning without it.
  return out
}

// --- inline ----------------------------------------------------------------------

function mediaLabel(node: AdfNode): string {
  const a = attrsOf(node)
  return `[attachment: ${str(a.alt) ?? str(a.filename) ?? str(a.id) ?? str(a.url) ?? 'file'}]`
}

function renderDate(value: unknown): string {
  const ms = typeof value === 'string' ? Number(value) : value
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10)
}

function cardUrl(node: AdfNode): string | undefined {
  const a = attrsOf(node)
  const data = isRecord(a.data) ? a.data : {}
  return linkable(a.url) ?? linkable(data.url)
}

function renderInlineNode(node: AdfNode): string {
  const a = attrsOf(node)
  switch (node.type) {
    case 'text':
      return renderText(node)
    case 'hardBreak':
      // Two trailing spaces: a break in rendered Markdown, invisible in the raw text.
      return '  \n'
    case 'mention':
      return str(a.text) ?? '@someone'
    case 'emoji':
      return str(a.text) ?? str(a.shortName) ?? ''
    case 'inlineCard': {
      const url = cardUrl(node)
      return url ? `<${url}>` : (str((isRecord(a.data) ? a.data : {}).name) ?? '')
    }
    case 'date':
      return renderDate(a.timestamp)
    case 'status': {
      const label = str(a.text)
      return label ? `[${label}]` : ''
    }
    case 'mediaInline':
      return mediaLabel(node)
    default:
      // An inline node this does not know: its own text, or whatever it holds.
      return typeof node.text === 'string' ? node.text : renderInline(childrenOf(node))
  }
}

function renderInline(nodes: AdfNode[]): string {
  return nodes.map(renderInlineNode).join('')
}

// --- blocks ----------------------------------------------------------------------

/** Indents every line but the first, for a list item's continuation lines. */
function hang(text: string, width: number): string {
  const pad = ' '.repeat(width)
  return text
    .split('\n')
    .map((line, i) => (i === 0 || line === '' ? line : pad + line))
    .join('\n')
}

function quote(text: string): string {
  return text
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n')
}

function longestRun(text: string, char: string): number {
  let longest = 0
  let run = 0
  for (const c of text) {
    run = c === char ? run + 1 : 0
    longest = Math.max(longest, run)
  }
  return longest
}

interface Context {
  headingOffset: number
}

/**
 * A run of sibling nodes as blocks. Inline nodes met among blocks (a malformed
 * tree, or a container that holds text directly, like a task item) are gathered
 * into one paragraph rather than each becoming a block of its own.
 *
 * `tight` joins blocks with a single newline where one of them is a list, the
 * way a list item's own paragraph and its sub-list read, and otherwise with a
 * blank line.
 */
function renderBlocks(nodes: AdfNode[], ctx: Context, tight = false): string {
  const blocks: { text: string; list: boolean }[] = []
  let pending: AdfNode[] = []
  const flush = () => {
    if (pending.length === 0) return
    const text = paragraph(renderInline(pending))
    if (text !== '') blocks.push({ text, list: false })
    pending = []
  }
  for (const node of nodes) {
    if (isInline(node)) {
      pending.push(node)
      continue
    }
    flush()
    const text = renderBlock(node, ctx)
    if (text !== '') blocks.push({ text, list: LIST_TYPES.has(String(node.type)) })
  }
  flush()

  let out = ''
  blocks.forEach((block, i) => {
    if (i > 0) {
      const previous = blocks[i - 1]
      out += tight && (block.list || previous?.list) ? '\n' : '\n\n'
    }
    out += block.text
  })
  return out
}

/** A paragraph's inline text, trimmed, with each of its lines made unable to
 * start a heading, quote, list or rule. */
function paragraph(inline: string): string {
  const trimmed = inline.replace(/^[ \t\n]+|[ \t\n]+$/g, '')
  return trimmed === '' ? '' : trimmed.split('\n').map(escapeLineStart).join('\n')
}

function renderList(node: AdfNode, ctx: Context): string {
  const ordered = node.type === 'orderedList'
  const start = ordered ? attrsOf(node).order : undefined
  let n = typeof start === 'number' && Number.isInteger(start) && start >= 0 ? start : 1
  const items: string[] = []
  for (const child of childrenOf(node)) {
    if (child.type !== 'listItem') {
      // Not an item: a list this tree nests directly in another, say. Rendered
      // as the item it effectively is.
      const text = renderBlock(child, ctx)
      if (text !== '') items.push(ordered ? `${n++}. ${hang(text, 3)}` : `- ${hang(text, 2)}`)
      continue
    }
    const body = renderBlocks(childrenOf(child), ctx, true)
    // An empty bullet is a stray Enter in Jira's editor, not a point anyone made,
    // and it does not take a number.
    if (body === '') continue
    const marker = ordered ? `${n++}. ` : '- '
    items.push(`${marker}${hang(body, marker.length)}`)
  }
  return items.join('\n')
}

function renderTaskList(node: AdfNode, ctx: Context): string {
  const lines: string[] = []
  for (const child of childrenOf(node)) {
    if (child.type === 'taskList') {
      // ADF nests a task list beside the item it belongs under.
      const nested = renderTaskList(child, ctx)
      if (nested !== '')
        lines.push(
          nested
            .split('\n')
            .map((l) => `  ${l}`)
            .join('\n'),
        )
      continue
    }
    const done = attrsOf(child).state === 'DONE'
    const content = childrenOf(child)
    const body = content.every(isInline)
      ? paragraph(renderInline(content))
      : renderBlocks(content, ctx, true)
    lines.push(`- [${done ? 'x' : ' '}] ${hang(body, 6)}`)
  }
  return lines.join('\n')
}

function renderDecisionList(node: AdfNode, ctx: Context): string {
  return childrenOf(node)
    .map((item) => {
      const content = childrenOf(item)
      const body = content.every(isInline)
        ? paragraph(renderInline(content))
        : renderBlocks(content, ctx, true)
      return `- ${hang(body, 2)}`
    })
    .join('\n')
}

function renderCodeBlock(node: AdfNode): string {
  // A code block's children are plain text nodes; the text is the code.
  const code = childrenOf(node)
    .map((c) => (typeof c.text === 'string' ? c.text : ''))
    .join('')
    .replace(/\n$/, '')
  const language = str(attrsOf(node).language) ?? ''
  const fence = '`'.repeat(Math.max(3, longestRun(code, '`') + 1))
  return `${fence}${/^[\w+#.-]+$/.test(language) ? language : ''}\n${code}\n${fence}`
}

const PANEL_LABELS: Record<string, string> = {
  info: 'Info',
  note: 'Note',
  warning: 'Warning',
  error: 'Error',
  success: 'Success',
  tip: 'Tip',
}

function renderPanel(node: AdfNode, ctx: Context): string {
  const type = str(attrsOf(node).panelType)
  const label = (type && PANEL_LABELS[type]) ?? 'Note'
  const body = renderBlocks(childrenOf(node), ctx)
  return quote(body === '' ? `**${label}:**` : `**${label}:** ${body}`)
}

/** A table cell on one line: its blocks joined by spaces, pipes escaped. */
function cellText(node: AdfNode, ctx: Context): string {
  return renderBlocks(childrenOf(node), ctx, true)
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\|/g, '\\|')
    .trim()
}

function renderTable(node: AdfNode, ctx: Context): string {
  const rows = childrenOf(node)
    .filter((row) => row.type === 'tableRow')
    .map((row) => childrenOf(row).map((cell) => cellText(cell, ctx)))
  const width = Math.max(0, ...rows.map((r) => r.length))
  if (rows.length === 0 || width === 0) return ''
  // GFM wants a header row. ADF's first row usually is one; when it is not, it
  // still has to play that part.
  const line = (cells: string[]) =>
    `| ${Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ')} |`
  const [header = [], ...body] = rows
  return [
    line(header),
    `| ${Array.from({ length: width }, () => '---').join(' | ')} |`,
    ...body.map(line),
  ].join('\n')
}

function renderBlock(node: AdfNode, ctx: Context): string {
  const children = childrenOf(node)
  switch (node.type) {
    case 'paragraph':
      return paragraph(renderInline(children))
    case 'heading': {
      const level = attrsOf(node).level
      const base = typeof level === 'number' && Number.isInteger(level) ? level : 1
      const depth = Math.min(6, Math.max(1, base + ctx.headingOffset))
      // A heading is one line: a hard break inside it is just a space.
      const text = renderInline(children)
        .replace(/\s*\n\s*/g, ' ')
        .trim()
      return text === '' ? '' : `${'#'.repeat(depth)} ${text}`
    }
    case 'bulletList':
    case 'orderedList':
      return renderList(node, ctx)
    case 'taskList':
      return renderTaskList(node, ctx)
    case 'decisionList':
      return renderDecisionList(node, ctx)
    case 'codeBlock':
      return renderCodeBlock(node)
    case 'blockquote': {
      const body = renderBlocks(children, ctx)
      return body === '' ? '' : quote(body)
    }
    case 'rule':
      return '---'
    case 'panel':
      return renderPanel(node, ctx)
    case 'table':
      return renderTable(node, ctx)
    case 'mediaSingle':
    case 'mediaGroup':
      return renderBlocks(children, ctx, true)
    case 'media':
      return mediaLabel(node)
    case 'blockCard':
    case 'embedCard': {
      const url = cardUrl(node)
      return url ? `<${url}>` : ''
    }
    case 'expand':
    case 'nestedExpand': {
      const title = str(attrsOf(node).title)
      const body = renderBlocks(children, ctx)
      return [title ? `**${escapeInline(title)}**` : '', body].filter((p) => p !== '').join('\n\n')
    }
    default:
      // A container or leaf this does not know (a layout, an extension, a
      // caption): what is inside it is still the author's words.
      if (typeof node.text === 'string') return paragraph(renderInlineNode(node))
      return renderBlocks(children, ctx)
  }
}

// --- entry point -----------------------------------------------------------------

/** Deeper than any real document: Jira's own editor stops well short of this. */
const MAX_DEPTH = 60

function nestedTooDeeply(root: unknown): boolean {
  const stack: [unknown, number][] = [[root, 1]]
  while (stack.length > 0) {
    const [node, depth] = stack.pop() as [unknown, number]
    if (!isRecord(node) || !Array.isArray(node.content)) continue
    if (depth >= MAX_DEPTH) return true
    for (const child of node.content) stack.push([child, depth + 1])
  }
  return false
}

const UNCONVERTIBLE = '_[This part of the task could not be converted to text.]_'

/**
 * Markdown for an ADF document, or for the plain string some older Jira data
 * still has in its place. Empty for null, undefined, or anything that is neither.
 * Never throws.
 *
 * A tree it cannot handle comes back as a visible note saying so, not as empty:
 * an empty result is read as "the task has no description", which would be
 * untrue and unnoticeable.
 */
export function adfToMarkdown(body: unknown, options: AdfOptions = {}): string {
  if (typeof body === 'string') return body.trim()
  if (!isRecord(body)) return ''
  if (nestedTooDeeply(body)) return UNCONVERTIBLE
  const ctx: Context = { headingOffset: options.headingOffset ?? 0 }
  try {
    const node = body as AdfNode
    const text =
      node.type === 'doc' ? renderBlocks(childrenOf(node), ctx) : renderBlocks([node], ctx)
    return text.trim()
  } catch {
    return UNCONVERTIBLE
  }
}
