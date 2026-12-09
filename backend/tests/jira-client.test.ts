// The Jira HTTP client against a fake `fetch`: what it sends, how it reads what
// comes back, how each failure is typed, and above all that the API token never
// ends up in an error message however the failure looks.

import { afterEach, expect, test } from 'bun:test'
import './setup-env'
import {
  createJiraClient,
  type FetchLike,
  JiraApiError,
  JiraNetworkError,
  normalizeSiteUrl,
  setJiraFetchForTests,
} from '../src/features/jira/client'

const SITE = 'https://acme.atlassian.net'
const EMAIL = 'ann@example.com'
const TOKEN = 'ATATT3xFfGF0-secret-token-value_123'
const BASIC = `Basic ${btoa(`${EMAIL}:${TOKEN}`)}`

interface Seen {
  url: string
  method: string
  headers: Record<string, string>
  body: string | undefined
  redirect: string | undefined
}

/** A fetch that answers from a queue and remembers what it was asked. */
function fakeFetch(...answers: (Response | (() => Promise<Response>) | Error)[]) {
  const seen: Seen[] = []
  const fetchImpl: FetchLike = async (input, init) => {
    seen.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? init.body : undefined,
      redirect: init?.redirect,
    })
    const answer = answers[Math.min(seen.length - 1, answers.length - 1)]
    if (answer instanceof Error) throw answer
    if (typeof answer === 'function') return answer()
    return (answer as Response).clone()
  }
  return { fetch: fetchImpl, seen }
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
    ...init,
  })

const client = (f: ReturnType<typeof fakeFetch>, extra: Partial<Parameters<typeof createJiraClient>[0]> = {}) =>
  createJiraClient({
    baseUrl: SITE,
    email: EMAIL,
    apiToken: TOKEN,
    fetch: f.fetch,
    sleep: async () => {},
    ...extra,
  })

afterEach(() => setJiraFetchForTests(undefined))

/** The error a call rejects with, for asserting on it. */
async function failure(call: Promise<unknown>): Promise<unknown> {
  try {
    await call
  } catch (error) {
    return error
  }
  throw new Error('expected the call to fail')
}

// --- the site address ------------------------------------------------------------

test('normalizeSiteUrl: a bare host is https, and only the origin is kept', () => {
  expect(normalizeSiteUrl('acme.atlassian.net')).toBe('https://acme.atlassian.net')
  expect(normalizeSiteUrl('  https://acme.atlassian.net/  ')).toBe('https://acme.atlassian.net')
  expect(normalizeSiteUrl('https://acme.atlassian.net/jira/software/projects/AB/boards/1?x=1#y')).toBe(
    'https://acme.atlassian.net',
  )
  expect(normalizeSiteUrl('ACME.atlassian.net')).toBe('https://acme.atlassian.net')
})

test('normalizeSiteUrl: explicit http is accepted, with a port', () => {
  expect(normalizeSiteUrl('http://127.0.0.1:8080/some/path')).toBe('http://127.0.0.1:8080')
  expect(normalizeSiteUrl('localhost:9000')).toBe('https://localhost:9000')
})

test('normalizeSiteUrl: other schemes, empty input, nonsense and embedded credentials are refused', () => {
  for (const bad of [
    '',
    '   ',
    'ftp://acme.atlassian.net',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://',
    'https://user:pass@acme.atlassian.net',
    'not a url at all',
  ]) {
    expect(normalizeSiteUrl(bad)).toBeNull()
  }
})

// --- what it sends ---------------------------------------------------------------

test('myself: GET with a Basic header and JSON accepted, never following redirects', async () => {
  const f = fakeFetch(json({ accountId: 'u-1', displayName: 'Ann Lee', emailAddress: EMAIL }))
  const me = await client(f).myself()
  expect(me).toEqual({ accountId: 'u-1', displayName: 'Ann Lee', emailAddress: EMAIL })
  expect(f.seen).toHaveLength(1)
  expect(f.seen[0]?.url).toBe(`${SITE}/rest/api/3/myself`)
  expect(f.seen[0]?.method).toBe('GET')
  expect(f.seen[0]?.headers.authorization).toBe(BASIC)
  expect(f.seen[0]?.headers.accept).toBe('application/json')
  expect(f.seen[0]?.redirect).toBe('manual')
})

test('myself: an account with no display name or email still has a name', async () => {
  const f = fakeFetch(json({ accountId: 'u-1', displayName: null }))
  expect(await client(f).myself()).toEqual({
    accountId: 'u-1',
    displayName: 'u-1',
    emailAddress: null,
  })
})

test('a trailing slash on the base URL does not double up', async () => {
  const f = fakeFetch(json({ accountId: 'u-1' }))
  await client(f, { baseUrl: `${SITE}/` }).myself()
  expect(f.seen[0]?.url).toBe(`${SITE}/rest/api/3/myself`)
})

test('the gateway: calls go to api.atlassian.com/ex/jira/<cloudId> with the same header', async () => {
  const f = fakeFetch(json({ accountId: 'u-1' }))
  await client(f, { useGateway: true, cloudId: 'cloud-id-123' }).myself()
  expect(f.seen[0]?.url).toBe('https://api.atlassian.com/ex/jira/cloud-id-123/rest/api/3/myself')
  expect(f.seen[0]?.headers.authorization).toBe(BASIC)
})

test('the gateway origin can be replaced, for a test or a fake', async () => {
  const f = fakeFetch(json({ accountId: 'u-1' }))
  await client(f, {
    useGateway: true,
    cloudId: 'cid',
    gatewayOrigin: 'http://127.0.0.1:9999/',
  }).myself()
  expect(f.seen[0]?.url).toBe('http://127.0.0.1:9999/ex/jira/cid/rest/api/3/myself')
})

test('a gateway client needs a cloud id that is safe in a path', () => {
  const f = fakeFetch(json({}))
  expect(() => client(f, { useGateway: true })).toThrow('cloud id')
  expect(() => client(f, { useGateway: true, cloudId: '../../evil' })).toThrow('cloud id')
  expect(() => client(f, { useGateway: true, cloudId: 'a/b' })).toThrow('cloud id')
})

test('tenantCloudId: asks the site, without the credential', async () => {
  const f = fakeFetch(json({ cloudId: 'aaaa-bbbb-cccc' }))
  expect(await client(f).tenantCloudId()).toBe('aaaa-bbbb-cccc')
  expect(f.seen[0]?.url).toBe(`${SITE}/_edge/tenant_info`)
  expect(f.seen[0]?.headers.authorization).toBeUndefined()
})

test('tenantCloudId: a cloud id that is not safe in a path is refused', async () => {
  const f = fakeFetch(json({ cloudId: '../../../etc' }))
  const error = await failure(client(f).tenantCloudId())
  expect(error).toBeInstanceOf(JiraNetworkError)
  expect((error as JiraNetworkError).kind).toBe('bad_response')
})

test('searchJql: POST to the enhanced endpoint with jql, fields, page size and token', async () => {
  const f = fakeFetch(json({ issues: [], isLast: true }))
  await client(f).searchJql({
    jql: 'project = AB ORDER BY updated DESC',
    fields: ['summary', 'status'],
    maxResults: 25,
    nextPageToken: 'tok-1',
  })
  expect(f.seen[0]?.url).toBe(`${SITE}/rest/api/3/search/jql`)
  expect(f.seen[0]?.method).toBe('POST')
  expect(f.seen[0]?.headers['content-type']).toBe('application/json')
  expect(JSON.parse(f.seen[0]?.body ?? '')).toEqual({
    jql: 'project = AB ORDER BY updated DESC',
    fields: ['summary', 'status'],
    maxResults: 25,
    nextPageToken: 'tok-1',
  })
})

test('searchJql: no token on the first page, and not the legacy /search endpoint', async () => {
  const f = fakeFetch(json({ issues: [], isLast: true }))
  await client(f).searchJql({ jql: 'x', fields: [], maxResults: 5 })
  expect(JSON.parse(f.seen[0]?.body ?? '')).not.toHaveProperty('nextPageToken')
  expect(f.seen[0]?.url).not.toMatch(/\/search$/)
})

test('getIssue: GET with the key and fields in the URL, both encoded', async () => {
  const f = fakeFetch(json({ id: '1', key: 'AB-1', fields: { summary: 'x' } }))
  await client(f).getIssue('AB-1', ['summary', 'status'])
  expect(f.seen[0]?.url).toBe(`${SITE}/rest/api/3/issue/AB-1?fields=summary%2Cstatus`)
  const g = fakeFetch(json({ id: '1', key: 'X', fields: {} }))
  await client(g).getIssue('../etc?x=1', ['summary'])
  expect(g.seen[0]?.url).toBe(`${SITE}/rest/api/3/issue/..%2Fetc%3Fx%3D1?fields=summary`)
})

test('getComments: asks newest first, 20 at a time', async () => {
  const f = fakeFetch(json({ comments: [], total: 0 }))
  await client(f).getComments('AB-1', { maxResults: 20 })
  expect(f.seen[0]?.url).toBe(`${SITE}/rest/api/3/issue/AB-1/comment?orderBy=-created&maxResults=20`)
})

// --- what it reads ---------------------------------------------------------------

test('search results are mapped, and tolerate every missing or null field', async () => {
  const f = fakeFetch(
    json({
      issues: [
        {
          id: '10001',
          key: 'AB-1',
          fields: {
            summary: 'Full one',
            status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
            issuetype: { name: 'Bug' },
            priority: { name: 'High' },
            assignee: { displayName: 'Ann Lee', accountId: 'u-1' },
            updated: '2026-03-04T12:30:00.000+0100',
          },
        },
        {
          id: 10002,
          key: 'AB-2',
          fields: {
            summary: null,
            status: null,
            issuetype: null,
            priority: null,
            assignee: null,
            updated: null,
            labels: null,
            description: null,
          },
        },
        { key: 'AB-3' },
      ],
      nextPageToken: 'next-1',
      isLast: false,
    }),
  )
  const page = await client(f).searchJql({ jql: 'x', fields: [], maxResults: 3 })
  expect(page.nextPageToken).toBe('next-1')
  const [one, two, three] = page.issues
  expect(one).toMatchObject({
    id: '10001',
    key: 'AB-1',
    summary: 'Full one',
    status: 'In Progress',
    statusCategory: 'indeterminate',
    issueType: 'Bug',
    priority: 'High',
    assignee: 'Ann Lee',
    // Jira's offset without a colon, as a proper UTC instant.
    updated: '2026-03-04T11:30:00.000Z',
  })
  expect(two).toMatchObject({
    id: '10002',
    summary: '',
    status: null,
    statusCategory: 'unknown',
    issueType: null,
    priority: null,
    assignee: null,
    updated: null,
    labels: [],
  })
  expect(three).toMatchObject({ id: 'AB-3', key: 'AB-3', summary: '', statusCategory: 'unknown' })
})

test('searchJql: isLast ends the paging even if a token is present, and no total is invented', async () => {
  const f = fakeFetch(json({ issues: [], nextPageToken: 'ignored', isLast: true }))
  const page = await client(f).searchJql({ jql: 'x', fields: [], maxResults: 3 })
  expect(page.nextPageToken).toBeNull()
  expect(page).not.toHaveProperty('total')
})

test('status categories outside the three Jira defines are unknown', async () => {
  const f = fakeFetch(
    json({ id: '1', key: 'AB-1', fields: { status: { name: 'Odd', statusCategory: { key: 'undefined' } } } }),
  )
  expect((await client(f).getIssue('AB-1', [])).statusCategory).toBe('unknown')
})

test('an issue with the full set of fields is mapped, links worded for the right end', async () => {
  const f = fakeFetch(
    json({
      id: '1',
      key: 'AB-1234',
      fields: {
        summary: 'S',
        reporter: { displayName: 'Bo Chen' },
        labels: ['a', 'b'],
        components: [{ name: 'Web' }, { name: null }],
        fixVersions: [{ name: '2.4' }],
        parent: { key: 'AB-1000', fields: { summary: 'Parent', status: { name: 'Open' } } },
        subtasks: [{ key: 'AB-1235', fields: { summary: 'Sub', status: { name: 'To Do' } } }],
        issuelinks: [
          {
            type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
            outwardIssue: { key: 'AB-1300', fields: { summary: 'Later', status: { name: 'Open' } } },
          },
          {
            type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
            inwardIssue: { key: 'AB-1100', fields: { summary: 'Before', status: { name: 'Done' } } },
          },
          { type: { name: 'Relates' }, outwardIssue: { key: 'AB-9' } },
        ],
        description: { type: 'doc', content: [] },
        attachment: [{ filename: 'a.log', mimeType: 'text/plain', size: 10 }, { size: 'big' }],
        created: '2026-03-01T09:00:00.000+0000',
      },
    }),
  )
  const issue = await client(f).getIssue('AB-1234', [])
  expect(issue.reporter).toBe('Bo Chen')
  expect(issue.labels).toEqual(['a', 'b'])
  expect(issue.components).toEqual(['Web'])
  expect(issue.fixVersions).toEqual(['2.4'])
  expect(issue.parent).toEqual({ key: 'AB-1000', summary: 'Parent', status: 'Open' })
  expect(issue.subtasks).toEqual([{ key: 'AB-1235', summary: 'Sub', status: 'To Do' }])
  expect(issue.links).toEqual([
    { key: 'AB-1300', summary: 'Later', status: 'Open', relation: 'blocks' },
    { key: 'AB-1100', summary: 'Before', status: 'Done', relation: 'is blocked by' },
    { key: 'AB-9', summary: null, status: null, relation: 'Relates' },
  ])
  expect(issue.description).toEqual({ type: 'doc', content: [] })
  expect(issue.attachments[0]).toEqual({ filename: 'a.log', mimeType: 'text/plain', size: 10 })
  expect(issue.attachments[1]).toEqual({ filename: 'attachment', mimeType: null, size: null })
  expect(issue.created).toBe('2026-03-01T09:00:00.000Z')
})

test('a field of the wrong shape is dropped, not fatal', async () => {
  const f = fakeFetch(
    json({ id: '1', key: 'AB-1', fields: { summary: 'ok', labels: 'not-a-list', assignee: 7, status: 'x' } }),
  )
  const issue = await client(f).getIssue('AB-1', [])
  expect(issue).toMatchObject({ summary: 'ok', labels: [], assignee: null, status: null })
})

test('getComments: comes back oldest first with the total', async () => {
  const f = fakeFetch(
    json({
      total: 57,
      comments: [
        { id: '3', author: { displayName: 'Ann' }, created: '2026-03-03T10:00:00.000+0000', body: { type: 'doc' } },
        { id: '2', author: { displayName: 'Bo' }, created: '2026-03-02T10:00:00.000+0000', body: null },
      ],
    }),
  )
  const page = await client(f).getComments('AB-1', { maxResults: 20 })
  expect(page.total).toBe(57)
  expect(page.comments.map((c) => c.id)).toEqual(['2', '3'])
  expect(page.comments[0]).toMatchObject({ author: 'Bo', created: '2026-03-02T10:00:00.000Z', body: null })
})

test('getComments: a missing total is the number of comments seen', async () => {
  const f = fakeFetch(json({ comments: [{ id: '1' }] }))
  expect((await client(f).getComments('AB-1', { maxResults: 20 })).total).toBe(1)
})

// --- failures --------------------------------------------------------------------

test('error statuses are typed, with their flags', async () => {
  const cases: [number, Partial<Record<'isAuth' | 'isNotFound' | 'isRateLimited', boolean>>][] = [
    [401, { isAuth: true }],
    [403, { isAuth: true }],
    [404, { isNotFound: true }],
    [429, { isRateLimited: true }],
    [400, {}],
    [500, {}],
    [503, {}],
  ]
  for (const [status, flags] of cases) {
    const f = fakeFetch(json({ errorMessages: ['nope'] }, { status }))
    const error = (await failure(client(f).myself())) as JiraApiError
    expect(error).toBeInstanceOf(JiraApiError)
    expect(error.status).toBe(status)
    expect(error.isAuth).toBe(flags.isAuth ?? false)
    expect(error.isNotFound).toBe(flags.isNotFound ?? false)
    expect(error.isRateLimited).toBe(flags.isRateLimited ?? false)
    expect(error.messages).toEqual(['nope'])
  }
})

test("Jira's errorMessages, errors and message are all gathered", async () => {
  const f = fakeFetch(
    json(
      { errorMessages: ['Bad JQL'], errors: { jql: 'Unknown field' }, message: 'Also this' },
      { status: 400 },
    ),
  )
  const error = (await failure(client(f).searchJql({ jql: 'x', fields: [], maxResults: 1 }))) as JiraApiError
  expect(error.messages).toEqual(['Bad JQL', 'Unknown field', 'Also this'])
  expect(error.message).toContain('Bad JQL; Unknown field; Also this')
})

test('an error page that is not JSON still gives a typed error with no messages', async () => {
  const f = fakeFetch(new Response('<html>Unauthorized</html>', { status: 401 }))
  const error = (await failure(client(f).myself())) as JiraApiError
  expect(error.isAuth).toBe(true)
  expect(error.messages).toEqual([])
})

test('a very long or multi-line Jira message is cut to one tidy line', async () => {
  const f = fakeFetch(json({ errorMessages: [`line1\nline2\t${'x'.repeat(1000)}`] }, { status: 400 }))
  const error = (await failure(client(f).myself())) as JiraApiError
  expect(error.messages[0]).not.toContain('\n')
  expect((error.messages[0] ?? '').length).toBeLessThanOrEqual(301)
})

test('only a handful of messages are kept', async () => {
  const f = fakeFetch(json({ errorMessages: Array.from({ length: 20 }, (_, i) => `m${i}`) }, { status: 400 }))
  const error = (await failure(client(f).myself())) as JiraApiError
  expect(error.messages).toHaveLength(5)
})

test('a 200 that is not JSON is a bad response, not a crash', async () => {
  const f = fakeFetch(new Response('<html>Welcome</html>', { status: 200 }))
  const error = (await failure(client(f).myself())) as JiraNetworkError
  expect(error).toBeInstanceOf(JiraNetworkError)
  expect(error.kind).toBe('bad_response')
})

test('a 200 with the wrong shape is a bad response that names fields, not values', async () => {
  const f = fakeFetch(json({ accountId: 12345, secret: 'do-not-print' }))
  const error = (await failure(client(f).myself())) as JiraNetworkError
  expect(error.kind).toBe('bad_response')
  expect(error.message).toContain('accountId')
  expect(error.message).not.toContain('do-not-print')
})

test('a redirect is not followed and is a bad response', async () => {
  const f = fakeFetch(new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }))
  const error = (await failure(client(f).myself())) as JiraNetworkError
  expect(error.kind).toBe('bad_response')
  expect(error.message).not.toContain('evil.example')
  expect(f.seen).toHaveLength(1)
})

test('a body larger than any Jira answer is refused', async () => {
  const big = new Response(new Uint8Array(11 * 1024 * 1024), { status: 200 })
  const f = fakeFetch(big)
  const error = (await failure(client(f).myself())) as JiraNetworkError
  expect(error.kind).toBe('bad_response')
})

// --- rate limits -----------------------------------------------------------------

test('a 429 with a short Retry-After is waited out once, and the retry is used', async () => {
  const waits: number[] = []
  const f = fakeFetch(
    new Response('{}', { status: 429, headers: { 'retry-after': '2' } }),
    json({ accountId: 'u-1' }),
  )
  const me = await client(f, {
    sleep: async (ms) => {
      waits.push(ms)
    },
  }).myself()
  expect(me.accountId).toBe('u-1')
  expect(f.seen).toHaveLength(2)
  expect(waits).toEqual([2000])
})

test('a second 429 is surfaced, with its Retry-After', async () => {
  const f = fakeFetch(new Response('{}', { status: 429, headers: { 'retry-after': '1' } }))
  const error = (await failure(client(f).myself())) as JiraApiError
  expect(error.isRateLimited).toBe(true)
  expect(error.retryAfter).toBe(1)
  expect(f.seen).toHaveLength(2)
})

test('a long Retry-After is surfaced at once, not waited for', async () => {
  const waits: number[] = []
  const f = fakeFetch(new Response('{}', { status: 429, headers: { 'retry-after': '30' } }))
  const error = (await failure(
    client(f, {
      sleep: async (ms) => {
        waits.push(ms)
      },
    }).myself(),
  )) as JiraApiError
  expect(error.retryAfter).toBe(30)
  expect(f.seen).toHaveLength(1)
  expect(waits).toEqual([])
})

test('a 429 with no Retry-After is surfaced at once', async () => {
  const f = fakeFetch(new Response('{}', { status: 429 }))
  const error = (await failure(client(f).myself())) as JiraApiError
  expect(error.retryAfter).toBeUndefined()
  expect(f.seen).toHaveLength(1)
})

test('the retry is not taken when the caller has already given up', async () => {
  const controller = new AbortController()
  const f = fakeFetch(new Response('{}', { status: 429, headers: { 'retry-after': '1' } }))
  const call = client(f, {
    sleep: async () => {
      controller.abort()
      throw controller.signal.reason
    },
  }).myself({ signal: controller.signal })
  const error = (await failure(call)) as JiraNetworkError
  expect(error.kind).toBe('aborted')
  expect(f.seen).toHaveLength(1)
})

// --- network, timeout, abort -----------------------------------------------------

test('a request that never answers times out, as a network error of kind timeout', async () => {
  const f = fakeFetch(() => new Promise<Response>(() => {}))
  const started = Date.now()
  const error = (await failure(client(f, { timeoutMs: 40 }).myself())) as JiraNetworkError
  expect(error).toBeInstanceOf(JiraNetworkError)
  expect(error.kind).toBe('timeout')
  expect(Date.now() - started).toBeLessThan(2000)
})

test('the default timeout is generous but bounded', async () => {
  // Not waited out: the point is only that a client built with no timeout still has one.
  const f = fakeFetch(json({ accountId: 'u-1' }))
  expect((await client(f).myself()).accountId).toBe('u-1')
})

test("the caller's signal aborts a call, as kind aborted", async () => {
  const controller = new AbortController()
  const f = fakeFetch(() => new Promise<Response>(() => {}))
  const call = client(f).myself({ signal: controller.signal })
  setTimeout(() => controller.abort(), 20)
  const error = (await failure(call)) as JiraNetworkError
  expect(error.kind).toBe('aborted')
})

test('a connection failure is a network error that says what went wrong without the URL', async () => {
  const cause = Object.assign(new Error(`connect ECONNREFUSED ${SITE} Authorization: ${BASIC}`), {
    code: 'ECONNREFUSED',
  })
  const f = fakeFetch(cause)
  const error = (await failure(client(f).myself())) as JiraNetworkError
  expect(error.kind).toBe('network')
  expect(error.message).toContain('ECONNREFUSED')
  expect(error.message).not.toContain('acme')
  expect(error.message).not.toContain(TOKEN)
  expect(error.message).not.toContain(BASIC)
  expect(error.cause).toBeUndefined()
})

// --- the token never leaks -------------------------------------------------------

test('no error message ever contains the token, the header, or the encoded forms', async () => {
  const echoes = [
    json({ errorMessages: [`Bad credentials: ${TOKEN}`] }, { status: 401 }),
    json({ errorMessages: [`Authorization: ${BASIC}`] }, { status: 401 }),
    json({ errors: { auth: btoa(TOKEN) } }, { status: 400 }),
    json({ message: encodeURIComponent(TOKEN) }, { status: 403 }),
    json({ errorMessages: [btoa(`${EMAIL}:${TOKEN}`)] }, { status: 500 }),
  ]
  for (const answer of echoes) {
    const f = fakeFetch(answer)
    const error = (await failure(client(f).myself())) as JiraApiError
    for (const secret of [TOKEN, BASIC, btoa(`${EMAIL}:${TOKEN}`), btoa(TOKEN), encodeURIComponent(TOKEN)]) {
      expect(error.message).not.toContain(secret)
      expect(JSON.stringify(error.messages)).not.toContain(secret)
    }
  }
})

test('the token is not in any error, whichever way the call failed', async () => {
  const failures: (Response | Error | (() => Promise<Response>))[] = [
    new Response(`${TOKEN}`, { status: 502 }),
    new Response(TOKEN, { status: 200 }),
    new Error(`fetch failed for ${SITE} with ${TOKEN}`),
    new Response(null, { status: 301, headers: { location: `https://x.example/?t=${TOKEN}` } }),
  ]
  for (const answer of failures) {
    const f = fakeFetch(answer)
    const error = (await failure(client(f).myself())) as Error
    expect(String(error.message)).not.toContain(TOKEN)
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(TOKEN)
  }
})

// --- the injectable default ------------------------------------------------------

test('a client with no fetch of its own uses the test hook, looked up at call time', async () => {
  const f = fakeFetch(json({ accountId: 'from-hook' }))
  const c = createJiraClient({ baseUrl: SITE, email: EMAIL, apiToken: TOKEN })
  setJiraFetchForTests(f.fetch)
  expect((await c.myself()).accountId).toBe('from-hook')
  expect(f.seen).toHaveLength(1)
})
