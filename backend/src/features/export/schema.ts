// Wire shapes for the data export: what GET /export accepts, and what GET
// /export/summary tells the export dialog before anything is downloaded.
//
// `z` comes from `@hono/zod-openapi`, not bare 'zod', for the reason
// whats-new/schema.ts's header gives: `.openapi()` is patched onto z's prototype
// as a side effect of importing OpenAPIHono.
import { z } from '@hono/zod-openapi'

/**
 * What an export can carry. The first five are per project; `system` is the
 * installation-wide folder. Also the values `include` takes on the wire, so
 * renaming one breaks every saved link to GET /export.
 */
export const EXPORT_PARTS = [
  'sessions',
  'assets',
  'envFiles',
  'ideas',
  'automations',
  'system',
] as const
export type ExportPart = (typeof EXPORT_PARTS)[number]
export type ExportInclude = Record<ExportPart, boolean>

export const PROJECT_PARTS: readonly ExportPart[] = [
  'sessions',
  'assets',
  'envFiles',
  'ideas',
  'automations',
]

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A comma-separated list, as a browser puts one in a download link. An absent
 * parameter and an empty one are different answers, so this keeps them apart:
 * undefined stays undefined, '' becomes []. */
const commaList = z
  .string()
  .optional()
  .transform((v) =>
    v === undefined
      ? undefined
      : v
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
  )

/**
 * GET /export's query. Parsed by hand in routes.ts — the route is a download
 * outside the OpenAPI router, like GET /sessions/{id}/export — so this is the
 * only validation it gets.
 *
 * - `include`: parts to export. Absent means all of them, so a bare
 *   `curl …/api/export` is a complete export; present but empty is a request
 *   for nothing, which is refused rather than answered with an empty archive.
 * - `projects`: project ids. Absent means every project; present but empty
 *   means none, for an export of the system folder alone.
 */
export const exportQuerySchema = z
  .object({
    include: commaList.pipe(
      z
        .array(z.enum(EXPORT_PARTS, { error: `must be some of: ${EXPORT_PARTS.join(', ')}` }))
        .min(1, 'choose at least one thing to export')
        .optional(),
    ),
    projects: commaList.pipe(
      z.array(z.string().regex(UUID_RE, 'must be project ids')).max(10_000).optional(),
    ),
  })
  .transform(({ include, projects }) => {
    const parts = new Set<ExportPart>(include ?? EXPORT_PARTS)
    const flags = Object.fromEntries(EXPORT_PARTS.map((p) => [p, parts.has(p)])) as ExportInclude
    return {
      include: flags,
      projectIds:
        projects === undefined ? null : [...new Set(projects.map((id) => id.toLowerCase()))],
    }
  })
export type ExportQuery = z.output<typeof exportQuerySchema>

export const exportProjectSummarySchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    slug: z.string(),
    sessions: z.number().int().nonnegative(),
    assets: z.object({
      count: z.number().int().nonnegative(),
      bytes: z.number().int().nonnegative(),
    }),
    envFiles: z.number().int().nonnegative(),
    ideas: z.number().int().nonnegative(),
    automations: z.number().int().nonnegative(),
  })
  .openapi('ExportProjectSummary')
export type ExportProjectSummaryDto = z.infer<typeof exportProjectSummarySchema>

export const exportSummarySchema = z
  .object({
    projects: z.array(exportProjectSummarySchema).openapi({
      description:
        'Every project, by name, with how much of each part it would put in an export. ' +
        '`assets` counts files uploaded to its sessions and ideas that are still on disk.',
    }),
  })
  .openapi('ExportSummary')
export type ExportSummaryDto = z.infer<typeof exportSummarySchema>
