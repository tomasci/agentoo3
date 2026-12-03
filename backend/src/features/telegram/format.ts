// Turning an agent's markdown into something Telegram will accept.
//
// Telegram's HTML mode is a small, strict dialect: a handful of tags, three
// entities, a hard 4096-character cap per message, and an error (not a shrug)
// for a tag that is unbalanced or an entity it does not know. So this module
// does two jobs that both have to be exact: convert markdown to that dialect
// (markdownToTelegramHtml) and cut the result into messages without ever
// leaving a tag open or splitting an entity (splitTelegramHtml).
//
// Everything here is a pure function of its arguments, on purpose: the
// conversion is where a stray character becomes a rejected message, and it
// is cheapest to pin down with plain unit tests.

/** The most characters Telegram accepts in one message. */
export const TELEGRAM_MESSAGE_LIMIT = 4096

/** A reply that needs more messages than this is sent as a file instead: past
 * it, the chat is a wall of text nobody scrolls through. */
export const MAX_REPLY_CHUNKS = 8

/** Telegram's cap on a forum topic's name. */
export const TOPIC_NAME_LIMIT = 128

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** For an attribute value in double quotes. */
export const escapeAttribute = (text: string): string => escapeHtml(text).replace(/"/g, '&quot;')

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"' }

/**
 * Telegram HTML back to the text it displays: tags dropped, entities decoded.
 * What a chunk is resent as when Telegram will not parse it, so the user gets
 * the words even if not the formatting.
 */
export function stripTelegramHtml(html: string): string {
  return html
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
      if (body.startsWith('#')) {
        const code = body[1] === 'x' ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1))
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : whole
      }
      return NAMED_ENTITIES[body] ?? whole
    })
}

/**
 * `text` cut to at most `max` UTF-16 units without splitting a surrogate pair,
 * with an ellipsis when something was removed (the ellipsis counts toward
 * `max`).
 */
export function truncateText(text: string, max: number): string {
  if (text.length <= max) return text
  let end = Math.max(0, max - 1)
  // Landing between the halves of a pair would leave a lone surrogate.
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return `${text.slice(0, end).trimEnd()}…`
}

/** A topic name: one line, within Telegram's cap. */
export function truncateTopicName(name: string, max = TOPIC_NAME_LIMIT): string {
  return truncateText(name.replace(/\s+/g, ' ').trim(), max)
}

/** What a session's topic is called: `<project> · <title>`, with `untitled`
 * (already in the user's language) standing in until it has a title. */
export function topicName(project: string, title: string | null, untitled: string): string {
  return truncateTopicName(`${project} · ${title?.trim() || untitled}`)
}

// --- markdown -> Telegram HTML -------------------------------------------------

const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/
const HEADING = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/
const BULLET = /^(\s*)[-*+][ \t]+(.*)$/
const TABLE_ROW = /^\s*\|.*\|\s*$/

/** A language name is only ever used as a CSS-class-like token. */
const LANGUAGE = /^[A-Za-z0-9_+#.-]{1,32}$/

/** Past this a line is escaped and left alone: the inline patterns below are
 * lazy and backtrack, and a minified blob must not make a reply cost seconds. */
const MAX_INLINE_LINE = 2000

// One alternation, so the leftmost construct on a line wins and a construct
// never starts inside another's already-consumed text. Groups:
//   1,2  code span          3,4  link (http/https only)
//   5    **bold**           6    __bold__
//   7    ~~strike~~         8    *italic*     9  _italic_
// The italic forms refuse to open or close next to a word character, which is
// what keeps `2*3*4` and `snake_case_name` as the text they are.
const INLINE = new RegExp(
  [
    '(`+)(.+?)\\1(?!`)',
    '\\[((?:[^\\[\\]]|\\[[^\\[\\]]*\\])+)\\]\\(\\s*(https?:\\/\\/[^\\s()<>]*(?:\\([^\\s()<>]*\\)[^\\s()<>]*)*)\\s*\\)',
    '\\*\\*(?=\\S)(.+?)(?<=\\S)\\*\\*',
    '__(?=\\S)(.+?)(?<=\\S)__',
    '~~(?=\\S)(.+?)(?<=\\S)~~',
    '(?<![\\w*])\\*(?=[^\\s*])(.+?)(?<=[^\\s*])\\*(?![\\w*])',
    '(?<![\\w_])_(?=[^\\s_])(.+?)(?<=[^\\s_])_(?![\\w_])',
  ].join('|'),
  'g',
)

type Tag = 'b' | 'i' | 's' | 'a'

/**
 * One line of markdown as Telegram HTML. `open` is the set of formatting tags
 * already open around this text: a tag is never opened inside itself (`<b>`
 * in `<b>`, and above all `<a>` in `<a>`, which Telegram rejects), the inner
 * one is dropped and its text kept.
 */
function inline(text: string, open: ReadonlySet<Tag> = new Set()): string {
  if (text.length > MAX_INLINE_LINE) return escapeHtml(text)

  const wrap = (tag: Tag, inner: string, attributes = ''): string => {
    const content = inline(inner, new Set([...open, tag]))
    return open.has(tag) ? content : `<${tag}${attributes}>${content}</${tag}>`
  }

  let out = ''
  let last = 0
  for (const match of text.matchAll(INLINE)) {
    out += escapeHtml(text.slice(last, match.index))
    last = match.index + match[0].length
    if (match[2] !== undefined) {
      out += `<code>${escapeHtml(match[2])}</code>`
    } else if (match[3] !== undefined && match[4] !== undefined) {
      out += wrap('a', match[3], ` href="${escapeAttribute(match[4])}"`)
    } else if (match[5] !== undefined) {
      out += wrap('b', match[5])
    } else if (match[6] !== undefined) {
      out += wrap('b', match[6])
    } else if (match[7] !== undefined) {
      out += wrap('s', match[7])
    } else {
      out += wrap('i', (match[8] ?? match[9]) as string)
    }
  }
  return out + escapeHtml(text.slice(last))
}

const codeBlock = (code: string, language: string): string => {
  if (code.trim() === '') return ''
  const body = escapeHtml(code)
  return LANGUAGE.test(language)
    ? `<pre><code class="language-${language}">${body}</code></pre>`
    : `<pre>${body}</pre>`
}

/**
 * Agent markdown as Telegram HTML (`parse_mode: 'HTML'`).
 *
 * Handled: fenced code, inline code, bold, italic, strikethrough, http(s)
 * links, headings (as bold lines), and tables (as preformatted blocks, since
 * Telegram has no table and the columns are the point). Lists stay plain text
 * with a bullet. Anything else is text, escaped: a construct this does not
 * know shows as what the agent typed rather than being guessed at.
 *
 * Works line by line, so emphasis never spans a line break. That loses the
 * rare multi-line `**bold**`, and in return one unmatched `*` cannot reach
 * across the rest of a long reply and reformat all of it.
 */
export function markdownToTelegramHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  const push = (line: string) => {
    // Runs of blank lines collapse to one; Telegram shows each as a full gap.
    if (line === '' && (out.length === 0 || out[out.length - 1] === '')) return
    out.push(line)
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i] as string

    const fence = FENCE.exec(line)
    if (fence) {
      const marker = fence[1] as string
      const body: string[] = []
      i += 1
      // The closer is the same character, at least as long, and nothing else.
      const closer = new RegExp(`^ {0,3}\\${marker[0]}{${marker.length},}[ \\t]*$`)
      while (i < lines.length && !closer.test(lines[i] as string)) {
        body.push(lines[i] as string)
        i += 1
      }
      i += 1 // the closing fence; past the end for an unclosed one, which runs to the end
      const block = codeBlock(body.join('\n'), fence[2] ?? '')
      if (block) out.push(block)
      continue
    }

    if (TABLE_ROW.test(line) && TABLE_ROW.test(lines[i + 1] ?? '')) {
      const rows: string[] = []
      while (i < lines.length && TABLE_ROW.test(lines[i] as string)) {
        rows.push((lines[i] as string).trim())
        i += 1
      }
      out.push(`<pre>${escapeHtml(rows.join('\n'))}</pre>`)
      continue
    }

    const heading = HEADING.exec(line)
    if (heading) {
      const text = inline(heading[1] ?? '', new Set<Tag>(['b']))
      if (text.trim() !== '') push(`<b>${text}</b>`)
    } else {
      const bullet = BULLET.exec(line)
      push(bullet ? `${bullet[1]}• ${inline(bullet[2] ?? '')}` : inline(line))
    }
    i += 1
  }

  while (out[out.length - 1] === '') out.pop()
  return out.join('\n')
}

// --- splitting ------------------------------------------------------------------

type Token =
  | { kind: 'open'; name: string; raw: string }
  | { kind: 'close'; name: string; raw: string }
  | { kind: 'text'; raw: string }

// A tag, an entity, or one code point: the unit a cut may not go through.
const TOKEN = /<\/?[a-zA-Z][^>]*>|&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);|[\s\S]/gu
const TAG_NAME = /^<\/?([a-zA-Z][a-zA-Z0-9-]*)/

function tokenize(html: string): Token[] {
  return [...html.matchAll(TOKEN)].map((match): Token => {
    const raw = match[0]
    const name =
      raw.length > 1 && raw[0] === '<' ? TAG_NAME.exec(raw)?.[1]?.toLowerCase() : undefined
    if (name === undefined) return { kind: 'text', raw }
    return raw[1] === '/' ? { kind: 'close', name, raw } : { kind: 'open', name, raw }
  })
}

const closer = (name: string): string => `</${name}>`

interface OpenTag {
  name: string
  raw: string
}

/** Where a chunk could end instead of running to the limit. */
interface Cut {
  /** Index of the first token of the next chunk. */
  at: number
  /** The tags still open at that point, to close here and reopen there. */
  stack: OpenTag[]
  /** How full the chunk would be, to avoid a paragraph cut that wastes it. */
  size: number
}

/** Whether `token` closes the innermost open tag. A closing tag that does not
 * is ignored everywhere below: after a cut dropped a tag's formatting, its
 * closer is left with nothing to close. */
const closesTop = (stack: OpenTag[], token: Token): boolean =>
  token.kind === 'close' && stack[stack.length - 1]?.name === token.name

/**
 * Cuts `html` into messages of at most `limit` characters, each valid on its
 * own.
 *
 * Where it cuts, in order of preference: a blank line, then a line break, then
 * wherever the limit falls. It never cuts inside a tag, an entity or a
 * surrogate pair. A tag open at the cut is closed at the end of the chunk and
 * reopened at the start of the next, so a code block that spans messages is a
 * `<pre>` in each of them, and a link keeps its target.
 *
 * Length is counted on the HTML as written, which is at least what Telegram
 * counts (it measures the text after tags and entities are parsed), so a chunk
 * that fits here always fits there.
 */
export function splitTelegramHtml(html: string, limit = TELEGRAM_MESSAGE_LIMIT): string[] {
  if (!Number.isInteger(limit) || limit < 32) throw new RangeError('limit must be an integer ≥ 32')
  if (html.trim() === '') return []
  if (html.length <= limit) return [html]

  const tokens = tokenize(html)
  const chunks: string[] = []
  let start = 0
  let carried: OpenTag[] = []

  while (start < tokens.length) {
    // A cut leaves the line break it was made at behind; none belongs at the
    // top of the next message.
    while (start < tokens.length && tokens[start]?.raw === '\n') start += 1
    if (start >= tokens.length) break

    // Reopening this much (a very long link target) would leave no room for
    // text. Dropping the formatting is better than looping forever.
    const opening = carried.map((tag) => tag.raw).join('')
    const reopen = opening.length + carried.reduce((n, tag) => n + closer(tag.name).length, 0)
    const initial = reopen > limit / 2 ? [] : carried

    let stack = initial
    let size = initial.reduce((n, tag) => n + tag.raw.length, 0)
    let reserve = initial.reduce((n, tag) => n + closer(tag.name).length, 0)
    let at = start
    let paragraph: Cut | null = null
    let line: Cut | null = null

    for (; at < tokens.length; at += 1) {
      const token = tokens[at] as Token
      if (token.kind === 'close' && !closesTop(stack, token)) continue

      let nextReserve = reserve
      if (token.kind === 'open') nextReserve += closer(token.name).length
      else if (token.kind === 'close') nextReserve -= closer(token.name).length
      if (size + token.raw.length + nextReserve > limit) break

      // The first break of a run of them, so a chunk never ends in a newline.
      if (token.raw === '\n' && at > start && tokens[at - 1]?.raw !== '\n') {
        const cut: Cut = { at, stack: [...stack], size }
        line = cut
        if (tokens[at + 1]?.raw === '\n') paragraph = cut
      }

      if (token.kind === 'open') stack = [...stack, { name: token.name, raw: token.raw }]
      else if (token.kind === 'close') stack = stack.slice(0, -1)
      size += token.raw.length
      reserve = nextReserve
    }

    if (at >= tokens.length) {
      chunks.push(render(tokens, start, at, initial))
      break
    }

    // A paragraph break only counts once the chunk is a quarter full; cutting
    // after the first two lines of a long reply would waste most of the message.
    const cut: Cut | null = paragraph && paragraph.size >= limit / 4 ? paragraph : line
    if (cut) {
      chunks.push(render(tokens, start, cut.at, initial))
      start = cut.at
      carried = cut.stack
    } else if (at > start) {
      chunks.push(render(tokens, start, at, initial))
      start = at
      carried = stack
    } else {
      // Not one token fits beside the reopened tags: emit it bare so the loop
      // always advances.
      chunks.push((tokens[start] as Token).raw)
      start += 1
      carried = []
    }
  }

  return chunks.filter((chunk) => stripTelegramHtml(chunk).trim() !== '')
}

/** Tokens `from` up to `to` as a message that starts with `initial` already
 * open and ends with whatever is still open closed again. */
function render(tokens: Token[], from: number, to: number, initial: OpenTag[]): string {
  let stack = initial
  let out = initial.map((tag) => tag.raw).join('')
  for (let i = from; i < to; i += 1) {
    const token = tokens[i] as Token
    if (token.kind === 'close' && !closesTop(stack, token)) continue
    if (token.kind === 'open') stack = [...stack, { name: token.name, raw: token.raw }]
    else if (token.kind === 'close') stack = stack.slice(0, -1)
    out += token.raw
  }
  return (
    out +
    [...stack]
      .reverse()
      .map((tag) => closer(tag.name))
      .join('')
  )
}
