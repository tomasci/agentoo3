// Phase 0 moved every Claude credential read into lib/credentials.ts. That must
// change nothing a consumer sees. Checked here against the real old code
// (3d76365e, see phase-0-verify-old-code.ts), not against a description of it:
// each case below starts phase-0-verify-credentials-child.ts with that case's
// variables in its boot environment, and the child runs the old and the new
// implementation of every consumer side by side, capturing what each hands the
// SDK as `options.env`.
//
// Consumers covered by a real old-vs-new run: the agent session env
// (optionsFor, repo and worktree scope), the models probe, the usage probe and
// runOneShotQuery (learning calls and Auto mode). Compaction passed model-call's
// old exported `credentialEnv()`, compared directly against
// `claudeCredentialEnv()`. The idea prompt had a private copy of that function;
// the test below asserts the two old copies were the same code, so the same
// comparison covers it. The credential gate (worker, idea prompt, learning
// engine, compaction, health, the boot warning) is old env.ts's
// `hasClaudeCredential` against the new function.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import './setup-env'
import { CANARY_CREDENTIALS } from './app-credentials'
import { BACKEND, oldSource, oldSourceAvailable } from './phase-0-verify-old-code'

const AVAILABLE = oldSourceAvailable()
const API = 'phase0-api-key-value'
const OAUTH = 'phase0-oauth-token-value'
const CLAUDE = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'] as const

type Compared = {
  bothPresent: boolean
  sameKeyOrder: boolean
  onlyOld: string[]
  onlyNew: string[]
  valueDiffers: string[]
  claudeOld: Record<string, string>
  claudeNew: Record<string, string>
  claudePositionOld: number[]
  claudePositionNew: number[]
  size: number
}
type Facts = {
  gate: { old: boolean; new: boolean }
  oneShot: Compared
  credentialEnv: Compared
  models: Compared
  usage: Compared
  sessionRepo: Compared
  sessionWorktree: Compared
}

/** Ordered on purpose: the credential sits in the middle of the env for some
 * cases, so "key order unchanged" is a claim about a non-trivial position. */
const CASES: Record<string, { env: Record<string, string>; gate: boolean }> = {
  none: { env: {}, gate: false },
  apiKeyOnly: { env: { ANTHROPIC_API_KEY: API }, gate: true },
  oauthOnly: { env: { CLAUDE_CODE_OAUTH_TOKEN: OAUTH }, gate: true },
  both: { env: { CLAUDE_CODE_OAUTH_TOKEN: OAUTH, ANTHROPIC_API_KEY: API }, gate: true },
  blankApiKeyPlaceholder: { env: { ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: OAUTH }, gate: true },
  blankBoth: { env: { ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: '' }, gate: false },
  whitespaceApiKey: { env: { ANTHROPIC_API_KEY: ' ' }, gate: true },
  otherVarsPresent: {
    env: {
      ...CANARY_CREDENTIALS,
      ANTHROPIC_API_KEY: API,
      UNRELATED_PHASE0_VAR: 'kept',
      CLAUDE_CODE_OAUTH_TOKEN: OAUTH,
      ANOTHER_PHASE0_VAR: 'also-kept',
    },
    gate: true,
  },
}

const scratch = await mkdtemp(join(tmpdir(), 'agentoo-phase0-cred-'))
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true })
})

async function runCase(name: string, caseEnv: Record<string, string>): Promise<Facts> {
  // The shell's own Claude variables are dropped, so only the case decides.
  const ambient: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || (CLAUDE as readonly string[]).includes(key)) continue
    if (key.startsWith('AGENTOO_')) continue
    ambient[key] = value
  }
  const dir = join(scratch, name)
  const proc = Bun.spawn(['bun', join(BACKEND, 'tests', 'phase-0-verify-credentials-child.ts')], {
    cwd: BACKEND,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...ambient,
      ...caseEnv,
      PHASE0_OUT_DIR: dir,
      PROJECTS_DIR: join(dir, 'projects'),
      LIBRARY_DIR: join(dir, 'library'),
      ATTACHMENTS_DIR: join(dir, 'attachments'),
      BACKEND_HOST: '127.0.0.1',
      BACKEND_PORT: '8000',
      LOG_LEVEL: '0',
      // A case without the canaries still needs these to boot `@/env`.
      ...(!('DATABASE_URL' in caseEnv) && { DATABASE_URL: process.env.DATABASE_URL as string }),
      ...(!('REDIS_URL' in caseEnv) && { REDIS_URL: process.env.REDIS_URL as string }),
    },
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const match = stdout.match(/__FACTS__(.*)__FACTS__/s)
  if (code !== 0 || !match?.[1]) throw new Error(`child (${name}) exited ${code}\n${stderr.slice(-3000)}`)
  return JSON.parse(match[1]) as Facts
}

const results = new Map<string, Facts>()
if (AVAILABLE) {
  const entries = await Promise.all(
    Object.entries(CASES).map(async ([name, c]) => [name, await runCase(name, c.env)] as const),
  )
  for (const [name, facts] of entries) results.set(name, facts)
}

const CONSUMERS = ['oneShot', 'credentialEnv', 'models', 'usage', 'sessionRepo', 'sessionWorktree'] as const

describe.skipIf(!AVAILABLE)(`credentials: old (${'3d76365e'}) vs new, per case`, () => {
  for (const [name, c] of Object.entries(CASES)) {
    test(`${name}: the gate reads the same (${c.gate})`, () => {
      const facts = results.get(name) as Facts
      expect(facts.gate).toEqual({ old: c.gate, new: c.gate })
    })

    for (const consumer of CONSUMERS) {
      test(`${name}: ${consumer} env is identical, key order included`, () => {
        const f = (results.get(name) as Facts)[consumer]
        expect(f.bothPresent).toBe(true)
        expect({ onlyOld: f.onlyOld, onlyNew: f.onlyNew, valueDiffers: f.valueDiffers }).toEqual({
          onlyOld: [],
          onlyNew: [],
          valueDiffers: [],
        })
        expect(f.sameKeyOrder).toBe(true)
        expect(f.claudeNew).toEqual(f.claudeOld)
        expect(f.claudePositionNew).toEqual(f.claudePositionOld)
      })
    }
  }

  // Absolute expectations too, so "old equals new" cannot pass by both being
  // wrong in the same way (say, the child never set the case at all).
  test('the cases reached the children: absolute values', () => {
    const get = (name: string, consumer: (typeof CONSUMERS)[number]) =>
      (results.get(name) as Facts)[consumer].claudeNew
    expect(get('none', 'sessionRepo')).toEqual({ ANTHROPIC_API_KEY: '<absent>', CLAUDE_CODE_OAUTH_TOKEN: '<absent>' })
    expect(get('both', 'sessionRepo')).toEqual({ ANTHROPIC_API_KEY: API, CLAUDE_CODE_OAUTH_TOKEN: OAUTH })
    expect(get('both', 'oneShot')).toEqual({ ANTHROPIC_API_KEY: API, CLAUDE_CODE_OAUTH_TOKEN: OAUTH })
    // The blank placeholder: passed through as blank to the session and the
    // probes (they copy the env), dropped by the hand-built one-shot env.
    expect(get('blankApiKeyPlaceholder', 'sessionRepo')).toEqual({
      ANTHROPIC_API_KEY: '',
      CLAUDE_CODE_OAUTH_TOKEN: OAUTH,
    })
    expect(get('blankApiKeyPlaceholder', 'models')).toEqual({ ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: OAUTH })
    expect(get('blankApiKeyPlaceholder', 'oneShot')).toEqual({
      ANTHROPIC_API_KEY: '<absent>',
      CLAUDE_CODE_OAUTH_TOKEN: OAUTH,
    })
    expect(get('whitespaceApiKey', 'credentialEnv')).toEqual({ ANTHROPIC_API_KEY: ' ', CLAUDE_CODE_OAUTH_TOKEN: '<absent>' })
    // The session env is a real one, not an empty object both sides agree on.
    expect((results.get('otherVarsPresent') as Facts).sessionRepo.size).toBeGreaterThan(10)
  })

  test("the idea prompt's private credentialEnv was the same code as model-call's", () => {
    const body = (source: string) => {
      const m = source.match(/function credentialEnv\(\): Record<string, string> \{[\s\S]*?\n\}/)
      if (!m) throw new Error('credentialEnv not found in old source')
      return m[0]
    }
    expect(body(oldSource('features/ideas/prompt-service.ts'))).toBe(
      body(oldSource('features/learning/model-call.ts')),
    )
  })
})

test.skipIf(AVAILABLE)('credentials: SKIPPED, commit 3d76365e is not in this clone', () => {})
