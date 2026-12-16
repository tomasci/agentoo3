// The session flag, against a real Postgres:
//
//   - every session DTO carries flaggedAt, null until flagged;
//   - PUT /sessions/{id}/flag sets it, and a second PUT keeps the first
//     timestamp; DELETE clears it, and a second DELETE is still a 200;
//   - neither touches updatedAt, and opening the session (POST /seen) does not
//     clear the flag — it outlives having looked;
//   - the flag shows on the project list and the overview, on that session
//     only; an unknown id is a 404 and a malformed one a 400;
//   - the OpenAPI document declares both methods, answering a SessionDto whose
//     flaggedAt is required and nullable.
//
// The fixtures live in session-flag-db-child.ts, run as a child process for
// the `@/env` first-import-wins reason pg-cluster.ts explains. Skipped, loudly,
// only on a box with no Postgres server installed.

import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { type Cluster, postgresBinDir, startTempCluster } from './pg-cluster'

const BACKEND = new URL('..', import.meta.url).pathname
const MIGRATIONS = join(BACKEND, 'src/db/migrations')
const TEMP_PROJECTS = `/tmp/agentoo-session-flag-test-projects-${process.pid}`
const TEMP_ATTACHMENTS = `/tmp/agentoo-session-flag-test-attachments-${process.pid}`

type Facts = Record<string, Record<string, unknown>> & { old?: string }

let cluster: Cluster | undefined
let facts: Facts = {}
let setupError = ''

const hasPostgres = Boolean(postgresBinDir())

if (hasPostgres) {
  try {
    cluster = await startTempCluster(MIGRATIONS)
    const child = Bun.spawn(['bun', join(BACKEND, 'tests/session-flag-db-child.ts')], {
      cwd: BACKEND,
      env: {
        ...process.env,
        DATABASE_URL: cluster.connectionString,
        // Never dialled: the child fakes ioredis and bullmq.
        REDIS_URL: 'redis://127.0.0.1:1',
        PROJECTS_DIR: TEMP_PROJECTS,
        ATTACHMENTS_DIR: TEMP_ATTACHMENTS,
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
  await rm(TEMP_PROJECTS, { recursive: true, force: true })
  await rm(TEMP_ATTACHMENTS, { recursive: true, force: true })
})

const dbTest = hasPostgres ? test : test.skip

type Answer = { status: number; flaggedAt: string | null; updatedAt: string; db?: string | null }

const fact = <T = Answer>(name: string): T => {
  if (setupError) throw new Error(setupError)
  const f = facts[name]
  if (!f) throw new Error(`no fact ${name}`)
  return f as T
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

dbTest('the fixture child ran to completion', () => {
  expect(setupError).toBe('')
})

dbTest('a session starts unflagged, with flaggedAt present and null', () => {
  const fresh = fact<Answer & { hasKey: boolean }>('fresh')
  expect(fresh).toMatchObject({ status: 200, hasKey: true, flaggedAt: null })
})

dbTest('PUT flags it, in the answer and in the row, without bumping updatedAt', () => {
  const put = fact('put')
  expect(put.status).toBe(200)
  expect(put.flaggedAt).toMatch(ISO)
  expect(put.db).toBe(put.flaggedAt)
  expect(put.updatedAt).toBe(facts.old as string)
})

dbTest('a second PUT is a no-op that keeps the first flaggedAt', () => {
  const put = fact('put')
  const again = fact('putAgain')
  expect(again.status).toBe(200)
  expect(again.flaggedAt).toBe(put.flaggedAt)
  expect(again.db).toBe(put.flaggedAt)
})

dbTest('the project list and the overview show the flag, on that session only', () => {
  const put = fact('put')
  expect(fact<Record<string, unknown>>('list')).toEqual({
    status: 200,
    target: put.flaggedAt,
    neighbour: null,
  })
  expect(fact<Record<string, unknown>>('overview')).toEqual({ status: 200, target: put.flaggedAt })
  expect(fact<Record<string, unknown>>('neighbourAfter')).toEqual({ db: null })
})

dbTest('opening the session (POST /seen) leaves the flag alone', () => {
  const put = fact('put')
  const seen = fact<Answer & { seenAt: string | null }>('seen')
  expect(seen.status).toBe(200)
  expect(seen.seenAt).toMatch(ISO)
  expect(seen.flaggedAt).toBe(put.flaggedAt)
})

dbTest('DELETE clears it without bumping updatedAt, and a second DELETE is still a 200', () => {
  expect(fact('delete')).toMatchObject({
    status: 200,
    flaggedAt: null,
    db: null,
    updatedAt: facts.old as string,
  })
  expect(fact('deleteAgain')).toMatchObject({ status: 200, flaggedAt: null, db: null })
})

dbTest('an unknown session is a 404, a malformed id a 400, for both methods', () => {
  expect(fact<Record<string, unknown>>('missing')).toEqual({ put: 404, delete: 404 })
  expect(fact<Record<string, unknown>>('badId')).toEqual({ put: 400, delete: 400 })
})

dbTest('OpenAPI: PUT and DELETE, answering a required, nullable flaggedAt', () => {
  const declared = { nullable: true, required: true }
  expect(fact<Record<string, unknown>>('openapi')).toEqual({
    methods: ['delete', 'put'],
    put: declared,
    delete: declared,
    get: declared,
  })
})
