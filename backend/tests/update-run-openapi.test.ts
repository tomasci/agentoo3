// `bun run openapi` renders the document the frontend's client is generated
// from. A route missing from it is a route the frontend can never call, and a
// declared response that does not match what the handler returns is a client
// that compiles and fails in production — so this checks the three update-run
// routes are in the rendered document, with the responses they actually return,
// that they sit beside the update check's two routes without colliding with them,
// and that the shared error schema carries the optional `code`.
//
// A real subprocess with the `DATABASE_URL=unused REDIS_URL=unused` invocation
// scripts/gen-api-client.sh uses (see editor-openapi.test.ts for why not a direct
// createApp() in this shared process).

import { expect, test } from 'bun:test'
import './setup-env'

const BACKEND_DIR = new URL('..', import.meta.url).pathname

type Schema = {
  type?: string | string[]
  properties?: Record<string, Schema>
  required?: string[]
  const?: unknown
  enum?: unknown[]
  anyOf?: Schema[]
  $ref?: string
}
type Operation = {
  tags?: string[]
  parameters?: { name: string; in: string; required?: boolean; schema?: Schema }[]
  requestBody?: unknown
  responses: Record<string, { content?: Record<string, { schema: Schema }> }>
}
type Spec = {
  paths: Record<string, Record<string, Operation>>
  components?: { schemas?: Record<string, Schema> }
}

async function render(): Promise<Spec> {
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
  expect(code, `bun run openapi failed:\n${stdout}\n${stderr}`).toBe(0)
  return (await Bun.file(`${BACKEND_DIR}openapi.json`).json()) as Spec
}

const spec = await render()
const op = (path: string, method: string) => {
  const operation = spec.paths[path]?.[method]
  if (!operation) throw new Error(`${method.toUpperCase()} ${path} is not in the OpenAPI document`)
  return operation
}
const bodyOf = (operation: Operation, status: string): Schema => {
  const schema = operation.responses[status]?.content?.['application/json']?.schema
  if (!schema) throw new Error(`no ${status} JSON response declared`)
  return schema
}
/** A $ref resolved against components, or the schema itself. */
const resolve = (schema: Schema): Schema => {
  if (!schema.$ref) return schema
  const name = schema.$ref.split('/').at(-1) as string
  const found = spec.components?.schemas?.[name]
  if (!found) throw new Error(`unresolved ${schema.$ref}`)
  return found
}

const ROUTES: [string, string, string[]][] = [
  ['/api/updates/run', 'get', ['200', '503']],
  ['/api/updates/run', 'post', ['202', '409', '503']],
  ['/api/updates/run/log', 'get', ['200', '400', '404']],
]

for (const [path, method, statuses] of ROUTES) {
  test(`${method.toUpperCase()} ${path} is rendered, tagged updates, and declares ${statuses.join(', ')}`, () => {
    const operation = op(path, method)
    expect(operation.tags).toEqual(['updates'])
    expect(Object.keys(operation.responses).sort()).toEqual(statuses)
  })
}

test('the check\'s own routes are still there, unchanged, beside them', () => {
  expect(Object.keys(op('/api/updates', 'get').responses)).toEqual(['200'])
  expect(Object.keys(op('/api/updates/check', 'post').responses)).toEqual(['200'])
  expect(op('/api/updates', 'get').tags).toEqual(['updates'])
  const status = resolve(bodyOf(op('/api/updates', 'get'), '200'))
  expect(Object.keys(status.properties ?? {}).sort()).toEqual([
    'currentVersion',
    'lastCheckOk',
    'lastCheckedAt',
    'lastError',
    'latestVersion',
    'updateAvailable',
  ])
})

test('nothing is left under /api/system/update: the run moved, the check was never there', () => {
  expect(Object.keys(spec.paths).filter((p) => p.startsWith('/api/system/update'))).toEqual([])
})

test('the run\'s schemas are named for the run, so main\'s UpdateStatus is not shadowed', () => {
  const names = Object.keys(spec.components?.schemas ?? {})
  expect(names).toContain('UpdateRunState')
  expect(names).toContain('UpdateRunLog')
  expect(names).not.toContain('UpdateState')
  expect(names).not.toContain('UpdateLog')
  // The check's schema keeps its own shape (asserted above) under its own name.
  expect(names.filter((n) => n === 'UpdateStatus')).toHaveLength(1)
})

test('the POST declares no request body: whatever is sent is ignored', () => {
  expect(op('/api/updates/run', 'post').requestBody).toBeUndefined()
})

test('the log route declares runId (a run id) and lines, both optional query parameters', () => {
  const params = op('/api/updates/run/log', 'get').parameters ?? []
  expect(params.map((p) => [p.name, p.in, p.required ?? false])).toEqual([
    ['runId', 'query', false],
    ['lines', 'query', false],
  ])
})

test('202 and GET return the run state, 200 the log: the shapes the frontend will type against', () => {
  const state = resolve(bodyOf(op('/api/updates/run', 'post'), '202'))
  expect(resolve(bodyOf(op('/api/updates/run', 'get'), '200'))).toEqual(state)
  expect(Object.keys(state.properties ?? {}).sort()).toEqual(
    [
      'supported',
      'unsupportedReason',
      'source',
      'current',
      'run',
      'runRequested',
      'runRequestedAt',
      'drain',
    ].sort(),
  )
  expect([...(state.required ?? [])].sort()).toEqual(Object.keys(state.properties ?? {}).sort())

  const log = resolve(bodyOf(op('/api/updates/run/log', 'get'), '200'))
  expect(Object.keys(log.properties ?? {}).sort()).toEqual(['lines', 'runId', 'truncated'])
})

test('what can be null is declared nullable, not hidden behind a $ref that drops it', () => {
  // null is the normal state of a fresh install for each of these, so a client
  // typed from a document that says otherwise would crash on first load.
  const state = resolve(bodyOf(op('/api/updates/run', 'get'), '200'))
  for (const name of ['source', 'run']) {
    const field = state.properties?.[name]
    expect([name, field?.$ref, field?.allOf, field?.nullable]).toEqual([name, undefined, undefined, true])
  }
  expect(state.properties?.unsupportedReason?.nullable).toBe(true)
  expect(state.properties?.current?.properties?.sha?.nullable).toBe(true)
})

test('runRequestedAt is a nullable string, inline, and required', () => {
  // The UI tells "queued a second ago" from "nobody is listening" by their age,
  // and null is their normal state. A client typed from a bare $ref or a
  // non-nullable string would either not compile against null or not check it.
  const state = resolve(bodyOf(op('/api/updates/run', 'get'), '200'))
  for (const name of ['runRequestedAt']) {
    const field = state.properties?.[name]
    expect([name, field?.$ref, field?.allOf, field?.type, field?.nullable]).toEqual([
      name,
      undefined,
      undefined,
      'string',
      true,
    ])
    expect(state.required).toContain(name)
  }
  // The boolean it sits beside is untouched.
  expect(state.properties?.runRequested?.type).toBe('boolean')
})

test('the run carries stale; phase and error.code are plain strings', () => {
  const state = resolve(bodyOf(op('/api/updates/run', 'get'), '200'))
  const run = state.properties?.run
  expect(run?.properties).toHaveProperty('stale')
  expect(run?.properties?.stale?.type).toBe('boolean')
  expect(run?.properties?.phase?.type).toBe('string')
  expect(run?.properties?.phase?.enum).toBeUndefined()
  expect(run?.properties?.state?.enum).toEqual([
    'running',
    'succeeded',
    'failed',
    'rolled_back',
    'up_to_date',
    'refused',
    'interrupted',
  ])
  const error = run?.properties?.error
  expect(error?.nullable).toBe(true)
  expect(error?.properties?.code?.type).toBe('string')
  expect(error?.properties?.code?.enum).toBeUndefined()
})

test('409 and 503 are { error, code } with the exact code the handler returns', () => {
  const codeOf = (path: string, status: string) =>
    resolve(bodyOf(op(path, 'post'), status)).properties?.code
  const running = codeOf('/api/updates/run', '409')
  const unsupported = codeOf('/api/updates/run', '503')
  expect(running?.const ?? running?.enum?.[0]).toBe('update_running')
  expect(unsupported?.const ?? unsupported?.enum?.[0]).toBe('update_unsupported')
  const required = resolve(bodyOf(op('/api/updates/run', 'post'), '409')).required
  expect([...(required ?? [])].sort()).toEqual(['code', 'error'])
})

test('the shared error schema has an optional string `code`, and nothing it had is gone', () => {
  // Any route declaring errorSchema will do.
  const error = resolve(bodyOf(op('/api/updates/run/log', 'get'), '404'))
  expect(Object.keys(error.properties ?? {}).sort()).toEqual(['code', 'error', 'recoveryCommands'])
  expect(error.properties?.code?.type).toBe('string')
  // Optional: absent from `required`, so every existing response still conforms.
  expect(error.required).toEqual(['error'])
})

test('the three gated routes say their 503 can be node_draining', () => {
  for (const [path, method] of [
    ['/api/sessions/{id}/compactions', 'post'],
    ['/api/projects/{id}/docker/up', 'post'],
    ['/api/projects/{id}/sessions/{sessionId}/editor/start', 'post'],
  ] as const) {
    const description = (op(path, method).responses['503'] as { description?: string }).description
    expect([path, description]).toEqual([path, expect.stringContaining('node_draining')])
  }
})
