// The "update available" check's wire and storage shapes. The worker fetches the
// project's published version.json hourly (service.ts), keeps what it learned in
// one system_settings row, and the bell (features/notifications/) and
// `/updates` routes both read that row back — there is no table of their own.
//
// `z` comes from `@hono/zod-openapi`, not bare 'zod', for the reason
// whats-new/schema.ts's header gives: `.openapi()` is patched onto z's prototype
// as a side effect of importing OpenAPIHono, and this module cannot control
// whether that has already happened by the time it runs.
import { z } from '@hono/zod-openapi'

export const UPDATE_CHECK_KEY = 'update_check'

/** The longest `lastError` that is stored or returned. */
export const UPDATE_ERROR_MAX_LENGTH = 200

/**
 * The shape of the file on GitHub (`{"major":1,"minor":5,"build":187}`, the
 * repo-root version.json). Parsed rather than cast: it is fetched over the
 * network, from a URL the operator may have pointed anywhere.
 */
export const remoteVersionSchema = z.object({
  major: z.number().int().nonnegative(),
  minor: z.number().int().nonnegative(),
  build: z.number().int().nonnegative(),
})
export type RemoteVersion = z.infer<typeof remoteVersionSchema>

/**
 * Written by every check, read by the status route and the bell. A malformed
 * row (a hand edit, or one from a version of this app that stored something
 * else) is treated as absent by readUpdateCheckState rather than 500ing the
 * request that asked.
 *
 * `notifiedVersion` and `notifiedAt` are what makes a notification fire once per
 * version: they record the newest version the bell has already announced, so a
 * later check that sees the same version leaves them alone. They are set
 * together or not at all.
 */
export const storedUpdateCheckSchema = z
  .object({
    lastCheckedAt: z.iso.datetime(),
    lastCheckOk: z.boolean(),
    lastError: z.string().max(UPDATE_ERROR_MAX_LENGTH).nullable(),
    latestVersion: z.string().nullable(),
    notifiedVersion: z.string().nullable(),
    notifiedAt: z.iso.datetime().nullable(),
  })
  .refine((value) => (value.notifiedVersion === null) === (value.notifiedAt === null), {
    message: 'notifiedVersion and notifiedAt must both be set or both be null',
  })
export type StoredUpdateCheck = z.infer<typeof storedUpdateCheckSchema>

export const updateStatusSchema = z
  .object({
    currentVersion: z.string().openapi({
      description: 'The version of the backend that is running now (`major.minor.build`).',
    }),
    latestVersion: z
      .string()
      .nullable()
      .openapi({
        description:
          'The version the last successful check read from the published version.json. ' +
          'Null until a check has succeeded; a later failed check does not clear it.',
      }),
    updateAvailable: z.boolean().openapi({
      description:
        'True when latestVersion parses and is newer than currentVersion. Computed on every ' +
        'read, so it goes false by itself once the install is upgraded.',
    }),
    lastCheckedAt: z.iso
      .datetime()
      .nullable()
      .openapi({
        description:
          'UTC, millisecond precision. When the last check finished, whether it succeeded or ' +
          'not. Null when no check has ever run.',
      }),
    lastCheckOk: z.boolean().nullable().openapi({
      description: 'Whether the last check succeeded. Null when no check has ever run.',
    }),
    lastError: z
      .string()
      .max(UPDATE_ERROR_MAX_LENGTH)
      .nullable()
      .openapi({
        description:
          'Why the last check failed, in a few words — never the URL or any part of the ' +
          'response. Null unless lastCheckOk is false.',
      }),
  })
  .openapi('UpdateStatus')
export type UpdateStatusDto = z.infer<typeof updateStatusSchema>
