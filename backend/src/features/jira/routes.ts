import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi'
import { errorSchema } from '@/features/projects/schema'
import { AppError, errorBody } from '@/lib/errors'
import {
  discardDraft,
  listActions,
  openIssue,
  reviseDraft,
  sendDraft,
  submitAction,
} from './actions'
import {
  agentSearchQuerySchema,
  agentSearchResultSchema,
  createOptionsQuerySchema,
  createOptionsResultSchema,
  jiraActionListSchema,
  jiraActionSchema,
  jiraPermissionsSchema,
  openJiraIssueBodySchema,
  openJiraIssueResultSchema,
  peopleQuerySchema,
  peopleResultSchema,
  reviseJiraDraftBodySchema,
  sendJiraDraftBodySchema,
  submitJiraActionBodySchema,
  transitionsQuerySchema,
  transitionsResultSchema,
} from './actions-schema'
import {
  createOptions,
  findPeople,
  projectPermissions,
  searchForAgent,
  transitionsFor,
} from './agent-reads'
import {
  attachJiraIssueBodySchema,
  attachJiraIssueResultSchema,
  createJiraConnectionSchema,
  jiraConnectionListSchema,
  jiraConnectionSchema,
  jiraIssueDetailSchema,
  jiraIssueKeySchema,
  jiraIssueListQuerySchema,
  jiraIssueListSchema,
  projectJiraSchema,
  putProjectJiraSchema,
  updateJiraConnectionSchema,
} from './schema'
import {
  attachIssueToSession,
  createConnection,
  deleteConnection,
  deleteProjectJira,
  getProjectIssue,
  getProjectJira,
  listConnections,
  listProjectIssues,
  putProjectJira,
  updateConnection,
  verifyConnection,
} from './service'

const idParam = z.object({
  id: z
    .string()
    .uuid()
    .openapi({ param: { name: 'id', in: 'path' } }),
})

const issueParams = idParam.extend({
  key: jiraIssueKeySchema.openapi({ param: { name: 'key', in: 'path' }, example: 'AB-1234' }),
})

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({
  content: { 'application/json': { schema } },
  description,
})

/** The ways a call that reaches Jira can fail, shared by every such route. */
const jiraFailures = {
  409: json(errorSchema, 'The project has no Jira connection'),
  502: json(
    errorSchema,
    'Jira refused the request (the token is invalid or expired, or it errored)',
  ),
  503: json(errorSchema, 'Jira could not be reached, timed out, or is rate limiting'),
} as const

export const jiraRouter = new OpenAPIHono()

// --- connections -----------------------------------------------------------------

jiraRouter.openapi(
  createRoute({
    method: 'get',
    path: '/jira/connections',
    operationId: 'listJiraConnections',
    tags: ['jira'],
    summary: 'Jira connections',
    description: 'Never contacts Jira and never includes a token.',
    responses: { 200: json(jiraConnectionListSchema, 'Every connection, oldest first') },
  }),
  async (c) => c.json(await listConnections(), 200),
)

jiraRouter.openapi(
  createRoute({
    method: 'post',
    path: '/jira/connections',
    operationId: 'createJiraConnection',
    tags: ['jira'],
    summary: 'Add a Jira connection',
    description:
      'Checks the credential against Jira before storing anything. Works with a classic API ' +
      "token on the site itself, and with a scoped token through Atlassian's api.atlassian.com " +
      'gateway, which is tried when the site refuses the token.',
    request: { body: json(createJiraConnectionSchema, 'Site, email and API token') },
    responses: {
      201: json(jiraConnectionSchema, 'Verified and saved'),
      400: json(errorSchema, 'Invalid input, or Jira rejected the email/token'),
      503: json(errorSchema, 'Jira could not be reached'),
    },
  }),
  async (c) => c.json(await createConnection(c.req.valid('json')), 201),
)

jiraRouter.openapi(
  createRoute({
    method: 'patch',
    path: '/jira/connections/{id}',
    operationId: 'updateJiraConnection',
    tags: ['jira'],
    summary: 'Change a Jira connection',
    description:
      'Changing the site, email or token checks the resulting credential live before saving. ' +
      'Renaming alone does not contact Jira.',
    request: { params: idParam, body: json(updateJiraConnectionSchema, 'Fields to change') },
    responses: {
      200: json(jiraConnectionSchema, 'Saved'),
      400: json(errorSchema, 'Invalid input, or Jira rejected the email/token'),
      404: json(errorSchema, 'Not found'),
      503: json(errorSchema, 'Jira could not be reached'),
    },
  }),
  async (c) => c.json(await updateConnection(c.req.valid('param').id, c.req.valid('json')), 200),
)

jiraRouter.openapi(
  createRoute({
    method: 'delete',
    path: '/jira/connections/{id}',
    operationId: 'deleteJiraConnection',
    tags: ['jira'],
    summary: 'Remove a Jira connection',
    description:
      'Projects that used it are left with no Jira. Tasks already attached to sessions are ' +
      'unaffected: they are files in those sessions.',
    request: { params: idParam },
    responses: { 204: { description: 'Removed' }, 404: json(errorSchema, 'Not found') },
  }),
  async (c) => {
    await deleteConnection(c.req.valid('param').id)
    return c.body(null, 204)
  },
)

jiraRouter.openapi(
  createRoute({
    method: 'post',
    path: '/jira/connections/{id}/verify',
    operationId: 'verifyJiraConnection',
    tags: ['jira'],
    summary: 'Check a Jira connection again',
    description:
      'Always 200 when the connection exists: a failed check is recorded in `lastError` and ' +
      'returned, so the page can show it.',
    request: { params: idParam },
    responses: {
      200: json(jiraConnectionSchema, 'The connection after the check'),
      404: json(errorSchema, 'Not found'),
    },
  }),
  async (c) => c.json(await verifyConnection(c.req.valid('param').id), 200),
)

// --- per project -------------------------------------------------------------------

jiraRouter.openapi(
  createRoute({
    method: 'get',
    path: '/projects/{id}/jira',
    operationId: 'getProjectJira',
    tags: ['jira'],
    summary: "A project's Jira settings",
    description:
      'Always 200 for an existing project; one with no Jira has `connectionId: null`. Never ' +
      'contacts Jira.',
    request: { params: idParam },
    responses: {
      200: json(projectJiraSchema, 'Current settings'),
      404: json(errorSchema, 'Not found'),
    },
  }),
  async (c) => c.json(await getProjectJira(c.req.valid('param').id), 200),
)

jiraRouter.openapi(
  createRoute({
    method: 'put',
    path: '/projects/{id}/jira',
    operationId: 'putProjectJira',
    tags: ['jira'],
    summary: "Set a project's Jira settings",
    request: { params: idParam, body: json(putProjectJiraSchema, 'Connection and scope') },
    responses: {
      200: json(projectJiraSchema, 'Saved'),
      400: json(errorSchema, 'Invalid input, an unknown connection, or a filter with ORDER BY'),
      404: json(errorSchema, 'Not found'),
    },
  }),
  async (c) => c.json(await putProjectJira(c.req.valid('param').id, c.req.valid('json')), 200),
)

jiraRouter.openapi(
  createRoute({
    method: 'delete',
    path: '/projects/{id}/jira',
    operationId: 'deleteProjectJira',
    tags: ['jira'],
    summary: "Remove a project's Jira settings",
    description: 'Idempotent. The connection itself stays, for other projects.',
    request: { params: idParam },
    responses: { 204: { description: 'Removed' }, 404: json(errorSchema, 'Not found') },
  }),
  async (c) => {
    await deleteProjectJira(c.req.valid('param').id)
    return c.body(null, 204)
  },
)

jiraRouter.openapi(
  createRoute({
    method: 'get',
    path: '/projects/{id}/jira/issues',
    operationId: 'listProjectJiraIssues',
    tags: ['jira'],
    summary: 'List or search Jira issues for a project',
    description:
      "Limited to the project's Jira project keys and filter, newest update first ('recent' is " +
      'last viewed first). Jira does not report a total, so neither does this.',
    request: { params: idParam, query: jiraIssueListQuerySchema },
    responses: {
      200: json(jiraIssueListSchema, 'A page of issues'),
      400: json(errorSchema, 'Invalid query, or Jira rejected the filter'),
      404: json(errorSchema, 'Not found'),
      ...jiraFailures,
    },
  }),
  async (c) => c.json(await listProjectIssues(c.req.valid('param').id, c.req.valid('query')), 200),
)

jiraRouter.openapi(
  createRoute({
    method: 'get',
    path: '/projects/{id}/jira/issues/{key}',
    operationId: 'getProjectJiraIssue',
    tags: ['jira'],
    summary: 'One Jira issue, rendered as Markdown',
    description: 'Live from Jira. `markdown` is exactly what attaching the issue would save.',
    request: { params: issueParams },
    responses: {
      200: json(jiraIssueDetailSchema, 'The issue'),
      404: json(errorSchema, 'No such project, or no such issue visible to this connection'),
      ...jiraFailures,
    },
  }),
  async (c) => {
    const { id, key } = c.req.valid('param')
    return c.json(await getProjectIssue(id, key), 200)
  },
)

// --- attaching to a session ------------------------------------------------------------

jiraRouter.openapi(
  createRoute({
    method: 'post',
    path: '/sessions/{id}/jira-issues',
    operationId: 'attachSessionJiraIssue',
    tags: ['jira'],
    summary: 'Attach a Jira task to a session',
    description:
      'Fetches the issue from Jira now and saves it as a Markdown file in the session, like an ' +
      'upload. It belongs to the session from that moment: agents of a running turn are told ' +
      'at their next tool call, otherwise the next turn tells the agent, and it stays readable ' +
      'for the rest of the session. A task that has not changed since a copy already in the ' +
      'session returns that copy with `alreadyInSession: true` rather than adding a duplicate.',
    request: { params: idParam, body: json(attachJiraIssueBodySchema, 'The issue key') },
    responses: {
      201: json(attachJiraIssueResultSchema, 'Saved, or the identical copy already there'),
      400: json(errorSchema, 'Invalid key, or the session is out of attachment space'),
      404: json(errorSchema, 'No such session, or no such issue visible to this connection'),
      ...jiraFailures,
    },
  }),
  async (c) =>
    c.json(await attachIssueToSession(c.req.valid('param').id, c.req.valid('json').key), 201),
)

// --- the agent's Jira work -----------------------------------------------------------
//
// What the agent's MCP server (agent-mcp.ts) calls, and what the transcript's
// Jira cards read and press. Reads work in any mode; every change goes through
// the actions routes, where actions.ts applies the project's rules.

const actionParams = idParam.extend({
  actionId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'actionId', in: 'path' } }),
})

/** The ways a change can be refused, on top of jiraFailures. */
const changeFailures = {
  400: json(errorSchema, "Invalid request, or Jira refused it (Jira's reasons are in the message)"),
  403: json(
    errorSchema,
    "Outside the project's Jira keys, not allowed by Jira, or a draft the agent may not send yet",
  ),
  404: json(errorSchema, 'No such session, issue or action'),
  429: json(errorSchema, 'This turn has asked for as many changes as one turn may'),
  ...jiraFailures,
  409: json(
    errorSchema,
    'The project has no Jira, changes are turned off, or the draft was already sent or discarded',
  ),
} as const

jiraRouter.openapi(
  createRoute({
    method: 'get',
    path: '/sessions/{id}/jira/search',
    operationId: 'searchSessionJira',
    tags: ['jira'],
    summary: "Search the session's project's Jira tasks",
    description:
      "By key, number or words (`q`), or by JQL (`jql`), always inside the project's scope. " +
      'Without either, the latest updated tasks.',
    request: { params: idParam, query: agentSearchQuerySchema },
    responses: {
      200: json(agentSearchResultSchema, 'Matching tasks'),
      400: json(errorSchema, 'Invalid query, or Jira rejected the JQL'),
      404: json(errorSchema, 'No such session'),
      ...jiraFailures,
    },
  }),
  async (c) => c.json(await searchForAgent(c.req.valid('param').id, c.req.valid('query')), 200),
)

jiraRouter.openapi(
  createRoute({
    method: 'post',
    path: '/sessions/{id}/jira/open',
    operationId: 'openSessionJiraIssue',
    tags: ['jira'],
    summary: 'Open a Jira task for the agent',
    description:
      'Fetches the task now, keeps its copy in the session (already known to the agent, so ' +
      'nobody announces it to it again), and returns its text.',
    request: { params: idParam, body: json(openJiraIssueBodySchema, 'The issue key') },
    responses: {
      200: json(openJiraIssueResultSchema, 'The task'),
      400: json(errorSchema, 'Invalid key, or the session is out of attachment space'),
      404: json(errorSchema, 'No such session, or no such issue visible to this connection'),
      ...jiraFailures,
    },
  }),
  async (c) => c.json(await openIssue(c.req.valid('param').id, c.req.valid('json').key), 200),
)

jiraRouter.openapi(
  createRoute({
    method: 'get',
    path: '/sessions/{id}/jira/people',
    operationId: 'findSessionJiraPeople',
    tags: ['jira'],
    summary: 'Find people who can be assigned',
    description:
      "In an issue (`issueKey`) or a Jira project (`project`, by default the project's first key). " +
      'Their accountIds are what assigning and mentioning take.',
    request: { params: idParam, query: peopleQuerySchema },
    responses: {
      200: json(peopleResultSchema, 'Matching people'),
      400: json(errorSchema, 'Invalid query'),
      404: json(errorSchema, 'No such session or issue'),
      ...jiraFailures,
    },
  }),
  async (c) => c.json(await findPeople(c.req.valid('param').id, c.req.valid('query')), 200),
)

jiraRouter.openapi(
  createRoute({
    method: 'get',
    path: '/sessions/{id}/jira/create-options',
    operationId: 'getSessionJiraCreateOptions',
    tags: ['jira'],
    summary: 'What creating a task takes',
    description:
      "The project's issue types, and with `issueType`, that type's fields: which are required " +
      'and which values they allow.',
    request: { params: idParam, query: createOptionsQuerySchema },
    responses: {
      200: json(createOptionsResultSchema, 'Issue types, and fields'),
      400: json(errorSchema, 'Invalid query, or no such issue type'),
      403: json(errorSchema, "Outside the project's Jira keys"),
      404: json(errorSchema, 'No such session'),
      ...jiraFailures,
    },
  }),
  async (c) => c.json(await createOptions(c.req.valid('param').id, c.req.valid('query')), 200),
)

jiraRouter.openapi(
  createRoute({
    method: 'get',
    path: '/sessions/{id}/jira/transitions',
    operationId: 'getSessionJiraTransitions',
    tags: ['jira'],
    summary: 'Where a task can move now',
    request: { params: idParam, query: transitionsQuerySchema },
    responses: {
      200: json(transitionsResultSchema, 'Available transitions'),
      404: json(errorSchema, 'No such session or issue'),
      ...jiraFailures,
    },
  }),
  async (c) => c.json(await transitionsFor(c.req.valid('param').id, c.req.valid('query').key), 200),
)

jiraRouter.openapi(
  createRoute({
    method: 'get',
    path: '/sessions/{id}/jira/actions',
    operationId: 'listSessionJiraActions',
    tags: ['jira'],
    summary: 'What the agent did in Jira from this session',
    description: 'Tasks it opened, changes it made, and drafts, oldest first. Never contacts Jira.',
    request: { params: idParam },
    responses: {
      200: json(jiraActionListSchema, 'Every action'),
      404: json(errorSchema, 'No such session'),
    },
  }),
  async (c) => c.json({ actions: await listActions(c.req.valid('param').id) }, 200),
)

jiraRouter.openapi(
  createRoute({
    method: 'post',
    path: '/sessions/{id}/jira/actions',
    operationId: 'submitSessionJiraAction',
    tags: ['jira'],
    summary: 'Ask for a change in Jira',
    description:
      'Creating a task, commenting, and changing a description are saved as drafts for a person ' +
      'to send; assigning and moving a task happen now. With `draftId`, revises that draft.',
    request: { params: idParam, body: json(submitJiraActionBodySchema, 'The change') },
    responses: {
      201: json(jiraActionSchema, 'The draft, or the change as made'),
      ...changeFailures,
    },
  }),
  async (c) => {
    const body = c.req.valid('json')
    return c.json(
      await submitAction(c.req.valid('param').id, body.request, {
        actor: body.actor,
        draftId: body.draftId,
      }),
      201,
    )
  },
)

jiraRouter.openapi(
  createRoute({
    method: 'put',
    path: '/sessions/{id}/jira/actions/{actionId}',
    operationId: 'reviseSessionJiraDraft',
    tags: ['jira'],
    summary: 'Change a draft before it is sent',
    request: {
      params: actionParams,
      body: json(reviseJiraDraftBodySchema, 'The whole new request'),
    },
    responses: {
      200: json(jiraActionSchema, 'The draft'),
      ...changeFailures,
    },
  }),
  async (c) => {
    const { id, actionId } = c.req.valid('param')
    return c.json(
      await reviseDraft(id, actionId, c.req.valid('json').request, { actor: 'user' }),
      200,
    )
  },
)

jiraRouter.openapi(
  createRoute({
    method: 'post',
    path: '/sessions/{id}/jira/actions/{actionId}/send',
    operationId: 'sendSessionJiraDraft',
    tags: ['jira'],
    summary: 'Send a draft to Jira',
    description:
      "A failure leaves it a draft, with the reason in `error`. The agent ('agent' actor) may only " +
      'send a draft after the user has written since it was made.',
    request: { params: actionParams, body: json(sendJiraDraftBodySchema, 'Who is sending') },
    responses: {
      200: json(jiraActionSchema, 'Sent'),
      ...changeFailures,
    },
  }),
  async (c) => {
    const { id, actionId } = c.req.valid('param')
    return c.json(await sendDraft(id, actionId, c.req.valid('json').actor), 200)
  },
)

jiraRouter.openapi(
  createRoute({
    method: 'post',
    path: '/sessions/{id}/jira/actions/{actionId}/discard',
    operationId: 'discardSessionJiraDraft',
    tags: ['jira'],
    summary: 'Discard a draft',
    request: {
      params: actionParams,
      body: { ...json(sendJiraDraftBodySchema, 'Who is discarding'), required: false },
    },
    responses: {
      200: json(jiraActionSchema, 'Discarded'),
      404: json(errorSchema, 'No such session or action'),
      409: json(errorSchema, 'Already sent or discarded'),
    },
  }),
  async (c) => {
    const { id, actionId } = c.req.valid('param')
    // The body is optional: an absent one is a person (the app's button).
    const body = (await c.req.json().catch(() => null)) as { actor?: unknown } | null
    return c.json(await discardDraft(id, actionId, body?.actor === 'agent' ? 'agent' : 'user'), 200)
  },
)

jiraRouter.openapi(
  createRoute({
    method: 'get',
    path: '/projects/{id}/jira/permissions',
    operationId: 'getProjectJiraPermissions',
    tags: ['jira'],
    summary: 'What the token may do in the project’s Jira projects',
    description:
      'Asks Jira, for each of the project’s keys (or across every project when it has none), ' +
      'whether the connection’s account may browse, create, edit, move, assign and comment.',
    request: { params: idParam },
    responses: {
      200: json(jiraPermissionsSchema, 'One check per Jira project'),
      404: json(errorSchema, 'Not found'),
      ...jiraFailures,
    },
  }),
  async (c) => c.json(await projectPermissions(c.req.valid('param').id), 200),
)

// See projects/routes.ts: lets this router's own tests see AppError statuses.
jiraRouter.onError((error, c) => {
  if (error instanceof AppError) return c.json(errorBody(error), error.status as 400)
  throw error
})
