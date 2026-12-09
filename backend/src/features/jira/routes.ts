import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi'
import { errorSchema } from '@/features/projects/schema'
import { AppError, errorBody } from '@/lib/errors'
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
      'upload. It is linked to the next message the session runs, the agent is told about it, ' +
      'and it stays readable for the rest of the session. A task that has not changed since an ' +
      'earlier copy returns that copy with `alreadyInSession: true` (or the same pending copy, ' +
      'if it has not been sent yet) rather than adding a duplicate.',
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

// See projects/routes.ts: lets this router's own tests see AppError statuses.
jiraRouter.onError((error, c) => {
  if (error instanceof AppError) return c.json(errorBody(error), error.status as 400)
  throw error
})
