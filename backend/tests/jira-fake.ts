// A fake Jira Cloud for tests: just enough of the REST API for the connection
// check, the issue picker and the attach flow, answering from memory.
//
// One handler (`Request` in, `Response` out) so it can stand in for `fetch`
// (setJiraFetchForTests) or be served on a port with Bun.serve, which is how the
// one test that wants real HTTP, and a person trying the feature by hand, use it:
//
//   bun -e "import { createFakeJira } from './tests/jira-fake'; \
//     const j = createFakeJira(); Bun.serve({ port: 8089, fetch: j.handle })"
//
// then add a connection with site address http://127.0.0.1:8089, email
// FAKE_EMAIL and token FAKE_TOKEN.
//
// It looks like Jira where it matters to the code under test: the same paths,
// Basic auth, ADF bodies, `isLast`/`nextPageToken` paging, and an error body that
// echoes the token it was given, which is how a careless proxy would behave and
// what the "token never leaks" assertions need to see survive.

export const FAKE_EMAIL = 'ann@example.com'
export const FAKE_TOKEN = 'ATATT3xFakeToken-for-tests_0123456789'
export const FAKE_SITE = 'https://acme.atlassian.net'
export const FAKE_CLOUD_ID = '11111111-2222-3333-4444-555555555555'

type Json = Record<string, unknown>

export interface FakeIssue {
  key: string
  summary: string
  status: string
  statusCategory: 'new' | 'indeterminate' | 'done'
  issueType: string
  priority?: string | null
  assignee?: string | null
  reporter?: string | null
  description?: unknown
  updated: string
  created?: string
  labels?: string[]
  comments?: { id: string; author: string; created: string; body: unknown }[]
  /** More comments than the ones listed, as Jira's `total` says. */
  commentTotal?: number
}

export interface Recorded {
  method: string
  url: string
  authorization: string | null
  body: Json | null
}

/** How the fake behaves, changed between steps of a scenario. */
export interface FakeBehaviour {
  /** The token Jira currently accepts. Another one is a 401. */
  acceptedToken: string
  /** 'site': the site takes the token. 'scoped': only the gateway does. */
  tokenWorksOn: 'site' | 'scoped'
  /** Every request fails to connect. */
  down: boolean
  /** Every API call is answered with this status (and a short JSON body). */
  forceStatus: { status: number; headers?: Record<string, string>; body?: Json } | null
  /** A search with this JQL substring is answered with a 400 about the JQL. */
  badJqlContaining: string | null
  /** Whether `/_edge/tenant_info` finds the site's cloud id. */
  tenantInfo: 'found' | 'missing'
}

const adf = (...blocks: unknown[]) => ({ type: 'doc', version: 1, content: blocks })
const para = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] })

export function defaultIssues(): Map<string, FakeIssue> {
  const issues = new Map<string, FakeIssue>()
  const add = (issue: FakeIssue) => issues.set(issue.key, issue)

  add({
    key: 'AB-1',
    summary: 'Login fails with a plus sign',
    status: 'In Progress',
    statusCategory: 'indeterminate',
    issueType: 'Bug',
    priority: 'High',
    assignee: 'Ann Lee',
    reporter: 'Bo Chen',
    labels: ['auth'],
    updated: '2026-03-04T12:30:00.000+0000',
    created: '2026-03-01T09:00:00.000+0000',
    description: adf(
      {
        type: 'heading',
        attrs: { level: 2 },
        content: [{ type: 'text', text: 'Problem' }],
      },
      para('Users with a + in their address cannot log in.'),
      {
        type: 'bulletList',
        content: [
          { type: 'listItem', content: [para('open /login')] },
          { type: 'listItem', content: [para('enter a+b@example.com')] },
        ],
      },
    ),
    comments: [
      {
        id: '1',
        author: 'Bo Chen',
        created: '2026-03-02T10:00:00.000+0000',
        body: adf(para('Reproduced on staging.')),
      },
      {
        id: '2',
        author: 'Ann Lee',
        created: '2026-03-03T11:00:00.000+0000',
        body: adf(para('Looking into the encoder.')),
      },
    ],
  })

  add({
    key: 'AB-2',
    summary: 'Ошибка при входе: плюс в адресе',
    status: 'To Do',
    statusCategory: 'new',
    issueType: 'Task',
    // Over 8 KiB of two-byte characters, so the sniffer's head is cut inside one.
    description: adf(para('Описание задачи. '.repeat(700))),
    updated: '2026-03-05T08:00:00.000+0000',
  })

  add({
    key: 'CD-12',
    summary: 'Add a retry to the export job',
    status: 'Done',
    statusCategory: 'done',
    issueType: 'Story',
    priority: null,
    assignee: null,
    description: null,
    updated: '2026-02-20T08:00:00.000+0000',
  })

  // Enough distinct tasks to fill a session's file quota.
  for (let n = 10; n < 30; n += 1) {
    add({
      key: `AB-${n}`,
      summary: `Generated task ${n}`,
      status: 'Open',
      statusCategory: 'new',
      issueType: 'Task',
      description: adf(para(`Task number ${n}.`)),
      updated: '2026-03-06T08:00:00.000+0000',
    })
  }
  return issues
}

const accountResponse = { accountId: 'acct-1', displayName: 'Ann Lee', emailAddress: FAKE_EMAIL }

export function createFakeJira() {
  const issues = defaultIssues()
  const requests: Recorded[] = []
  const behaviour: FakeBehaviour = {
    acceptedToken: FAKE_TOKEN,
    tokenWorksOn: 'site',
    down: false,
    forceStatus: null,
    badJqlContaining: null,
    tenantInfo: 'found',
  }

  const respond = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(body === null ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    })

  /** The summary fields a list row shows, in Jira's shape. */
  const asJiraIssue = (issue: FakeIssue, detailed: boolean): Json => ({
    id: String(10_000 + Number(issue.key.split('-')[1])),
    key: issue.key,
    fields: {
      summary: issue.summary,
      status: { name: issue.status, statusCategory: { key: issue.statusCategory } },
      issuetype: { name: issue.issueType },
      priority: issue.priority === undefined ? { name: 'Medium' } : issue.priority && { name: issue.priority },
      assignee: issue.assignee ? { displayName: issue.assignee, accountId: 'acct-1' } : null,
      updated: issue.updated,
      ...(detailed && {
        reporter: issue.reporter ? { displayName: issue.reporter } : null,
        labels: issue.labels ?? [],
        components: [],
        fixVersions: [],
        subtasks: [],
        issuelinks: [],
        attachment: [],
        description: issue.description ?? null,
        created: issue.created ?? issue.updated,
      }),
    },
  })

  /** Searches return these, in pages of one so paging is easy to see. */
  const searchResult = (body: Json | null): Response => {
    const jql = String(body?.jql ?? '')
    if (behaviour.badJqlContaining && jql.includes(behaviour.badJqlContaining)) {
      return respond(400, { errorMessages: ["Error in the JQL Query: Expecting ')'."], errors: {} })
    }
    const all = ['AB-1', 'AB-2']
    const at = body?.nextPageToken === 'page-2' ? 1 : 0
    const page = all.slice(at, at + 1).map((key) => asJiraIssue(issues.get(key) as FakeIssue, false))
    return respond(200, at === 0 ? { issues: page, nextPageToken: 'page-2', isLast: false } : { issues: page, isLast: true })
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const authorization = request.headers.get('authorization')
    const body = request.method === 'POST' ? ((await request.json().catch(() => null)) as Json | null) : null
    requests.push({ method: request.method, url: request.url, authorization, body })

    if (behaviour.down) throw Object.assign(new TypeError('fetch failed'), { code: 'ECONNREFUSED' })

    const onGateway = url.origin === 'https://api.atlassian.com'
    // Public, and answers whoever asks.
    if (url.pathname === '/_edge/tenant_info') {
      return behaviour.tenantInfo === 'found'
        ? respond(200, { cloudId: FAKE_CLOUD_ID })
        : respond(404, { message: 'Not Found' })
    }

    let path = url.pathname
    if (onGateway) {
      const prefix = `/ex/jira/${FAKE_CLOUD_ID}`
      if (!path.startsWith(prefix)) return respond(404, { message: 'Not Found' })
      path = path.slice(prefix.length)
    }

    // The credential: right token, on the road this token is meant for.
    const presented = authorization?.startsWith('Basic ')
      ? atob(authorization.slice(6)).split(':').slice(1).join(':')
      : ''
    const roadOk = behaviour.tokenWorksOn === 'site' ? !onGateway : onGateway
    if (presented !== behaviour.acceptedToken || !roadOk) {
      // Echoes what it was given, like a sloppy proxy.
      return respond(401, { errorMessages: [`Bad credentials: ${presented}`], errors: {} })
    }

    if (behaviour.forceStatus) {
      const { status, headers, body: forced } = behaviour.forceStatus
      return respond(status, forced ?? { errorMessages: [`forced ${status}`] }, headers)
    }

    if (path === '/rest/api/3/myself') return respond(200, accountResponse)
    if (path === '/rest/api/3/search/jql' && request.method === 'POST') return searchResult(body)

    const comments = /^\/rest\/api\/3\/issue\/([^/]+)\/comment$/.exec(path)
    if (comments) {
      const issue = issues.get(decodeURIComponent(comments[1] as string))
      if (!issue) return respond(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] })
      const newestFirst = [...(issue.comments ?? [])].reverse()
      return respond(200, {
        total: issue.commentTotal ?? newestFirst.length,
        comments: newestFirst.map((c) => ({
          id: c.id,
          author: { displayName: c.author },
          created: c.created,
          body: c.body,
        })),
      })
    }

    const one = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(path)
    if (one) {
      const issue = issues.get(decodeURIComponent(one[1] as string))
      if (!issue) return respond(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] })
      const detailed = (url.searchParams.get('fields') ?? '').includes('description')
      return respond(200, asJiraIssue(issue, detailed))
    }

    return respond(404, { message: 'Not Found' })
  }

  return {
    handle,
    /** As `fetch`. */
    fetch: (input: string | URL | Request, init?: RequestInit) =>
      handle(new Request(input instanceof Request ? input : String(input), init)),
    issues,
    requests,
    behaviour,
    reset() {
      requests.length = 0
      behaviour.acceptedToken = FAKE_TOKEN
      behaviour.tokenWorksOn = 'site'
      behaviour.down = false
      behaviour.forceStatus = null
      behaviour.badJqlContaining = null
      behaviour.tenantInfo = 'found'
    },
  }
}
