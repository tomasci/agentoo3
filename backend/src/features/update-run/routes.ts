import { createRoute, OpenAPIHono, type z } from '@hono/zod-openapi'
import { errorSchema } from '@/features/projects/schema'
import { AppError, errorBody } from '@/lib/errors'
import {
  updateRunLogQuerySchema,
  updateRunLogSchema,
  updateRunningSchema,
  updateRunStateSchema,
  updateUnsupportedSchema,
} from './schema'
import { getUpdateRunLog, getUpdateRunState, requestRun } from './service'

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({
  content: { 'application/json': { schema } },
  description,
})

// Mounted at /api beside updatesRouter (app.ts), which owns the "is a newer
// release out" check at /api/updates and /api/updates/check. This router is
// only the action: /api/updates/run and its log. Its own router, not more
// routes on that one, because the two features share a URL prefix and a tag
// and nothing else — files, schemas and services are separate.
export const updateRunRouter = new OpenAPIHono()

// Same reasoning as projectsRouter.onError (features/projects/routes.ts): lets
// this router's own tests see an AppError's real status and `code` without
// booting the whole app. errorBody is shared with app.ts's onError so the two
// cannot format one differently.
updateRunRouter.onError((error, c) => {
  if (error instanceof AppError) return c.json(errorBody(error), error.status as 400)
  throw error
})

updateRunRouter.openapi(
  createRoute({
    method: 'get',
    path: '/updates/run',
    tags: ['updates'],
    summary: 'Whether this install can update itself, and what the latest update run did',
    description:
      'Always describes the install, even when updates are unsupported here (`supported` is ' +
      'false and `unsupportedReason` says why). `run` is whatever the updater last wrote, or ' +
      'null when it has not written one, or what it wrote cannot be read. `drain` is whether ' +
      'this node is currently refusing to start new turns while running ones finish, which is ' +
      'what an update does first. Whether a newer version exists is GET /updates, not this.',
    responses: {
      200: json(updateRunStateSchema, 'Current update run state'),
      503: json(errorSchema, 'The node drain state could not be read (Redis is unreachable)'),
    },
  }),
  async (c) => c.json(await getUpdateRunState(), 200),
)

updateRunRouter.openapi(
  createRoute({
    method: 'post',
    path: '/updates/run',
    tags: ['updates'],
    summary: 'Update this install to the newest version of its branch',
    description:
      'Returns 202 as soon as the request is recorded, not when the update is done: follow it ' +
      'through `run` on GET /updates/run. The updater first drains the node (no new turns ' +
      'start, running turns finish), then updates, then resumes. Takes no body; any body is ' +
      'ignored. 409 `update_running` when a run is in progress (its heartbeat is less than five ' +
      'minutes old) or an earlier request is still waiting to be picked up.',
    responses: {
      202: json(updateRunStateSchema, 'Update requested'),
      409: json(
        updateRunningSchema,
        'An update is already running or requested (`update_running`)',
      ),
      503: json(
        updateUnsupportedSchema,
        'This install cannot update itself (`update_unsupported`)',
      ),
    },
  }),
  async (c) => c.json(await requestRun(), 202),
)

updateRunRouter.openapi(
  createRoute({
    method: 'get',
    path: '/updates/run/log',
    tags: ['updates'],
    summary: "The end of an update run's log",
    description:
      'Only the tail of the file is read, however large it is. Credentials that git or the ' +
      'installer may have printed (GitHub and Anthropic tokens, Authorization headers, ' +
      'user:password@ in URLs) are masked.',
    request: { query: updateRunLogQuerySchema },
    responses: {
      200: json(updateRunLogSchema, 'The last lines of the log'),
      400: json(errorSchema, 'runId is not a run id, or lines is not a positive integer'),
      404: json(errorSchema, 'No such run, or its log is missing'),
    },
  }),
  async (c) => {
    const { runId, lines } = c.req.valid('query')
    return c.json(await getUpdateRunLog(runId, lines), 200)
  },
)
