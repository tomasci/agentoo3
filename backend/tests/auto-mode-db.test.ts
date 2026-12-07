// features/sessions/auto-mode.ts against a real Postgres: which reply the
// router is shown (lastAgentReply's jsonb filter and ordering) and what
// resolveAutoMode writes back (a jsonb merge into the prompt's payload, and the
// session's running cost). See auto-mode-db-child.ts for every fixture behind
// each fact below, and auto-mode.test.ts for the router without a database.

import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { join } from 'node:path'
import { type Cluster, postgresBinDir, startTempCluster } from './pg-cluster'

const BACKEND = new URL('..', import.meta.url).pathname

type Facts = Record<string, any>

let cluster: Cluster | undefined
let facts: Facts = {}
let setupError = ''

const hasPostgres = Boolean(postgresBinDir())

if (hasPostgres) {
  try {
    cluster = await startTempCluster(join(BACKEND, 'src/db/migrations'))
    const child = Bun.spawn(['bun', join(BACKEND, 'tests/auto-mode-db-child.ts')], {
      cwd: BACKEND,
      env: {
        ...process.env,
        DATABASE_URL: cluster.connectionString,
        // Deliberately dead, and never dialled: nothing here queues or publishes.
        REDIS_URL: 'redis://127.0.0.1:1',
        PROJECTS_DIR: `/tmp/agentoo-auto-mode-db-projects-${process.pid}`,
        ATTACHMENTS_DIR: `/tmp/agentoo-auto-mode-db-attachments-${process.pid}`,
        CLAUDE_CODE_OAUTH_TOKEN: 'test-not-a-real-token',
        LOG_LEVEL: '1',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const marker = stdout.indexOf('__FACTS__')
    if (code !== 0 || marker === -1) {
      const failure = stdout.slice(stdout.indexOf('__ERROR__')) || stderr.slice(-4000)
      setupError = `child exited ${code}: ${failure}`
    } else {
      facts = JSON.parse(stdout.slice(marker + '__FACTS__'.length).trim()) as Facts
    }
  } catch (error) {
    setupError = error instanceof Error ? (error.stack ?? error.message) : String(error)
  }
}

afterAll(async () => {
  await cluster?.stop()
})

/** Skipped, loudly, only when the box has no Postgres server installed at all. */
const dbTest = hasPostgres ? test : test.skip

const fact = <T = Record<string, any>>(key: string): T => {
  const value = facts[key]
  if (value === undefined)
    throw new Error(`child produced no "${key}" facts (setupError: ${setupError})`)
  return value as T
}

test('the scenarios ran at all', () => {
  if (!hasPostgres) {
    console.warn('No Postgres server binaries on this box; the auto mode scenarios did not run.')
    return
  }
  expect(setupError).toBe('')
  expect(Object.keys(facts).sort()).toEqual(['aborted', 'free', 'lastReply', 'recorded'])
})

// --- lastAgentReply -------------------------------------------------------------

dbTest('a session the agent has not spoken in yet has no previous reply', () => {
  expect(fact('lastReply').empty).toBe('')
})

dbTest("the previous reply is the agent's own last text, all of its text blocks", () => {
  // Not the subagent's chatter, not a tool-only message, not a result row,
  // and not a payload whose content is malformed or empty — though all of
  // those came later.
  expect(fact('lastReply').plain).toBe('Found it: the timeout is 5s.\n\nWant me to raise it?')
})

dbTest('a message sent mid-turn is read against that turn’s final reply, not its seq', () => {
  expect(fact('lastReply').interleaved).toBe('Done. Should I also update the docs?')
})

// --- resolveAutoMode -------------------------------------------------------------

dbTest('the router is shown the last reply and the message', () => {
  const asked = fact('recorded').askedWith
  expect(asked).toEqual([{ previousReply: 'Want me to raise it to 15s?', message: 'yep' }])
})

dbTest('the decision is merged into the payload, keeping everything else on it', () => {
  const f = fact('recorded')
  expect(f.returned).toBe('code')
  // NUL stripped on the way in: Postgres jsonb cannot store one.
  expect(f.payload).toEqual({
    text: 'yep',
    mode: 'code',
    note: 'kept',
    modeDecision: { verdict: 'make_changes', reason: 'approves the offered change' },
  })
})

dbTest("the decision's cost goes on the session's total", () => {
  expect(fact('recorded').cost).toBeCloseTo(0.002, 10)
})

dbTest('a Talk decision is recorded the same way, and a free one adds nothing', () => {
  const f = fact('free')
  expect(f.payload).toEqual({
    text: 'hi',
    mode: 'qa',
    modeDecision: { verdict: 'read_only', reason: 'a greeting' },
  })
  expect(f.cost).toBe(0)
})

dbTest('Stop pressed while deciding records nothing: the prompt keeps its undecided auto', () => {
  const f = fact('aborted')
  expect(f.returned).toBe('failed')
  expect(f.payload).toEqual({ text: 'deploy it', mode: 'auto' })
  expect(f.cost).toBe(0)
})
