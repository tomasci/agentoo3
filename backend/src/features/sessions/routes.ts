import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi'
import { errorSchema } from '@/features/projects/schema'
import { AppError, errorBody, issuesFor, validationFailed } from '@/lib/errors'
import { type SessionEvent, subscribeSession } from '@/lib/events'
import { logger } from '@/lib/logger'
import { createSessionCompaction, getSessionCompaction } from './compaction'
import {
  createSessionSchema,
  messagePageSchema,
  sendMessageSchema,
  sessionCompactionSchema,
  sessionMessageSchema,
  sessionSchema,
  sessionsOverviewSchema,
  sessionsOverviewWindowSchema,
  updateSessionSchema,
} from './schema'
import {
  createSession,
  deleteSession,
  exportSession,
  getSession,
  getSessionsOverview,
  interruptSession,
  listMessagePage,
  listMessages,
  listSessions,
  markSessionSeen,
  recentTurns,
  sendMessage,
  sessionExportFileName,
  setSessionFlag,
  updateSession,
} from './service'

const idParam = z.object({
  id: z
    .string()
    .uuid()
    .openapi({ param: { name: 'id', in: 'path' } }),
})

// Bare, undecorated validator for `after` — shared between /messages, whose
// createRoute below attaches the OpenAPI metadata, and /events, which cannot:
// it lives outside this router (see the comment on it) so it validates its
// own query by hand instead of getting it from a declared response schema.
// One definition either way, so "what counts as a legal after" cannot drift
// between the two routes that both accept it.
const afterSchema = z.coerce.number().int().min(-1).optional()

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({
  content: { 'application/json': { schema } },
  description,
})

export const sessionsRouter = new OpenAPIHono()

// Surface AppError's status (and any recovery commands or validation issues
// it carries) instead of a bare 500 — needed for /export and /events, which
// live outside the OpenAPI router below and so never pass through app.ts's
// own onError unless this router is actually mounted under the full app.
// Every other router's error is still up to app.ts: an error that is not an
// AppError is rethrown and handled exactly once, there.
sessionsRouter.onError((error, c) => {
  if (error instanceof AppError) return c.json(errorBody(error), error.status as 400)
  throw error
})

sessionsRouter.openapi(
  createRoute({
    method: 'get',
    path: '/projects/{id}/sessions',
    tags: ['sessions'],
    summary: "List a project's sessions, newest activity first",
    description:
      'Ordered by lastMessageAt descending, falling back to createdAt for a session with no ' +
      'messages yet, then by createdAt descending. Not by updatedAt: renaming a session or ' +
      'editing its settings must not move it up the list.',
    request: { params: idParam },
    responses: {
      200: json(z.array(sessionSchema), 'Sessions'),
      404: json(errorSchema, 'Not found'),
    },
  }),
  async (c) => c.json(await listSessions(c.req.valid('param').id), 200),
)

sessionsRouter.openapi(
  createRoute({
    method: 'post',
    path: '/projects/{id}/sessions',
    tags: ['sessions'],
    summary: 'Start a session on its own git worktree',
    description:
      'Each session gets a worktree on branch agentoo/s-<id>, so two sessions can ' +
      'run against the same project without fighting over the working tree. A ' +
      'project that is not a git repository, or has no commits yet, cannot have ' +
      'worktrees — those sessions share the checkout and report isolated=false. ' +
      'The worktree is cut from baseBranch, or the project default branch, or ' +
      "the checkout's current branch, in that order; whichever one is used is " +
      'fetched from the remote first. If that branch does not exist locally or ' +
      'on the remote at all, the request 400s before a session is created — a ' +
      'network hiccup while updating it is not fatal and just gets noted on the ' +
      'session (baseNote), but a branch that resolves to nothing is.',
    request: { params: idParam, body: json(createSessionSchema, 'Session to create') },
    responses: {
      201: json(sessionSchema, 'Created'),
      400: json(errorSchema, 'baseBranch does not exist locally or on the remote'),
      404: json(errorSchema, 'Not found'),
      409: json(errorSchema, 'Project is not ready'),
    },
  }),
  async (c) => c.json(await createSession(c.req.valid('param').id, c.req.valid('json')), 201),
)

// Registered before /sessions/{id}: both are a single dynamic path segment
// under /sessions, and {id} is validated as a uuid — 'overview' would 400
// there instead of ever reaching this route if that one matched first.
// backend/tests/sessions-overview.test.ts asserts this against the real
// router ('/sessions/overview is not captured by /sessions/{id}'), so this
// isn't assumed from registration order alone.
sessionsRouter.openapi(
  createRoute({
    method: 'get',
    path: '/sessions/overview',
    tags: ['sessions'],
    summary: 'Sessions dashboard: running, unchecked and recent, across every project',
    description:
      'Three lists, computed independently rather than one deduped set — `recent` may repeat ' +
      'a session already listed under `running` or `unchecked`, since a running session is also ' +
      'recent activity. `running` (status in running/queued) and `unchecked` (see ' +
      'SessionDto.unchecked) are never limited by `window`; only `recent` is, and is additionally ' +
      'capped at 200 rows regardless of window.',
    request: {
      query: z.object({
        window: sessionsOverviewWindowSchema.default('1d').openapi({
          param: { name: 'window', in: 'query' },
          description: 'How far back `recent` looks. Does not limit `running` or `unchecked`.',
        }),
      }),
    },
    responses: {
      200: json(sessionsOverviewSchema, 'Sessions overview'),
      400: json(errorSchema, 'window was not one of 1d, 3d, 7d'),
    },
  }),
  async (c) => c.json(await getSessionsOverview(c.req.valid('query').window), 200),
)

sessionsRouter.openapi(
  createRoute({
    method: 'get',
    path: '/sessions/{id}',
    tags: ['sessions'],
    summary: 'Get one session',
    request: { params: idParam },
    responses: { 200: json(sessionSchema, 'Session'), 404: json(errorSchema, 'Not found') },
  }),
  async (c) => c.json(await getSession(c.req.valid('param').id), 200),
)

sessionsRouter.openapi(
  createRoute({
    method: 'post',
    path: '/sessions/{id}/seen',
    tags: ['sessions'],
    summary: 'Mark a session as opened',
    description:
      'Sets seenAt to now; idempotent. Deliberately does not touch updatedAt — that column is ' +
      '"last activity" elsewhere in this feature, and opening a session to look at it is not ' +
      "activity. This is what clears a session from the System tab's unchecked list once seenAt " +
      'catches up to settledAt.',
    request: { params: idParam },
    responses: {
      200: json(sessionSchema, 'Marked seen'),
      404: json(errorSchema, 'Not found'),
    },
  }),
  async (c) => c.json(await markSessionSeen(c.req.valid('param').id), 200),
)

sessionsRouter.openapi(
  createRoute({
    method: 'put',
    path: '/sessions/{id}/flag',
    tags: ['sessions'],
    summary: 'Flag a session',
    description:
      'Sets flaggedAt; idempotent — flagging an already flagged session keeps its original ' +
      'flaggedAt. Like /seen, leaves updatedAt alone: a flag is not activity in the session.',
    request: { params: idParam },
    responses: {
      200: json(sessionSchema, 'Flagged'),
      404: json(errorSchema, 'Not found'),
    },
  }),
  async (c) => c.json(await setSessionFlag(c.req.valid('param').id, true), 200),
)

sessionsRouter.openapi(
  createRoute({
    method: 'delete',
    path: '/sessions/{id}/flag',
    tags: ['sessions'],
    summary: 'Remove the flag from a session',
    description: 'Clears flaggedAt; idempotent. Leaves updatedAt alone.',
    request: { params: idParam },
    responses: {
      200: json(sessionSchema, 'Unflagged'),
      404: json(errorSchema, 'Not found'),
    },
  }),
  async (c) => c.json(await setSessionFlag(c.req.valid('param').id, false), 200),
)

sessionsRouter.openapi(
  createRoute({
    method: 'patch',
    path: '/sessions/{id}',
    tags: ['sessions'],
    summary: 'Rename a session or change its orchestrator and budget',
    request: { params: idParam, body: json(updateSessionSchema, 'Fields to change') },
    responses: {
      200: json(sessionSchema, 'Updated'),
      400: json(errorSchema, 'Invalid input'),
      404: json(errorSchema, 'Not found'),
    },
  }),
  async (c) => c.json(await updateSession(c.req.valid('param').id, c.req.valid('json')), 200),
)

sessionsRouter.openapi(
  createRoute({
    method: 'delete',
    path: '/sessions/{id}',
    tags: ['sessions'],
    summary: 'Delete a session and remove its worktree',
    description:
      'The branch is kept: it holds whatever the session did, and deleting a ' +
      'session should not silently discard work.',
    request: { params: idParam },
    responses: {
      204: { description: 'Deleted' },
      404: json(errorSchema, 'Not found'),
      409: json(
        errorSchema,
        'Session is running, or (when DOCKER_ENABLED) its own docker stack still has ' +
          'containers — clean those up on the Docker page first',
      ),
    },
  }),
  async (c) => {
    await deleteSession(c.req.valid('param').id)
    return c.body(null, 204)
  },
)

sessionsRouter.openapi(
  createRoute({
    method: 'get',
    path: '/sessions/{id}/messages',
    tags: ['sessions'],
    summary: 'Read a session transcript, a page at a time',
    description:
      'Always ascending by seq, in every mode, so a client never has to re-sort ' +
      'what it gets back regardless of which cursor it used. Three modes, chosen ' +
      'by which of `after`/`before`/`limit` are present:\n\n' +
      '`after` (or neither cursor and no `limit`): forward and unbounded — ' +
      'everything with seq > after. This is unchanged from before pagination ' +
      'existed, and is how a reconnecting client catches up on what it already ' +
      'has a prefix of. `limit` does not apply to it; omitting both cursors and ' +
      '`limit` returns the whole transcript, exactly as this endpoint always ' +
      'has.\n\n' +
      '`before`: a backward page anchored on a seq you already have — the ' +
      '`limit` messages immediately older than it (seq < before), for a ' +
      'scrollback UI paging up through history it has partly loaded.\n\n' +
      '`limit` alone, with neither cursor: the newest `limit` messages. This is ' +
      'the initial-load case — opening a session has no seq to anchor on yet, ' +
      'only how many messages it wants, so it cannot use `before`, and ' +
      'unbounded `after` would defeat the point of paginating at all.\n\n' +
      '`before` defaults `limit` to 100, and so does `limit` alone — both are ' +
      'the bounded modes. A bounded page never ends partway through a turn: ' +
      'after taking `limit` messages it keeps going back until it holds the ' +
      'prompt of every turn its messages belong to, so it can come back longer ' +
      'than `limit` (up to 2000 messages; a turn too long for that is still ' +
      'cut, newest part first). `after` and `before` point in opposite directions on ' +
      'one cursor, so sending both is a 400 rather than a guess at which one ' +
      'wins. `hasOlder` says whether messages older than this page still exist ' +
      '— computed honestly for both bounded modes by asking for one extra row ' +
      'past `limit` rather than a separate, and separately racy, COUNT(*) — and ' +
      'always false for the unbounded `after` response, since nothing was held ' +
      'back there for it to report on.',
    request: {
      params: idParam,
      query: z.object({
        after: afterSchema.openapi({
          param: { name: 'after', in: 'query' },
          description:
            'Exclusive; forward, ascending and unbounded. Cannot be combined with before.',
        }),
        before: z.coerce
          .number()
          .int()
          .min(0)
          .optional()
          .openapi({
            param: { name: 'before', in: 'query' },
            description:
              'Exclusive; backward page of at least `limit` messages (fewer only when the ' +
              'transcript runs out), grown to whole turns, still returned ascending. ' +
              'Cannot be combined with after.',
          }),
        limit: z.coerce
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .openapi({
            param: { name: 'limit', in: 'query' },
            description:
              'Where a bounded backward page starts; the page then grows to whole turns. With ' +
              'before, defaults to 100. Alone, with neither cursor, it means the newest messages — ' +
              'the initial-load case, when there is no seq yet to pass as before. Ignored when ' +
              'after is set.',
          }),
      }),
    },
    responses: {
      200: json(messagePageSchema, 'A page of messages, always ascending by seq'),
      400: json(errorSchema, 'after and before were both set'),
      404: json(errorSchema, 'Not found'),
    },
  }),
  async (c) => {
    const { after, before, limit } = c.req.valid('query')
    return c.json(await listMessagePage(c.req.valid('param').id, { after, before, limit }), 200)
  },
)

sessionsRouter.openapi(
  createRoute({
    method: 'post',
    path: '/sessions/{id}/messages',
    tags: ['sessions'],
    summary: 'Send a message to a session',
    description:
      'Always accepted. If a turn is already running, the message goes into it: the agent ' +
      'reads it as soon as the tool calls it is running finish (see `delivery` on the ' +
      "message). A message whose mode differs from the running turn's waits for that turn " +
      'to finish and then runs as its own. Files and Jira tasks are not sent with a message: ' +
      'they belong to the session from the moment they are attached.',
    request: {
      params: idParam,
      body: { content: { 'application/json': { schema: sendMessageSchema } }, required: true },
    },
    responses: {
      201: json(sessionMessageSchema, 'Accepted'),
      400: json(errorSchema, 'No orchestrator, or an empty message'),
      404: json(errorSchema, 'Not found'),
      409: json(errorSchema, 'Project is not ready'),
    },
  }),
  async (c) => {
    const { text, mode } = c.req.valid('json')
    return c.json(await sendMessage(c.req.valid('param').id, text, mode), 201)
  },
)

sessionsRouter.openapi(
  createRoute({
    method: 'post',
    path: '/sessions/{id}/compactions',
    operationId: 'createSessionCompaction',
    tags: ['sessions'],
    summary: 'Compact a session into a new one',
    description:
      "Condenses the session's whole conversation into a summary and starts a NEW session from " +
      'it; this session is never modified. The work runs in the background: poll the returned ' +
      'compaction until it is succeeded (resultSessionId is the new session) or failed. If a ' +
      'compaction of this session is already pending or running, that one is returned instead ' +
      'of starting another.',
    request: { params: idParam },
    responses: {
      202: json(sessionCompactionSchema, 'Accepted: the compaction to poll'),
      404: json(errorSchema, 'Not found'),
      409: json(errorSchema, 'The session is running, or its project is not ready'),
      503: json(errorSchema, 'The compaction could not be queued'),
    },
  }),
  async (c) => c.json(await createSessionCompaction(c.req.valid('param').id), 202),
)

sessionsRouter.openapi(
  createRoute({
    method: 'get',
    path: '/sessions/{id}/compactions/{compactionId}',
    operationId: 'getSessionCompaction',
    tags: ['sessions'],
    summary: 'Read one compaction of a session',
    description:
      'Not found unless the compaction exists and belongs to this session. A compaction whose ' +
      'worker died is reported as failed rather than running forever.',
    request: {
      params: z.object({
        id: z
          .string()
          .uuid()
          .openapi({ param: { name: 'id', in: 'path' } }),
        compactionId: z
          .string()
          .uuid()
          .openapi({ param: { name: 'compactionId', in: 'path' } }),
      }),
    },
    responses: {
      200: json(sessionCompactionSchema, 'The compaction'),
      404: json(errorSchema, 'Not found'),
    },
  }),
  async (c) => {
    const { id, compactionId } = c.req.valid('param')
    return c.json(await getSessionCompaction(id, compactionId), 200)
  },
)

sessionsRouter.openapi(
  createRoute({
    method: 'post',
    path: '/sessions/{id}/interrupt',
    tags: ['sessions'],
    summary: 'Stop the running turn',
    request: { params: idParam },
    responses: {
      200: json(sessionSchema, 'Interrupt requested'),
      404: json(errorSchema, 'Not found'),
      409: json(errorSchema, 'Session is not running'),
    },
  }),
  async (c) => c.json(await interruptSession(c.req.valid('param').id), 200),
)

/**
 * Download the full transcript as a JSON file.
 *
 * Registered outside the OpenAPI router, like /events: this is a download, not
 * a data fetch — the browser navigates to it and the server names the file. A
 * generated react-query hook would be dead code that pulls a multi-megabyte
 * transcript into a cache nobody invalidates, and the generated axios client
 * neither preserves nor exposes Content-Disposition, so the spec would
 * describe the payload while hiding the part that makes it a file.
 *
 * No query parameters: export means the whole transcript. `:id` is validated
 * by hand against the same `idParam` schema /messages declares to its own
 * router, through `validationFailed` rather than a route-local `badRequest` —
 * so a malformed id 400s in the identical envelope /events and /messages both
 * use, before any body bytes go out, same as an unknown id 404s via
 * getSession.
 *
 * Excluding worktreePath does not make this file safe to hand out freely —
 * payloads are verbatim and contain absolute paths, bash commands and file
 * contents the agent read. Redacting that would be lossy and unverifiable,
 * and defeats the point of exporting a complete transcript.
 */
sessionsRouter.get('/sessions/:id/export', async (c) => {
  const parsed = idParam.safeParse({ id: c.req.param('id') })
  if (!parsed.success) throw validationFailed(issuesFor(parsed.error))

  const doc = await exportSession(parsed.data.id)
  return c.body(JSON.stringify(doc, null, 2), 200, {
    'Content-Type': 'application/json; charset=UTF-8',
    'Content-Disposition': `attachment; filename="${sessionExportFileName(doc.session)}"`,
    'Cache-Control': 'no-store',
  })
})

/**
 * Live transcript.
 *
 * Registered outside the OpenAPI router: the generated client is typed for JSON
 * bodies, and an event stream is neither JSON nor something the frontend should
 * reach through a generated hook. The browser opens it with EventSource.
 *
 * Reconnection is the client's job and costs nothing: it passes the last seq it
 * saw as `after`, and the replay below closes the gap before live events start.
 *
 * `:id` and `after` are validated by hand, against the same schemas the
 * OpenAPI router uses for /messages, because living outside that router (see
 * above) means never getting its automatic param validation for free. Without
 * this, a malformed id reached the database as a literal string and surfaced
 * as a generic 500 — an alertable server fault for what is plainly a bad
 * request — while the identical id on /messages correctly 400ed. `after`
 * matters for a second reason beyond consistency: this route used to treat
 * any non-finite `after` (`NaN`, a value so large it parses to `Infinity`) as
 * -1, silently replaying the entire transcript instead of rejecting the
 * request — cheap on a small session, a full re-download on a long-running
 * one. `after=-1` itself is untouched: it is the legitimate "my cache is
 * empty, send everything" case a reconnecting client relies on.
 */
sessionsRouter.get('/sessions/:id/events', async (c) => {
  const parsedId = idParam.safeParse({ id: c.req.param('id') })
  const parsedQuery = z.object({ after: afterSchema }).safeParse({ after: c.req.query('after') })
  if (!parsedId.success || !parsedQuery.success) {
    throw validationFailed([
      ...(parsedId.success ? [] : issuesFor(parsedId.error)),
      ...(parsedQuery.success ? [] : issuesFor(parsedQuery.error)),
    ])
  }
  const { id } = parsedId.data
  const after = parsedQuery.data.after ?? -1

  // Fails with 404 before any stream headers go out, so an unknown id is an
  // ordinary error rather than an immediately-closed stream.
  const backlog = await listMessages(id, after)

  let unsubscribe: (() => void) | null = null
  let heartbeat: ReturnType<typeof setInterval> | null = null
  let cancelled = false

  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder()
      let open = true

      const send = (event: string, data: unknown) => {
        if (!open) return
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
        } catch {
          // The client went away between our check and the write.
          open = false
        }
      }

      // Flush something immediately. Headers do not reach the client until the
      // first byte of the body, so a session with nothing to replay would
      // otherwise leave EventSource waiting for the first heartbeat before it
      // even fires onopen — and an idle-timeout may close it first. `retry`
      // also sets how long the browser waits before reconnecting.
      controller.enqueue(encoder.encode('retry: 3000\n: connected\n\n'))

      // Subscribed before the turn snapshot below is read, with anything live
      // held back until the replay has gone out. A turn's start and end are
      // announced once (`turns` events) and the backlog replays messages
      // only, so this ordering is what makes a turn that ends while the tab
      // connects land in the snapshot (committed before the read) or in the
      // held events (published after the subscription) — never in neither,
      // which would leave its block reading "running" until a reload.
      const held: SessionEvent[] = []
      let replaying = true
      const subscription = subscribeSession(id, (event) => {
        if (replaying) held.push(event)
        else send(event.kind, event)
      })
      unsubscribe = subscription

      for (const message of backlog) send('message', { kind: 'message', message })

      // Bounded: a Redis that is down never confirms, and the replay above
      // has already gone out — a stream without live events is still worth
      // more than one that never finishes opening.
      await Promise.race([subscription.ready, new Promise((r) => setTimeout(r, 2000))])
      // Best-effort too: without the snapshot a block can read "running" a
      // little too long (the browser also checks the session's own status),
      // which is no reason to refuse the stream.
      const turnsNow = await recentTurns(id).catch((error: unknown) => {
        logger.warn(`Could not read the recent turns of session ${id}: ${String(error)}`)
        return []
      })
      if (cancelled) return
      if (turnsNow.length > 0) send('turns', { kind: 'turns', sessionId: id, turns: turnsNow })
      replaying = false
      for (const event of held) send(event.kind, event)

      // Well inside the installer's proxy_read_timeout (300s, and
      // proxy_buffering is off), so an idle session is never dropped for being
      // quiet.
      heartbeat = setInterval(() => {
        if (!open) return
        try {
          controller.enqueue(encoder.encode(': ping\n\n'))
        } catch {
          open = false
        }
      }, 20_000)
    },
    cancel() {
      cancelled = true
      unsubscribe?.()
      if (heartbeat) clearInterval(heartbeat)
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // nginx would otherwise buffer the whole stream and deliver nothing.
      'X-Accel-Buffering': 'no',
    },
  })
})
