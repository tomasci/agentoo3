import { createRoute, OpenAPIHono, type z } from '@hono/zod-openapi'
import { errorSchema } from '@/features/projects/schema'
import { AppError, errorBody } from '@/lib/errors'
import {
  updateLogQuerySchema,
  updateLogSchema,
  updateRunningSchema,
  updateStateSchema,
  updateUnsupportedSchema,
} from './schema'
import { getUpdateLog, getUpdateState, requestCheck, requestRun } from './service'

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({
  content: { 'application/json': { schema } },
  description,
})

// Mounted at /api beside systemRouter (app.ts). Its own router, not more
// routes on that one: this feature has its own files, schemas and service, and
// system/routes.ts is already the longest route file in the app.
export const updatesRouter = new OpenAPIHono()

// Same reasoning as projectsRouter.onError (features/projects/routes.ts): lets
// this router's own tests see an AppError's real status and `code` without
// booting the whole app. errorBody is shared with app.ts's onError so the two
// cannot format one differently.
updatesRouter.onError((error, c) => {
  if (error instanceof AppError) return c.json(errorBody(error), error.status as 400)
  throw error
})

updatesRouter.openapi(
  createRoute({
    method: 'get',
    path: '/system/update',
    tags: ['system'],
    summary: 'Whether this install can update itself, what is running, and what is available',
    description:
      'Always describes the install, even when updates are unsupported here (`supported` is ' +
      'false and `unsupportedReason` says why). `run` and `check` are whatever the updater ' +
      'last wrote, or null when it has not written one, or what it wrote cannot be read. ' +
      '`drain` is whether this node is currently refusing to start new turns while running ' +
      'ones finish, which is what an update does first.',
    responses: {
      200: json(updateStateSchema, 'Current update state'),
      503: json(errorSchema, 'The node drain state could not be read (Redis is unreachable)'),
    },
  }),
  async (c) => c.json(await getUpdateState(), 200),
)

updatesRouter.openapi(
  createRoute({
    method: 'post',
    path: '/system/update/check',
    tags: ['system'],
    summary: 'Ask the updater whether a newer version exists',
    description:
      'Returns 202 as soon as the request is recorded; the result appears in `check` on a ' +
      'later GET /system/update. Nothing is recorded, and the 202 still says so, when a check ' +
      'finished less than 30 seconds ago or one has already been requested and not picked up ' +
      '(`checkRequested` is true). Takes no body; any body is ignored.',
    responses: {
      202: json(updateStateSchema, 'Check requested, or already requested, or recent enough'),
      503: json(
        updateUnsupportedSchema,
        'This install cannot update itself (`update_unsupported`)',
      ),
    },
  }),
  async (c) => c.json(await requestCheck(), 202),
)

updatesRouter.openapi(
  createRoute({
    method: 'post',
    path: '/system/update/run',
    tags: ['system'],
    summary: 'Update this install to the newest version of its branch',
    description:
      'Returns 202 as soon as the request is recorded, not when the update is done: follow it ' +
      'through `run` on GET /system/update. The updater first drains the node (no new turns ' +
      'start, running turns finish), then updates, then resumes. Takes no body; any body is ' +
      'ignored. 409 `update_running` when a run is in progress (its heartbeat is less than five ' +
      'minutes old) or an earlier request is still waiting to be picked up.',
    responses: {
      202: json(updateStateSchema, 'Update requested'),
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

updatesRouter.openapi(
  createRoute({
    method: 'get',
    path: '/system/update/log',
    tags: ['system'],
    summary: "The end of an update run's log",
    description:
      'Only the tail of the file is read, however large it is. Credentials that git or the ' +
      'installer may have printed (GitHub and Anthropic tokens, Authorization headers, ' +
      'user:password@ in URLs) are masked.',
    request: { query: updateLogQuerySchema },
    responses: {
      200: json(updateLogSchema, 'The last lines of the log'),
      400: json(errorSchema, 'runId is not a run id, or lines is not a positive integer'),
      404: json(errorSchema, 'No such run, or its log is missing'),
    },
  }),
  async (c) => {
    const { runId, lines } = c.req.valid('query')
    return c.json(await getUpdateLog(runId, lines), 200)
  },
)
