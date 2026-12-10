// The Jira client's writes and the lookups that prepare them, against a fake
// `fetch`: the request each one sends, how Jira's answers (a 204 with no body
// among them) are read, and that a refusal keeps Jira's per-field reasons
// without ever carrying the token.

import { expect, test } from 'bun:test'
import './setup-env'
import { createJiraClient, type FetchLike, JiraApiError } from '../src/features/jira/client'

const SITE = 'https://acme.atlassian.net'
const EMAIL = 'ann@example.com'
const TOKEN = 'ATATT3xFfGF0-secret-token-value_123'

interface Seen {
  url: string
  method: string
  body: unknown
}

function fakeFetch(...answers: Response[]) {
  const seen: Seen[] = []
  const fetchImpl: FetchLike = async (input, init) => {
    seen.push({
      url: String(input),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    })
    return (answers[Math.min(seen.length - 1, answers.length - 1)] as Response).clone()
  }
  return { fetch: fetchImpl, seen }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const noContent = () => new Response(null, { status: 204 })

const client = (f: ReturnType<typeof fakeFetch>) =>
  createJiraClient({ baseUrl: SITE, email: EMAIL, apiToken: TOKEN, fetch: f.fetch, sleep: async () => {} })

async function failure(call: Promise<unknown>): Promise<JiraApiError> {
  try {
    await call
  } catch (error) {
    return error as JiraApiError
  }
  throw new Error('expected the call to fail')
}

test('createIssue posts the fields and returns the new key', async () => {
  const f = fakeFetch(json({ id: 10_001, key: 'AB-7', self: 'x' }, 201))
  const created = await client(f).createIssue({ project: { key: 'AB' }, summary: 'S' })
  expect(created).toEqual({ id: '10001', key: 'AB-7' })
  expect(f.seen[0]).toEqual({
    url: `${SITE}/rest/api/3/issue`,
    method: 'POST',
    body: { fields: { project: { key: 'AB' }, summary: 'S' } },
  })
})

test('editIssue, assignIssue and transitionIssue accept a 204 with no body', async () => {
  const f = fakeFetch(noContent())
  const c = client(f)
  await c.editIssue('AB-1', { summary: 'New' })
  await c.assignIssue('AB-1', 'acct-2')
  await c.assignIssue('AB-1', null)
  await c.transitionIssue('AB-1', '21', undefined)
  await c.transitionIssue('AB-1', '31', { resolution: { name: 'Done' } })
  expect(f.seen.map((s) => [s.method, s.url.replace(SITE, ''), s.body])).toEqual([
    ['PUT', '/rest/api/3/issue/AB-1', { fields: { summary: 'New' } }],
    ['PUT', '/rest/api/3/issue/AB-1/assignee', { accountId: 'acct-2' }],
    ['PUT', '/rest/api/3/issue/AB-1/assignee', { accountId: null }],
    ['POST', '/rest/api/3/issue/AB-1/transitions', { transition: { id: '21' } }],
    [
      'POST',
      '/rest/api/3/issue/AB-1/transitions',
      { transition: { id: '31' }, fields: { resolution: { name: 'Done' } } },
    ],
  ])
})

test('addComment posts the ADF body and returns the comment id', async () => {
  const f = fakeFetch(json({ id: '10042', body: {} }, 201))
  const body = { type: 'doc', version: 1, content: [] }
  expect(await client(f).addComment('AB-1', body)).toEqual({ id: '10042' })
  expect(f.seen[0]?.body).toEqual({ body })
})

test('getTransitions reads each transition, its target and its screen fields, and skips unavailable ones', async () => {
  const f = fakeFetch(
    json({
      transitions: [
        {
          id: '31',
          name: 'Done',
          isAvailable: true,
          to: { name: 'Done', statusCategory: { key: 'done' } },
          fields: {
            resolution: {
              required: true,
              name: 'Resolution',
              schema: { type: 'resolution' },
              allowedValues: [{ id: '1', name: 'Done' }],
            },
          },
        },
        { id: '41', name: 'Hidden', isAvailable: false, to: { name: 'X' } },
        { name: 'No id' },
      ],
    }),
  )
  const transitions = await client(f).getTransitions('AB-1')
  expect(f.seen[0]?.url).toBe(`${SITE}/rest/api/3/issue/AB-1/transitions?expand=transitions.fields`)
  expect(transitions).toEqual([
    {
      id: '31',
      name: 'Done',
      to: { name: 'Done', statusCategory: 'done' },
      fields: [
        {
          fieldId: 'resolution',
          name: 'Resolution',
          required: true,
          hasDefaultValue: false,
          type: 'resolution',
          items: null,
          custom: null,
          allowedValues: [{ id: '1', name: 'Done' }],
          moreValues: false,
        },
      ],
    },
  ])
})

test('findAssignableUsers asks by project or issue, and leaves out apps and inactive accounts', async () => {
  const f = fakeFetch(
    json([
      { accountId: 'a', displayName: 'Ann', accountType: 'atlassian', active: true },
      { accountId: 'b', displayName: 'Bot', accountType: 'app', active: true },
      { accountId: 'c', displayName: 'Gone', accountType: 'atlassian', active: false },
      { displayName: 'no id' },
    ]),
  )
  const c = client(f)
  expect(await c.findAssignableUsers({ query: 'an', project: 'AB', maxResults: 5 })).toEqual([
    { accountId: 'a', displayName: 'Ann', emailAddress: null },
  ])
  await c.findAssignableUsers({ query: 'an', issueKey: 'AB-1', project: 'AB', maxResults: 5 })
  const [first, second] = f.seen.map((s) => new URL(s.url))
  expect(first?.pathname).toBe('/rest/api/3/user/assignable/search')
  expect(Object.fromEntries(first?.searchParams ?? [])).toEqual({ query: 'an', maxResults: '5', project: 'AB' })
  // The issue wins: it narrows the people to those who may take that issue.
  expect(Object.fromEntries(second?.searchParams ?? [])).toEqual({ query: 'an', maxResults: '5', issueKey: 'AB-1' })
})

test('create metadata: issue types, then a type’s fields with their allowed values', async () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ id: String(i), value: `v${i}` }))
  const f = fakeFetch(
    json({ issueTypes: [{ id: '1', name: 'Bug', subtask: false }, { name: 'no id' }], total: 2 }),
    json({
      fields: [
        { fieldId: 'priority', name: 'Priority', required: true, hasDefaultValue: true, schema: { type: 'priority' }, allowedValues: [{ id: '1', name: 'High' }] },
        { fieldId: 'customfield_1', name: 'Big', required: false, schema: { type: 'option', custom: 'select' }, allowedValues: many },
        { name: 'no id at all' },
      ],
    }),
  )
  const c = client(f)
  expect(await c.createMetaIssueTypes('AB')).toEqual([
    { id: '1', name: 'Bug', subtask: false, description: null },
  ])
  const fields = await c.createMetaFields('AB', '1')
  expect(fields.map((x) => x.fieldId)).toEqual(['priority', 'customfield_1'])
  expect(fields[0]?.allowedValues).toEqual([{ id: '1', name: 'High' }])
  expect(fields[1]?.allowedValues).toHaveLength(50)
  expect(fields[1]?.moreValues).toBe(true)
  expect(f.seen.map((s) => s.url.replace(SITE, ''))).toEqual([
    '/rest/api/3/issue/createmeta/AB/issuetypes?maxResults=100',
    '/rest/api/3/issue/createmeta/AB/issuetypes/1?maxResults=200',
  ])
})

test('myPermissions answers each permission asked, for a project or for any', async () => {
  const f = fakeFetch(
    json({ permissions: { CREATE_ISSUES: { havePermission: true }, EDIT_ISSUES: { havePermission: false } } }),
  )
  const c = client(f)
  expect(await c.myPermissions('AB', ['CREATE_ISSUES', 'EDIT_ISSUES', 'ADD_COMMENTS'])).toEqual({
    CREATE_ISSUES: true,
    EDIT_ISSUES: false,
    ADD_COMMENTS: false,
  })
  await c.myPermissions(null, ['CREATE_ISSUES'])
  expect(new URL(f.seen[0]?.url as string).searchParams.get('projectKey')).toBe('AB')
  expect(new URL(f.seen[1]?.url as string).searchParams.has('projectKey')).toBe(false)
})

test('a refused write keeps Jira’s per-field reasons, scrubbed of the token', async () => {
  const f = fakeFetch(
    json(
      {
        errorMessages: [],
        errors: { customfield_10020: 'Sprint is required', [`x${TOKEN}`]: `bad ${TOKEN}` },
      },
      400,
    ),
  )
  const error = await failure(client(f).createIssue({}))
  expect(error).toBeInstanceOf(JiraApiError)
  expect(error.status).toBe(400)
  expect(error.fieldErrors.customfield_10020).toBe('Sprint is required')
  expect(JSON.stringify(error.fieldErrors)).not.toContain(TOKEN)
  expect(JSON.stringify(error.messages)).not.toContain(TOKEN)
})

test('an issue reports its project and its assignee’s accountId', async () => {
  const f = fakeFetch(
    json({
      id: '1',
      key: 'AB-1',
      fields: { project: { key: 'CD' }, assignee: { displayName: 'Ann', accountId: 'acct-1' } },
    }),
  )
  expect(await client(f).getIssue('AB-1', [])).toMatchObject({
    projectKey: 'CD',
    assignee: 'Ann',
    assigneeAccountId: 'acct-1',
  })
})
