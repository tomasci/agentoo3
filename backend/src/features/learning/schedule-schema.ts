// The learning job's schedule as a schema — and nothing that touches storage.
//
// Split out of schedule.ts, which reads and writes `system_settings` and so
// imports the database client. A schema that only describes a value should not
// cost whoever imports it a database: features/system/schema.ts embeds this in
// /system/settings's response, and a process with no node database (the hub)
// has to be able to load that file. tests/foundation-imports.test.ts holds this
// file to that.
//
// `z` comes from `@hono/zod-openapi`, not bare 'zod', so `.openapi()` exists on
// the schema whichever module happens to reach it first — see the identical
// note at the top of features/system/schema.ts. The package is zod plus
// OpenAPI metadata; it imports nothing of ours.

import { z } from '@hono/zod-openapi'
import { isKnownTimeZone } from '@/lib/time-zone'

export const learningScheduleSchema = z
  .object({
    enabled: z.boolean(),
    time: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Must be HH:MM, 24-hour')
      .openapi({ description: '24h HH:MM, read in `timezone` below', example: '04:00' }),
    timezone: z
      .string()
      .refine(isKnownTimeZone, 'Unknown IANA time zone')
      .openapi({ description: 'IANA zone name', example: 'UTC' }),
  })
  .openapi('LearningSchedule')
export type LearningSchedule = z.infer<typeof learningScheduleSchema>
