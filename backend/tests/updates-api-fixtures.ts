// The files the root updater writes, as test fixtures for the API's side of the
// handshake. Shared by the updates tests so a change to the contract
// (features/updates/schema.ts) is made in one place here too. Not
// update-fixtures.ts, which is a sandbox that runs the real updater script and
// checks what *it* writes against these same schemas.

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const RUN_ID = '20261207T101500Z-a1b2c3'
export const OTHER_RUN_ID = '20261207T111500Z-d4e5f6'
export const SHA_A = 'a'.repeat(40)
export const SHA_B = 'b'.repeat(40)

export const isoAgo = (ms: number, now = Date.now()) => new Date(now - ms).toISOString()

export function statusJson(overrides: Record<string, unknown> = {}) {
  return {
    schema: 1,
    runId: RUN_ID,
    state: 'running',
    phase: 'installing',
    step: 'build backend',
    detail: null,
    drain: null,
    pastMigration: false,
    from: { sha: SHA_A, version: '1.5.187' },
    to: { sha: SHA_B, version: '1.5.190' },
    source: { repo: 'https://github.com/tomasci/agentoo3.git', branch: 'main' },
    startedAt: isoAgo(60_000),
    heartbeatAt: isoAgo(2_000),
    finishedAt: null,
    error: null,
    rollback: null,
    logFile: `${RUN_ID}.log`,
    ...overrides,
  }
}

export function checkJson(overrides: Record<string, unknown> = {}) {
  return {
    schema: 1,
    checkedAt: isoAgo(5 * 60_000),
    inProgress: false,
    state: 'available',
    source: { repo: 'https://github.com/tomasci/agentoo3.git', branch: 'main' },
    current: { sha: SHA_A, version: '1.5.187', branch: 'main' },
    latest: {
      sha: SHA_B,
      version: '1.5.190',
      committedAt: isoAgo(3_600_000),
      subject: 'feat: something',
    },
    behindBy: 3,
    error: null,
    ...overrides,
  }
}

export function installedJson(overrides: Record<string, unknown> = {}) {
  return {
    schema: 1,
    sha: SHA_A,
    version: '1.5.187',
    installedAt: isoAgo(86_400_000),
    by: 'install',
    ...overrides,
  }
}

export interface Layout {
  stateDir: string
  logDir: string
  confFile: string
}

/** A conf the way the installer writes it. */
export const CONF_TEXT = [
  '# written by the installer',
  'REPO_URL=https://deploy:s3cret@github.com/tomasci/agentoo3.git',
  'BRANCH=main',
  'CHECKOUT=/opt/agentoo/app',
  'APP_USER=agentoo',
  '',
].join('\n')

/** Lays out a supported install under `layout`: conf, state dir, trigger dir, log dir. */
export async function supportedInstall(layout: Layout, confText = CONF_TEXT) {
  await mkdir(join(layout.stateDir, 'trigger'), { recursive: true })
  await mkdir(layout.logDir, { recursive: true })
  await mkdir(join(layout.confFile, '..'), { recursive: true })
  await writeFile(layout.confFile, confText)
}

export const writeState = (layout: Layout, name: string, value: unknown) =>
  writeFile(
    join(layout.stateDir, name),
    typeof value === 'string' ? value : JSON.stringify(value),
  )
