import { createRoute, OpenAPIHono, type z } from '@hono/zod-openapi'
import { AppError, errorBody, issuesFor, validationFailed } from '@/lib/errors'
import { gzipStream } from './archive'
import { exportQuerySchema, exportSummarySchema } from './schema'
import { exportArchive, exportSummary, prepareExport } from './service'

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({
  content: { 'application/json': { schema } },
  description,
})

export const exportRouter = new OpenAPIHono()

// The download route lives outside the OpenAPI router, so it only reaches
// app.ts's onError when mounted under the full app — this gives its 400/404
// the usual envelope in this router's own tests too, the same arrangement
// sessionsRouter has for GET /sessions/{id}/export.
exportRouter.onError((error, c) => {
  if (error instanceof AppError) return c.json(errorBody(error), error.status as 400)
  throw error
})

exportRouter.openapi(
  createRoute({
    method: 'get',
    path: '/export/summary',
    tags: ['export'],
    summary: 'How much each part of a data export would contain, per project',
    description:
      'What the export dialog shows next to each choice, so leaving out something large (assets, ' +
      'usually) is an informed decision. Counts only: nothing is read from the files themselves.',
    responses: { 200: json(exportSummarySchema, 'Every project with its counts') },
  }),
  async (c) => c.json(await exportSummary(), 200),
)

/**
 * Download every project's data as one .tar.gz, built while it streams.
 *
 * Outside the OpenAPI router for the reason GET /sessions/{id}/export is: the
 * browser navigates to it and the server names the file, and a generated
 * client would try to buffer a possibly multi-gigabyte body as JSON.
 *
 * `include` and `projects` are comma-separated (see exportQuerySchema). Both
 * are checked, and the projects looked up, before the response starts, so a
 * bad request still gets a 400/404 with a JSON body. After that the status is
 * already 200, so nothing that goes wrong fails the download: what could not
 * be exported (a file missing from disk, a session deleted mid-export, even
 * an export that had to stop early) is written into the archive itself, as
 * WARNINGS.txt at its root and `warnings` in manifest.json — see
 * exportArchive for why that, rather than cutting the response off.
 */
exportRouter.get('/export', async (c) => {
  const parsed = exportQuerySchema.safeParse({
    include: c.req.query('include'),
    projects: c.req.query('projects'),
  })
  if (!parsed.success) throw validationFailed(issuesFor(parsed.error))

  const prepared = await prepareExport(parsed.data)
  return c.body(gzipStream(exportArchive(prepared)), 200, {
    'Content-Type': 'application/gzip',
    // The name is built from a timestamp alone, [a-z0-9.-], so it needs no
    // quoting escape and no RFC 5987 filename*.
    'Content-Disposition': `attachment; filename="${prepared.fileName}"`,
    'Cache-Control': 'no-store',
    // No Content-Length: nobody knows it until the last byte is compressed.
    'X-Content-Type-Options': 'nosniff',
  })
})
