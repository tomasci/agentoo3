// One credential case, old code against new: started by
// phase-0-verify-credentials.test.ts with the case's variables already in this
// process's environment at boot, which is when the old code read them (it read
// `@/env`'s snapshot; lib/credentials.ts reads process.env at call time — the
// same values in a process nobody mutates).
//
// For each consumer the old implementation (materialized from 3d76365e by
// phase-0-verify-old-code.ts) and the new one run in this same process, with
// the SDK faked so every `query()` call's `options.env` is captured instead of
// spawning anything. Prints facts, never whole environments: the ambient part
// of the env is the developer's shell and has no business in a failure message.

import { mock } from 'bun:test'
import { materializeOld, SRC } from './phase-0-verify-old-code'

const OUT = process.env.PHASE0_OUT_DIR
if (!OUT) {
  console.error('PHASE0_OUT_DIR is required')
  process.exit(2)
}

// --- the SDK: capture options, spawn nothing ---------------------------------

const realSdk = await import('@anthropic-ai/claude-agent-sdk')
const captured: Array<Record<string, unknown>> = []
function fakeQuery(args: { options?: Record<string, unknown> }) {
  captured.push(args.options ?? {})
  const iterator = (async function* () {})()
  return Object.assign(iterator, {
    supportedModels: async () => [{ value: 'sonnet', displayName: 'Sonnet', description: 'd' }],
    accountInfo: async () => ({ tokenSource: 'none', apiProvider: 'firstParty' }),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({}),
    close: () => {},
  })
}
mock.module('@anthropic-ai/claude-agent-sdk', () => ({ ...realSdk, query: fakeQuery }))

// The same four fakes runner-options-env-child.ts uses, for the same reason:
// each needs a database or a live checkout. Absolute paths, so the old file's
// pinned imports hit the same fakes.
mock.module(`${SRC}/features/library/service.ts`, () => ({ syncProjectPlugin: async () => {} }))
mock.module(`${SRC}/features/ssh-keys/service.ts`, () => ({ keyPathFor: async () => null }))
mock.module(`${SRC}/lib/git.ts`, () => ({
  isGitRepo: async () => false,
  configureRepoSsh: async () => ({ ok: true, stderr: '' }),
}))
mock.module(`${SRC}/features/attachments/service.ts`, () => ({
  sessionAttachmentsSummary: async () => null,
}))

type Env = Record<string, string | undefined>
const CLAUDE = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'] as const

/** Old vs new, as facts that are safe to print. */
function compare(oldEnv: Env | undefined, newEnv: Env | undefined) {
  const o = oldEnv ?? {}
  const n = newEnv ?? {}
  const oldKeys = Object.keys(o)
  const newKeys = Object.keys(n)
  return {
    bothPresent: oldEnv !== undefined && newEnv !== undefined,
    sameKeyOrder: JSON.stringify(oldKeys) === JSON.stringify(newKeys),
    onlyOld: oldKeys.filter((k) => !(k in n)),
    onlyNew: newKeys.filter((k) => !(k in o)),
    valueDiffers: oldKeys.filter((k) => k in n && o[k] !== n[k]),
    // Test values only (the parent strips the shell's own), so printable.
    claudeOld: Object.fromEntries(CLAUDE.map((k) => [k, k in o ? o[k] : '<absent>'])),
    claudeNew: Object.fromEntries(CLAUDE.map((k) => [k, k in n ? n[k] : '<absent>'])),
    claudePositionOld: CLAUDE.map((k) => oldKeys.indexOf(k)),
    claudePositionNew: CLAUDE.map((k) => newKeys.indexOf(k)),
    size: newKeys.length,
  }
}

async function envOf(run: () => Promise<unknown>): Promise<Env | undefined> {
  const before = captured.length
  await run()
  if (captured.length !== before + 1) throw new Error(`expected one query() call, saw ${captured.length - before}`)
  return captured[before]?.env as Env | undefined
}

const facts: Record<string, unknown> = {}

// --- the gates: old env.ts's boolean vs lib/credentials.ts --------------------

const oldEnvModule = await import(await materializeOld('env.ts', OUT))
const credentials = await import(`${SRC}/lib/credentials.ts`)
facts.gate = { old: oldEnvModule.hasClaudeCredential, new: credentials.hasClaudeCredential() }

// --- model-call: runOneShotQuery, and the credentialEnv compaction used -------

const oldModelCall = await import(await materializeOld('features/learning/model-call.ts', OUT))
const newModelCall = await import(`${SRC}/features/learning/model-call.ts`)
const call = {
  prompt: 'p',
  systemPrompt: 's',
  outputJsonSchema: { type: 'object' },
  overrides: { timeoutMs: 5_000 },
}
facts.oneShot = compare(
  await envOf(() => oldModelCall.runOneShotQuery(call)),
  await envOf(() => newModelCall.runOneShotQuery(call)),
)
facts.credentialEnv = compare(oldModelCall.credentialEnv(), credentials.claudeCredentialEnv())

// --- the models probe ---------------------------------------------------------

const oldModels = await import(await materializeOld('features/system/models.ts', OUT))
const newModels = await import(`${SRC}/features/system/models.ts`)
facts.models = compare(
  await envOf(() => oldModels.getModels()),
  await envOf(() => newModels.getModels()),
)

// --- the usage probe ----------------------------------------------------------

const noRow = async () => null
const oldUsage = await import(await materializeOld('features/system/usage.ts', OUT))
const newUsage = await import(`${SRC}/features/system/usage.ts`)
facts.usage = compare(
  await envOf(() => oldUsage.getUsage(noRow)),
  await envOf(() => newUsage.getUsage(noRow)),
)

// --- the agent session: optionsFor, both scopes -------------------------------

const oldRunner = await import(await materializeOld('features/sessions/runner-options.ts', OUT))
const newRunner = await import(`${SRC}/features/sessions/runner-options.ts`)
for (const [label, worktreePath] of [
  ['sessionRepo', null],
  ['sessionWorktree', '/tmp/agentoo-phase0-verify-worktree'],
] as const) {
  const session = {
    id: '55555555-5555-4555-8555-555555555555',
    projectId: '66666666-6666-4666-8666-666666666666',
    worktreePath,
    orchestrator: null,
    sdkSessionId: null,
    maxBudgetUsd: null,
    totalCostUsd: 0,
  }
  const oldOptions = await oldRunner.optionsFor(session, 'demo', new AbortController(), null)
  const newOptions = await newRunner.optionsFor(session, 'demo', new AbortController(), null)
  facts[label] = compare(oldOptions.env, newOptions.env)
}

console.log(`__FACTS__${JSON.stringify(facts)}__FACTS__`)
process.exit(0)
