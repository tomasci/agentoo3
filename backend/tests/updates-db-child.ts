// Runs every database-backed scenario for the update check once, against the
// throwaway cluster its parent (updates-db.test.ts) started, and prints what
// happened as JSON — the child/parent split notifications-db-child.ts uses,
// for the same reason: `@/env` parses process.env once, at first import, so
// DATABASE_URL and UPDATE_CHECK_URL have to be right before anything loads it.
//
// Real: Postgres, the migrations, the real createApp() (GET/POST /api/updates,
// the bell's GET /api/notifications and POST /api/notifications/read), and
// runUpdateCheck's own fetch — pointed by UPDATE_CHECK_URL at a local
// Bun.serve whose reply each section switches. Faked: BullMQ, ioredis and the
// Claude Agent SDK, exactly as notifications-db-child.ts fakes them.
//
// Test versions are built from the running VERSION (bumped on every commit),
// never hard-coded.

import { mock } from 'bun:test'
import { assertDisposableTestDb } from './disposable-db-guard'

// Before anything below can reach DATABASE_URL: refuse to run unless it is a
// throwaway cluster from pg-cluster.ts (see disposable-db-guard.ts).
await assertDisposableTestDb()

// --- the published version.json, stood in for by a local server --------------

type Reply = { status: number; body: string }
let reply: Reply = { status: 503, body: '' }
let hits = 0
const versionServer = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch() {
    hits++
    return new Response(reply.body, {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    })
  },
})
// A query token, as a private raw URL would carry, so a leak into lastError
// is detectable.
const URL_SECRET = 'child-url-secret'
process.env.UPDATE_CHECK_URL = `http://127.0.0.1:${versionServer.port}/version.json?token=${URL_SECRET}`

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
    async quit() {}
    disconnect() {}
  }
  return { default: FakeRedis, Redis: FakeRedis }
})

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: () => ({
    async *[Symbol.asyncIterator]() {},
  }),
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY: '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__',
}))

const { randomUUID } = await import('node:crypto')
const { inArray, sql } = await import('drizzle-orm')
const { closeDb, db } = await import('@/db/client')
const { librarySuggestions, projects, sessions, systemSettings } = await import('@/db/schema')
const { NOTIFICATIONS_READ_THROUGH_KEY } = await import('@/features/notifications/schema')
const { UPDATE_CHECK_KEY } = await import('@/features/updates/schema')
const { runUpdateCheck } = await import('@/features/updates/service')
const { processUpdateCheckJob } = await import('@/queue/update-check.worker')
const { logger } = await import('@/lib/logger')
const { parseVersion, VERSION } = await import('@/lib/version')
const { createApp } = await import('@/app')

const app = createApp()
const facts: Record<string, unknown> = {}

const parsed = parseVersion(VERSION)
if (!parsed) throw new Error(`the running VERSION ${VERSION} does not parse`)
const [MAJOR, MINOR, BUILD] = parsed
const NEWER = `${MAJOR}.${MINOR}.${BUILD + 1}`
const NEWER_2 = `${MAJOR}.${MINOR}.${BUILD + 2}`
const OLDER = BUILD > 0 ? `${MAJOR}.${MINOR}.${BUILD - 1}` : '0.0.0'
const versionBody = (v: string) => {
  const [major, minor, build] = v.split('.').map(Number)
  return JSON.stringify({ major, minor, build })
}
const serve = (status: number, body: string) => {
  reply = { status, body }
}

type Res = { status: number; body: Record<string, unknown> }
type Item = { source: string; id: string; at: string; unread: boolean; [k: string]: unknown }
type Feed = { items: Item[]; hasUnread: boolean; truncated: boolean }

async function request(method: string, path: string, body?: unknown): Promise<Res> {
  const res = await app.request(path, {
    method,
    ...(body !== undefined && {
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    }),
  })
  const text = await res.text()
  let parsedBody: unknown = {}
  try {
    parsedBody = text ? JSON.parse(text) : {}
  } catch {
    parsedBody = { raw: text }
  }
  return { status: res.status, body: parsedBody as Record<string, unknown> }
}

const getStatus = () => request('GET', '/api/updates')
const postCheck = () => request('POST', '/api/updates/check')
const getFeed = async () =>
  (await request('GET', '/api/notifications')) as { status: number; body: Feed }
const postRead = async (upTo: string) =>
  (await request('POST', '/api/notifications/read', { upTo })) as { status: number; body: Feed }
const updateItems = (feed: Feed) => feed.items.filter((i) => i.source === 'update')

async function storedUpdateCheck(): Promise<Record<string, unknown> | null> {
  const rows = (await db.execute(
    sql`select value from system_settings where key = ${UPDATE_CHECK_KEY}`,
  )) as unknown as { value: Record<string, unknown> }[]
  return rows[0]?.value ?? null
}

async function writeUpdateCheck(value: Record<string, unknown>): Promise<void> {
  await db
    .insert(systemSettings)
    .values({ key: UPDATE_CHECK_KEY, value })
    .onConflictDoUpdate({ target: systemSettings.key, set: { value } })
}

/** A raw jsonb literal, bypassing every schema — the only way to store a
 * malformed row (as notifications-db-child.ts's writeRawReadThrough). */
async function writeRawUpdateCheck(jsonLiteral: string): Promise<void> {
  await db.execute(
    sql`insert into system_settings (key, value) values (${UPDATE_CHECK_KEY}, ${jsonLiteral}::jsonb)
        on conflict (key) do update set value = excluded.value`,
  )
}

/** Every section starts from an empty bell and no update state. */
async function reset(): Promise<void> {
  await db
    .delete(systemSettings)
    .where(inArray(systemSettings.key, [UPDATE_CHECK_KEY, NOTIFICATIONS_READ_THROUGH_KEY]))
  await db.delete(sessions)
  await db.delete(librarySuggestions)
}

async function newProject(name: string): Promise<string> {
  const [row] = await db
    .insert(projects)
    .values({ name, slug: `${name}-${randomUUID().slice(0, 8)}`, source: 'empty', status: 'ready' })
    .returning()
  if (!row) throw new Error('no project row')
  return row.id
}

async function newSession(projectId: string, settledAt: Date): Promise<string> {
  const [row] = await db
    .insert(sessions)
    .values({ projectId, orchestrator: 'orchestrator', status: 'completed', settledAt })
    .returning()
  if (!row) throw new Error('no session row')
  return row.id
}

async function newSuggestion(createdAt: Date): Promise<string> {
  const [row] = await db
    .insert(librarySuggestions)
    .values({
      kind: 'agent',
      action: 'modify',
      name: `update-tie-${randomUUID().slice(0, 8)}`,
      title: 'A suggestion',
      rationale: 'r',
      proposed: {},
      status: 'pending',
      createdAt,
    })
    .returning()
  if (!row) throw new Error('no suggestion row')
  return row.id
}

/** A well-formed update_check value announcing `notifiedVersion` at `at`. */
const announcedRow = (notifiedVersion: string, at: Date, latestVersion = notifiedVersion) => ({
  lastCheckedAt: at.toISOString(),
  lastCheckOk: true,
  lastError: null,
  latestVersion,
  notifiedVersion,
  notifiedAt: at.toISOString(),
})

/** Every call to logger[level] while `fn` ran. */
async function capturing<T>(
  level: 'warn' | 'info',
  fn: () => Promise<T>,
): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = []
  const original = logger[level].bind(logger)
  logger[level] = ((...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  }) as (typeof logger)[typeof level]
  try {
    return { result: await fn(), lines }
  } finally {
    logger[level] = original
  }
}

/** One section's facts; an exception is recorded rather than ending the run,
 * so one broken section does not hide every other result. */
async function section(name: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    facts[name] = await fn()
  } catch (error) {
    facts[name] = {
      __error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    }
  }
}

async function main() {
  const projectId = await newProject('Updates')
  facts.versions = { VERSION, NEWER, NEWER_2, OLDER }

  // --- 1. nothing stored: GET is all nulls, the bell has no update item ------
  await section('noRow', async () => {
    await reset()
    const before = hits
    const status = await getStatus()
    const feed = await getFeed()
    return {
      status: status.status,
      body: status.body,
      feed: feed.body,
      // GET never contacts the network.
      fetched: hits - before,
    }
  })

  // --- 2. a newer release: POST /updates/check, the stored row, the bell -----
  await section('newer', async () => {
    await reset()
    serve(200, versionBody(NEWER))
    const before = hits
    const post = await postCheck()
    const fetched = hits - before
    const stored = await storedUpdateCheck()
    const get = await getStatus()
    const feed = await getFeed()
    return { post, fetched, stored, get, feed: feed.body }
  })

  // --- 3. a failing check after that: HTTP 500, then non-JSON, then wrong ---
  //     shape — each 200, recorded, and nothing learned is lost.
  await section('failures', async () => {
    const storedBefore = await storedUpdateCheck()
    const feedBefore = (await getFeed()).body
    const out: Record<string, unknown> = { storedBefore, feedBefore }
    for (const [name, status, body] of [
      ['http500', 500, `{"major":999,"minor":0,"build":0} body-secret`],
      ['notJson', 200, '<html>body-secret</html>'],
      ['malformedJson', 200, '{"major": 1, "minor":'],
      ['wrongShape', 200, JSON.stringify({ major: String(MAJOR), minor: MINOR, build: BUILD + 5 })],
      ['negative', 200, JSON.stringify({ major: MAJOR, minor: MINOR, build: -1 })],
      ['float', 200, JSON.stringify({ major: MAJOR, minor: MINOR, build: BUILD + 1.5 })],
      ['missingField', 200, JSON.stringify({ major: MAJOR + 1, minor: 0 })],
    ] as const) {
      serve(status, body)
      const post = await postCheck()
      out[name] = { post, stored: await storedUpdateCheck(), feed: (await getFeed()).body }
    }
    return out
  })

  // --- 4. a network error, by URL (port 1 refuses): same rules --------------
  await section('networkError', async () => {
    const before = await storedUpdateCheck()
    const status = await runUpdateCheck({
      reason: 'scheduled',
      url: 'http://127.0.0.1:1/version.json',
    })
    return { status, before, after: await storedUpdateCheck() }
  })

  // --- 5. read watermark: mark read, same version again stays read, a newer --
  //     one re-lights.
  await section('readFlow', async () => {
    await reset()
    serve(200, versionBody(NEWER))
    await postCheck()
    const unreadFeed = (await getFeed()).body
    const item = updateItems(unreadFeed)[0]
    if (!item) throw new Error('no update item to mark read')
    const markRead = await postRead(item.at)
    const storedAfterRead = await storedUpdateCheck()

    await Bun.sleep(5) // a later check lands in a later millisecond
    await postCheck() // the same version again
    const storedAfterRepeat = await storedUpdateCheck()
    const afterRepeat = (await getFeed()).body

    await Bun.sleep(5)
    serve(200, versionBody(NEWER_2))
    await postCheck()
    const storedAfterNewer = await storedUpdateCheck()
    const afterNewer = (await getFeed()).body
    return {
      unreadFeed,
      markRead: markRead.body,
      storedAfterRead,
      storedAfterRepeat,
      afterRepeat,
      storedAfterNewer,
      afterNewer,
    }
  })

  // --- 6. an upgraded install: the stored announcement is <= VERSION ---------
  await section('upgraded', async () => {
    await reset()
    const at = new Date(Date.now() - 60_000)
    await writeUpdateCheck(announcedRow(VERSION, at))
    const equal = { status: (await getStatus()).body, feed: (await getFeed()).body }

    await writeUpdateCheck(announcedRow(OLDER, at, OLDER))
    const older = { status: (await getStatus()).body, feed: (await getFeed()).body }

    // Announced version since installed, but a newer latest already recorded:
    // still no bell item (nothing announced it yet), but the status says so.
    await writeUpdateCheck(announcedRow(VERSION, at, NEWER))
    const latestNewer = { status: (await getStatus()).body, feed: (await getFeed()).body }

    // ...and the next check that sees it announces it.
    serve(200, versionBody(NEWER))
    await postCheck()
    const afterCheck = { stored: await storedUpdateCheck(), feed: (await getFeed()).body }
    return { equal, older, latestNewer, afterCheck }
  })

  // --- 7. exact-millisecond tie: session, then suggestion, then update -------
  await section('tie', async () => {
    await reset()
    const T = new Date(Date.now() - 10 * 60_000)
    const sessionId = await newSession(projectId, T)
    const suggestionId = await newSuggestion(T)
    await writeUpdateCheck(announcedRow(NEWER, T))
    const feed = (await getFeed()).body
    return {
      sessionId,
      suggestionId,
      T: T.toISOString(),
      order: feed.items.map((i) => [i.source, i.id, i.at]),
    }
  })

  // --- 8. the 50-item cap counts the update item --------------------------
  await section('cap', async () => {
    const now = Date.now()
    const seed = async (count: number, offsetMs: number) => {
      const rows = []
      for (let i = 0; i < count; i++) {
        rows.push({
          projectId,
          orchestrator: 'orchestrator',
          status: 'completed' as const,
          settledAt: new Date(now - offsetMs - i * 1000),
        })
      }
      if (rows.length) await db.insert(sessions).values(rows)
    }
    const summary = (feed: Feed) => ({
      count: feed.items.length,
      truncated: feed.truncated,
      updatePositions: feed.items.flatMap((item, i) => (item.source === 'update' ? [i] : [])),
    })
    const olderUpdate = new Date(now - 10 * 60 * 60_000)

    // 50 newer sessions: the update is pushed out, and counted as truncated.
    await reset()
    await seed(50, 1000)
    await writeUpdateCheck(announcedRow(NEWER, olderUpdate))
    const fiftyNewer = summary((await getFeed()).body)

    // 49 newer sessions: exactly 50 items, the update last, nothing cut.
    await reset()
    await seed(49, 1000)
    await writeUpdateCheck(announcedRow(NEWER, olderUpdate))
    const fortyNineNewer = summary((await getFeed()).body)

    // 50 older sessions: the update is first, a session is cut.
    await reset()
    await seed(50, 20 * 60 * 60_000)
    await writeUpdateCheck(announcedRow(NEWER, olderUpdate))
    const fiftyOlder = summary((await getFeed()).body)
    return { fiftyNewer, fortyNineNewer, fiftyOlder }
  })

  // --- 9. a malformed update_check row is absent (with a warning), never a 500
  await section('malformed', async () => {
    const out: Record<string, unknown> = {}
    const at = new Date().toISOString()
    for (const [name, literal] of Object.entries({
      notAnObject: '"not-an-object"',
      emptyObject: '{}',
      halfAnnounced: JSON.stringify({ ...announcedRow(NEWER, new Date()), notifiedAt: null }),
      badDatetime: JSON.stringify({ ...announcedRow(NEWER, new Date()), notifiedAt: 'yesterday' }),
      longError: JSON.stringify({
        lastCheckedAt: at,
        lastCheckOk: false,
        lastError: 'x'.repeat(500),
        latestVersion: null,
        notifiedVersion: null,
        notifiedAt: null,
      }),
    })) {
      await reset()
      await writeRawUpdateCheck(literal)
      const status = await capturing('warn', () => getStatus())
      const feed = await capturing('warn', () => getFeed())
      out[name] = {
        status: status.result.status,
        body: status.result.body,
        statusWarned: status.lines.some((l) => l.includes('update_check')),
        feedStatus: feed.result.status,
        feedUpdateItems: updateItems(feed.result.body).length,
        feedWarned: feed.lines.some((l) => l.includes('update_check')),
      }
    }
    // ...and the next check overwrites it cleanly.
    await writeRawUpdateCheck('"not-an-object"')
    serve(200, versionBody(NEWER))
    const post = await postCheck()
    out.overwritten = { post, stored: await storedUpdateCheck() }
    return out
  })

  // --- 10. concurrent checks of one new version announce it exactly once ----
  await section('concurrent', async () => {
    await reset()
    await db.execute(
      sql.raw('create table if not exists update_check_writes (n serial primary key, value jsonb)'),
    )
    await db.execute(
      sql.raw(`create or replace function record_update_check_write() returns trigger
        language plpgsql as $$
        begin
          if new.key = '${UPDATE_CHECK_KEY}' then
            insert into update_check_writes (value) values (new.value);
          end if;
          return new;
        end $$`),
    )
    await db.execute(sql.raw(`drop trigger if exists record_update_check_write on system_settings`))
    await db.execute(
      sql.raw(`create trigger record_update_check_write after insert or update on system_settings
        for each row execute function record_update_check_write()`),
    )
    await db.execute(sql.raw('truncate update_check_writes'))

    // Every fetch is held until all of them have started, so every check
    // reaches its transaction at the same moment. Each has its own clock, so a
    // second announcement would carry a different notifiedAt.
    const N = 6
    let started = 0
    let release: () => void = () => {}
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetch = async () => {
      started++
      if (started === N) release()
      await barrier
      return new Response(versionBody(NEWER), { status: 200 })
    }
    const base = Date.now()
    const { result, lines } = await capturing('info', () =>
      Promise.all(
        Array.from({ length: N }, (_, i) =>
          runUpdateCheck({ reason: 'manual', fetch, now: () => new Date(base + i * 1000) }),
        ),
      ),
    )
    const writes = (await db.execute(
      sql.raw('select value from update_check_writes order by n'),
    )) as unknown as { value: Record<string, unknown> }[]
    await db.execute(sql.raw('drop trigger record_update_check_write on system_settings'))
    return {
      n: N,
      statuses: result.map((s) => ({ latestVersion: s.latestVersion, lastCheckOk: s.lastCheckOk })),
      writeCount: writes.length,
      notifiedAts: writes.map((w) => w.value.notifiedAt),
      clocks: Array.from({ length: N }, (_, i) => new Date(base + i * 1000).toISOString()),
      stored: await storedUpdateCheck(),
      announcedLogs: lines.filter((l) => l.includes('Update available')).length,
    }
  })

  // --- 11. the boot skip window ----------------------------------------------
  await section('bootSkip', async () => {
    const NOW = new Date('2026-12-08T12:00:00.000Z')
    const now = () => NOW
    let fetchCalls = 0
    const fetch = async () => {
      fetchCalls++
      return new Response(versionBody(NEWER), { status: 200 })
    }
    const run = async (
      reason: 'boot' | 'scheduled' | 'manual',
      lastCheckOk: boolean,
      ageMs: number,
    ) => {
      await reset()
      const lastCheckedAt = new Date(NOW.getTime() - ageMs).toISOString()
      const row = {
        lastCheckedAt,
        lastCheckOk,
        lastError: lastCheckOk ? null : 'HTTP 500',
        latestVersion: VERSION,
        notifiedVersion: null,
        notifiedAt: null,
      }
      await writeUpdateCheck(row)
      const before = fetchCalls
      const status = await runUpdateCheck({ reason, fetch, now })
      return {
        fetched: fetchCalls - before,
        // deepEquals, not JSON.stringify: jsonb does not keep key order.
        rowUnchanged: Bun.deepEquals(await storedUpdateCheck(), row),
        returnedLastCheckedAt: status.lastCheckedAt,
        storedLastCheckedAt: lastCheckedAt,
      }
    }
    const MIN = 60_000
    return {
      bootRecentOk: await run('boot', true, 2 * MIN),
      bootJustInsideOk: await run('boot', true, 5 * MIN - 1000),
      bootJustOutsideOk: await run('boot', true, 5 * MIN + 1000),
      bootOldOk: await run('boot', true, 6 * MIN),
      bootRecentFailed: await run('boot', false, 1 * MIN),
      bootFutureStamp: await run('boot', true, -10 * MIN),
      scheduledRecentOk: await run('scheduled', true, 1 * MIN),
      manualRecentOk: await run('manual', true, 1 * MIN),
    }
  })

  // --- 12. the worker's processor, end to end: boot after a fresh check -----
  //     does not fetch; boot with no row does.
  await section('workerBoot', async () => {
    serve(200, versionBody(NEWER))
    await reset()
    await writeUpdateCheck({
      lastCheckedAt: new Date(Date.now() - 60_000).toISOString(),
      lastCheckOk: true,
      lastError: null,
      latestVersion: VERSION,
      notifiedVersion: null,
      notifiedAt: null,
    })
    let before = hits
    await processUpdateCheckJob({ reason: 'boot' })
    const freshFetched = hits - before

    await reset()
    before = hits
    await processUpdateCheckJob({ reason: 'boot' })
    const noRowFetched = hits - before
    const noRowStored = await storedUpdateCheck()

    // A scheduled job straight after still fetches.
    before = hits
    await processUpdateCheckJob({ reason: 'scheduled' })
    const scheduledFetched = hits - before

    // A failing check through the worker: resolves, recorded, nothing announced.
    await reset()
    serve(500, 'nope')
    let threw = false
    try {
      await processUpdateCheckJob({ reason: 'scheduled' })
    } catch {
      threw = true
    }
    return {
      freshFetched,
      noRowFetched,
      noRowStored,
      scheduledFetched,
      failure: { threw, stored: await storedUpdateCheck(), feed: (await getFeed()).body },
    }
  })

  // --- 13. the OpenAPI document --------------------------------------------
  await section('openapi', async () => {
    const doc = await request('GET', '/api/openapi.json')
    const body = doc.body as {
      paths?: Record<string, Record<string, unknown>>
      components?: { schemas?: Record<string, unknown> }
    }
    const paths = body.paths ?? {}
    const schemas = body.components?.schemas ?? {}
    return {
      status: doc.status,
      hasGetUpdates: 'get' in (paths['/api/updates'] ?? {}),
      hasPostCheck: 'post' in (paths['/api/updates/check'] ?? {}),
      hasUpdateStatus: 'UpdateStatus' in schemas,
      hasUpdateNotificationItem: 'UpdateNotificationItem' in schemas,
      notificationItemMentionsUpdate: JSON.stringify(schemas.NotificationItem ?? {}).includes(
        'UpdateNotificationItem',
      ),
    }
  })

  facts.urlSecret = URL_SECRET
  facts.versionServerPort = versionServer.port
  console.log(`__FACTS__${JSON.stringify(facts)}`)
}

main()
  .then(async () => {
    versionServer.stop(true)
    await closeDb()
    process.exit(0)
  })
  .catch(async (error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    console.log(`__ERROR__${detail}`)
    versionServer.stop(true)
    await closeDb().catch(() => {})
    process.exit(1)
  })
