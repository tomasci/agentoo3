// The agent's Jira MCP server (features/jira/agent-mcp.ts): the protocol it
// speaks, the request each tool makes to agentoo's API, how a refusal reaches
// the agent, and that a Talk turn's server will not make a change. Against a
// stand-in for agentoo's API on a local port, and once as the real process
// over stdio.

import { afterAll, beforeEach, expect, test } from 'bun:test'
import './setup-env'
import { handleMessage, READ_TOOL_NAMES, TOOL_NAMES } from '@/features/jira/agent-mcp'

const SESSION = '11111111-2222-3333-4444-555555555555'
const SCRIPT = new URL('../src/features/jira/agent-mcp.ts', import.meta.url).pathname

interface Seen {
  method: string
  path: string
  query: Record<string, string>
  body: unknown
}
const seen: Seen[] = []
let answer: { status: number; body: unknown } = { status: 200, body: {} }
/** What GET .../actions answers: the session's drafts, for a revision to merge into. */
let drafts: Record<string, unknown>[] = []

const api = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    seen.push({
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body: request.method === 'GET' ? undefined : await request.json().catch(() => null),
    })
    if (request.method === 'GET' && url.pathname.endsWith('/jira/actions')) {
      return Response.json({ actions: drafts })
    }
    return Response.json(answer.body, { status: answer.status })
  },
})
afterAll(() => api.stop(true))

process.env.AGENTOO_API_BASE = `http://127.0.0.1:${api.port}/api`
process.env.AGENTOO_SESSION_ID = SESSION

beforeEach(() => {
  seen.length = 0
  answer = { status: 200, body: {} }
  drafts = []
})

const call = (name: string, args: Record<string, unknown>, mode = 'all') =>
  handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }, mode)

const textOf = (reply: unknown) =>
  ((reply as { result: { content: { text: string }[] } }).result.content[0] as { text: string }).text
const isError = (reply: unknown) => (reply as { result: { isError?: boolean } }).result.isError === true

test('initialize answers with the version the client asked for when it knows it', async () => {
  const reply = await handleMessage(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    'all',
  )
  expect(reply).toMatchObject({
    id: 1,
    result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'agentoo-jira' } },
  })
  const unknown = await handleMessage(
    { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } },
    'all',
  )
  expect((unknown as { result: { protocolVersion: string } }).result.protocolVersion).toBe('2025-06-18')
})

test('every tool is listed in every mode, so the tool list never changes between Talk and Code', async () => {
  for (const mode of ['all', 'read']) {
    const reply = (await handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, mode)) as {
      result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] }
    }
    expect(reply.result.tools.map((t) => t.name)).toEqual(TOOL_NAMES)
  }
  expect(READ_TOOL_NAMES).toEqual(['search', 'open_task', 'find_people', 'create_options', 'transitions', 'drafts'])
})

test('notifications are not answered, unknown methods are an error', async () => {
  expect(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, 'all')).toBeNull()
  expect(await handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, 'all')).toMatchObject({
    error: { code: -32601 },
  })
})

test('reads become GETs on the session’s Jira routes', async () => {
  answer = { status: 200, body: { issues: [], more: false } }
  await call('search', { query: 'login', limit: 5 })
  await call('find_people', { query: 'Maks', issueKey: 'AB-1' })
  await call('create_options', { issueType: 'Bug' })
  await call('transitions', { key: 'AB-1' })
  expect(seen.map((s) => [s.method, s.path, s.query])).toEqual([
    ['GET', `/api/sessions/${SESSION}/jira/search`, { q: 'login', limit: '5' }],
    ['GET', `/api/sessions/${SESSION}/jira/people`, { query: 'Maks', issueKey: 'AB-1' }],
    ['GET', `/api/sessions/${SESSION}/jira/create-options`, { issueType: 'Bug' }],
    ['GET', `/api/sessions/${SESSION}/jira/transitions`, { key: 'AB-1' }],
  ])
})

test('open_task returns the task’s text under a header with its link and copy', async () => {
  answer = {
    status: 200,
    body: {
      key: 'AB-1',
      summary: 'Login fails',
      status: 'In Progress',
      url: 'https://acme.atlassian.net/browse/AB-1',
      path: '/x/uploads/f-AB-1.md',
      markdown: '# AB-1: Login fails',
      truncated: false,
    },
  }
  const text = textOf(await call('open_task', { key: 'AB-1' }))
  expect(seen[0]).toMatchObject({ method: 'POST', path: `/api/sessions/${SESSION}/jira/open`, body: { key: 'AB-1' } })
  expect(text).toBe(
    'AB-1 — Login fails (In Progress)\nhttps://acme.atlassian.net/browse/AB-1\nSession copy: /x/uploads/f-AB-1.md\n\n# AB-1: Login fails',
  )
})

test('a change is one request to the actions route, as the agent, with the note first', async () => {
  answer = {
    status: 201,
    body: { id: 'd-1', kind: 'create', state: 'draft', note: 'Saved as draft d-1.', request: {}, result: null },
  }
  const text = textOf(await call('create_task', { issueType: 'Bug', summary: 'S', assignee: null }))
  expect(seen[0]).toEqual({
    method: 'POST',
    path: `/api/sessions/${SESSION}/jira/actions`,
    query: {},
    body: {
      request: { kind: 'create', issueType: 'Bug', summary: 'S', assignee: null },
      actor: 'agent',
    },
  })
  expect(text.startsWith('Saved as draft d-1.')).toBe(true)

  await call('move_task', { key: 'AB-1', to: 'Ready for QA' })
  await call('comment', { key: 'AB-1', body: 'Done.' })
  await call('assign_task', { key: 'AB-1', assignee: 'me' })
  await call('edit_task', { key: 'AB-1', summary: 'New' })
  await call('send_draft', { draftId: 'd-1' })
  await call('discard_draft', { draftId: 'd-2' })
  expect(seen.slice(1).map((s) => [s.path.replace(`/api/sessions/${SESSION}/jira`, ''), s.body])).toEqual([
    ['/actions', { request: { kind: 'transition', key: 'AB-1', to: 'Ready for QA' }, actor: 'agent' }],
    ['/actions', { request: { kind: 'comment', key: 'AB-1', body: 'Done.' }, actor: 'agent' }],
    ['/actions', { request: { kind: 'assign', key: 'AB-1', assignee: 'me' }, actor: 'agent' }],
    ['/actions', { request: { kind: 'edit', key: 'AB-1', summary: 'New' }, actor: 'agent' }],
    ['/actions/d-1/send', { actor: 'agent' }],
    ['/actions/d-2/discard', { actor: 'agent' }],
  ])
})

test('revising a draft changes only the fields passed; the rest stay as drafted', async () => {
  drafts = [
    {
      id: 'd-0',
      kind: 'create',
      state: 'draft',
      request: {
        kind: 'create',
        project: 'AB',
        issueType: 'Bug',
        summary: 'S',
        description: '## Steps',
        labels: ['backend'],
        assignee: null,
      },
    },
  ]
  answer = { status: 201, body: { id: 'd-0', kind: 'create', state: 'draft', note: 'Draft d-0 updated.' } }
  await call('create_task', { draftId: 'd-0', issueType: 'Bug', summary: 'S', assignee: 'acct-2' })
  expect(seen.map((s) => [s.method, s.path.replace(`/api/sessions/${SESSION}/jira`, '')])).toEqual([
    ['GET', '/actions'],
    ['POST', '/actions'],
  ])
  expect(seen[1]?.body).toEqual({
    request: {
      kind: 'create',
      project: 'AB',
      issueType: 'Bug',
      summary: 'S',
      description: '## Steps',
      labels: ['backend'],
      assignee: 'acct-2',
    },
    actor: 'agent',
    draftId: 'd-0',
  })

  // A draft that is not there, or of another kind, never reaches the actions route.
  seen.length = 0
  expect(textOf(await call('comment', { draftId: 'd-9', key: 'AB-1', body: 'x' }))).toContain('No draft d-9')
  expect(textOf(await call('comment', { draftId: 'd-0', key: 'AB-1', body: 'x' }))).toContain('is a create')
  expect(seen.every((s) => s.method === 'GET')).toBe(true)
})

test('in a Talk turn a change is refused without reaching agentoo; reads still work', async () => {
  const reply = await call('comment', { key: 'AB-1', body: 'x' }, 'read')
  expect(isError(reply)).toBe(true)
  expect(textOf(reply)).toContain('Talk mode')
  expect(seen).toHaveLength(0)
  answer = { status: 200, body: { actions: [] } }
  expect(textOf(await call('drafts', {}, 'read'))).toBe('Nothing yet.')
})

test('a refusal reaches the agent as an error with the API’s reason and validation issues', async () => {
  answer = { status: 403, body: { error: 'AB-1 is outside this project' } }
  const refused = await call('move_task', { key: 'AB-1', to: 'Done' })
  expect(isError(refused)).toBe(true)
  expect(textOf(refused)).toBe('AB-1 is outside this project')

  answer = {
    status: 400,
    body: { error: 'Validation failed', issues: [{ path: ['request', 'summary'], message: 'Too long' }] },
  }
  expect(textOf(await call('create_task', { issueType: 'Bug', summary: 'x' }))).toBe(
    'Validation failed (request.summary: Too long)',
  )
})

test('an unknown tool is an error result, not a protocol error', async () => {
  const reply = await call('delete_everything', {})
  expect(isError(reply)).toBe(true)
})

test('the real process speaks MCP over stdio', async () => {
  const proc = Bun.spawn([process.execPath, SCRIPT], {
    env: { ...process.env, AGENTOO_JIRA_TOOLS: 'read' },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'comment', arguments: { key: 'AB-1', body: 'x' } } },
  ]
  proc.stdin.write(`${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)
  await proc.stdin.end()
  const out = await new Response(proc.stdout).text()
  await proc.exited
  const replies = out
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { id: number; result: Record<string, unknown> })
    .sort((a, b) => a.id - b.id)
  expect(replies.map((r) => r.id)).toEqual([1, 2, 3])
  expect((replies[1]?.result.tools as unknown[]).length).toBe(TOOL_NAMES.length)
  expect(replies[2]?.result.isError).toBe(true)
})
