import { createRoute, OpenAPIHono, type z } from '@hono/zod-openapi'
import { updateStatusSchema } from './schema'
import { getUpdateStatus, runUpdateCheck } from './service'

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({
  content: { 'application/json': { schema } },
  description,
})

export const updatesRouter = new OpenAPIHono()

updatesRouter.openapi(
  createRoute({
    method: 'get',
    path: '/updates',
    tags: ['updates'],
    summary: 'Whether a newer release is out, as of the last check',
    description:
      'Always 200, and never contacts the network: this reads what the worker’s hourly check ' +
      'last stored. `updateAvailable` is recomputed against the running version on every read. ' +
      'Before any check has run, `latestVersion`, `lastCheckedAt` and `lastCheckOk` are null.',
    responses: {
      200: json(updateStatusSchema, 'Current status'),
    },
  }),
  async (c) => c.json(await getUpdateStatus(), 200),
)

updatesRouter.openapi(
  createRoute({
    method: 'post',
    path: '/updates/check',
    tags: ['updates'],
    summary: 'Check for a newer release now',
    description:
      'Fetches the published version.json inline and returns the resulting status. A check ' +
      'that could not complete (the host is unreachable, it timed out, the file is not a ' +
      'version) is still 200 with `lastCheckOk: false` and a short `lastError` — only a ' +
      'database failure is a 500. The published file is served through GitHub’s CDN, which ' +
      'caches for a few minutes, so a check right after a release can still see the old version.',
    responses: {
      200: json(updateStatusSchema, 'Status after the check, including when the check failed'),
    },
  }),
  async (c) => c.json(await runUpdateCheck({ reason: 'manual' }), 200),
)
