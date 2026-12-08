// Turns the Claude credential on or off for the test process.
//
// lib/credentials.ts reads ANTHROPIC_API_KEY and CLAUDE_CODE_OAUTH_TOKEN from
// the process environment at the moment of each call, so "there is no
// credential" is simply those variables being absent. Earlier this was done by
// re-registering a mock of `@/env` with `hasClaudeCredential: false`, which
// stopped doing anything once that export moved to lib/credentials.ts — a test
// toggling it would have gone on passing while testing nothing.
//
// What gets put back is what setup-env.ts set (a placeholder token) plus
// anything the developer's own shell exported, captured when this module first
// loads, which is before any test has run.

import './setup-env'

const saved = {
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
}

export function setClaudeCredential(has: boolean): void {
  for (const [name, value] of Object.entries(saved)) {
    if (has && value !== undefined) process.env[name] = value
    else delete process.env[name]
  }
}
