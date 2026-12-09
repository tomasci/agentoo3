// The task document: what attaching a Jira issue saves for the agent. Pure, so
// pinned as exact text, with the property that matters most stated on its own: an
// unchanged issue gives identical bytes.

import { expect, test } from 'bun:test'
import './setup-env'
import type { JiraCommentPage, JiraIssue } from '../src/features/jira/client'
import {
  buildIssueMarkdown,
  COMMENT_MAX_CHARS,
  DESCRIPTION_MAX_CHARS,
  DOCUMENT_MAX_BYTES,
  issueUrl,
} from '../src/features/jira/markdown'

const SITE = 'https://acme.atlassian.net'

const adf = (...paragraphs: string[]) => ({
  type: 'doc',
  version: 1,
  content: paragraphs.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
})

const issue = (over: Partial<JiraIssue> = {}): JiraIssue => ({
  id: '10001',
  key: 'AB-1234',
  summary: 'Login fails with a plus sign',
  status: 'In Progress',
  statusCategory: 'indeterminate',
  issueType: 'Bug',
  priority: 'High',
  assignee: 'Ann Lee',
  reporter: 'Bo Chen',
  labels: ['auth', 'regression'],
  components: ['Web'],
  fixVersions: ['2.4'],
  parent: { key: 'AB-1000', summary: 'Auth rework', status: 'Open' },
  subtasks: [],
  links: [],
  description: adf('Users with a + in their address cannot log in.'),
  attachments: [],
  created: '2026-03-01T09:00:00.000Z',
  updated: '2026-03-04T12:30:00.000Z',
  ...over,
})

const noComments: JiraCommentPage = { comments: [], total: 0 }

const build = (i: JiraIssue = issue(), comments: JiraCommentPage = noComments) =>
  buildIssueMarkdown({ issue: i, comments, siteUrl: SITE })

test('the document for a full issue is exact', () => {
  const out = build(
    issue({
      subtasks: [{ key: 'AB-1235', summary: 'Encode the address', status: 'To Do' }],
      links: [
        { key: 'AB-1300', summary: 'Release 2.4', status: 'Open', relation: 'blocks' },
        { key: 'AB-1100', summary: 'Old login', status: 'Done', relation: 'is blocked by' },
      ],
      attachments: [{ filename: 'trace.log', mimeType: 'text/plain', size: 2048 }],
    }),
    {
      comments: [
        { id: '1', author: 'Bo Chen', created: '2026-03-02T10:00:00.000Z', body: adf('Reproduced.') },
        { id: '2', author: 'Ann Lee', created: '2026-03-03T11:00:00.000Z', body: adf('On it.') },
      ],
      total: 2,
    },
  )
  expect(out).toBe(
    [
      '# AB-1234: Login fails with a plus sign',
      '',
      '- **Type:** Bug',
      '- **Status:** In Progress',
      '- **Priority:** High',
      '- **Assignee:** Ann Lee',
      '- **Reporter:** Bo Chen',
      '- **Labels:** auth, regression',
      '- **Components:** Web',
      '- **Fix versions:** 2.4',
      '- **Parent:** AB-1000 — Auth rework (Open)',
      '- **Created:** 2026-03-01T09:00:00.000Z',
      '- **Updated:** 2026-03-04T12:30:00.000Z',
      '- **Link:** https://acme.atlassian.net/browse/AB-1234',
      '',
      '## Description',
      '',
      'Users with a + in their address cannot log in.',
      '',
      '## Subtasks',
      '',
      '- AB-1235 — Encode the address (To Do)',
      '',
      '## Linked issues',
      '',
      '- blocks AB-1300 — Release 2.4 (Open)',
      '- is blocked by AB-1100 — Old login (Done)',
      '',
      '## Attachments',
      '',
      '- trace.log (text/plain, 2.0 KB) — not downloaded',
      '',
      '## Comments (2)',
      '',
      '### Bo Chen — 2026-03-02T10:00:00.000Z',
      '',
      'Reproduced.',
      '',
      '### Ann Lee — 2026-03-03T11:00:00.000Z',
      '',
      'On it.',
      '',
    ].join('\n'),
  )
})

test('lines with nothing to say are left out, and an empty description says so', () => {
  const out = build(
    issue({
      priority: null,
      assignee: null,
      reporter: null,
      labels: [],
      components: [],
      fixVersions: [],
      parent: null,
      created: null,
      updated: null,
      description: null,
    }),
  )
  expect(out).toBe(
    [
      '# AB-1234: Login fails with a plus sign',
      '',
      '- **Type:** Bug',
      '- **Status:** In Progress',
      '- **Link:** https://acme.atlassian.net/browse/AB-1234',
      '',
      '## Description',
      '',
      '_No description._',
      '',
    ].join('\n'),
  )
})

test('sections for subtasks, links, attachments and comments appear only when there is something in them', () => {
  const out = build()
  for (const heading of ['## Subtasks', '## Linked issues', '## Attachments', '## Comments']) {
    expect(out).not.toContain(heading)
  }
})

test('the same input gives identical bytes, and nothing in it is a time of fetching', () => {
  const comments: JiraCommentPage = {
    comments: [{ id: '1', author: 'Bo', created: '2026-03-02T10:00:00.000Z', body: adf('x') }],
    total: 1,
  }
  const a = build(issue(), comments)
  // Time passing between two fetches must not show up in the bytes.
  const realNow = Date.now
  Date.now = () => realNow() + 86_400_000
  try {
    expect(build(issue(), comments)).toBe(a)
  } finally {
    Date.now = realNow
  }
  // Nor does a rebuilt object with the same content.
  expect(build(JSON.parse(JSON.stringify(issue())), JSON.parse(JSON.stringify(comments)))).toBe(a)
})

test('a change in Jira is a change in the bytes', () => {
  expect(build(issue({ status: 'Done' }))).not.toBe(build())
  expect(build(issue({ description: adf('Different.') }))).not.toBe(build())
  expect(build(issue(), { comments: [{ id: '1', author: 'A', created: null, body: adf('hi') }], total: 1 })).not.toBe(build())
})

test('comments are labelled "latest N of M" when there are more than shown', () => {
  const comments: JiraCommentPage = {
    comments: [
      { id: '1', author: 'Bo', created: '2026-03-02T10:00:00.000Z', body: adf('older') },
      { id: '2', author: 'Ann', created: '2026-03-03T10:00:00.000Z', body: adf('newer') },
    ],
    total: 57,
  }
  const out = build(issue(), comments)
  expect(out).toContain('## Comments (latest 2 of 57)')
  // Oldest first, as passed.
  expect(out.indexOf('older')).toBeLessThan(out.indexOf('newer'))
})

test('a comment with no author or body still reads', () => {
  const out = build(issue(), {
    comments: [{ id: '1', author: null, created: null, body: null }],
    total: 1,
  })
  expect(out).toContain('### Unknown author — unknown date\n\n_(empty comment)_')
})

test('headings inside a description sit below the document\'s own', () => {
  const out = build(
    issue({
      description: {
        type: 'doc',
        content: [{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Inside' }] }],
      },
    }),
  )
  expect(out).toContain('## Description\n\n### Inside')
})

test('values from Jira stay on one line', () => {
  const out = build(
    issue({
      summary: 'Two\nlines\r\nhere',
      assignee: 'Ann\nLee',
      labels: ['a\nb'],
    }),
  )
  expect(out).toContain('# AB-1234: Two lines here\n')
  expect(out).toContain('- **Assignee:** Ann Lee\n')
  expect(out).toContain('- **Labels:** a b\n')
})

test('an attachment with no details is just its name', () => {
  const out = build(issue({ attachments: [{ filename: 'a.bin', mimeType: null, size: null }] }))
  expect(out).toContain('- a.bin — not downloaded')
})

test('the link is on the site, whatever the trailing slash', () => {
  expect(issueUrl('https://acme.atlassian.net/', 'AB-1')).toBe('https://acme.atlassian.net/browse/AB-1')
  expect(issueUrl('http://127.0.0.1:8080', 'AB-1')).toBe('http://127.0.0.1:8080/browse/AB-1')
})

test('a description over the cap is cut, visibly', () => {
  const out = build(issue({ description: adf('x'.repeat(DESCRIPTION_MAX_CHARS + 500)) }))
  expect(out).toContain('_[truncated]_')
  expect(out).not.toContain('x'.repeat(DESCRIPTION_MAX_CHARS + 1))
  expect(out).toContain('x'.repeat(DESCRIPTION_MAX_CHARS))
})

test('a comment over the cap is cut, and the others are not', () => {
  const out = build(issue(), {
    comments: [
      { id: '1', author: 'A', created: null, body: adf('y'.repeat(COMMENT_MAX_CHARS + 100)) },
      { id: '2', author: 'B', created: null, body: adf('short one') },
    ],
    total: 2,
  })
  expect(out.match(/_\[truncated\]_/g)?.length).toBe(1)
  expect(out).toContain('short one')
})

test('the whole document is held to its byte budget, cutting between characters', () => {
  // Cyrillic is two bytes a character: a 100k-character description is ~200 KB,
  // and twenty full-size comments after it are far past the budget.
  const long = 'ы'.repeat(DESCRIPTION_MAX_CHARS)
  const out = build(issue({ description: adf(long) }), {
    comments: Array.from({ length: 20 }, (_, n) => ({
      id: String(n),
      author: 'A',
      created: null,
      body: adf('щ'.repeat(COMMENT_MAX_CHARS)),
    })),
    total: 20,
  })
  const bytes = new TextEncoder().encode(out)
  expect(bytes.length).toBeLessThanOrEqual(DOCUMENT_MAX_BYTES)
  expect(out.endsWith('_[truncated]_\n')).toBe(true)
  // No replacement character: the cut did not land inside one.
  expect(out).not.toContain('�')
})

test('a document within the budget is not touched', () => {
  const out = build()
  expect(out).not.toContain('truncated')
})
