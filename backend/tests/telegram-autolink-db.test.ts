// The auto-link feature's SQL against a real Postgres: migration 0019's columns
// and defaults, the auto_link_since stamp (set on off→on only, kept while on,
// race-safe), the five new-sessions.ts reads with microsecond timestamps (the
// `(date_trunc('milliseconds', col), id)` order: a watermark never re-returns
// its own row and never skips a row of the same millisecond, and a millisecond
// straddling `until` is held back from its first unsettled row on), and the poller
// state's watermarks on a row stored before they existed. See
// telegram-autolink-db-child.ts for every fixture.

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
    const child = Bun.spawn(['bun', join(BACKEND, 'tests/telegram-autolink-db-child.ts')], {
      cwd: BACKEND,
      env: {
        ...process.env,
        DATABASE_URL: cluster.connectionString,
        REDIS_URL: 'redis://127.0.0.1:1',
        PROJECTS_DIR: `/tmp/agentoo-telegram-autolink-db-projects-${process.pid}`,
        ATTACHMENTS_DIR: `/tmp/agentoo-telegram-autolink-db-attachments-${process.pid}`,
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

const dbTest = hasPostgres ? test : test.skip

const fact = <T = Record<string, any>>(key: string): T => {
  const value = facts[key]
  if (value === undefined)
    throw new Error(`child produced no "${key}" facts (setupError: ${setupError})`)
  return value as T
}

const PINNED = '2020-01-01T00:00:00.000Z'

test('the scenarios ran at all', () => {
  if (!hasPostgres) {
    console.warn('No Postgres server binaries on this box; the auto-link DB scenarios did not run.')
    return
  }
  expect(setupError).toBe('')
  expect(Object.keys(facts).sort()).toEqual(['automation', 'columns', 'compactions', 'poller', 'scan', 'since'])
}, 60_000)

// --- migration 0019 ----------------------------------------------------------------

dbTest('0019 adds auto_link and auto_link_automations (not null, default false) and a nullable auto_link_since', () => {
  expect(fact('columns').columns).toEqual([
    { column_name: 'auto_link', data_type: 'boolean', is_nullable: 'NO', column_default: 'false' },
    { column_name: 'auto_link_automations', data_type: 'boolean', is_nullable: 'NO', column_default: 'false' },
    { column_name: 'auto_link_since', data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null },
  ])
})

dbTest('a user added through addUser, and a row inserted without the columns, start off', () => {
  const off = { autoLink: false, autoLinkAutomations: false, autoLinkSince: null }
  expect(fact('columns').added).toEqual(off)
  expect(fact('columns').legacy).toEqual(off)
})

// --- auto_link_since ---------------------------------------------------------------

dbTest('autoLinkAutomations alone does not switch auto-linking on or stamp anything', () => {
  expect(fact('since').automationsOnly).toEqual({ autoLink: false, autoLinkAutomations: true, since: null })
})

dbTest('off → on stamps auto_link_since with the database clock at that moment', () => {
  const on = fact('since').on
  expect(on.autoLink).toBe(true)
  const stamped = Date.parse(on.since)
  // The ISO string has milliseconds; the readings around it have microseconds.
  expect(stamped).toBeGreaterThanOrEqual(Math.floor(on.before))
  expect(stamped).toBeLessThanOrEqual(Math.ceil(on.after))
})

dbTest('autoLink: true while already on keeps the original stamp, as do other fields', () => {
  const f = fact('since')
  expect(f.onAgain).toBe(PINNED)
  expect(f.otherFields).toEqual({ since: PINNED, autoLink: true, autoLinkAutomations: false })
})

dbTest('switching off keeps the stamp; switching on again restamps it', () => {
  const f = fact('since')
  expect(f.off).toEqual({ autoLink: false, since: PINNED })
  expect(f.offKeeps).toBe(PINNED)
  expect(f.reOn).not.toBeNull()
  expect(Date.parse(f.reOn)).toBeGreaterThan(Date.parse(PINNED))
  expect(Date.parse(f.reOn)).toBeGreaterThanOrEqual(Math.floor(f.on.before))
})

dbTest('on with no stamp (a hand edit) is stamped by the next switch-on', () => {
  expect(fact('since').healed).not.toBeNull()
})

dbTest('two switch-ons racing from off agree on one stamp', () => {
  const f = fact('since')
  expect(f.raced[0]).not.toBeNull()
  expect(f.raced[0]).toBe(f.raced[1])
  expect(f.racedStored).toBe(f.raced[0])
})

// --- listSessionsAfter -----------------------------------------------------------

dbTest('a watermark taken from a row (ms precision) does not return that row again', () => {
  const f = fact('scan')
  expect(f.first).toEqual({ id: f.ids[1], createdAt: '2026-03-01T10:00:00.123Z', title: 'micro', projectId: true })
  expect(f.again).toEqual([])
})

dbTest('rows in one millisecond, walked one or two at a time, each come back exactly once, in (ms, id) order', () => {
  const f = fact('scan')
  const expected = [11, 12, 13, 14, 15].map((n) => f.ids[n])
  expect(f.sameMsBy1).toEqual(expected)
  expect(f.sameMsBy2).toEqual(expected)
})

dbTest('a watermark at the truncated millisecond returns only what sorts after its id', () => {
  const f = fact('scan')
  expect(f.fromMiddle).toEqual([13, 14, 15].map((n) => f.ids[n]))
})

dbTest('`until` is inclusive: a row at exactly `until` is in, one microsecond later is not yet', () => {
  const f = fact('scan')
  expect(f.untilExact).toEqual([f.ids[21]])
  expect(f.untilBefore).toEqual([])
})

// A and B share a millisecond: A (id 32) at .000000 is inside `until`, B (id 31)
// at .000700 is not yet. The order and watermark key is (millisecond, id), so B
// sorts BEFORE A. A first call that returned [A] would set the watermark to
// (.000, 32), which already covers B's (.000, 31), and B would never come back.
// So the sound answer to the first call is [] with the watermark left where it
// was; once `until` passes B, the call returns [B, A], each exactly once.
dbTest('a millisecond straddling `until` waits whole: [] first, then [B, A] once, then nothing', () => {
  const f = fact('scan')
  const B = f.ids[31]
  const A = f.ids[32]
  for (const run of [f.straddle.by10, f.straddle.by1]) {
    // untils: .000, .001 (the first Date past .000700), +30 s, much later.
    expect(run.perUntil).toEqual([[], [B, A], [], []])
    expect(run.marks[0]).toEqual(f.fromD)
    expect(run.marks[1]).toEqual({ createdAt: '2026-03-01T13:00:00.000Z', id: A })
  }
})

dbTest('settled rows ahead of the first unsettled one still come on the first look, at limits 1 and 2', () => {
  const f = fact('scan')
  const [r39, r40, r41, r42] = [39, 40, 41, 42].map((n) => f.ids[n])
  for (const run of [f.ahead.by1, f.ahead.by2, f.ahead.by10]) {
    // 42 is settled too, but sorts after 41, which is not: it waits with 41.
    expect(run.perUntil).toEqual([[r39, r40], [r41, r42], []])
    expect(run.marks[0]).toEqual({ createdAt: '2026-03-01T14:00:00.000Z', id: r40 })
  }
})

// --- where a session came from -----------------------------------------------------

dbTest('automationSessionIds: exactly the given sessions some run names, whatever its status', () => {
  const f = fact('automation')
  expect(f.ids).toEqual(f.expectedIds)
  expect(f.none).toEqual([])
})

dbTest('openAutomationDispatches: dispatching runs with no session from the last hour, with their project', () => {
  expect(fact('automation').open).toEqual([
    { project: 'p1', isDate: true },
    { project: 'p2', isDate: true },
  ])
})

// --- compactions ---------------------------------------------------------------------

dbTest('listFinishedCompactionsAfter: succeeded only, result still there, (ms, id) order, joined fields', () => {
  const f = fact('compactions')
  expect(f.all).toEqual([
    {
      id: f.ids.C1,
      sourceSessionId: f.ids.src,
      sourceTitle: 'Source',
      resultSessionId: f.ids.res1,
      resultProjectId: true,
      resultTitle: 'Result one',
      resultCreatedAt: '2026-05-01T01:00:00.250Z',
      finishedAt: '2026-05-01T02:00:05.123Z',
    },
    {
      id: f.ids.C2,
      sourceSessionId: f.ids.src,
      sourceTitle: 'Source',
      resultSessionId: f.ids.res2,
      resultProjectId: true,
      resultTitle: 'Result two',
      resultCreatedAt: '2026-05-01T02:00:00.000Z',
      finishedAt: '2026-05-01T02:00:05.123Z',
    },
  ])
})

dbTest('listFinishedCompactionsAfter: a watermark from a row returns neither it nor anything before it', () => {
  const f = fact('compactions')
  expect(f.afterFirst).toEqual([f.ids.C2])
  expect(f.afterLast).toEqual([])
  expect(f.untilBefore).toEqual([])
})

// The compaction twin of the sessions straddle, on finished_at: C12 at .000000
// is inside `until`, C11 at .000700 is not yet, and C11 sorts first in the
// (millisecond, id) key, so returning [C12] first would skip C11 forever.
dbTest('listFinishedCompactionsAfter: a straddling millisecond waits whole: [] first, then [C11, C12] once', () => {
  const f = fact('compactions')
  for (const run of [f.straddle.by10, f.straddle.by1]) {
    expect(run.perUntil).toEqual([[], [f.ids.C11, f.ids.C12], [], []])
    expect(run.marks[0]).toEqual(f.fromS)
    expect(run.marks[1]).toEqual({ finishedAt: '2026-05-02T01:00:00.000Z', id: f.ids.C12 })
  }
})

dbTest('listFinishedCompactionsAfter: settled rows ahead of the first unsettled one still come, at limits 1 and 2', () => {
  const f = fact('compactions')
  for (const run of [f.ahead.by1, f.ahead.by2, f.ahead.by10]) {
    expect(run.perUntil).toEqual([[f.ids.C19, f.ids.C20], [f.ids.C21, f.ids.C22], []])
    expect(run.marks[0]).toEqual({ finishedAt: '2026-05-03T01:00:00.000Z', id: f.ids.C20 })
  }
})

dbTest('findCompactionByResult: the succeeded compaction; null for failed, running, a source, or unknown', () => {
  const f = fact('compactions')
  expect(f.found).toEqual({ id: f.ids.C1, sourceSessionId: f.ids.src, resultSessionId: f.ids.res1, sourceTitle: 'Source' })
  expect(f.foundFailed).toBeNull()
  expect(f.foundRunning).toBeNull()
  expect(f.foundSource).toBeNull()
  expect(f.foundUnknown).toBeNull()
})

// --- the poller row ----------------------------------------------------------------

dbTest('a poller row from before the watermarks reads with them null and keeps lastUpdateId', () => {
  const f = fact('poller')
  expect(f.read).toEqual({
    botId: 4242,
    lastUpdateId: 41,
    state: 'running',
    detail: null,
    heartbeatAt: '2026-01-01T00:00:00.000Z',
    allowlistSnapshot: [1, 2],
    sessionWatermark: null,
    compactionWatermark: null,
  })
  const watermark = { createdAt: '2026-01-02T00:00:00.000Z', id: '00000000-0000-0000-0000-000000000000' }
  expect(f.written).toEqual({ lastUpdateId: 41, sessionWatermark: watermark, allowlistSnapshot: [1, 2] })
  expect(f.reread).toEqual({ lastUpdateId: 41, sessionWatermark: watermark, compactionWatermark: null })
})

dbTest('a malformed watermark reads as null without losing the rest of the row', () => {
  expect(fact('poller').bad).toEqual({
    lastUpdateId: 41,
    botId: 4242,
    sessionWatermark: { createdAt: '2026-01-02T00:00:00.000Z', id: '00000000-0000-0000-0000-000000000000' },
    compactionWatermark: null,
  })
})
