// A fake Jira Cloud for tests: just enough of the REST API for the connection
// check, the issue picker, the attach flow and the agent's changes (create,
// edit, assign, transition, comment, and the lookups that prepare them),
// answering from memory.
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
  assigneeId?: string | null
  components?: string[]
  parent?: string | null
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
  /** Transitions are refused with a 403, as for an account without the permission. */
  forbidTransitions: boolean
}

/** People the assignable search knows. The app account is never assignable work. */
export const FAKE_PEOPLE = [
  { accountId: 'acct-1', displayName: 'Ann Lee', emailAddress: FAKE_EMAIL, accountType: 'atlassian' },
  { accountId: 'acct-2', displayName: 'Maksym Shmalii', emailAddress: null, accountType: 'atlassian' },
  { accountId: 'acct-3', displayName: 'Maksym Petrenko', emailAddress: null, accountType: 'atlassian' },
  { accountId: 'acct-4', displayName: 'Bo Chen', emailAddress: null, accountType: 'atlassian' },
  { accountId: 'app-1', displayName: 'Automation for Jira', emailAddress: null, accountType: 'app' },
]

/** Issue types by project. */
export const FAKE_ISSUE_TYPES: Record<string, { id: string; name: string; subtask: boolean }[]> = {
  AB: [
    { id: '1', name: 'Bug', subtask: false },
    { id: '2', name: 'Task', subtask: false },
    { id: '3', name: 'Story', subtask: false },
  ],
  CD: [{ id: '2', name: 'Task', subtask: false }],
}

/** The workflow every fake issue follows: a transition per status, from anywhere. */
export const FAKE_TRANSITIONS = [
  { id: '11', name: 'Start', to: 'In Progress', category: 'indeterminate' },
  { id: '21', name: 'Ready for QA', to: 'Ready for QA', category: 'indeterminate' },
  { id: '31', name: 'Done', to: 'Done', category: 'done', requires: 'resolution' },
  { id: '41', name: 'Reopen', to: 'To Do', category: 'new' },
] as const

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
    forbidTransitions: false,
  }
  let nextNumber = 100
  let nextComment = 1000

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
      assignee: issue.assignee
        ? { displayName: issue.assignee, accountId: issue.assigneeId ?? 'acct-1' }
        : null,
      updated: issue.updated,
      project: { key: issue.key.split('-')[0] },
      ...(detailed && {
        reporter: issue.reporter ? { displayName: issue.reporter } : null,
        labels: issue.labels ?? [],
        components: (issue.components ?? []).map((name) => ({ name })),
        ...(issue.parent && { parent: { key: issue.parent, fields: { summary: 'Parent' } } }),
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
    const body =
      request.method === 'POST' || request.method === 'PUT'
        ? ((await request.json().catch(() => null)) as Json | null)
        : null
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

    const write = await writes(request.method, path, url, body)
    if (write) return write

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

  const notFoundIssue = () =>
    respond(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] })
  const touch = (issue: FakeIssue) => {
    issue.updated = new Date(Date.parse(issue.updated) + 60_000).toISOString()
  }
  const personById = (id: string) => FAKE_PEOPLE.find((p) => p.accountId === id)

  /** The write endpoints and the lookups that prepare them; null when `path`
   * is none of them. */
  async function writes(method: string, path: string, url: URL, body: Json | null): Promise<Response | null> {
    if (path === '/rest/api/3/user/assignable/search' && method === 'GET') {
      const q = (url.searchParams.get('query') ?? '').toLowerCase()
      const project = url.searchParams.get('project')
      const issueKey = url.searchParams.get('issueKey')
      if (!project && !issueKey) {
        return respond(400, { errorMessages: ['One of project, issueKey or issueId is required.'] })
      }
      if (issueKey && !issues.has(issueKey)) return notFoundIssue()
      const words = (name: string) => name.toLowerCase().split(/\s+/)
      return respond(
        200,
        FAKE_PEOPLE.filter(
          (p) =>
            words(p.displayName).some((w) => w.startsWith(q)) ||
            (p.emailAddress ?? '').toLowerCase().startsWith(q),
        ).map((p) => ({ ...p, active: true })),
      )
    }

    if (path === '/rest/api/3/user' && method === 'GET') {
      const person = personById(url.searchParams.get('accountId') ?? '')
      return person
        ? respond(200, { ...person, active: true })
        : respond(404, { errorMessages: ['The user does not exist.'] })
    }

    const metaTypes = /^\/rest\/api\/3\/issue\/createmeta\/([^/]+)\/issuetypes$/.exec(path)
    if (metaTypes && method === 'GET') {
      const types = FAKE_ISSUE_TYPES[decodeURIComponent(metaTypes[1] as string)]
      if (!types) return respond(404, { errorMessages: ['No project could be found.'] })
      return respond(200, { issueTypes: types, maxResults: 100, startAt: 0, total: types.length })
    }
    const metaFields = /^\/rest\/api\/3\/issue\/createmeta\/([^/]+)\/issuetypes\/([^/]+)$/.exec(path)
    if (metaFields && method === 'GET') {
      const types = FAKE_ISSUE_TYPES[decodeURIComponent(metaFields[1] as string)]
      if (!types?.some((t) => t.id === metaFields[2])) return respond(404, { errorMessages: ['Not found'] })
      return respond(200, {
        fields: [
          { fieldId: 'summary', key: 'summary', name: 'Summary', required: true, hasDefaultValue: false, schema: { type: 'string' } },
          { fieldId: 'issuetype', key: 'issuetype', name: 'Issue Type', required: true, hasDefaultValue: false, schema: { type: 'issuetype' } },
          { fieldId: 'project', key: 'project', name: 'Project', required: true, hasDefaultValue: false, schema: { type: 'project' } },
          { fieldId: 'description', key: 'description', name: 'Description', required: false, hasDefaultValue: false, schema: { type: 'string' } },
          {
            fieldId: 'priority', key: 'priority', name: 'Priority', required: true, hasDefaultValue: true, schema: { type: 'priority' },
            allowedValues: [{ id: '1', name: 'High' }, { id: '2', name: 'Medium' }, { id: '3', name: 'Low' }],
          },
          {
            fieldId: 'components', key: 'components', name: 'Components', required: false, hasDefaultValue: false, schema: { type: 'array', items: 'component' },
            allowedValues: [{ id: '10', name: 'Backend' }, { id: '11', name: 'Frontend' }],
          },
          { fieldId: 'customfield_10050', key: 'customfield_10050', name: 'Severity', required: false, hasDefaultValue: false, schema: { type: 'option', custom: 'select' }, allowedValues: [{ id: '7', value: 'S1' }, { id: '8', value: 'S2' }] },
        ],
        maxResults: 200,
        startAt: 0,
        total: 7,
      })
    }

    if (path === '/rest/api/3/mypermissions' && method === 'GET') {
      const projectKey = url.searchParams.get('projectKey')
      const wanted = (url.searchParams.get('permissions') ?? '').split(',').filter(Boolean)
      if (projectKey && !FAKE_ISSUE_TYPES[projectKey]) return respond(404, { errorMessages: ['No project'] })
      // CD is read-only for this account.
      const have = (p: string) => projectKey !== 'CD' || p === 'BROWSE_PROJECTS'
      return respond(200, {
        permissions: Object.fromEntries(wanted.map((p) => [p, { key: p, havePermission: have(p) }])),
      })
    }

    if (path === '/rest/api/3/issue' && method === 'POST') {
      const fields = (body?.fields ?? {}) as Json
      const projectKey = String((fields.project as Json | undefined)?.key ?? '')
      const types = FAKE_ISSUE_TYPES[projectKey]
      if (!types) return respond(400, { errorMessages: [], errors: { project: 'valid project is required' } })
      const type = types.find((t) => t.id === String((fields.issuetype as Json | undefined)?.id ?? ''))
      if (!type) return respond(400, { errorMessages: [], errors: { issuetype: 'valid issue type is required' } })
      if (typeof fields.summary !== 'string' || fields.summary === '') {
        return respond(400, { errorMessages: [], errors: { summary: 'You must specify a summary of the issue.' } })
      }
      if ('customfield_99999' in fields) {
        return respond(400, {
          errorMessages: [],
          errors: { customfield_99999: "Field 'customfield_99999' cannot be set. It is not on the appropriate screen, or unknown." },
        })
      }
      const assignee = fields.assignee as Json | null | undefined
      const person = assignee ? personById(String(assignee.accountId)) : undefined
      if (assignee && !person) return respond(400, { errorMessages: [], errors: { assignee: 'User does not exist' } })
      const key = `${projectKey}-${(nextNumber += 1)}`
      issues.set(key, {
        key,
        summary: fields.summary,
        status: 'To Do',
        statusCategory: 'new',
        issueType: type.name,
        priority: fields.priority ? String((fields.priority as Json).name) : 'Medium',
        assignee: person?.displayName ?? null,
        assigneeId: person?.accountId ?? null,
        labels: (fields.labels as string[] | undefined) ?? [],
        components: ((fields.components as Json[] | undefined) ?? []).map((c) => String(c.name)),
        parent: fields.parent ? String((fields.parent as Json).key) : null,
        description: fields.description ?? null,
        updated: '2026-03-10T08:00:00.000+0000',
        created: '2026-03-10T08:00:00.000+0000',
      })
      return respond(201, { id: String(20_000 + nextNumber), key, self: `${FAKE_SITE}/rest/api/3/issue/${key}` })
    }

    const assign = /^\/rest\/api\/3\/issue\/([^/]+)\/assignee$/.exec(path)
    if (assign && method === 'PUT') {
      const issue = issues.get(decodeURIComponent(assign[1] as string))
      if (!issue) return notFoundIssue()
      const id = body?.accountId
      if (id === null) {
        issue.assignee = null
        issue.assigneeId = null
      } else {
        const person = personById(String(id))
        if (!person) return respond(400, { errorMessages: [], errors: { assignee: 'User does not exist' } })
        issue.assignee = person.displayName
        issue.assigneeId = person.accountId
      }
      touch(issue)
      return new Response(null, { status: 204 })
    }

    const transitions = /^\/rest\/api\/3\/issue\/([^/]+)\/transitions$/.exec(path)
    if (transitions) {
      const issue = issues.get(decodeURIComponent(transitions[1] as string))
      if (!issue) return notFoundIssue()
      const available = FAKE_TRANSITIONS.filter((t) => t.to !== issue.status)
      if (method === 'GET') {
        return respond(200, {
          transitions: available.map((t) => ({
            id: t.id,
            name: t.name,
            hasScreen: 'requires' in t,
            isAvailable: true,
            to: { name: t.to, statusCategory: { key: t.category } },
            fields:
              'requires' in t
                ? {
                    resolution: {
                      required: true,
                      hasDefaultValue: false,
                      name: 'Resolution',
                      schema: { type: 'resolution' },
                      allowedValues: [{ id: '1', name: 'Done' }, { id: '2', name: "Won't Do" }],
                    },
                  }
                : {},
          })),
        })
      }
      if (method === 'POST') {
        if (behaviour.forbidTransitions) {
          return respond(403, { errorMessages: ['You do not have permission to transition this issue.'] })
        }
        const id = String((body?.transition as Json | undefined)?.id ?? '')
        const transition = available.find((t) => t.id === id)
        if (!transition) return respond(400, { errorMessages: ['Transition id is not valid for this issue.'] })
        const fields = (body?.fields ?? {}) as Json
        if ('requires' in transition && !(transition.requires in fields)) {
          return respond(400, { errorMessages: [], errors: { resolution: 'Resolution is required.' } })
        }
        issue.status = transition.to
        issue.statusCategory = transition.category
        touch(issue)
        return new Response(null, { status: 204 })
      }
    }

    const comment = /^\/rest\/api\/3\/issue\/([^/]+)\/comment$/.exec(path)
    if (comment && method === 'POST') {
      const issue = issues.get(decodeURIComponent(comment[1] as string))
      if (!issue) return notFoundIssue()
      const id = String((nextComment += 1))
      issue.comments = [
        ...(issue.comments ?? []),
        { id, author: 'Ann Lee', created: '2026-03-10T09:00:00.000+0000', body: body?.body },
      ]
      touch(issue)
      return respond(201, { id, body: body?.body })
    }

    const edit = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(path)
    if (edit && method === 'PUT') {
      const issue = issues.get(decodeURIComponent(edit[1] as string))
      if (!issue) return notFoundIssue()
      const fields = (body?.fields ?? {}) as Json
      if ('customfield_99999' in fields) {
        return respond(400, { errorMessages: [], errors: { customfield_99999: 'Field cannot be set.' } })
      }
      if (typeof fields.summary === 'string') issue.summary = fields.summary
      if ('description' in fields) issue.description = fields.description
      if (fields.priority) issue.priority = String((fields.priority as Json).name)
      if (Array.isArray(fields.labels)) issue.labels = fields.labels as string[]
      if (Array.isArray(fields.components)) issue.components = (fields.components as Json[]).map((c) => String(c.name))
      touch(issue)
      return new Response(null, { status: 204 })
    }
    return null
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
      behaviour.forbidTransitions = false
    },
  }
}
