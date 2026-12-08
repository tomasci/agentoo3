// The update check against a real Postgres: GET/POST /api/updates, the stored
// update_check row, the bell's update item (read watermark, tie-break, the
// 50-item cap), a malformed row, concurrent checks announcing once, the boot
// skip window, the worker's processor end to end, and the OpenAPI document.
// See updates-db-child.ts for every fixture behind each fact below, and
// notifications-db.test.ts for the child/parent split this mirrors.

import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Cluster, postgresBinDir, startTempCluster } from './pg-cluster'

const BACKEND = new URL('..', import.meta.url).pathname

// biome-ignore lint/suspicious/noExplicitAny: untyped JSON facts printed by the child
type Facts = Record<string, any>

let cluster: Cluster | undefined
let facts: Facts = {}
let setupError = ''
let libraryDir = ''

const hasPostgres = Boolean(postgresBinDir())

if (hasPostgres) {
  try {
    cluster = await startTempCluster(join(BACKEND, 'src/db/migrations'))
    libraryDir = await mkdtemp(join(tmpdir(), 'agentoo-updates-db-library-'))

    const childEnv: Record<string, string | undefined> = {
      ...process.env,
      DATABASE_URL: cluster.connectionString,
      // Deliberately dead, and never dialled: the child fakes ioredis and bullmq.
      REDIS_URL: 'redis://127.0.0.1:1',
      LIBRARY_DIR: libraryDir,
      PROJECTS_DIR: `/tmp/agentoo-updates-db-test-projects-${process.pid}`,
      ATTACHMENTS_DIR: `/tmp/agentoo-updates-db-test-attachments-${process.pid}`,
      CLAUDE_CODE_OAUTH_TOKEN: 'test-not-a-real-token',
      LOG_LEVEL: '1',
      // The child replaces this with its own local server before @/env loads;
      // unroutable here in case it ever does not.
      UPDATE_CHECK_URL: 'http://127.0.0.1:1/version.json',
    }

    const child = Bun.spawn(['bun', join(BACKEND, 'tests/updates-db-child.ts')], {
      cwd: BACKEND,
      env: childEnv,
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
  if (libraryDir) await rm(libraryDir, { recursive: true, force: true })
})

/** Skipped, loudly, only when the box has no Postgres server installed at all. */
const dbTest = hasPostgres ? test : test.skip

// biome-ignore lint/suspicious/noExplicitAny: untyped JSON facts printed by the child
const fact = <T = Record<string, any>>(key: string): T => {
  const value = facts[key]
  if (value === undefined)
    throw new Error(`child produced no "${key}" facts (setupError: ${setupError})`)
  if (value && typeof value === 'object' && '__error' in value) {
    throw new Error(`child section "${key}" threw:\n${value.__error}`)
  }
  return value as T
}

const v = () => fact<{ VERSION: string; NEWER: string; NEWER_2: string; OLDER: string }>('versions')
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** Nothing in an error the API returns or stores may come from the URL or the body. */
function expectSafeError(error: unknown) {
  expect(typeof error).toBe('string')
  const text = error as string
  expect(text.length).toBeGreaterThan(0)
  expect(text.length).toBeLessThanOrEqual(200)
  for (const leak of [
    facts.urlSecret,
    `127.0.0.1:${facts.versionServerPort}`,
    'version.json',
    'body-secret',
    'http://',
  ]) {
    expect(text).not.toContain(String(leak))
  }
}

test('the scenarios ran at all', () => {
  if (!hasPostgres) {
    console.warn('No Postgres server binaries on this box; the updates scenarios did not run.')
    return
  }
  expect(setupError).toBe('')
  expect(Object.keys(facts).length).toBeGreaterThan(10)
})

// --- 1. nothing stored ------------------------------------------------------

dbTest('GET /api/updates with no row: current version, every other field null/false', () => {
  const f = fact('noRow')
  expect(f.status).toBe(200)
  expect(f.body).toEqual({
    currentVersion: v().VERSION,
    latestVersion: null,
    updateAvailable: false,
    lastCheckedAt: null,
    lastCheckOk: null,
    lastError: null,
  })
  expect(f.feed).toEqual({ items: [], hasUnread: false, truncated: false })
})

dbTest('GET /api/updates never contacts the network', () => {
  expect(fact('noRow').fetched).toBe(0)
})

// --- 2. a newer release -----------------------------------------------------

dbTest(
  'POST /api/updates/check against a newer release: 200, available, fetched from UPDATE_CHECK_URL',
  () => {
    const f = fact('newer')
    expect(f.fetched).toBe(1)
    expect(f.post.status).toBe(200)
    expect(f.post.body).toMatchObject({
      currentVersion: v().VERSION,
      latestVersion: v().NEWER,
      updateAvailable: true,
      lastCheckOk: true,
      lastError: null,
    })
    expect(f.post.body.lastCheckedAt).toMatch(ISO_MS)
    // GET reads back exactly what POST returned.
    expect(f.get).toEqual(f.post)
  },
)

dbTest('the stored row records the check and announces the version at the check time', () => {
  const f = fact('newer')
  expect(f.stored).toEqual({
    lastCheckedAt: f.post.body.lastCheckedAt,
    lastCheckOk: true,
    lastError: null,
    latestVersion: v().NEWER,
    notifiedVersion: v().NEWER,
    notifiedAt: f.post.body.lastCheckedAt,
  })
})

dbTest('the bell has exactly one unread update item: id = version, at = notifiedAt', () => {
  const f = fact('newer')
  expect(f.feed).toEqual({
    items: [
      {
        source: 'update',
        id: v().NEWER,
        at: f.stored.notifiedAt,
        unread: true,
        version: v().NEWER,
        currentVersion: v().VERSION,
      },
    ],
    hasUnread: true,
    truncated: false,
  })
})

// --- 3./4. failures ---------------------------------------------------------

const FAILURES = {
  http500: 'HTTP 500',
  notJson: 'Response is not JSON',
  malformedJson: 'Response is not JSON',
  wrongShape: undefined,
  negative: undefined,
  float: undefined,
  missingField: undefined,
} as const

for (const [name, exact] of Object.entries(FAILURES)) {
  dbTest(
    `a failed check (${name}): 200, lastCheckOk false, a safe lastError, nothing learned lost`,
    () => {
      const f = fact('failures')
      const r = f[name]
      expect(r.post.status).toBe(200)
      expect(r.post.body).toMatchObject({
        currentVersion: v().VERSION,
        latestVersion: v().NEWER,
        updateAvailable: true,
        lastCheckOk: false,
      })
      expectSafeError(r.post.body.lastError)
      if (exact) expect(r.post.body.lastError).toBe(exact)
      // The announcement survives, untouched, and so does the bell item.
      expect(r.stored.latestVersion).toBe(f.storedBefore.latestVersion)
      expect(r.stored.notifiedVersion).toBe(f.storedBefore.notifiedVersion)
      expect(r.stored.notifiedAt).toBe(f.storedBefore.notifiedAt)
      expect(r.stored.lastError).toBe(r.post.body.lastError)
      expect(r.feed).toEqual(f.feedBefore)
    },
  )
}

dbTest('a network error (scheduled path): resolves, recorded, previous version kept', () => {
  const f = fact('networkError')
  expect(f.status.lastCheckOk).toBe(false)
  expect(f.status.lastError).toBe('Network error')
  expectSafeError(f.status.lastError)
  expect(f.after.latestVersion).toBe(f.before.latestVersion)
  expect(f.after.notifiedVersion).toBe(f.before.notifiedVersion)
  expect(f.after.notifiedAt).toBe(f.before.notifiedAt)
})

// --- 5. the read watermark ------------------------------------------------

dbTest('POST /api/notifications/read clears the update item', () => {
  const f = fact('readFlow')
  expect(f.unreadFeed.hasUnread).toBe(true)
  expect(f.markRead.hasUnread).toBe(false)
  expect(f.markRead.items).toEqual([expect.objectContaining({ source: 'update', unread: false })])
})

dbTest('the same version seen again keeps notifiedAt, and stays read', () => {
  const f = fact('readFlow')
  expect(f.storedAfterRepeat.notifiedAt).toBe(f.storedAfterRead.notifiedAt)
  expect(f.storedAfterRepeat.lastCheckedAt).not.toBe(f.storedAfterRead.lastCheckedAt)
  expect(f.afterRepeat.hasUnread).toBe(false)
  expect(f.afterRepeat.items).toHaveLength(1)
  expect(f.afterRepeat.items[0]).toMatchObject({ source: 'update', id: v().NEWER, unread: false })
})

dbTest('a newer release replaces the item and re-lights the bell', () => {
  const f = fact('readFlow')
  expect(f.storedAfterNewer.notifiedVersion).toBe(v().NEWER_2)
  expect(f.storedAfterNewer.notifiedAt > f.storedAfterRead.notifiedAt).toBe(true)
  expect(f.afterNewer.hasUnread).toBe(true)
  expect(f.afterNewer.items).toEqual([
    {
      source: 'update',
      id: v().NEWER_2,
      at: f.storedAfterNewer.notifiedAt,
      unread: true,
      version: v().NEWER_2,
      currentVersion: v().VERSION,
    },
  ])
})

// --- 6. upgraded install ------------------------------------------------------

dbTest('a stored announcement equal to the running version shows no item and no update', () => {
  const f = fact('upgraded')
  expect(f.equal.feed.items).toEqual([])
  expect(f.equal.status.updateAvailable).toBe(false)
})

dbTest('a stored announcement older than the running version shows no item and no update', () => {
  const f = fact('upgraded')
  expect(f.older.feed.items).toEqual([])
  expect(f.older.status.updateAvailable).toBe(false)
})

dbTest('updateAvailable follows latestVersion vs running, independent of the announcement', () => {
  const f = fact('upgraded')
  expect(f.latestNewer.feed.items).toEqual([])
  expect(f.latestNewer.status.updateAvailable).toBe(true)
  // ...and the next check announces the newer one.
  expect(f.afterCheck.stored.notifiedVersion).toBe(v().NEWER)
  expect(f.afterCheck.feed.items).toEqual([
    expect.objectContaining({ source: 'update', id: v().NEWER }),
  ])
})

// --- 7. tie-break ---------------------------------------------------------

dbTest('an exact-millisecond tie sorts session, then suggestion, then update', () => {
  const f = fact('tie')
  expect(f.order).toEqual([
    ['session', f.sessionId, f.T],
    ['suggestion', f.suggestionId, f.T],
    ['update', v().NEWER, f.T],
  ])
})

// --- 8. the cap ------------------------------------------------------------

dbTest('50 newer items push the update out of the feed, and it counts as truncated', () => {
  expect(fact('cap').fiftyNewer).toEqual({ count: 50, truncated: true, updatePositions: [] })
})

dbTest('49 newer items and the update: exactly 50, the update last, not truncated', () => {
  expect(fact('cap').fortyNineNewer).toEqual({ count: 50, truncated: false, updatePositions: [49] })
})

dbTest('50 older items: the update is first and a session is cut', () => {
  expect(fact('cap').fiftyOlder).toEqual({ count: 50, truncated: true, updatePositions: [0] })
})

// --- 9. malformed row -----------------------------------------------------

for (const name of ['notAnObject', 'emptyObject', 'halfAnnounced', 'badDatetime', 'longError']) {
  dbTest(
    `a malformed update_check row (${name}) is treated as absent, with a warning, never a 500`,
    () => {
      const f = fact('malformed')[name]
      expect(f.status).toBe(200)
      expect(f.body).toEqual({
        currentVersion: v().VERSION,
        latestVersion: null,
        updateAvailable: false,
        lastCheckedAt: null,
        lastCheckOk: null,
        lastError: null,
      })
      expect(f.statusWarned).toBe(true)
      expect(f.feedStatus).toBe(200)
      expect(f.feedUpdateItems).toBe(0)
      expect(f.feedWarned).toBe(true)
    },
  )
}

dbTest('a malformed row is overwritten cleanly by the next check', () => {
  const f = fact('malformed').overwritten
  expect(f.post.status).toBe(200)
  expect(f.post.body.lastCheckOk).toBe(true)
  expect(f.stored).toMatchObject({ latestVersion: v().NEWER, notifiedVersion: v().NEWER })
})

// --- 10. concurrency --------------------------------------------------------

dbTest('concurrent checks of one new version write notifiedAt once', () => {
  const f = fact('concurrent')
  expect(f.statuses).toHaveLength(f.n)
  for (const s of f.statuses) expect(s).toEqual({ latestVersion: v().NEWER, lastCheckOk: true })
  // Every check wrote; every write carried the same announcement time.
  expect(f.writeCount).toBe(f.n)
  expect(new Set(f.notifiedAts).size).toBe(1)
  expect(f.clocks).toContain(f.notifiedAts[0])
  expect(f.stored.notifiedAt).toBe(f.notifiedAts[0])
  expect(f.announcedLogs).toBe(1)
})

// --- 11. boot skip window ---------------------------------------------------

dbTest('boot skips without fetching within 5 minutes of a successful check', () => {
  const f = fact('bootSkip')
  for (const key of ['bootRecentOk', 'bootJustInsideOk']) {
    expect({ key, fetched: f[key].fetched, rowUnchanged: f[key].rowUnchanged }).toEqual({
      key,
      fetched: 0,
      rowUnchanged: true,
    })
    expect(f[key].returnedLastCheckedAt).toBe(f[key].storedLastCheckedAt)
  }
})

dbTest('boot fetches once the last successful check is older than 5 minutes', () => {
  const f = fact('bootSkip')
  expect(f.bootJustOutsideOk.fetched).toBe(1)
  expect(f.bootOldOk.fetched).toBe(1)
})

dbTest('a failed last check never causes a boot skip', () => {
  expect(fact('bootSkip').bootRecentFailed.fetched).toBe(1)
})

dbTest('a lastCheckedAt in the future (clock stepped back) does not cause a boot skip', () => {
  expect(fact('bootSkip').bootFutureStamp.fetched).toBe(1)
})

dbTest('scheduled and manual never skip, however recent the last success', () => {
  const f = fact('bootSkip')
  expect(f.scheduledRecentOk.fetched).toBe(1)
  expect(f.manualRecentOk.fetched).toBe(1)
})

// --- 12. the worker processor end to end ---------------------------------

dbTest('a boot job straight after a successful check does not fetch; with no row it does', () => {
  const f = fact('workerBoot')
  expect(f.freshFetched).toBe(0)
  expect(f.noRowFetched).toBe(1)
  expect(f.noRowStored).toMatchObject({ lastCheckOk: true, latestVersion: v().NEWER })
  expect(f.scheduledFetched).toBe(1)
})

dbTest('a failing scheduled job resolves, records the failure and announces nothing', () => {
  const f = fact('workerBoot').failure
  expect(f.threw).toBe(false)
  expect(f.stored).toMatchObject({
    lastCheckOk: false,
    lastError: 'HTTP 500',
    latestVersion: null,
    notifiedVersion: null,
    notifiedAt: null,
  })
  expect(f.feed).toEqual({ items: [], hasUnread: false, truncated: false })
})

// --- 13. OpenAPI -------------------------------------------------------------

dbTest('the OpenAPI document carries both routes and both schemas', () => {
  expect(fact<Record<string, unknown>>('openapi')).toEqual({
    status: 200,
    hasGetUpdates: true,
    hasPostCheck: true,
    hasUpdateStatus: true,
    hasUpdateNotificationItem: true,
    notificationItemMentionsUpdate: true,
  })
})
