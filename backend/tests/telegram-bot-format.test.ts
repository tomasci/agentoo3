// The bot's pure pieces, checked against what they are documented to do:
// markdown -> Telegram HTML, cutting HTML into messages (including a seeded
// property test over random replies), the i18n catalogs, callback_data, the
// draft's step lines, the relay plan and command parsing.

import { describe, expect, test } from 'bun:test'
import './setup-env'
import {
  decodeCallback,
  encodeCallback,
  MAX_CALLBACK_BYTES,
} from '../src/features/telegram/callbacks'
import {
  escapeHtml,
  markdownToTelegramHtml,
  splitTelegramHtml,
  stripTelegramHtml,
  topicName,
  truncateTopicName,
} from '../src/features/telegram/format'
import { localeOf, messageKeys, placeholdersOf, t, templateOf } from '../src/features/telegram/i18n'
import { parseCommand, promptTitle } from '../src/features/telegram/messaging'
import { outcomeLine, planRelay } from '../src/features/telegram/outbound'
import { renderDraft, stepLinesOf, toolLine } from '../src/features/telegram/steps'
import { ended, seededRandom } from './telegram-bot-harness'

// --- checkers ------------------------------------------------------------------

const ALLOWED_TAGS = new Set(['b', 'i', 's', 'u', 'a', 'code', 'pre', 'tg-spoiler', 'blockquote'])

/** Null when `html` is a well-formed Telegram HTML fragment, else why not. */
function htmlProblem(html: string): string | null {
  const stack: string[] = []
  let i = 0
  while (i < html.length) {
    const ch = html[i] as string
    if (ch === '<') {
      const tag = /^<(\/?)([a-z][a-z0-9-]*)((?:\s[^<>]*)?)>/.exec(html.slice(i))
      if (!tag) return `bare "<" at ${i}: ${JSON.stringify(html.slice(i, i + 20))}`
      const [whole, slash, name] = tag as unknown as [string, string, string]
      if (!ALLOWED_TAGS.has(name)) return `tag <${name}> Telegram does not know`
      if (slash) {
        if (stack.pop() !== name) return `</${name}> closes nothing open at ${i}`
      } else stack.push(name)
      i += whole.length
      continue
    }
    if (ch === '>') return `bare ">" at ${i}`
    if (ch === '&') {
      const entity = /^&(?:amp|lt|gt|quot|#\d+|#x[0-9a-fA-F]+);/.exec(html.slice(i))
      if (!entity) return `broken entity at ${i}: ${JSON.stringify(html.slice(i, i + 10))}`
      i += entity[0].length
      continue
    }
    const code = html.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = html.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return `lone high surrogate at ${i}`
      i += 2
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) return `lone low surrogate at ${i}`
    i += 1
  }
  return stack.length === 0 ? null : `unclosed: ${stack.join(',')}`
}

const visible = (html: string) => stripTelegramHtml(html).replace(/\s+/g, '')

// --- markdownToTelegramHtml ----------------------------------------------------------

describe('markdownToTelegramHtml', () => {
  test('escapes & < > in plain text', () => {
    expect(markdownToTelegramHtml('a < b && c > d')).toBe('a &lt; b &amp;&amp; c &gt; d')
  })

  test('escapes & < > inside inline code and fenced code', () => {
    expect(markdownToTelegramHtml('use `a<b && c>d` here')).toBe(
      'use <code>a&lt;b &amp;&amp; c&gt;d</code> here',
    )
    const fenced = markdownToTelegramHtml('```ts\nif (a < b && c > d) {}\n```')
    expect(fenced).toBe(
      '<pre><code class="language-ts">if (a &lt; b &amp;&amp; c &gt; d) {}</code></pre>',
    )
  })

  test('a fence with a language becomes pre/code with class language-x', () => {
    expect(markdownToTelegramHtml('```python\nprint(1)\n```')).toBe(
      '<pre><code class="language-python">print(1)</code></pre>',
    )
  })

  test('a fence language that is not a safe token is not put into the class attribute', () => {
    const html = markdownToTelegramHtml('```x"onclick=alert(1)\ncode\n```')
    expect(html).not.toContain('onclick')
    expect(htmlProblem(html)).toBeNull()
  })

  test('bold, italic and inline code', () => {
    expect(markdownToTelegramHtml('**bold** and *it* and _it2_ and `c`')).toBe(
      '<b>bold</b> and <i>it</i> and <i>it2</i> and <code>c</code>',
    )
  })

  test('snake_case and 2*3*4 are left as text', () => {
    expect(markdownToTelegramHtml('snake_case_name and 2*3*4')).toBe('snake_case_name and 2*3*4')
  })

  test('http and https links become <a>', () => {
    expect(markdownToTelegramHtml('[docs](https://example.com/a?b=1&c=2)')).toBe(
      '<a href="https://example.com/a?b=1&amp;c=2">docs</a>',
    )
    expect(markdownToTelegramHtml('[x](http://example.com)')).toBe(
      '<a href="http://example.com">x</a>',
    )
  })

  test('javascript:, data: and tg: links are not turned into <a>', () => {
    for (const href of ['javascript:alert(1)', 'data:text/html,hi', 'tg://resolve?domain=x']) {
      const html = markdownToTelegramHtml(`[click](${href})`)
      expect(html).not.toContain('<a')
      expect(html).toContain('click')
    }
  })

  test('a quote in a link target cannot break out of the href attribute', () => {
    const html = markdownToTelegramHtml('[x](https://e.com/"onmouseover="alert(1))')
    expect(htmlProblem(html)).toBeNull()
    expect(html).not.toMatch(/href="[^"]*"\s*onmouseover/)
  })

  test('raw HTML in the markdown is shown as text, never passed through', () => {
    const html = markdownToTelegramHtml('<b>not bold</b> <script>x</script>')
    expect(html).toBe('&lt;b&gt;not bold&lt;/b&gt; &lt;script&gt;x&lt;/script&gt;')
  })

  test('nested bold inside a link inside bold stays well formed', () => {
    const html = markdownToTelegramHtml('**see [**this**](https://e.com) now**')
    expect(htmlProblem(html)).toBeNull()
  })
})

// --- splitTelegramHtml -----------------------------------------------------------------

describe('splitTelegramHtml', () => {
  test('short input is one chunk, unchanged', () => {
    expect(splitTelegramHtml('<b>hi</b>')).toEqual(['<b>hi</b>'])
  })

  test('every chunk is at most 4096 and the text is all there', () => {
    const html = escapeHtml(Array.from({ length: 900 }, (_, i) => `line ${i} <&>`).join('\n'))
    const chunks = splitTelegramHtml(html)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4096)
      expect(htmlProblem(chunk)).toBeNull()
    }
    expect(chunks.map(visible).join('')).toBe(visible(html))
  })

  test('never cuts inside an entity', () => {
    const html = '&amp;'.repeat(2000) // 10000 chars, no break anywhere
    const chunks = splitTelegramHtml(html)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4096)
      expect(htmlProblem(chunk)).toBeNull()
    }
  })

  test('never cuts a surrogate pair (emoji)', () => {
    // One unbreakable run of emoji, offset by one so a naive cut at 4096 lands mid-pair.
    const html = `x${'😀'.repeat(5000)}`
    const chunks = splitTelegramHtml(html)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4096)
      expect(htmlProblem(chunk)).toBeNull()
    }
    expect(chunks.join('')).toBe(html)
  })

  test('a code block longer than a chunk is closed and re-opened in each chunk', () => {
    const code = Array.from({ length: 600 }, (_, i) => `let v${i} = a < b && c > ${i};`).join('\n')
    const html = markdownToTelegramHtml(`\`\`\`js\n${code}\n\`\`\``)
    const chunks = splitTelegramHtml(html)
    expect(chunks.length).toBeGreaterThan(2)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4096)
      expect(chunk.startsWith('<pre><code class="language-js">')).toBe(true)
      expect(chunk.endsWith('</code></pre>')).toBe(true)
      expect(htmlProblem(chunk)).toBeNull()
    }
  })

  test('never cuts inside a tag (a link with a long href)', () => {
    const link = `<a href="https://example.com/${'p'.repeat(300)}">${'word '.repeat(50)}</a>`
    const html = Array.from({ length: 30 }, () => link).join(' ')
    for (const chunk of splitTelegramHtml(html)) {
      expect(chunk.length).toBeLessThanOrEqual(4096)
      expect(htmlProblem(chunk)).toBeNull()
    }
  })

  test('the checker itself rejects what a naive cut produces', () => {
    expect(htmlProblem('<pre><code>abc')).toContain('unclosed')
    expect(htmlProblem('abc&am')).toContain('entity')
    expect(htmlProblem('x\ud83d')).toContain('surrogate')
    expect(htmlProblem('<a href="x')).toContain('bare')
    expect(htmlProblem('</b>')).toContain('closes nothing')
    const html = markdownToTelegramHtml(`\`\`\`js\n${'a<b && 😀\n'.repeat(900)}\`\`\``)
    const naive = [html.slice(0, 4096), html.slice(4096, 8192)]
    expect(naive.some((chunk) => htmlProblem(chunk) !== null)).toBe(true)
  })

  // --- property test ---------------------------------------------------------------

  function randomMarkdown(rand: () => number): string {
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T
    const words = [
      'alpha',
      'beta',
      '<tag>',
      'a&b',
      'x > y',
      '😀',
      '👍🏽',
      'Привет',
      '**bold**',
      '*it*',
      '`code <&>`',
      '[link](https://e.com/?a=1&b=2)',
      '[bad](javascript:alert(1))',
      'snake_case',
      '&amp;',
      '&#128512;',
      '~~gone~~',
      '__u__',
      '🇺🇦',
      '**[b](https://x.y/a_(b))**',
      '[**a** `c`](https://x.y/?q="1")',
      '`` a`b ``',
      '****',
      '_*mix*_',
      '[a]](https://x)',
      '&nbsp;',
      '~~~',
      '```',
      '\r\n',
      '[x](https://e.com/<script>)',
      '*a **b** c*',
      '[[n]](https://x.y)',
    ]
    const sentence = (n: number) => Array.from({ length: n }, () => pick(words)).join(' ')
    const blocks: string[] = []
    const count = 1 + Math.floor(rand() * 25)
    for (let b = 0; b < count; b += 1) {
      const kind = rand()
      if (kind < 0.35) blocks.push(sentence(3 + Math.floor(rand() * 40)))
      else if (kind < 0.55) {
        const lines = Array.from({ length: 1 + Math.floor(rand() * 200) }, () =>
          sentence(1 + Math.floor(rand() * 12)),
        )
        blocks.push(`\`\`\`${pick(['', 'ts', 'py', 'c++'])}\n${lines.join('\n')}\n\`\`\``)
      } else if (kind < 0.7) {
        // A long line: past the inline limit some of the time, past a whole chunk some of the time.
        blocks.push(sentence(200 + Math.floor(rand() * 1200)))
      } else if (kind < 0.8) {
        blocks.push('😀'.repeat(1 + Math.floor(rand() * 3000)))
      } else if (kind < 0.9) {
        blocks.push(Array.from({ length: 5 }, () => `- ${sentence(4)}`).join('\n'))
      } else {
        blocks.push(`# ${sentence(5)}\n\n| a | b |\n|---|---|\n| <x> | & |`)
      }
    }
    return blocks.join(pick(['\n\n', '\n', '\n\n\n']))
  }

  test('200 random replies: chunks ≤ 4096, balanced, no cut entity/tag/surrogate, no text lost', () => {
    const rand = seededRandom(20261203)
    const failures: string[] = []
    for (let n = 0; n < 200; n += 1) {
      const md = randomMarkdown(rand)
      const html = markdownToTelegramHtml(md)
      const whole = htmlProblem(html)
      if (whole) failures.push(`#${n} converter output: ${whole}`)
      const chunks = splitTelegramHtml(html)
      for (const [k, chunk] of chunks.entries()) {
        if (chunk.length > 4096) failures.push(`#${n} chunk ${k} is ${chunk.length} long`)
        const problem = htmlProblem(chunk)
        if (problem) failures.push(`#${n} chunk ${k}: ${problem}`)
      }
      if (chunks.map(visible).join('') !== visible(html))
        failures.push(`#${n} text lost or doubled`)
    }
    expect(failures).toEqual([])
  }, 60_000)

  test('the same invariants at small limits (64..600)', () => {
    const rand = seededRandom(7)
    const failures: string[] = []
    for (let n = 0; n < 200; n += 1) {
      const limit = 64 + Math.floor(rand() * 537)
      // Cut by code point: a UTF-16 slice could itself leave half an emoji.
      const md = Array.from(randomMarkdown(rand)).slice(0, 4000).join('')
      const html = markdownToTelegramHtml(md)
      const chunks = splitTelegramHtml(html, limit)
      for (const [k, chunk] of chunks.entries()) {
        if (chunk.length > limit)
          failures.push(`#${n} limit ${limit}: chunk ${k} is ${chunk.length}`)
        const problem = htmlProblem(chunk)
        if (problem) failures.push(`#${n} limit ${limit}: chunk ${k}: ${problem}`)
      }
      if (chunks.map(visible).join('') !== visible(html))
        failures.push(`#${n} limit ${limit}: text lost`)
    }
    expect(failures.slice(0, 10)).toEqual([])
  }, 60_000)
})

// --- topic names -----------------------------------------------------------------------

describe('topic names', () => {
  test('"<project> · <title>", one line, ≤ 128, no split surrogate', () => {
    const name = topicName('🚀'.repeat(40), `Fix\nlogin ${'😀'.repeat(80)}`, 'new session')
    expect(name.length).toBeLessThanOrEqual(128)
    expect(name).not.toContain('\n')
    expect(htmlProblem(escapeHtml(name))).toBeNull()
    expect(topicName('Web', 'Fix login', 'new session')).toBe('Web · Fix login')
    expect(topicName('Web', null, 'new session')).toBe('Web · new session')
    expect(truncateTopicName('a'.repeat(300)).length).toBe(128)
  })
})

// --- i18n ------------------------------------------------------------------------------

describe('i18n', () => {
  test('en and ru have the same keys, each with the same placeholders', () => {
    const mismatched: string[] = []
    for (const key of messageKeys) {
      const en = templateOf('en', key)
      const ru = templateOf('ru', key)
      if (typeof ru !== 'string' || ru.trim() === '') mismatched.push(`${key}: missing in ru`)
      const a = [...new Set(placeholdersOf(en))].sort()
      const b = [...new Set(placeholdersOf(ru ?? ''))].sort()
      if (a.join() !== b.join()) mismatched.push(`${key}: en {${a}} vs ru {${b}}`)
    }
    expect(mismatched).toEqual([])
    expect(messageKeys.length).toBeGreaterThan(50)
  })

  test('localeOf: ru-RU and ru are Russian, everything else English', () => {
    expect(localeOf('ru-RU')).toBe('ru')
    expect(localeOf('ru')).toBe('ru')
    expect(localeOf('RU')).toBe('ru')
    for (const other of ['en', 'en-US', 'uk', 'de', 'be', '', null, undefined]) {
      expect(localeOf(other)).toBe('en')
    }
  })

  test('t fills placeholders and leaves a missing one visible', () => {
    expect(t('en', 'new.createFailed', { reason: 'x' })).toBe('Could not create the session: x')
    expect(t('en', 'new.createFailed')).toContain('{reason}')
  })
})

// --- callback_data -----------------------------------------------------------------------

describe('callback_data', () => {
  const topicId = '0f8fad5b-d9cb-469f-a165-70867728950e'

  test('every kind round-trips and fits 64 bytes at its largest', () => {
    const flow = 'abcdefgh'
    const cases = [
      { kind: 'mode', topicId, mode: 'qa' },
      { kind: 'mode', topicId, mode: 'code' },
      { kind: 'newProject', flow, index: 9999 },
      { kind: 'newPage', flow, page: 9999 },
      { kind: 'newAgent', flow, index: 0 },
      { kind: 'sessionsProject', flow, index: 12 },
      { kind: 'sessionsPage', flow, page: 3 },
      { kind: 'sessionsOpen', flow, index: 9 },
      { kind: 'cancel', flow },
    ] as const
    for (const c of cases) {
      const data = encodeCallback(c)
      expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(MAX_CALLBACK_BYTES)
      expect(decodeCallback(data)).toEqual(c)
    }
    expect(encodeCallback({ kind: 'mode', topicId, mode: 'qa' })).toBe(`m:${topicId}:q`)
    expect(encodeCallback({ kind: 'newProject', flow, index: 2 })).toBe('np:abcdefgh:2')
    expect(encodeCallback({ kind: 'cancel', flow })).toBe('x:abcdefgh')
  })

  test('forged or malformed data decodes to null', () => {
    for (const data of [
      undefined,
      '',
      'm:not-a-uuid:c',
      `m:${topicId}:z`,
      `m:${topicId}`,
      `m:${topicId}:c:extra`,
      'np:ABCDEFGH:1',
      'np:abc:1', // flow too short
      'np:abcdefgh:-1',
      'np:abcdefgh:99999',
      'np:abcdefgh:1e3',
      'np:abcdefgh',
      'x:abcdefgh:1',
      'zz:abcdefgh:1',
      `np:abcdefgh:1${' '.repeat(70)}`,
      "np:abcdefgh:1' or 1=1",
    ]) {
      expect(decodeCallback(data)).toBeNull()
    }
  })
})

// --- draft steps -------------------------------------------------------------------------

describe('draft steps', () => {
  test('toolLine names the tool and its key argument, on one line', () => {
    expect(toolLine('Bash', { command: 'ls -la\n  /tmp' })).toBe('⚡ Bash ls -la /tmp')
    expect(toolLine('Read', { file_path: 'src/a.ts' })).toBe('📖 Read src/a.ts')
    expect(toolLine('mcp__playwright__browser_click', {})).toBe('🔧 browser_click')
    expect(toolLine('Bash', { command: 'x'.repeat(500) }).length).toBeLessThanOrEqual(100)
  })

  test('stepLinesOf reads main-thread tool calls and text, skips subagent chatter', () => {
    const payload = {
      message: {
        content: [
          { type: 'text', text: 'Looking around' },
          { type: 'tool_use', name: 'Grep', input: { pattern: 'login' } },
        ],
      },
    }
    expect(stepLinesOf({ type: 'assistant', parentToolUseId: null, payload })).toEqual([
      '💬 Looking around',
      '🔎 Grep “login”',
    ])
    expect(stepLinesOf({ type: 'assistant', parentToolUseId: 'tu_1', payload })).toEqual([])
    expect(stepLinesOf({ type: 'user', parentToolUseId: null, payload })).toEqual([])
  })

  test('renderDraft escapes for HTML', () => {
    expect(renderDraft(['⚡ Bash echo "<a>" && true'])).toBe(
      '⚡ Bash echo "&lt;a&gt;" &amp;&amp; true',
    )
  })
})

// --- relay plan ----------------------------------------------------------------------------

describe('planRelay and outcomeLine', () => {
  test('catch-up relays only the newest 3 sendable turns, marked offline, and covers every turn', () => {
    const turns = [1, 2, 3, 4, 5].map((seq) => ended(seq))
    const plan = planRelay(turns, { catchUp: true })
    expect(plan.map((item) => item.turn.promptSeq)).toEqual([1, 2, 3, 4, 5])
    expect(plan.filter((item) => item.relay).map((item) => item.turn.promptSeq)).toEqual([3, 4, 5])
    expect(plan.every((item) => item.offline)).toBe(true)
  })

  test('continuing is never relayed; drained with text is; drained without text is not', () => {
    const plan = planRelay(
      [
        ended(1, { outcome: 'continuing' }),
        ended(2, { outcome: 'drained' }),
        ended(3, { outcome: 'drained', finalText: '  ' }),
        ended(4, { outcome: 'failed', finalText: null }),
      ],
      { catchUp: false },
    )
    expect(plan.map((item) => item.relay)).toEqual([false, true, false, true])
    expect(plan.some((item) => item.offline)).toBe(false)
  })

  test('outcomeLine: null for normal endings, localized line (with detail) otherwise', () => {
    expect(outcomeLine('en', 'completed', null)).toBeNull()
    expect(outcomeLine('en', 'drained', null)).toBeNull()
    expect(outcomeLine('en', 'stopped_turn_limit', null)).toBe(t('en', 'outcome.limit'))
    expect(outcomeLine('ru', 'interrupted', null)).toBe(t('ru', 'outcome.interrupted'))
    expect(outcomeLine('en', 'failed', 'boom\n  bang')).toBe(
      `${t('en', 'outcome.failed')}: boom bang`,
    )
    expect(outcomeLine('en', 'something_new', null)).toBe(t('en', 'outcome.unknown'))
  })
})

// --- commands -----------------------------------------------------------------------------

describe('parseCommand and promptTitle', () => {
  test('commands, with and without @bot and arguments', () => {
    expect(parseCommand('/new Fix login')).toEqual({ name: 'new', args: 'Fix login' })
    expect(parseCommand('/NEW@agentoo_test_bot  Fix  ')).toEqual({ name: 'new', args: 'Fix' })
    expect(parseCommand('/stop')).toEqual({ name: 'stop', args: '' })
    expect(parseCommand('/etc/hosts')).toBeNull()
    expect(parseCommand('hello /new')).toBeNull()
    expect(parseCommand(undefined)).toBeNull()
  })

  test('promptTitle is one line of about 60 characters', () => {
    const title = promptTitle(`Please fix\n\nthe login page ${'very '.repeat(40)}now`)
    expect(title).not.toBeNull()
    expect(title as string).not.toMatch(/\n/)
    expect((title as string).length).toBeLessThanOrEqual(60)
    expect((title as string).startsWith('Please fix the login page')).toBe(true)
    expect(promptTitle('   \n ')).toBeNull()
  })
})
