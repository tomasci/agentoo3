// The auto-link feature's SQL against the throwaway Postgres its parent
// (telegram-autolink-db.test.ts) started: migration 0019's columns,
// bindings.updateUser's auto_link_since stamp, new-sessions.ts's five reads
// (with timestamps written at microsecond precision on purpose, since a JS Date
// has only milliseconds), and the poller state's watermarks on a row stored
// before they existed. Prints what happened as JSON; every assertion lives in
// the parent. Same child/parent split as telegram-bindings-db-child.ts.

import { mock } from 'bun:test'
import { assertDisposableTestDb } from './disposable-db-guard'

await assertDisposableTestDb()

mock.module('bullmq', () => ({
  Queue: class {
    async add() {
      return { id: 'job' }
    }
    async upsertJobScheduler() {}
    async setGlobalConcurrency() {}
    async close() {}
  },
  Worker: class {
    on() {
      return this
    }
    async close() {}
  },
}))

mock.module('ioredis', () => {
  class FakeRedis {
    on() {
      return this
    }
    async publish() {
      return 0
    }
    async quit() {}
    disconnect() {}
  }
  return { default: FakeRedis, Redis: FakeRedis }
})

const { randomUUID } = await import('node:crypto')
const { eq, sql } = await import('drizzle-orm')
const { closeDb, db } = await import('@/db/client')
const { automationRuns, automations, projects, sessions, systemSettings } = await import('@/db/schema')
const bindings = await import('@/features/telegram/bindings')
const newSessions = await import('@/features/telegram/new-sessions')
const settings = await import('@/features/telegram/settings')

const facts: Record<string, unknown> = {}
const NIL = '00000000-0000-0000-0000-000000000000'

async function newProject(name = 'tg'): Promise<string> {
  const [row] = await db
    .insert(projects)
    .values({ name, slug: `${name}-${randomUUID().slice(0, 8)}`, source: 'empty', status: 'ready' })
    .returning()
  if (!row) throw new Error('no project row')
  return row.id
}

/** A session with an exact created_at, microseconds included (a literal, so
 * nothing on the way rounds it to a JS Date). */
async function sessionAt(projectId: string, id: string, createdAt: string, title: string | null = null) {
  await db.execute(
    sql`insert into sessions (id, project_id, orchestrator, title, created_at)
        values (${id}::uuid, ${projectId}::uuid, 'orchestrator', ${title}, ${createdAt}::timestamptz)`,
  )
  return id
}

/** Walks listSessionsAfter `limit` rows at a time from `from`, the way the scan
 * does (the next watermark is the last row's Date and id), until it comes back
 * empty or `maxSteps` is reached. */
async function walk(
  from: { createdAt: string; id: string },
  until: Date,
  limit: number,
  maxSteps = 50,
): Promise<string[]> {
  const seen: string[] = []
  let at = from
  for (let i = 0; i < maxSteps; i += 1) {
    const batch = await newSessions.listSessionsAfter(at, until, limit)
    if (batch.length === 0) break
    seen.push(...batch.map((s) => s.id))
    const last = batch[batch.length - 1]
    if (!last) break
    at = { createdAt: last.createdAt.toISOString(), id: last.id }
  }
  return seen
}

/**
 * The poller's view of a scan over time: for each `until` in turn, calls `list`
 * `limit` rows at a time from the current watermark (moved to the last row
 * returned, at the ms precision of a Date, as autolink.ts does) until a call
 * comes back empty. Records the ids returned under each `until` and the
 * watermark left after it, so a test can see both what came back and that the
 * watermark did not move past a row it had not returned.
 */
async function poll<Row extends { id: string }, Mark>(
  list: (after: Mark, until: Date, limit: number) => Promise<Row[]>,
  markOf: (row: Row) => Mark,
  from: Mark,
  untils: Date[],
  limit: number,
  maxSteps = 50,
): Promise<{ perUntil: string[][]; marks: Mark[] }> {
  const perUntil: string[][] = []
  const marks: Mark[] = []
  let at = from
  for (const until of untils) {
    const seen: string[] = []
    for (let i = 0; i < maxSteps; i += 1) {
      const batch = await list(at, until, limit)
      const last = batch[batch.length - 1]
      if (!last) break
      seen.push(...batch.map((row) => row.id))
      at = markOf(last)
    }
    perUntil.push(seen)
    marks.push(at)
  }
  return { perUntil, marks }
}

const sessionMark = (s: { createdAt: Date; id: string }) => ({ createdAt: s.createdAt.toISOString(), id: s.id })
const compactionMark = (c: { finishedAt: Date; id: string }) => ({ finishedAt: c.finishedAt.toISOString(), id: c.id })

const uuid = (n: number, prefix = 'a') => `${prefix.repeat(8)}-0000-4000-8000-${String(n).padStart(12, '0')}`

async function main() {
  // --- 1. migration 0019 -------------------------------------------------------
  {
    const columns = await db.execute(sql`
      select column_name, data_type, is_nullable, column_default
        from information_schema.columns
       where table_name = 'telegram_users' and column_name like 'auto_link%'
       order by column_name`)
    const added = await bindings.addUser({ telegramUserId: 1001 })
    // A row as it was before 0019 (inserted without the new columns) gets the defaults.
    await db.execute(sql`insert into telegram_users (telegram_user_id) values (1002)`)
    const legacy = await bindings.getUser(1002)
    facts.columns = {
      columns: [...columns].map((c) => ({ ...c })),
      added: { autoLink: added.autoLink, autoLinkAutomations: added.autoLinkAutomations, autoLinkSince: added.autoLinkSince },
      legacy: legacy && { autoLink: legacy.autoLink, autoLinkAutomations: legacy.autoLinkAutomations, autoLinkSince: legacy.autoLinkSince },
    }
  }

  // --- 2. updateUser and auto_link_since ----------------------------------------
  {
    const id = 2001
    await bindings.addUser({ telegramUserId: id })
    const stamp = async () => (await bindings.getUser(id))?.autoLinkSince?.toISOString() ?? null
    const dbNow = async () => {
      const [row] = await db.execute<{ ms: string }>(sql`select (extract(epoch from now()) * 1000)::text as ms`)
      return Number(row?.ms)
    }

    const automationsOnly = await bindings.updateUser(id, { autoLinkAutomations: true })
    const before = await dbNow()
    const on = await bindings.updateUser(id, { autoLink: true })
    const after = await dbNow()
    // Pinned to a recognisable value, so a restamp is visible.
    await db.execute(sql`update telegram_users set auto_link_since = '2020-01-01T00:00:00Z' where telegram_user_id = ${id}`)
    const onAgain = await bindings.updateUser(id, { autoLink: true })
    const otherFields = await bindings.updateUser(id, { label: 'x', defaultMode: 'qa', autoLinkAutomations: false })
    const off = await bindings.updateUser(id, { autoLink: false })
    const offKeeps = await stamp()
    const reOn = await bindings.updateUser(id, { autoLink: true })

    // On with no stamp (a hand edit) is stamped by the next switch-on.
    await db.execute(sql`update telegram_users set auto_link = true, auto_link_since = null where telegram_user_id = ${id}`)
    const healed = await bindings.updateUser(id, { autoLink: true })

    // Two switch-ons racing from off: both must answer the same stamp.
    await bindings.updateUser(id, { autoLink: false })
    await db.execute(sql`update telegram_users set auto_link_since = null where telegram_user_id = ${id}`)
    const raced = await Promise.all([
      bindings.updateUser(id, { autoLink: true }),
      bindings.updateUser(id, { autoLink: true }),
    ])

    facts.since = {
      automationsOnly: { autoLink: automationsOnly?.autoLink, autoLinkAutomations: automationsOnly?.autoLinkAutomations, since: automationsOnly?.autoLinkSince ?? null },
      on: { autoLink: on?.autoLink, since: on?.autoLinkSince?.toISOString() ?? null, before, after },
      onAgain: onAgain?.autoLinkSince?.toISOString() ?? null,
      otherFields: { since: otherFields?.autoLinkSince?.toISOString() ?? null, autoLink: otherFields?.autoLink, autoLinkAutomations: otherFields?.autoLinkAutomations },
      off: { autoLink: off?.autoLink, since: off?.autoLinkSince?.toISOString() ?? null },
      offKeeps,
      reOn: reOn?.autoLinkSince?.toISOString() ?? null,
      healed: healed?.autoLinkSince?.toISOString() ?? null,
      raced: raced.map((r) => r?.autoLinkSince?.toISOString() ?? null),
      racedStored: await stamp(),
    }
  }

  // --- 3. listSessionsAfter at microsecond precision ----------------------------
  {
    const p = await newProject('scan')
    const far = new Date('2030-01-01T00:00:00Z')

    // (a) The row a watermark was taken from is not returned again.
    await sessionAt(p, uuid(1), '2026-03-01T10:00:00.123456Z', 'micro')
    const [first] = await newSessions.listSessionsAfter({ createdAt: '2026-03-01T10:00:00.000Z', id: NIL }, far, 1)
    const again = first
      ? await newSessions.listSessionsAfter({ createdAt: first.createdAt.toISOString(), id: first.id }, new Date('2026-03-01T10:00:01Z'), 10)
      : null

    // (b) Three rows in one millisecond, ids in the opposite order to their
    // microseconds, then the next millisecond: walked one at a time, each once.
    await sessionAt(p, uuid(13), '2026-03-01T11:00:00.500100Z')
    await sessionAt(p, uuid(12), '2026-03-01T11:00:00.500500Z')
    await sessionAt(p, uuid(11), '2026-03-01T11:00:00.500900Z')
    await sessionAt(p, uuid(14), '2026-03-01T11:00:00.501000Z')
    await sessionAt(p, uuid(15), '2026-03-01T11:00:00.501999Z')
    const from = { createdAt: '2026-03-01T11:00:00.000Z', id: NIL }
    const until = new Date('2026-03-01T11:00:01Z')
    const sameMsBy1 = await walk(from, until, 1)
    const sameMsBy2 = await walk(from, until, 2)
    // A watermark at the truncated millisecond with the middle id: only what sorts after it.
    const fromMiddle = await newSessions.listSessionsAfter({ createdAt: '2026-03-01T11:00:00.500Z', id: uuid(12) }, until, 10)

    // (c) `until`: a row is left alone until the boundary has passed it.
    await sessionAt(p, uuid(21), '2026-03-01T12:00:00.000000Z')
    await sessionAt(p, uuid(22), '2026-03-01T12:00:00.000001Z')
    const fromC = { createdAt: '2026-03-01T11:59:59.000Z', id: NIL }
    const untilExact = await newSessions.listSessionsAfter(fromC, new Date('2026-03-01T12:00:00.000Z'), 10)
    const untilBefore = await newSessions.listSessionsAfter(fromC, new Date('2026-03-01T11:59:59.999Z'), 10)

    // (d) The same millisecond straddling `until`: A (id 32) at .000000 is
    // inside it, B (id 31) at .000700 is not yet. The scan's order and watermark
    // key is (millisecond, id), so B sorts BEFORE A. Returning A first would put
    // the watermark at (.000, 32), which already covers B's key (.000, 31): B
    // would be skipped forever. So the first look returns nothing and leaves the
    // watermark where it was; once `until` passes B, both come, B then A.
    await sessionAt(p, uuid(32), '2026-03-01T13:00:00.000000Z', 'exact')
    await sessionAt(p, uuid(31), '2026-03-01T13:00:00.000700Z', 'later in the ms')
    const fromD = { createdAt: '2026-03-01T12:59:59.000Z', id: NIL }
    // .001 is the first `until` a Date can express that is past .000700.
    const untilsD = ['13:00:00.000', '13:00:00.001', '13:00:30.000', '23:00:00.000'].map((t) => new Date(`2026-03-01T${t}Z`))
    const straddle = {
      by10: await poll(newSessions.listSessionsAfter, sessionMark, fromD, untilsD, 10),
      by1: await poll(newSessions.listSessionsAfter, sessionMark, fromD, untilsD, 1),
    }

    // (e) A settled row ahead of a straddling pair is still returned on the
    // first look: the cut is at the first unsettled row, not the whole
    // millisecond. 39 is in the millisecond before; 40 (.000000) sorts before
    // 41 (.000700, not yet settled); 42 (.000000) is settled but sorts after 41,
    // so it waits with it.
    await sessionAt(p, uuid(39), '2026-03-01T13:59:59.999999Z')
    await sessionAt(p, uuid(40), '2026-03-01T14:00:00.000000Z')
    await sessionAt(p, uuid(41), '2026-03-01T14:00:00.000700Z')
    await sessionAt(p, uuid(42), '2026-03-01T14:00:00.000000Z')
    const fromE = { createdAt: '2026-03-01T13:59:59.000Z', id: NIL }
    const untilsE = ['14:00:00.000', '14:00:00.001', '23:00:00.000'].map((t) => new Date(`2026-03-01T${t}Z`))
    const ahead = {
      by1: await poll(newSessions.listSessionsAfter, sessionMark, fromE, untilsE, 1),
      by2: await poll(newSessions.listSessionsAfter, sessionMark, fromE, untilsE, 2),
      by10: await poll(newSessions.listSessionsAfter, sessionMark, fromE, untilsE, 10),
    }

    facts.scan = {
      first: first && { id: first.id, createdAt: first.createdAt.toISOString(), title: first.title, projectId: first.projectId === p },
      again: again?.map((s) => s.id) ?? null,
      sameMsBy1,
      sameMsBy2,
      fromMiddle: fromMiddle.map((s) => s.id),
      untilExact: untilExact.map((s) => s.id),
      untilBefore: untilBefore.map((s) => s.id),
      straddle,
      fromD,
      ahead,
      fromE,
      ids: Object.fromEntries([1, 11, 12, 13, 14, 15, 21, 22, 31, 32, 39, 40, 41, 42].map((n) => [n, uuid(n)])),
    }
  }

  // --- 4. automationSessionIds and openAutomationDispatches --------------------
  {
    const p1 = await newProject('auto1')
    const p2 = await newProject('auto2')
    const [a1] = await db.insert(automations).values({ projectId: p1, name: 'n', prompt: 'p', cron: '0 * * * *', timezone: 'UTC', orchestrator: 'orchestrator' }).returning()
    const [a2] = await db.insert(automations).values({ projectId: p2, name: 'n', prompt: 'p', cron: '0 * * * *', timezone: 'UTC', orchestrator: 'orchestrator' }).returning()
    if (!a1 || !a2) throw new Error('no automation rows')
    const autoSession = await sessionAt(p1, uuid(1, 'b'), '2026-04-01T00:00:00Z')
    const plainSession = await sessionAt(p1, uuid(2, 'b'), '2026-04-01T00:00:01Z')
    const failedRunSession = await sessionAt(p2, uuid(3, 'b'), '2026-04-01T00:00:02Z')
    const run = (automationId: string, minute: number, p: Partial<typeof automationRuns.$inferInsert>) =>
      db.insert(automationRuns).values({ automationId, scheduledFor: new Date(Date.UTC(2026, 3, 1, 0, minute)), prompt: 'p', ...p })
    await run(a1.id, 1, { sessionId: autoSession, status: 'dispatched' })
    await run(a2.id, 2, { sessionId: failedRunSession, status: 'failed' })
    // Open: dispatching with no session, started just now (default now()).
    await run(a1.id, 3, { status: 'dispatching' })
    // Not open: dispatching but the session is recorded; dispatched; failed; older than an hour.
    await run(a2.id, 4, { status: 'dispatching', sessionId: plainSession })
    await run(a2.id, 5, { status: 'dispatched' })
    await run(a2.id, 6, { status: 'failed' })
    await run(a2.id, 7, { status: 'dispatching', startedAt: new Date(Date.now() - 2 * 3_600_000) })
    await run(a2.id, 8, { status: 'dispatching', startedAt: new Date(Date.now() - 30 * 60_000) })

    const ids = await newSessions.automationSessionIds([autoSession, plainSession, failedRunSession, uuid(99, 'b')])
    const none = await newSessions.automationSessionIds([])
    const open = await newSessions.openAutomationDispatches()
    facts.automation = {
      ids: [...ids].sort(),
      expectedIds: [autoSession, failedRunSession, plainSession].sort(),
      none: [...none],
      open: open.map((o) => ({ project: o.projectId === p1 ? 'p1' : o.projectId === p2 ? 'p2' : 'other', isDate: o.startedAt instanceof Date })).sort((a, b) => a.project.localeCompare(b.project)),
    }
  }

  // --- 5. listFinishedCompactionsAfter and findCompactionByResult ----------------
  {
    const p = await newProject('compact')
    const src = await sessionAt(p, uuid(1, 'c'), '2026-05-01T00:00:00Z', 'Source')
    const res1 = await sessionAt(p, uuid(2, 'c'), '2026-05-01T01:00:00.250750Z', 'Result one')
    const res2 = await sessionAt(p, uuid(3, 'c'), '2026-05-01T02:00:00Z', 'Result two')
    const resFailed = await sessionAt(p, uuid(4, 'c'), '2026-05-01T03:00:00Z', 'Failed one')
    const resRunning = await sessionAt(p, uuid(5, 'c'), '2026-05-01T03:30:00Z', 'Running one')
    const resDeleted = await sessionAt(p, uuid(6, 'c'), '2026-05-01T03:40:00Z', 'Deleted')
    const insert = (id: string, p2: { result: string | null; status: 'succeeded' | 'failed' | 'running' | 'pending'; finishedAt: string | null }) =>
      db.execute(sql`insert into session_compactions (id, source_session_id, result_session_id, status, finished_at)
                     values (${id}::uuid, ${src}::uuid, ${p2.result}::uuid, ${p2.status}, ${p2.finishedAt}::timestamptz)`)
    const C = (n: number) => uuid(n, 'd')
    await insert(C(2), { result: res2, status: 'succeeded', finishedAt: '2026-05-01T02:00:05.123999Z' })
    await insert(C(1), { result: res1, status: 'succeeded', finishedAt: '2026-05-01T02:00:05.123100Z' })
    await insert(C(3), { result: resFailed, status: 'failed', finishedAt: '2026-05-01T03:00:05Z' })
    await insert(C(4), { result: resRunning, status: 'running', finishedAt: null })
    await insert(C(5), { result: resDeleted, status: 'succeeded', finishedAt: '2026-05-01T03:40:05Z' })
    await db.delete(sessions).where(eq(sessions.id, resDeleted))

    const from = { finishedAt: '2026-05-01T00:00:00.000Z', id: NIL }
    const all = await newSessions.listFinishedCompactionsAfter(from, new Date('2026-05-01T23:00:00Z'), 10)
    const firstOne = all[0]
    const afterFirst = firstOne
      ? await newSessions.listFinishedCompactionsAfter({ finishedAt: firstOne.finishedAt.toISOString(), id: firstOne.id }, new Date('2026-05-01T23:00:00Z'), 10)
      : null
    const lastOne = all[all.length - 1]
    const afterLast = lastOne
      ? await newSessions.listFinishedCompactionsAfter({ finishedAt: lastOne.finishedAt.toISOString(), id: lastOne.id }, new Date('2026-05-01T23:00:00Z'), 10)
      : null
    const untilBefore = await newSessions.listFinishedCompactionsAfter(from, new Date('2026-05-01T02:00:05.123Z'), 10)

    // The same millisecond straddling `until`, as for sessions: C(12) at
    // .000000 is inside it, C(11) at .000700 is not yet, and C(11) sorts first
    // in the (millisecond, id) key. Returning C(12) alone would put the
    // watermark past C(11) for good, so nothing comes until both can, C(11) first.
    const res11 = await sessionAt(p, uuid(11, 'c'), '2026-05-02T00:00:00Z')
    const res12 = await sessionAt(p, uuid(12, 'c'), '2026-05-02T00:00:01Z')
    await insert(C(12), { result: res12, status: 'succeeded', finishedAt: '2026-05-02T01:00:00.000000Z' })
    await insert(C(11), { result: res11, status: 'succeeded', finishedAt: '2026-05-02T01:00:00.000700Z' })
    const fromS = { finishedAt: '2026-05-02T00:59:59.000Z', id: NIL }
    const untilsS = ['01:00:00.000', '01:00:00.001', '01:00:30.000', '23:00:00.000'].map((t) => new Date(`2026-05-02T${t}Z`))
    const straddle = {
      by10: await poll(newSessions.listFinishedCompactionsAfter, compactionMark, fromS, untilsS, 10),
      by1: await poll(newSessions.listFinishedCompactionsAfter, compactionMark, fromS, untilsS, 1),
    }

    // A settled compaction ahead of a straddling pair still comes on the first
    // look (same layout as sessions (e)): C(19) the ms before, C(20) .000000,
    // C(21) .000700 (unsettled), C(22) .000000 behind it.
    const resAhead = (n: number) => sessionAt(p, uuid(n, 'c'), '2026-05-03T00:00:00Z')
    await insert(C(19), { result: await resAhead(19), status: 'succeeded', finishedAt: '2026-05-03T00:59:59.999999Z' })
    await insert(C(20), { result: await resAhead(20), status: 'succeeded', finishedAt: '2026-05-03T01:00:00.000000Z' })
    await insert(C(21), { result: await resAhead(21), status: 'succeeded', finishedAt: '2026-05-03T01:00:00.000700Z' })
    await insert(C(22), { result: await resAhead(22), status: 'succeeded', finishedAt: '2026-05-03T01:00:00.000000Z' })
    const fromA = { finishedAt: '2026-05-03T00:59:59.000Z', id: NIL }
    const untilsA = ['01:00:00.000', '01:00:00.001', '23:00:00.000'].map((t) => new Date(`2026-05-03T${t}Z`))
    const ahead = {
      by1: await poll(newSessions.listFinishedCompactionsAfter, compactionMark, fromA, untilsA, 1),
      by2: await poll(newSessions.listFinishedCompactionsAfter, compactionMark, fromA, untilsA, 2),
      by10: await poll(newSessions.listFinishedCompactionsAfter, compactionMark, fromA, untilsA, 10),
    }

    const found = await newSessions.findCompactionByResult(res1)
    facts.compactions = {
      all: all.map((c) => ({ ...c, resultProjectId: c.resultProjectId === p, resultCreatedAt: c.resultCreatedAt.toISOString(), finishedAt: c.finishedAt.toISOString() })),
      afterFirst: afterFirst?.map((c) => c.id) ?? null,
      afterLast: afterLast?.map((c) => c.id) ?? null,
      untilBefore: untilBefore.map((c) => c.id),
      found: found && { id: found.id, sourceSessionId: found.sourceSessionId, resultSessionId: found.resultSessionId, sourceTitle: found.sourceTitle },
      foundFailed: await newSessions.findCompactionByResult(resFailed),
      foundRunning: await newSessions.findCompactionByResult(resRunning),
      foundSource: await newSessions.findCompactionByResult(src),
      foundUnknown: await newSessions.findCompactionByResult(uuid(77, 'c')),
      straddle,
      fromS,
      ahead,
      fromA,
      ids: { src, res1, res2, C1: C(1), C2: C(2), C11: C(11), C12: C(12), C19: C(19), C20: C(20), C21: C(21), C22: C(22) },
    }
  }

  // --- 6. a poller row from before the watermarks ---------------------------------
  {
    const legacy = {
      botId: 4242,
      lastUpdateId: 41,
      state: 'running',
      detail: null,
      heartbeatAt: '2026-01-01T00:00:00.000Z',
      allowlistSnapshot: [1, 2],
    }
    await db.insert(systemSettings).values({ key: settings.TELEGRAM_POLLER_KEY, value: legacy })
    const read = await settings.readPollerState()
    const written = await settings.writePollerState({
      sessionWatermark: { createdAt: '2026-01-02T00:00:00.000Z', id: NIL },
    })
    const reread = await settings.readPollerState()
    // A watermark gone bad reads as null without losing the rest of the row.
    await db.execute(sql`update system_settings set value = jsonb_set(value, '{compactionWatermark}', '{"finishedAt":"yesterday","id":"x"}'::jsonb) where key = ${settings.TELEGRAM_POLLER_KEY}`)
    const bad = await settings.readPollerState()
    facts.poller = {
      read,
      written: { lastUpdateId: written.lastUpdateId, sessionWatermark: written.sessionWatermark, allowlistSnapshot: written.allowlistSnapshot },
      reread: reread && { lastUpdateId: reread.lastUpdateId, sessionWatermark: reread.sessionWatermark, compactionWatermark: reread.compactionWatermark },
      bad: bad && { lastUpdateId: bad.lastUpdateId, botId: bad.botId, sessionWatermark: bad.sessionWatermark, compactionWatermark: bad.compactionWatermark },
    }
  }

  process.stdout.write(`__FACTS__${JSON.stringify(facts)}\n`)
}

main()
  .then(async () => {
    await closeDb()
    process.exit(0)
  })
  .catch(async (error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    process.stdout.write(`__ERROR__${detail}\n`)
    await closeDb().catch(() => {})
    process.exit(1)
  })
