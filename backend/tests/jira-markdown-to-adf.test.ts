// Markdown to ADF (features/jira/markdown-to-adf.ts): what the agent writes,
// as the tree Jira takes. Each case pins the shape Jira's schema allows, since
// Jira refuses a whole description over one node out of place.

import { expect, test } from 'bun:test'
import './setup-env'
import { adfToMarkdown } from '@/features/jira/adf'
import {
  AGENT_MARK,
  type AdfNode,
  hasContentMarkdownLoses,
  MAX_MARKDOWN_CHARS,
  markdownToAdf,
  mentionsIn,
  withoutAgentMark,
} from '@/features/jira/markdown-to-adf'

const doc = (md: string, options = {}) => markdownToAdf(md, options)
const text = (value: string, marks?: unknown[]) =>
  marks ? { type: 'text', text: value, marks } : { type: 'text', text: value }

test('a paragraph with emphasis, strong, strike, code and a link', () => {
  expect(doc('Hi *there* **bold** ~~gone~~ `x()` [site](https://a.example)').content).toEqual([
    {
      type: 'paragraph',
      content: [
        text('Hi '),
        text('there', [{ type: 'em' }]),
        text(' '),
        text('bold', [{ type: 'strong' }]),
        text(' '),
        text('gone', [{ type: 'strike' }]),
        text(' '),
        text('x()', [{ type: 'code' }]),
        text(' '),
        text('site', [{ type: 'link', attrs: { href: 'https://a.example' } }]),
      ],
    },
  ])
})

test('code drops every mark but link, as Jira requires', () => {
  const [para] = doc('**`strong code`**').content
  expect(para?.content).toEqual([text('strong code', [{ type: 'code' }])])
})

test('a link to something other than http, https or mailto stays text', () => {
  const [para] = doc('[click](javascript:alert(1))').content
  expect(para?.content).toEqual([text('click')])
})

test('headings, a rule, a code block with its language, and a quote', () => {
  expect(doc('# Title\n\n---\n\n```ts\nconst a = 1\n```\n\n> quoted').content).toEqual([
    { type: 'heading', attrs: { level: 1 }, content: [text('Title')] },
    { type: 'rule' },
    { type: 'codeBlock', attrs: { language: 'ts' }, content: [text('const a = 1')] },
    { type: 'blockquote', content: [{ type: 'paragraph', content: [text('quoted')] }] },
  ])
})

test('a heading inside a quote becomes a bold paragraph, and a quote in a quote is flattened', () => {
  const [quote] = doc('> ## Steps\n> > inner').content
  expect(quote?.type).toBe('blockquote')
  expect(quote?.content).toEqual([
    { type: 'paragraph', content: [text('Steps', [{ type: 'strong' }])] },
    { type: 'paragraph', content: [text('inner')] },
  ])
})

test('bullet and ordered lists, nested, each item starting with a paragraph', () => {
  const [bullets, ordered] = doc('- one\n  - nested\n- two\n\n3. three\n4. four').content
  expect(bullets).toEqual({
    type: 'bulletList',
    content: [
      {
        type: 'listItem',
        content: [
          { type: 'paragraph', content: [text('one')] },
          {
            type: 'bulletList',
            content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [text('nested')] }] }],
          },
        ],
      },
      { type: 'listItem', content: [{ type: 'paragraph', content: [text('two')] }] },
    ],
  })
  expect(ordered?.type).toBe('orderedList')
  expect(ordered?.attrs).toEqual({ order: 3 })
})

test('a list of checkboxes is a task list', () => {
  const [list] = doc('- [x] done\n- [ ] todo').content
  expect(list?.type).toBe('taskList')
  const items = list?.content as AdfNode[]
  expect(items.map((i) => [i.type, i.attrs?.state, i.content])).toEqual([
    ['taskItem', 'DONE', [text('done')]],
    ['taskItem', 'TODO', [text('todo')]],
  ])
  const ids = [list?.attrs?.localId, ...items.map((i) => i.attrs?.localId)]
  expect(new Set(ids).size).toBe(3)
})

test('a table, its first row as headers', () => {
  const [table] = doc('| a | b |\n|---|---|\n| 1 | **2** |').content
  expect(table?.type).toBe('table')
  const [head, row] = table?.content as AdfNode[]
  expect(head?.content?.map((c) => c.type)).toEqual(['tableHeader', 'tableHeader'])
  expect(row?.content?.[1]).toEqual({
    type: 'tableCell',
    content: [{ type: 'paragraph', content: [text('2', [{ type: 'strong' }])] }],
  })
})

test('an image becomes a link to it', () => {
  const [para] = doc('![screen](https://a.example/s.png)').content
  expect(para?.content).toEqual([
    text('screen', [{ type: 'link', attrs: { href: 'https://a.example/s.png' } }]),
  ])
})

test('a hard break is kept', () => {
  const [para] = doc('one  \ntwo').content
  expect(para?.content).toEqual([text('one'), { type: 'hardBreak' }, text('two')])
})

test('[~accountid:…] is a mention', () => {
  const [para] = doc('ping [~accountid:712020:abc-1] please').content
  expect(para?.content).toEqual([
    text('ping '),
    { type: 'mention', attrs: { id: '712020:abc-1' } },
    text(' please'),
  ])
})

test("a description's own @mentions survive a rewrite of its text", () => {
  const original = {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'paragraph',
        content: [text('Ask '), { type: 'mention', attrs: { id: 'acct-2', text: '@Maksym Shmalii' } }],
      },
    ],
  }
  const mentions = mentionsIn(original)
  expect([...mentions]).toEqual([['@Maksym Shmalii', 'acct-2']])
  // Round trip: ADF → the Markdown the agent reads → ADF again.
  const markdown = adfToMarkdown(original)
  const [para] = doc(`${markdown} today`, { mentions }).content
  expect(para?.content).toEqual([
    text('Ask '),
    { type: 'mention', attrs: { id: 'acct-2', text: '@Maksym Shmalii' } },
    text(' today'),
  ])
})

test('the mark closes the document, once, however often it is written', () => {
  const marked = doc('Report.\n\n*— Agentoo*\n\n', { mark: true })
  expect(marked.content).toHaveLength(2)
  const last = marked.content.at(-1)
  expect(last?.content?.[0]?.text).toBe(AGENT_MARK)
  expect(last?.content?.[0]?.marks?.map((m) => m.type)).toEqual(['em', 'textColor'])
  // And reads back as one line the agent recognises and strips.
  expect(withoutAgentMark(adfToMarkdown(marked))).toBe('Report.')
})

test('an empty description with the mark is just the mark', () => {
  expect(doc('', { mark: true }).content).toHaveLength(1)
})

test('content Markdown cannot carry is detected', () => {
  const withMedia = {
    type: 'doc',
    content: [{ type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'x' } }] }],
  }
  expect(hasContentMarkdownLoses(withMedia)).toBe(true)
  expect(hasContentMarkdownLoses(doc('plain **text**'))).toBe(false)
  expect(hasContentMarkdownLoses(null)).toBe(false)
})

test('raw HTML is kept as text, not dropped', () => {
  const [para] = doc('<b>bold?</b>').content
  expect(JSON.stringify(para)).toContain('bold?')
})

test('the same text always gives the same tree', () => {
  const md = '- [ ] a\n- [x] b\n\n| x |\n|---|\n| y |'
  expect(JSON.stringify(doc(md))).toBe(JSON.stringify(doc(md)))
})

test('the Markdown limit stays under Jira’s field limit', () => {
  expect(MAX_MARKDOWN_CHARS).toBeLessThan(32_767)
})
