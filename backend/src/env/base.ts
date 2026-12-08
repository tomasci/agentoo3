// The part of the environment every process of this app needs, and nothing
// more: the environment name and the log level.
//
// `@/env` (src/env.ts) validates the whole node environment and exits the
// process when, say, REDIS_URL is missing. The logger, and any code a process
// without Redis or a node database has to share with the node (the hub, from
// the hub-and-nodes plan), can only depend on a module that asks for nothing
// else. This is that module; `@/env` builds on it, so the two cannot disagree
// about what a valid NODE_ENV or LOG_LEVEL is.
//
// Importing this parses `process.env` once, like `@/env` does, and exits on an
// invalid value with the same message. tests/foundation-imports.test.ts keeps
// it from growing an import of anything node-only.

import { z } from 'zod'

/** The shape, not a parsed schema, so `@/env` can place these keys inside its
 * own object where they have always been (the order of validation messages
 * follows it) without a second copy of the rules. */
export const baseEnvShape = {
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.coerce.number().int().min(0).max(5).default(3),
}

/** Fail loudly and legibly rather than throwing a ZodError stack at the wall.
 * Shared with `@/env`, so a bad value reads the same whichever parse caught it. */
export function exitOnInvalidEnv(error: z.ZodError): never {
  const issues = error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
  console.error(`Invalid environment:\n${issues.join('\n')}`)
  process.exit(1)
}

const parsed = z.object(baseEnvShape).safeParse(process.env)

if (!parsed.success) exitOnInvalidEnv(parsed.error)

export const baseEnv = parsed.data
