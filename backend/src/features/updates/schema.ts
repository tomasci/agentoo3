// The wire shapes of the in-app updater, and the shapes of the three files the
// root updater writes (status.json, check.json, installed.json) that this API
// only ever reads. One definition serves both jobs: a file is parsed with the
// same schema the response is declared with, so what a client is promised and
// what is actually checked at the boundary cannot drift apart.
//
// `z` comes from `@hono/zod-openapi` for the reason system/schema.ts gives:
// this module is also reached from node/drain-watch.ts, which has no router in
// its import graph, and `.openapi()` has to exist wherever it is first loaded.
//
// Strictness is chosen field by field. Everything the API makes a decision on
// (state, runId, timestamps) is parsed strictly, so a value this build cannot
// reason about reads as "no file" rather than as a guess. `phase` and
// `error.code` are the opposite: any string, because a newer updater adds
// phases and error codes long before every API in the field is upgraded, and
// refusing to read its status over a label the UI only displays would hide a
// running update from the very page that started it.

import { z } from '@hono/zod-openapi'

/** `20261207T101500Z-a1b2c3`. The one place the shape is written down: the
 * runId becomes a file name (`<runId>.log`), so this is also what stands
 * between a query parameter and a path traversal. */
export const RUN_ID_PATTERN = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/

export const runIdSchema = z.string().regex(RUN_ID_PATTERN, 'Not a valid run id')

const sha = z.string().regex(/^[0-9a-f]{40}$/, 'Not a 40-character commit sha')
// Offsets allowed: the updater is a shell script and `date -Iseconds` writes
// `+00:00`, which is still ISO 8601 and still parses with Date.
const timestamp = z.iso.datetime({ offset: true })

const sourceSchema = z.object({
  repo: z.string(),
  branch: z.string(),
})

const revisionSchema = z.object({
  sha,
  version: z.string(),
})

// --- status.json ---------------------------------------------------------------

export const UPDATE_RUN_STATES = [
  'running',
  'succeeded',
  'failed',
  'rolled_back',
  'up_to_date',
  'refused',
  'interrupted',
] as const

// The shapes are kept as plain objects of fields, and turned into schemas where
// they are used, rather than registered once with `.openapi('Name')` and
// referenced. A named schema that is then made `.nullable()` is rendered as a
// bare `$ref` and the null is silently dropped from the document — which would
// declare `run` and `check` as never null, when null is the normal state of a
// fresh install. Inline objects keep `nullable: true`.
const statusFields = {
  schema: z.literal(1),
  runId: runIdSchema,
  state: z.enum(UPDATE_RUN_STATES),
  phase: z.string().openapi({
    description:
      'Where the run is. Known values: starting, fetching, draining, checkout, installing, ' +
      'waiting_for_turns, migrating, restarting, verifying, resuming, done. A newer updater ' +
      'may report others; treat an unknown one as plain text.',
  }),
  step: z.string().nullable(),
  detail: z.string().nullable(),
  drain: z
    .object({
      running: z.number().int(),
      waiting: z.number().int(),
      deadline: timestamp,
    })
    .nullable()
    .openapi({
      description:
        'While waiting for running turns to finish: how many are still running, how many ' +
        'are queued behind the pause, and when the updater stops waiting.',
    }),
  pastMigration: z.boolean().openapi({
    description:
      'True once database migrations have run. A failure after this point cannot be rolled ' +
      'back by restoring the previous checkout alone.',
  }),
  from: revisionSchema,
  to: revisionSchema.nullable(),
  source: sourceSchema,
  startedAt: timestamp,
  heartbeatAt: timestamp,
  finishedAt: timestamp.nullable(),
  error: z
    .object({
      code: z.string().openapi({
        description:
          'Known values: not_fast_forward, dirty_checkout, wrong_branch, fetch_failed, ' +
          'auth_failed, untrusted_config, no_config, install_failed, verify_failed, ' +
          'interrupted. A newer updater may report others.',
      }),
      message: z.string(),
    })
    .nullable(),
  rollback: z.object({ attempted: z.boolean(), ok: z.boolean() }).nullable(),
  logFile: z.string(),
}

/** status.json, as parsed from disk. */
export const updateStatusSchema = z.object(statusFields)
export type UpdateStatus = z.infer<typeof updateStatusSchema>

// --- check.json ----------------------------------------------------------------

export const UPDATE_CHECK_STATES = [
  'up_to_date',
  'available',
  'install_incomplete',
  'diverged',
  'dirty',
  'wrong_branch',
  'error',
] as const

const checkFields = {
  schema: z.literal(1),
  checkedAt: timestamp,
  inProgress: z.boolean(),
  state: z.enum(UPDATE_CHECK_STATES),
  source: sourceSchema,
  current: z.object({
    sha: sha.nullable(),
    version: z.string().nullable(),
    branch: z.string().nullable(),
  }),
  latest: z
    .object({
      sha,
      version: z.string().nullable(),
      committedAt: timestamp,
      subject: z.string(),
    })
    .nullable(),
  behindBy: z.number().int().nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
}

/** check.json, as parsed from disk. */
export const updateCheckSchema = z.object(checkFields)
export type UpdateCheck = z.infer<typeof updateCheckSchema>

// --- installed.json ------------------------------------------------------------

export const installedSchema = z.object({
  schema: z.literal(1),
  sha,
  version: z.string(),
  installedAt: timestamp,
  by: z.string(),
})
export type UpdateInstalled = z.infer<typeof installedSchema>

// --- GET /system/update --------------------------------------------------------

export const updateStateSchema = z
  .object({
    supported: z.boolean().openapi({
      description:
        'True when this install was set up for in-app updates: update.conf is readable and ' +
        'the trigger directory exists and is writable by the API. Everything else on this ' +
        'object is still reported when false.',
    }),
    unsupportedReason: z.string().nullable().openapi({
      description: 'Why `supported` is false. Null when it is true.',
    }),
    source: sourceSchema.nullable().openapi({
      description:
        'The repository and branch updates are taken from, as configured in update.conf, with ' +
        'any credentials removed from the URL. Null when update.conf is unreadable or names none.',
    }),
    current: z.object({
      version: z.string().openapi({ description: "This API process's own version." }),
      sha: z.string().nullable().openapi({
        description:
          'The commit last recorded as installed. Null when the installer has not recorded one.',
      }),
    }),
    check: z.object(checkFields).nullable().openapi({
      description: 'The last "is there a newer version" result. Null when none has run yet.',
    }),
    checkRequested: z.boolean().openapi({
      description: 'A check has been asked for and the updater has not picked it up yet.',
    }),
    checkRequestedAt: z
      .string()
      .nullable()
      .openapi({
        description:
          "When the waiting check was asked for (the trigger file's modification time, ISO 8601). " +
          'Null when `checkRequested` is false. The updater removes the file as it starts, so one ' +
          'that is still here after about a minute means nothing is picking requests up.',
      }),
    run: z
      .object({
        ...statusFields,
        stale: z.boolean().openapi({
          description:
            "True when the run says 'running' but has not written a heartbeat in five minutes: " +
            'the updater died without finishing. A stale run does not block a new one.',
        }),
      })
      .nullable()
      .openapi({ description: 'The latest run. Null when none has happened.' }),
    runRequested: z.boolean().openapi({
      description: 'An update has been asked for and the updater has not picked it up yet.',
    }),
    runRequestedAt: z
      .string()
      .nullable()
      .openapi({
        description:
          "When the waiting update was asked for (the trigger file's modification time, ISO 8601). " +
          'Null when `runRequested` is false. The updater removes the file as it starts, so one ' +
          'that is still here after about a minute means nothing is picking requests up.',
      }),
    drain: z
      .object({
        active: z.boolean(),
        owner: z.string().nullable(),
        reason: z.string().nullable(),
        startedAt: z.string().nullable(),
        running: z.number().int().openapi({ description: 'Session turns running right now.' }),
        waiting: z.number().int().openapi({
          description: 'Session turns queued behind the pause, not started yet.',
        }),
      })
      .openapi({
        description:
          'Whether this node is draining: starting no new turns while running ones finish.',
      }),
  })
  .openapi('UpdateState')
export type UpdateStateDto = z.infer<typeof updateStateSchema>

// --- GET /system/update/log ----------------------------------------------------

/** Most lines one request may ask for. */
export const MAX_LOG_LINES = 1000
export const DEFAULT_LOG_LINES = 200

export const updateLogQuerySchema = z.object({
  runId: runIdSchema.optional().openapi({
    param: { name: 'runId', in: 'query' },
    description: "A run's id. Defaults to the latest run's.",
    example: '20261207T101500Z-a1b2c3',
  }),
  lines: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_LOG_LINES)
    .openapi({
      param: { name: 'lines', in: 'query' },
      description: `How many lines from the end of the log. Values above ${MAX_LOG_LINES} are capped to ${MAX_LOG_LINES}.`,
    }),
})

export const updateLogSchema = z
  .object({
    runId: z.string(),
    lines: z.array(z.string()),
    truncated: z.boolean().openapi({
      description: 'True when the log has more lines before the first one returned.',
    }),
  })
  .openapi('UpdateLog')
export type UpdateLogDto = z.infer<typeof updateLogSchema>

// --- errors --------------------------------------------------------------------

// The shared envelope (projects/schema.ts's errorSchema) with `code` narrowed
// to the one value each of these answers with, so a client can switch on it
// instead of matching message text.
const codedError = <C extends string>(code: C) =>
  z.object({ error: z.string(), code: z.literal(code) })

export const updateUnsupportedSchema = codedError('update_unsupported')
export const updateRunningSchema = codedError('update_running')
