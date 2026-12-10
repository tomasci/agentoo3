// Markdown to Atlassian Document Format (ADF): the other direction of adf.ts.
//
// The agent writes Markdown, and Jira Cloud's v3 API takes a description or a
// comment only as an ADF tree. This parses the Markdown with micromark (GFM:
// tables, task lists, strikethrough, autolinks) and maps the syntax tree onto the
// nodes Jira accepts. Pure: no I/O, and the same text always gives the same tree.
//
// Jira validates the tree and refuses the whole request over one node it does
// not allow where it sits, so the mapping keeps to what Jira's schema permits
// rather than to what Markdown can say: a heading inside a quote becomes a bold
// paragraph, an image becomes a link to it, raw HTML is kept as text. Losing a
// little formatting is better than a write that fails.
//
// Two things have no Markdown syntax and are added here:
//  - a mention, written as Jira's own `[~accountid:<id>]` (what the agent gets
//    from the people lookup) or, when the caller passes the description's
//    existing mentions, as the `@Name` text adf.ts turned them into;
//  - the footer line that marks text the agent wrote (AGENT_MARK).

import type {
  Blockquote,
  Code,
  Heading,
  List,
  ListItem,
  PhrasingContent,
  Root,
  RootContent,
  Table,
} from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'

export interface AdfMark {
  type: string
  attrs?: Record<string, unknown>
}

export interface AdfNode {
  type: string
  attrs?: Record<string, unknown>
  content?: AdfNode[]
  text?: string
  marks?: AdfMark[]
}

export interface AdfDoc {
  type: 'doc'
  version: 1
  content: AdfNode[]
}

/** What closes every description and comment the agent writes, so a reader on
 * the Jira side can tell it apart from one a person typed under the same name. */
export const AGENT_MARK = '— Agentoo'

/** Jira's own limit on a rich-text field is 32,767 characters; the Markdown is
 * held a little under it, since the tree it becomes is what Jira counts. */
export const MAX_MARKDOWN_CHARS = 30_000

export interface MarkdownToAdfOptions {
  /** Mentions to restore, as `@Name` text → accountId: the ones the description
   * being replaced already had, which adf.ts rendered as their text. */
  mentions?: ReadonlyMap<string, string>
  /** Close with the AGENT_MARK footer. */
  mark?: boolean
}

/** `[~accountid:<id>]`, Jira's wiki-markup mention. */
const MENTION = /\[~accountid:([A-Za-z0-9:_-]{1,128})\]/g

/** A link mark's target, if it is one worth keeping. Anything else stays text. */
const linkable = (url: string): boolean => /^(https?:\/\/|mailto:)/i.test(url)

/** The marker line the agent may have typed itself, or that came back from a
 * description it is editing (adf.ts renders the footer as `*— Agentoo*`). */
const MARK_LINE = /^\s*[*_]?\s*—\s*Agentoo\s*[*_]?\s*$/

/** `markdown` without trailing marker lines, so the footer is never doubled. */
export function withoutAgentMark(markdown: string): string {
  const lines = markdown.replace(/\s+$/, '').split('\n')
  while (lines.length > 0 && (MARK_LINE.test(lines.at(-1) ?? '') || lines.at(-1)?.trim() === '')) {
    lines.pop()
  }
  return lines.join('\n')
}

// --- inline ----------------------------------------------------------------------

interface InlineContext {
  marks: AdfMark[]
  mentions: ReadonlyMap<string, string>
}

const hasMark = (marks: AdfMark[], type: string) => marks.some((m) => m.type === type)

/** Jira allows `code` only alongside `link`: strong, em, strike and the rest are
 * dropped from code, the way its own editor does. */
function marksFor(marks: AdfMark[]): AdfMark[] | undefined {
  const kept = hasMark(marks, 'code')
    ? marks.filter((m) => m.type === 'code' || m.type === 'link')
    : marks
  return kept.length > 0 ? kept : undefined
}

function textNode(text: string, marks: AdfMark[]): AdfNode {
  const applied = marksFor(marks)
  return applied ? { type: 'text', text, marks: applied } : { type: 'text', text }
}

/** Plain text, with mentions turned into mention nodes. */
function textWithMentions(value: string, ctx: InlineContext): AdfNode[] {
  if (value === '') return []
  const out: AdfNode[] = []
  const pushText = (text: string) => {
    if (text !== '') out.push(textNode(text, ctx.marks))
  }

  // Both kinds of mention, found in one pass over the text: the explicit
  // `[~accountid:…]` and, longest first, each `@Name` the caller knows.
  const names = [...ctx.mentions.keys()]
    .filter((n) => n.length > 1)
    .sort((a, b) => b.length - a.length)
  const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = new RegExp([MENTION.source, ...escaped].join('|'), 'g')

  let last = 0
  for (const match of value.matchAll(pattern)) {
    const at = match.index ?? 0
    pushText(value.slice(last, at))
    const id = match[1] ?? ctx.mentions.get(match[0])
    if (id) {
      // Jira fills in the name from the id; `text` is what shows if it cannot.
      const text = match[1] ? undefined : match[0]
      out.push({ type: 'mention', attrs: text ? { id, text } : { id } })
    } else {
      pushText(match[0])
    }
    last = at + match[0].length
  }
  pushText(value.slice(last))
  return out
}

function inline(nodes: PhrasingContent[], ctx: InlineContext): AdfNode[] {
  return nodes.flatMap((node) => inlineNode(node, ctx))
}

function withMark(ctx: InlineContext, mark: AdfMark): InlineContext {
  return hasMark(ctx.marks, mark.type) ? ctx : { ...ctx, marks: [...ctx.marks, mark] }
}

function inlineNode(node: PhrasingContent, ctx: InlineContext): AdfNode[] {
  switch (node.type) {
    case 'text':
      return textWithMentions(node.value, ctx)
    case 'emphasis':
      return inline(node.children, withMark(ctx, { type: 'em' }))
    case 'strong':
      return inline(node.children, withMark(ctx, { type: 'strong' }))
    case 'delete':
      return inline(node.children, withMark(ctx, { type: 'strike' }))
    case 'inlineCode':
      return node.value === '' ? [] : [textNode(node.value, [...ctx.marks, { type: 'code' }])]
    case 'break':
      return [{ type: 'hardBreak' }]
    case 'link': {
      if (!linkable(node.url)) return inline(node.children, ctx)
      // A link can hold no other link, so the outer one wins.
      const inner = hasMark(ctx.marks, 'link')
        ? ctx
        : withMark(ctx, { type: 'link', attrs: { href: node.url } })
      const children = inline(node.children, inner)
      return children.length > 0 ? children : [textNode(node.url, inner.marks)]
    }
    case 'image': {
      // ADF can only show an image Jira stores itself, so a picture by address
      // is offered as a link to it.
      const label = node.alt?.trim() || node.url
      return linkable(node.url)
        ? [textNode(label, [...ctx.marks, { type: 'link', attrs: { href: node.url } }])]
        : textWithMentions(label, ctx)
    }
    case 'html':
      return textWithMentions(node.value, ctx)
    case 'linkReference':
    case 'imageReference':
      // A reference with no definition is just the text that was typed.
      return 'children' in node ? inline(node.children, ctx) : textWithMentions(node.alt ?? '', ctx)
    case 'footnoteReference':
      return textWithMentions(`[^${node.identifier}]`, ctx)
    default:
      return []
  }
}

// --- blocks ----------------------------------------------------------------------

const paragraph = (content: AdfNode[]): AdfNode =>
  content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' }

interface BlockContext {
  mentions: ReadonlyMap<string, string>
  /** Inside a quote, where Jira takes no headings, rules, tables or quotes. */
  inQuote: boolean
}

const inlineCtx = (ctx: BlockContext): InlineContext => ({ marks: [], mentions: ctx.mentions })

function blocks(nodes: RootContent[], ctx: BlockContext): AdfNode[] {
  return nodes.flatMap((node) => block(node, ctx))
}

function heading(node: Heading, ctx: BlockContext): AdfNode[] {
  const content = inline(node.children, inlineCtx(ctx))
  if (ctx.inQuote) {
    return [paragraph(inline(node.children, { ...inlineCtx(ctx), marks: [{ type: 'strong' }] }))]
  }
  if (content.length === 0) return []
  return [{ type: 'heading', attrs: { level: Math.min(Math.max(node.depth, 1), 6) }, content }]
}

function codeBlock(node: Code): AdfNode {
  const language = node.lang?.trim().split(/\s+/)[0]
  return {
    type: 'codeBlock',
    ...(language && { attrs: { language } }),
    ...(node.value !== '' && { content: [{ type: 'text', text: node.value }] }),
  }
}

function quoteBlock(node: Blockquote, ctx: BlockContext): AdfNode[] {
  const inner = blocks(node.children, { ...ctx, inQuote: true })
  // A quote in a quote is flattened into the outer one.
  if (ctx.inQuote) return inner
  return [{ type: 'blockquote', content: inner.length > 0 ? inner : [paragraph([])] }]
}

/** A list item's blocks, in the shape Jira wants: a paragraph first. */
function itemContent(item: ListItem, ctx: BlockContext): AdfNode[] {
  const content = blocks(item.children, { ...ctx, inQuote: false }).flatMap((b) =>
    // A list item takes paragraphs, code and lists; anything else is kept as its text.
    ['paragraph', 'codeBlock', 'bulletList', 'orderedList'].includes(b.type)
      ? [b]
      : b.type === 'heading'
        ? [paragraph(b.content ?? [])]
        : [],
  )
  if (content[0]?.type !== 'paragraph') content.unshift(paragraph([]))
  return content
}

let localIds = 0
/** Task lists need ids unique in the document; a counter is enough and keeps
 * the output deterministic for one conversion. */
function nextLocalId(): string {
  localIds += 1
  return `agentoo-${localIds}`
}

function list(node: List, ctx: BlockContext): AdfNode[] {
  const isTaskList =
    node.children.length > 0 &&
    node.children.every((item) => item.checked === true || item.checked === false)
  if (isTaskList && !ctx.inQuote) {
    const after: AdfNode[] = []
    const items = node.children.map((item) => {
      const [first, ...rest] = itemContent(item, ctx)
      // A task item holds one line of text; whatever else it had follows the list.
      after.push(...rest)
      return {
        type: 'taskItem',
        attrs: { localId: nextLocalId(), state: item.checked ? 'DONE' : 'TODO' },
        ...(first?.content && { content: first.content }),
      }
    })
    return [{ type: 'taskList', attrs: { localId: nextLocalId() }, content: items }, ...after]
  }

  const items = node.children.map((item) => {
    const content = itemContent(item, ctx)
    // A checkbox in a list that is not all checkboxes stays visible as text.
    if (item.checked === true || item.checked === false) {
      const first = content[0] as AdfNode
      first.content = [
        { type: 'text', text: item.checked ? '[x] ' : '[ ] ' },
        ...(first.content ?? []),
      ]
    }
    return { type: 'listItem', content }
  })
  if (node.ordered) {
    const start = node.start ?? 1
    return [
      { type: 'orderedList', ...(start !== 1 && { attrs: { order: start } }), content: items },
    ]
  }
  return [{ type: 'bulletList', content: items }]
}

function table(node: Table, ctx: BlockContext): AdfNode[] {
  if (ctx.inQuote) {
    // No tables in a quote: each row as a line of text.
    return node.children.map((row) =>
      paragraph(
        row.children.flatMap((cell, i) => [
          ...(i > 0 ? [{ type: 'text', text: ' | ' }] : []),
          ...inline(cell.children, inlineCtx(ctx)),
        ]),
      ),
    )
  }
  const rows = node.children.map((row, rowIndex) => ({
    type: 'tableRow',
    content: row.children.map((cell) => ({
      type: rowIndex === 0 ? 'tableHeader' : 'tableCell',
      content: [paragraph(inline(cell.children, inlineCtx(ctx)))],
    })),
  }))
  return rows.length > 0
    ? [{ type: 'table', attrs: { isNumberColumnEnabled: false, layout: 'default' }, content: rows }]
    : []
}

function block(node: RootContent, ctx: BlockContext): AdfNode[] {
  switch (node.type) {
    case 'paragraph': {
      const content = inline(node.children, inlineCtx(ctx))
      return content.length > 0 ? [paragraph(content)] : []
    }
    case 'heading':
      return heading(node, ctx)
    case 'thematicBreak':
      return ctx.inQuote ? [] : [{ type: 'rule' }]
    case 'blockquote':
      return quoteBlock(node, ctx)
    case 'list':
      return list(node, ctx)
    case 'code':
      return [codeBlock(node)]
    case 'table':
      return table(node, ctx)
    case 'html':
      return node.value.trim() === ''
        ? []
        : [paragraph(textWithMentions(node.value, inlineCtx(ctx)))]
    case 'footnoteDefinition':
      return blocks(node.children, ctx)
    default:
      // Definitions, front matter and the like print nothing.
      return []
  }
}

/** The footer, as its own small grey line. */
function markParagraph(): AdfNode {
  return paragraph([
    {
      type: 'text',
      text: AGENT_MARK,
      marks: [{ type: 'em' }, { type: 'textColor', attrs: { color: '#97a0af' } }],
    },
  ])
}

/** `markdown` as an ADF document Jira will accept. */
export function markdownToAdf(markdown: string, options: MarkdownToAdfOptions = {}): AdfDoc {
  localIds = 0
  const source = options.mark ? withoutAgentMark(markdown) : markdown
  const tree: Root = fromMarkdown(source, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  })
  const content = blocks(tree.children, {
    mentions: options.mentions ?? new Map(),
    inQuote: false,
  })
  if (options.mark) content.push(markParagraph())
  return { type: 'doc', version: 1, content }
}

/** The mentions an ADF tree holds, as the `@Name` text adf.ts shows them → their
 * accountId, so a rewrite of the same text can keep them. */
export function mentionsIn(body: unknown): Map<string, string> {
  const found = new Map<string, string>()
  const walk = (node: unknown, depth: number) => {
    if (depth > 60 || typeof node !== 'object' || node === null) return
    const n = node as { type?: unknown; attrs?: unknown; content?: unknown }
    if (n.type === 'mention' && typeof n.attrs === 'object' && n.attrs !== null) {
      const { id, text } = n.attrs as { id?: unknown; text?: unknown }
      if (typeof id === 'string' && typeof text === 'string' && text.startsWith('@')) {
        found.set(text, id)
      }
    }
    if (Array.isArray(n.content)) for (const child of n.content) walk(child, depth + 1)
  }
  walk(body, 0)
  return found
}

/** Node types in a stored description that Markdown cannot carry: replacing
 * the description with Markdown would delete them. */
const LOSSY_TYPES = new Set([
  'media',
  'mediaSingle',
  'mediaGroup',
  'mediaInline',
  'extension',
  'bodiedExtension',
  'inlineExtension',
])

/** Whether replacing `body` with Markdown would lose something a person put
 * there: an image or attachment shown inline, or a macro. */
export function hasContentMarkdownLoses(body: unknown): boolean {
  let lossy = false
  const walk = (node: unknown, depth: number) => {
    if (lossy || depth > 60 || typeof node !== 'object' || node === null) return
    const n = node as { type?: unknown; content?: unknown }
    if (typeof n.type === 'string' && LOSSY_TYPES.has(n.type)) {
      lossy = true
      return
    }
    if (Array.isArray(n.content)) for (const child of n.content) walk(child, depth + 1)
  }
  walk(body, 0)
  return lossy
}
