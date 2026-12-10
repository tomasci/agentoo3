// The Jira routes in the rendered OpenAPI document, which is what the frontend's
// generated client is built from. The routes' paths and operationIds are a
// promise to a client written in parallel, so they are pinned here, and so is the
// property the API's lack of authentication makes essential: no response schema
// has anywhere to put the Jira token.
//
// A real subprocess, for the reason editor-openapi.test.ts gives.

import { expect, test } from 'bun:test'

const BACKEND_DIR = new URL('..', import.meta.url).pathname

type Operation = {
  operationId?: string
  responses?: Record<string, { content?: Record<string, { schema?: unknown }> }>
}
type Spec = {
  paths: Record<string, Record<string, Operation>>
  components: { schemas: Record<string, unknown> }
}

const spec = await (async (): Promise<Spec> => {
  const proc = Bun.spawn(['bun', 'run', 'openapi'], {
    cwd: BACKEND_DIR,
    env: { ...process.env, DATABASE_URL: 'unused', REDIS_URL: 'unused' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) throw new Error(`bun run openapi failed:\n${stdout}\n${stderr}`)
  return (await Bun.file(`${BACKEND_DIR}openapi.json`).json()) as Spec
})()

const ROUTES: [method: string, path: string, operationId: string][] = [
  ['get', '/api/jira/connections', 'listJiraConnections'],
  ['post', '/api/jira/connections', 'createJiraConnection'],
  ['patch', '/api/jira/connections/{id}', 'updateJiraConnection'],
  ['delete', '/api/jira/connections/{id}', 'deleteJiraConnection'],
  ['post', '/api/jira/connections/{id}/verify', 'verifyJiraConnection'],
  ['get', '/api/projects/{id}/jira', 'getProjectJira'],
  ['put', '/api/projects/{id}/jira', 'putProjectJira'],
  ['delete', '/api/projects/{id}/jira', 'deleteProjectJira'],
  ['get', '/api/projects/{id}/jira/issues', 'listProjectJiraIssues'],
  ['get', '/api/projects/{id}/jira/issues/{key}', 'getProjectJiraIssue'],
  ['post', '/api/sessions/{id}/jira-issues', 'attachSessionJiraIssue'],
  ['get', '/api/sessions/{id}/files/{fileId}/text', 'getSessionFileText'],
  ['get', '/api/sessions/{id}/jira/search', 'searchSessionJira'],
  ['post', '/api/sessions/{id}/jira/open', 'openSessionJiraIssue'],
  ['get', '/api/sessions/{id}/jira/create-options', 'getSessionJiraCreateOptions'],
  ['get', '/api/sessions/{id}/jira/transitions', 'getSessionJiraTransitions'],
  ['get', '/api/sessions/{id}/jira/actions', 'listSessionJiraActions'],
  ['post', '/api/sessions/{id}/jira/actions', 'submitSessionJiraAction'],
  ['put', '/api/sessions/{id}/jira/actions/{actionId}', 'reviseSessionJiraDraft'],
  ['post', '/api/sessions/{id}/jira/actions/{actionId}/send', 'sendSessionJiraDraft'],
  ['post', '/api/sessions/{id}/jira/actions/{actionId}/discard', 'discardSessionJiraDraft'],
  ['get', '/api/projects/{id}/jira/permissions', 'getProjectJiraPermissions'],
]

/**
 * The people lookup, whose answer is teammates' accountIds: what assigning and
 * mentioning take, and not a secret (Jira shows them to everyone on the site).
 * Pinned like the rest, and checked for everything but `accountId`.
 */
const PEOPLE: [method: string, path: string, operationId: string] = [
  'get',
  '/api/sessions/{id}/jira/people',
  'findSessionJiraPeople',
]

test('every Jira route is in the document under its operationId', () => {
  for (const [method, path, operationId] of [...ROUTES, PEOPLE]) {
    expect(spec.paths[path]?.[method]?.operationId, `${method} ${path}`).toBe(operationId)
  }
})

/** Every schema name reachable from `node` through $refs, and every property name met on the way. */
function reachable(node: unknown, seen = new Set<string>(), props = new Set<string>()) {
  if (Array.isArray(node)) {
    for (const item of node) reachable(item, seen, props)
  } else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string') {
        const name = value.split('/').pop() as string
        if (!seen.has(name)) {
          seen.add(name)
          reachable(spec.components.schemas[name], seen, props)
        }
      } else if (key === 'properties' && value && typeof value === 'object') {
        for (const prop of Object.keys(value)) props.add(prop)
        reachable(value, seen, props)
      } else {
        reachable(value, seen, props)
      }
    }
  }
  return props
}

test('no response of any Jira route can carry the token or the gateway details', () => {
  const secret = ['apiToken', 'api_token', 'token', 'cloudId', 'useGateway', 'accountId']
  for (const [method, path] of ROUTES) {
    const operation = spec.paths[path]?.[method]
    for (const [status, response] of Object.entries(operation?.responses ?? {})) {
      const props = reachable(response)
      for (const name of secret) {
        expect(props.has(name), `${method} ${path} ${status} has a "${name}" property`).toBe(false)
      }
    }
  }
})

test('the people lookup carries teammates’ accountIds and nothing of the connection’s', () => {
  const [method, path] = PEOPLE
  const props = reachable(spec.paths[path]?.[method]?.responses?.['200'])
  expect(props.has('accountId')).toBe(true)
  for (const name of ['apiToken', 'api_token', 'token', 'cloudId', 'useGateway']) {
    expect(props.has(name), name).toBe(false)
  }
})

test('the request that sets the token is the only schema that has one', () => {
  const create = spec.paths['/api/jira/connections']?.post as unknown as {
    requestBody: { content: Record<string, { schema: unknown }> }
  }
  expect(reachable(create.requestBody).has('apiToken')).toBe(true)
})

test('the declared error responses of the routes that reach Jira are the ones the service returns', () => {
  for (const path of [
    '/api/projects/{id}/jira/issues',
    '/api/projects/{id}/jira/issues/{key}',
    '/api/sessions/{id}/jira-issues',
  ]) {
    const method = path.endsWith('jira-issues') ? 'post' : 'get'
    const statuses = Object.keys(spec.paths[path]?.[method]?.responses ?? {})
    for (const status of ['404', '409', '502', '503']) expect(statuses, path).toContain(status)
  }
})
