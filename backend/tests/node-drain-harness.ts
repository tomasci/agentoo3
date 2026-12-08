// What every node-drain test file's parent does: start a throwaway Postgres
// cluster and a throwaway redis-server, run one child script against them with
// its own scratch update directories, and hand back the facts it printed.
//
// A child, not the shared test process, for the reasons the other *-child.ts
// files give: `@/env` is parsed once per process, and the shared process has
// bullmq and ioredis replaced by other files' mocks, so only a fresh process
// gets the real ones — which is the point here, since "does Redis really hold
// the pause" cannot be asked of a fake. See disposable-redis-guard.ts for why
// the child checks what it was pointed at.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TEMP_REDIS_URL_ENV } from './disposable-redis-guard'
import { type Cluster, postgresBinDir, startTempCluster } from './pg-cluster'
import { type RedisServer, redisServerBin, startTempRedis } from './redis-server'

const BACKEND = new URL('..', import.meta.url).pathname

export const hasPostgres = Boolean(postgresBinDir())
export const hasRedis = Boolean(redisServerBin())
export const canRun = hasPostgres && hasRedis

export type Facts = Record<string, Record<string, unknown>>

export interface DrainHarness {
  facts: Facts
  /** Empty when the child ran to the end. */
  setupError: string
  childStderr: string
  /** The scratch update directories the child was given. */
  updateDirs: { root: string; stateDir: string; logDir: string; confFile: string }
  redis: RedisServer | undefined
  cluster: Cluster | undefined
  stop: () => Promise<void>
}

export const skipNote = (what: string) =>
  `${what} did not run: ${[
    !hasPostgres && 'no Postgres server binaries',
    !hasRedis && 'no redis-server on PATH',
  ]
    .filter(Boolean)
    .join(', ')}.`

/**
 * Runs `childFile` (relative to tests/) to completion. With `keepRunning`, the
 * servers are left up for the parent to use (the CLI test drives the CLI
 * itself); without it the child is the only client.
 */
export async function runDrainChild(
  childFile: string,
  opts: { timeoutMs?: number; spawnChild?: boolean; env?: Record<string, string> } = {},
): Promise<DrainHarness> {
  const root = await mkdtemp(join(tmpdir(), 'agentoo-drain-test-'))
  const updateDirs = {
    root,
    stateDir: join(root, 'state'),
    logDir: join(root, 'log'),
    confFile: join(root, 'etc', 'update.conf'),
  }
  const harness: DrainHarness = {
    facts: {},
    setupError: '',
    childStderr: '',
    updateDirs,
    redis: undefined,
    cluster: undefined,
    stop: async () => {
      await Promise.all([harness.cluster?.stop(), harness.redis?.stop()])
      await rm(root, { recursive: true, force: true })
    },
  }
  if (!canRun) return harness

  try {
    ;[harness.cluster, harness.redis] = await Promise.all([
      startTempCluster(join(BACKEND, 'src/db/migrations')),
      startTempRedis(),
    ])
    if (opts.spawnChild === false) return harness

    const childEnv: Record<string, string | undefined> = {
      ...process.env,
      DATABASE_URL: harness.cluster.connectionString,
      REDIS_URL: harness.redis.url,
      [TEMP_REDIS_URL_ENV]: harness.redis.url,
      PROJECTS_DIR: join(root, 'projects'),
      ATTACHMENTS_DIR: join(root, 'attachments'),
      UPDATE_STATE_DIR: updateDirs.stateDir,
      UPDATE_LOG_DIR: updateDirs.logDir,
      UPDATE_CONF_FILE: updateDirs.confFile,
      CLAUDE_CODE_OAUTH_TOKEN: 'test-not-a-real-token',
      LOG_LEVEL: '1',
      ...opts.env,
    }
    // The built-in default is what these scenarios mean by "default", and a box
    // that runs agentoo has WORKER_CONCURRENCY in its own environment.
    delete childEnv.WORKER_CONCURRENCY

    const child = Bun.spawn(['bun', join(BACKEND, 'tests', childFile)], {
      cwd: BACKEND,
      env: childEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    // Bounded: a wedged child must not hang the suite.
    const killer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 120_000)
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    clearTimeout(killer)
    harness.childStderr = stderr
    const marker = stdout.indexOf('__FACTS__')
    if (code !== 0 || marker === -1) {
      const failure = stdout.slice(stdout.indexOf('__ERROR__')) || stderr.slice(-4000)
      harness.setupError = `child exited ${code}: ${failure}`
    } else {
      harness.facts = JSON.parse(stdout.slice(marker + '__FACTS__'.length).trim()) as Facts
    }
  } catch (error) {
    harness.setupError = error instanceof Error ? (error.stack ?? error.message) : String(error)
  }
  return harness
}

/** The one fact group `key`, or a failure that carries why the child did not produce it. */
export function factOf<T = Record<string, unknown>>(h: DrainHarness, key: string): T {
  const value = h.facts[key]
  if (!value) throw new Error(`child produced no "${key}" facts (setupError: ${h.setupError})`)
  return value as T
}
