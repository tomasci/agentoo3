// Where Claude credentials are read. Nothing else in the backend reads
// ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN: a turn, an idea prompt, a
// learning run, a compaction, Auto mode, the health check and the model and
// usage probes all ask here.
//
// It has to be one place because where a credential comes from is about to
// change. A later phase of the hub-and-nodes plan adds a credentials file
// synced from the hub, read fresh on every call so that changing a token needs
// no restart; with the reads scattered, each of them would have had to learn
// about it. This module imports neither `@/env` nor the database, so the hub
// process can use it too (tests/foundation-imports.test.ts holds it to that).
//
// The environment is read at call time through a small parse of its own, not
// from `@/env`'s snapshot: `@/env` exits the process when REDIS_URL is missing,
// which is no condition for asking whether a credential exists.

import { z } from 'zod'

export type ClaudeCredential = {
  name: 'ANTHROPIC_API_KEY' | 'CLAUDE_CODE_OAUTH_TOKEN'
  value: string
}

/** In the order they are tried: an API key before a subscription token. */
export const CLAUDE_CREDENTIAL_NAMES = [
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
] as const satisfies readonly ClaudeCredential['name'][]

const environmentSchema = z.object({
  ANTHROPIC_API_KEY: z.string().optional(),
  CLAUDE_CODE_OAUTH_TOKEN: z.string().optional(),
})

/**
 * Every Claude credential that is available right now, in precedence order.
 * The one function that knows where they come from.
 *
 * Today that is the process environment alone. A later phase adds a
 * hub-synced file source in front of it, here and nowhere else: what the file
 * holds first, then whatever the environment still supplies.
 *
 * Both variables are passed through when both are set, as they always have
 * been (a session's CLI process decides between them); `resolveClaudeCredential`
 * is the single best answer, the other two are the whole set. A blank value is
 * not a credential, which is how a `NAME=` line in .env, or compose.yaml's
 * `${NAME:-}`, has always read.
 */
function availableClaudeCredentials(): ClaudeCredential[] {
  const fromEnvironment = environmentSchema.parse(process.env)
  return CLAUDE_CREDENTIAL_NAMES.flatMap((name) => {
    const value = fromEnvironment[name]
    return value ? [{ name, value }] : []
  })
}

/** The credential a turn would authenticate with, or null when there is none. */
export function resolveClaudeCredential(): ClaudeCredential | null {
  return availableClaudeCredentials()[0] ?? null
}

/**
 * The credential variables to hand a Claude Code subprocess whose environment
 * is built by hand (a one-shot call spawns nothing that needs more than PATH,
 * HOME and these): every one that is set, none that is not.
 */
export function claudeCredentialEnv(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const { name, value } of availableClaudeCredentials()) out[name] = value
  return out
}

export function hasClaudeCredential(): boolean {
  return resolveClaudeCredential() !== null
}

/**
 * `env` with its Claude credentials set from this module rather than from
 * whatever it inherited: a variable this module resolves is set to that value,
 * and one it does not is removed, so a credential that is no longer the
 * current one cannot ride along into a child process.
 *
 * Written in place, so the key order of `env` is unchanged; and a variable
 * that is present but blank is left alone, as it was before this module
 * existed (compose.yaml writes `ANTHROPIC_API_KEY=` for an unset key), since
 * it carries no credential to leak.
 */
export function withClaudeCredentials(env: Record<string, string>): Record<string, string> {
  const out = { ...env }
  const resolved = claudeCredentialEnv()
  for (const name of CLAUDE_CREDENTIAL_NAMES) {
    const value = resolved[name]
    if (value !== undefined) out[name] = value
    else if (out[name]) delete out[name]
  }
  return out
}
