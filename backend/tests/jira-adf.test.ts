// ADF -> Markdown, as exact strings. The converter is pure, so every node type
// is pinned by what it writes, and the cases that matter beyond the happy path
// (nested lists, tables, text that must not become structure, trees that are
// not what Jira documents) are pinned too.

import { expect, test } from 'bun:test'
import './setup-env'
import { adfToMarkdown } from '../src/features/jira/adf'

type Node = Record<string, unknown>

const doc = (...content: Node[]): Node => ({ type: 'doc', version: 1, content })
const p = (...content: Node[]): Node => ({ type: 'paragraph', content })
const t = (text: string, ...marks: Node[]): Node => ({
  type: 'text',
  text,
  ...(marks.length > 0 && { marks }),
})
const mark = (type: string, attrs?: Node): Node => ({ type, ...(attrs && { attrs }) })
const li = (...content: Node[]): Node => ({ type: 'listItem', content })
const ul = (...items: Node[]): Node => ({ type: 'bulletList', content: items })
const ol = (order: number | undefined, ...items: Node[]): Node => ({
  type: 'orderedList',
  ...(order !== undefined && { attrs: { order } }),
  content: items,
})
const md = (...content: Node[]) => adfToMarkdown(doc(...content))

// --- the entry point -------------------------------------------------------------

test('null, undefined and non-document values are an empty description', () => {
  expect(adfToMarkdown(null)).toBe('')
  expect(adfToMarkdown(undefined)).toBe('')
  expect(adfToMarkdown(42)).toBe('')
  expect(adfToMarkdown([])).toBe('')
  expect(adfToMarkdown({})).toBe('')
})

test('a plain string, as older Jira data has, is used as it is', () => {
  expect(adfToMarkdown('  Just some text\nover two lines \n')).toBe('Just some text\nover two lines')
})

test('a bare node that is not a doc still renders', () => {
  expect(adfToMarkdown(p(t('hello')))).toBe('hello')
})

test('the same tree always gives the same bytes', () => {
  const tree = doc(p(t('a', mark('strong'), mark('em'))), ul(li(p(t('b')))))
  expect(adfToMarkdown(tree)).toBe(adfToMarkdown(JSON.parse(JSON.stringify(tree))))
})

// --- text and marks --------------------------------------------------------------

test('paragraphs are separated by a blank line', () => {
  expect(md(p(t('one')), p(t('two')))).toBe('one\n\ntwo')
})

test('an empty paragraph produces nothing', () => {
  expect(md(p(t('one')), p(), p(t('two')))).toBe('one\n\ntwo')
})

test('strong, em, strike and code marks', () => {
  expect(md(p(t('b', mark('strong')), t(' '), t('i', mark('em')), t(' '), t('s', mark('strike'))))).toBe(
    '**b** *i* ~~s~~',
  )
  expect(md(p(t('npm run build', mark('code'))))).toBe('`npm run build`')
})

test('marks nest in a fixed order whatever order the tree lists them in', () => {
  const a = md(p(t('x', mark('strong'), mark('em'))))
  const b = md(p(t('x', mark('em'), mark('strong'))))
  expect(a).toBe('***x***')
  expect(b).toBe(a)
})

test('space at the edge of an emphasised run moves outside the markers', () => {
  expect(md(p(t(' padded ', mark('strong')), t('after')))).toBe(' **padded** after'.trim())
  expect(md(p(t('a'), t(' bold ', mark('strong')), t('b')))).toBe('a **bold** b')
})

test('code containing backticks gets a longer fence', () => {
  expect(md(p(t('a`b', mark('code'))))).toBe('``a`b``')
  expect(md(p(t('`tick`', mark('code'))))).toBe('`` `tick` ``')
})

test('a link mark becomes a Markdown link', () => {
  expect(md(p(t('docs', mark('link', { href: 'https://example.com/a' }))))).toBe(
    '[docs](https://example.com/a)',
  )
})

test('a link target with spaces or parentheses is wrapped in angle brackets', () => {
  expect(md(p(t('x', mark('link', { href: 'https://example.com/a b' }))))).toBe(
    '[x](<https://example.com/a b>)',
  )
  expect(md(p(t('x', mark('link', { href: 'https://example.com/a_(b)' }))))).toBe(
    '[x](<https://example.com/a_(b)>)',
  )
})

test('a link that is not http(s) or mailto is not made a link', () => {
  expect(md(p(t('click', mark('link', { href: 'javascript:alert(1)' }))))).toBe('click')
  expect(md(p(t('mail', mark('link', { href: 'mailto:a@example.com' }))))).toBe(
    '[mail](mailto:a@example.com)',
  )
})

test('brackets in link text are escaped', () => {
  expect(md(p(t('[WIP] x', mark('link', { href: 'https://e.com' }))))).toBe(
    '[\\[WIP\\] x](https://e.com)',
  )
})

test('underline, colour, sub/superscript marks are ignored without losing the text', () => {
  expect(
    md(p(t('plain', mark('underline'), mark('textColor', { color: '#ff0000' }), mark('subsup', { type: 'sub' })))),
  ).toBe('plain')
})

test('a hard break is a Markdown line break', () => {
  expect(md(p(t('one'), { type: 'hardBreak' }, t('two')))).toBe('one  \ntwo')
})

// --- escaping --------------------------------------------------------------------

test('text that would start a heading at the start of a line is escaped', () => {
  expect(md(p(t('# not a heading')))).toBe('\\# not a heading')
  expect(md(p(t('line'), { type: 'hardBreak' }, t('## also not')))).toBe('line  \n\\## also not')
  // No space after the hash: not a heading in Markdown, left readable.
  expect(md(p(t('#hashtag')))).toBe('#hashtag')
})

test('a leading quote marker and a rule-like line are escaped', () => {
  expect(md(p(t('> quoted?')))).toBe('\\> quoted?')
  expect(md(p(t('---')))).toBe('\\---')
})

test('asterisks and backticks in plain text are escaped, underscores only at word edges', () => {
  expect(md(p(t('use *.ts and `x`')))).toBe('use \\*.ts and \\`x\\`')
  expect(md(p(t('snake_case_name stays')))).toBe('snake_case_name stays')
  expect(md(p(t('_emphasis_ would be')))).toBe('\\_emphasis\\_ would be')
})

test('a backslash is only doubled where it would swallow punctuation', () => {
  expect(md(p(t('C:\\temp\\file')))).toBe('C:\\temp\\file')
  expect(md(p(t('a \\* b')))).toBe('a \\\\\\* b')
})

test('an angle bracket is escaped only where it could open a tag', () => {
  expect(md(p(t('a < b and <script>')))).toBe('a < b and \\<script>')
})

test('a bracketed prefix and a plain dash list are left readable', () => {
  expect(md(p(t('[WIP] something')))).toBe('[WIP] something')
  expect(md(p(t('- looks like a list')))).toBe('- looks like a list')
})

// --- headings and blocks ---------------------------------------------------------

test('headings carry their level, and an offset pushes them down, capped at 6', () => {
  expect(md({ type: 'heading', attrs: { level: 2 }, content: [t('Title')] })).toBe('## Title')
  expect(adfToMarkdown(doc({ type: 'heading', attrs: { level: 1 }, content: [t('A')] }), { headingOffset: 2 })).toBe(
    '### A',
  )
  expect(adfToMarkdown(doc({ type: 'heading', attrs: { level: 5 }, content: [t('B')] }), { headingOffset: 3 })).toBe(
    '###### B',
  )
  expect(md({ type: 'heading', content: [t('No level')] })).toBe('# No level')
})

test('a rule', () => {
  expect(md(p(t('a')), { type: 'rule' }, p(t('b')))).toBe('a\n\n---\n\nb')
})

test('a code block is fenced, with its language', () => {
  expect(
    md({ type: 'codeBlock', attrs: { language: 'ts' }, content: [t('const a = 1\nconst b = 2')] }),
  ).toBe('```ts\nconst a = 1\nconst b = 2\n```')
  expect(md({ type: 'codeBlock', content: [t('plain')] })).toBe('```\nplain\n```')
})

test('code is not escaped, and a longer fence is used when it contains one', () => {
  expect(md({ type: 'codeBlock', content: [t('*a* _b_ # c')] })).toBe('```\n*a* _b_ # c\n```')
  expect(md({ type: 'codeBlock', content: [t('```\ninner\n```')] })).toBe(
    '````\n```\ninner\n```\n````',
  )
})

test('a blockquote prefixes every line, blank ones included', () => {
  expect(md({ type: 'blockquote', content: [p(t('one')), p(t('two'))] })).toBe('> one\n>\n> two')
})

test('panels become a labelled blockquote', () => {
  const panel = (panelType: string) => ({
    type: 'panel',
    attrs: { panelType },
    content: [p(t('Heads up'))],
  })
  expect(md(panel('info'))).toBe('> **Info:** Heads up')
  expect(md(panel('warning'))).toBe('> **Warning:** Heads up')
  expect(md(panel('error'))).toBe('> **Error:** Heads up')
  expect(md(panel('success'))).toBe('> **Success:** Heads up')
  expect(md(panel('note'))).toBe('> **Note:** Heads up')
  expect(md(panel('custom'))).toBe('> **Note:** Heads up')
})

test('expand and nestedExpand: the title in bold, then the content', () => {
  expect(md({ type: 'expand', attrs: { title: 'Details' }, content: [p(t('inside'))] })).toBe(
    '**Details**\n\ninside',
  )
  expect(md({ type: 'nestedExpand', attrs: {}, content: [p(t('inside'))] })).toBe('inside')
})

// --- lists -----------------------------------------------------------------------

test('bullet and ordered lists', () => {
  expect(md(ul(li(p(t('a'))), li(p(t('b')))))).toBe('- a\n- b')
  expect(md(ol(undefined, li(p(t('a'))), li(p(t('b')))))).toBe('1. a\n2. b')
})

test('an ordered list starts where its order attribute says', () => {
  expect(md(ol(5, li(p(t('a'))), li(p(t('b')))))).toBe('5. a\n6. b')
})

test('nested lists are indented under their item', () => {
  expect(
    md(
      ul(
        li(p(t('parent')), ul(li(p(t('child one'))), li(p(t('child two')), ul(li(p(t('grandchild'))))))),
        li(p(t('sibling'))),
      ),
    ),
  ).toBe('- parent\n  - child one\n  - child two\n    - grandchild\n- sibling')
})

test('a numbered list nested in a bullet, and the reverse', () => {
  expect(
    md(ul(li(p(t('steps')), ol(undefined, li(p(t('first'))), li(p(t('second'))))))),
  ).toBe('- steps\n  1. first\n  2. second')
  expect(md(ol(undefined, li(p(t('step')), ul(li(p(t('detail')))))))).toBe('1. step\n   - detail')
})

test('a list item with two paragraphs keeps the second under the marker', () => {
  expect(md(ul(li(p(t('first')), p(t('second')))))).toBe('- first\n\n  second')
})

test('a paragraph after a list is separated from it', () => {
  expect(md(ul(li(p(t('a')))), p(t('after')))).toBe('- a\n\nafter')
})

test('a code block in a list item stays inside it', () => {
  expect(
    md(ul(li(p(t('run')), { type: 'codeBlock', content: [t('make')] }))),
  ).toBe('- run\n\n  ```\n  make\n  ```')
})

test('a heading-like first line in a list item is escaped', () => {
  expect(md(ul(li(p(t('# x')))))).toBe('- \\# x')
})

test('task lists render checkboxes by state', () => {
  const task = (state: string, text: string) => ({
    type: 'taskItem',
    attrs: { localId: 'x', state },
    content: [t(text)],
  })
  expect(md({ type: 'taskList', content: [task('DONE', 'shipped'), task('TODO', 'next')] })).toBe(
    '- [x] shipped\n- [ ] next',
  )
})

test('a task list nested beside an item is indented', () => {
  const item = (state: string, text: string) => ({ type: 'taskItem', attrs: { state }, content: [t(text)] })
  expect(
    md({
      type: 'taskList',
      content: [item('TODO', 'parent'), { type: 'taskList', content: [item('DONE', 'child')] }],
    }),
  ).toBe('- [ ] parent\n  - [x] child')
})

test('decision lists render as list items', () => {
  expect(
    md({
      type: 'decisionList',
      content: [
        { type: 'decisionItem', attrs: { state: 'DECIDED' }, content: [t('Use Postgres')] },
        { type: 'decisionItem', attrs: { state: 'DECIDED' }, content: [t('Ship Friday')] },
      ],
    }),
  ).toBe('- Use Postgres\n- Ship Friday')
})

// --- tables ----------------------------------------------------------------------

const cell = (type: 'tableHeader' | 'tableCell', ...content: Node[]): Node => ({
  type,
  attrs: {},
  content: content.length > 0 ? content : [p()],
})
const row = (...cells: Node[]): Node => ({ type: 'tableRow', content: cells })

test('a table becomes a GFM table with the first row as the header', () => {
  expect(
    md({
      type: 'table',
      content: [
        row(cell('tableHeader', p(t('Name'))), cell('tableHeader', p(t('Role')))),
        row(cell('tableCell', p(t('Ann'))), cell('tableCell', p(t('Dev')))),
        row(cell('tableCell', p(t('Bo'))), cell('tableCell', p(t('QA')))),
      ],
    }),
  ).toBe('| Name | Role |\n| --- | --- |\n| Ann | Dev |\n| Bo | QA |')
})

test('a table whose first row is not marked as a header still gets one', () => {
  expect(
    md({
      type: 'table',
      content: [
        row(cell('tableCell', p(t('a'))), cell('tableCell', p(t('b')))),
        row(cell('tableCell', p(t('c'))), cell('tableCell', p(t('d')))),
      ],
    }),
  ).toBe('| a | b |\n| --- | --- |\n| c | d |')
})

test('pipes in a cell are escaped and newlines flattened', () => {
  expect(
    md({
      type: 'table',
      content: [
        row(cell('tableHeader', p(t('x'))), cell('tableHeader', p(t('y')))),
        row(cell('tableCell', p(t('a|b')), p(t('second line'))), cell('tableCell', p(t('c'), { type: 'hardBreak' }, t('d')))),
      ],
    }),
  ).toBe('| x | y |\n| --- | --- |\n| a\\|b second line | c d |')
})

test('a short row is padded to the table width', () => {
  expect(
    md({
      type: 'table',
      content: [
        row(cell('tableHeader', p(t('a'))), cell('tableHeader', p(t('b'))), cell('tableHeader', p(t('c')))),
        row(cell('tableCell', p(t('1')))),
      ],
    }),
  ).toBe('| a | b | c |\n| --- | --- | --- |\n| 1 |  |  |')
})

test('an empty table produces nothing', () => {
  expect(md(p(t('before')), { type: 'table', content: [] })).toBe('before')
})

// --- inline nodes ----------------------------------------------------------------

test('mentions use their text', () => {
  expect(md(p(t('cc '), { type: 'mention', attrs: { id: 'u1', text: '@Ann Lee' } }))).toBe(
    'cc @Ann Lee',
  )
})

test('emoji use their text, then their short name', () => {
  expect(md(p({ type: 'emoji', attrs: { shortName: ':smile:', text: '😄' } }))).toBe('😄')
  expect(md(p({ type: 'emoji', attrs: { shortName: ':smile:' } }))).toBe(':smile:')
})

test('inline, block and embed cards become their URL', () => {
  const url = 'https://acme.atlassian.net/browse/AB-1'
  expect(md(p(t('see '), { type: 'inlineCard', attrs: { url } }))).toBe(`see <${url}>`)
  expect(md({ type: 'blockCard', attrs: { url } })).toBe(`<${url}>`)
  expect(md({ type: 'embedCard', attrs: { url, layout: 'wide' } })).toBe(`<${url}>`)
  // The URL can sit in the card's data instead.
  expect(md(p({ type: 'inlineCard', attrs: { data: { url, name: 'AB-1' } } }))).toBe(`<${url}>`)
})

test('a card with a URL that is not http(s) is dropped', () => {
  expect(md(p({ type: 'inlineCard', attrs: { url: 'javascript:alert(1)' } }))).toBe('')
})

test('a date is rendered as YYYY-MM-DD in UTC', () => {
  expect(md(p({ type: 'date', attrs: { timestamp: '1581638400000' } }))).toBe('2020-02-14')
  expect(md(p({ type: 'date', attrs: { timestamp: 1581638400000 } }))).toBe('2020-02-14')
  expect(md(p(t('due '), { type: 'date', attrs: { timestamp: 'nonsense' } }))).toBe('due')
})

test('a status lozenge is its text in brackets', () => {
  expect(md(p(t('now '), { type: 'status', attrs: { text: 'IN PROGRESS', color: 'blue' } }))).toBe(
    'now [IN PROGRESS]',
  )
})

test('media nodes become an attachment note named by alt, filename or id', () => {
  const single = (attrs: Node) => ({
    type: 'mediaSingle',
    content: [{ type: 'media', attrs: { type: 'file', ...attrs } }],
  })
  expect(md(single({ alt: 'Login screen', id: 'abc' }))).toBe('[attachment: Login screen]')
  expect(md(single({ filename: 'trace.log', id: 'abc' }))).toBe('[attachment: trace.log]')
  expect(md(single({ id: 'abc-123' }))).toBe('[attachment: abc-123]')
  expect(md({ type: 'mediaGroup', content: [{ type: 'media', attrs: { id: 'one' } }] })).toBe(
    '[attachment: one]',
  )
  expect(md(p(t('see '), { type: 'mediaInline', attrs: { id: 'inline-1' } }))).toBe(
    'see [attachment: inline-1]',
  )
})

// --- trees that are not what Jira documents --------------------------------------

test('an unknown block renders its children', () => {
  expect(
    md({ type: 'layoutSection', content: [{ type: 'layoutColumn', content: [p(t('left'))] }, { type: 'layoutColumn', content: [p(t('right'))] }] }),
  ).toBe('left\n\nright')
})

test('an unknown inline node renders its text or its children', () => {
  expect(md(p(t('a '), { type: 'futureThing', text: 'kept' }, t(' b')))).toBe('a kept b')
  expect(md(p({ type: 'inlineExtension', content: [t('inside')] }))).toBe('inside')
})

test('an unknown node with nothing in it renders nothing and does not throw', () => {
  expect(md({ type: 'brandNewNode' }, p(t('after')))).toBe('after')
})

test('malformed pieces are skipped, not thrown on', () => {
  const messy = {
    type: 'doc',
    content: [
      null,
      42,
      'string',
      { type: 'paragraph', content: 'not an array' },
      { type: 'paragraph', content: [{ type: 'text', text: 7 }, { type: 'text', text: 'ok', marks: 'x' }] },
      { type: 'heading', attrs: { level: 'two' }, content: [t('H')] },
      { type: 'orderedList', attrs: { order: 'x' }, content: [{ type: 'listItem', content: null }] },
    ],
  }
  expect(adfToMarkdown(messy)).toBe('ok\n\n# H')
})

test('a tree nested too deeply is reported, not silently emptied', () => {
  let node: Node = p(t('deep'))
  for (let i = 0; i < 200; i += 1) node = { type: 'blockquote', content: [node] }
  expect(adfToMarkdown(doc(node))).toContain('could not be converted')
})

test('a realistic description comes out readable', () => {
  const description = doc(
    { type: 'heading', attrs: { level: 2 }, content: [t('Problem')] },
    p(t('Login fails for users with a '), t('+', mark('code')), t(' in their address.')),
    { type: 'heading', attrs: { level: 2 }, content: [t('Steps')] },
    ol(undefined, li(p(t('Open '), t('/login', mark('link', { href: 'https://app.example.com/login' })))), li(p(t('Enter '), t('a+b@example.com', mark('code'))))),
    { type: 'panel', attrs: { panelType: 'warning' }, content: [p(t('Happens in prod only'))] },
  )
  expect(adfToMarkdown(description)).toBe(
    [
      '## Problem',
      '',
      'Login fails for users with a `+` in their address.',
      '',
      '## Steps',
      '',
      '1. Open [/login](https://app.example.com/login)',
      '2. Enter `a+b@example.com`',
      '',
      '> **Warning:** Happens in prod only',
    ].join('\n'),
  )
})
