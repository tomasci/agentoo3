// The Telegram settings and allowlist API through the real createApp(),
// against a real Postgres, with the Bot API pointed at a fake Telegram:
// GET never returns the token, PUT's token check (accepted, rejected,
// unreachable, timed out), the https rule for publicBaseUrl, token_required,
// clearing, enabledAt/updatedAt, the allowlist CRUD, and — across every log
// line and response body the child produced — that no bot token ever leaked.
// See telegram-api-db-child.ts for the fixtures, and notifications-db.test.ts
// for the child/parent split.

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
    const child = Bun.spawn(['bun', join(BACKEND, 'tests/telegram-api-db-child.ts')], {
      cwd: BACKEND,
      env: {
        ...process.env,
        DATABASE_URL: cluster.connectionString,
        // Deliberately dead, and never dialled: the child fakes ioredis and bullmq.
        REDIS_URL: 'redis://127.0.0.1:1',
        PROJECTS_DIR: `/tmp/agentoo-telegram-api-db-projects-${process.pid}`,
        ATTACHMENTS_DIR: `/tmp/agentoo-telegram-api-db-attachments-${process.pid}`,
        CLAUDE_CODE_OAUTH_TOKEN: 'test-not-a-real-token',
        // Everything, debug included: the leak check is only as good as what
        // was actually logged.
        LOG_LEVEL: '5',
        // Overwritten by the child with its own fake's address before `@/env`
        // is parsed; a dead address here so nothing could reach Telegram.
        TELEGRAM_API_BASE_URL: 'http://127.0.0.1:1',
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

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const UNREACHABLE = { error: 'telegram_unreachable' }

test('the scenarios ran at all', () => {
  if (!hasPostgres) {
    console.warn('No Postgres server binaries on this box; the telegram API scenarios did not run.')
    return
  }
  expect(setupError).toBe('')
  expect(Object.keys(facts).length).toBeGreaterThan(10)
}, 60_000)

// --- GET -----------------------------------------------------------------------

dbTest('GET on a fresh database is the disabled, unconfigured default', () => {
  expect(fact('fresh').get).toEqual({
    status: 200,
    body: {
      enabled: false,
      configured: false,
      botId: null,
      botUsername: null,
      publicBaseUrl: null,
      poller: null,
    },
  })
})

dbTest(
  'GET returns exactly the six documented fields once a token is stored, never the token',
  () => {
    const f = fact('saveToken')
    expect(f.get.keys).toEqual([
      'botId',
      'botUsername',
      'configured',
      'enabled',
      'poller',
      'publicBaseUrl',
    ])
    expect(JSON.stringify(f.get.body)).not.toContain(facts.tokens.TOKEN)
  },
)

dbTest('GET’s poller block carries only state, detail, heartbeatAt and botId', () => {
  expect(fact('poller').withPoller.body.poller).toEqual({
    state: 'running',
    detail: null,
    heartbeatAt: '2026-01-01T00:00:00.000Z',
    botId: 4242,
  })
})

dbTest(
  'a malformed stored row reads as the default, and the warning names the field, not the value',
  () => {
    const f = fact('poller').malformed
    expect(f.status).toBe(200)
    expect(f.body.enabled).toBe(false)
    expect(f.body.configured).toBe(false)
    const warning = f.logs.find((l: string) => l.includes('does not match the expected shape'))
    expect(warning).toBeDefined()
    expect(warning).toContain('enabled')
  },
)

// --- PUT: tokens ---------------------------------------------------------------

dbTest('a new token is checked with getMe, trimmed, stored, and its bot identity returned', () => {
  const f = fact('saveToken')
  expect(f.save.status).toBe(200)
  expect(f.save.body).toEqual({
    enabled: false,
    configured: true,
    botId: 4242,
    botUsername: 'agentoo_test_bot',
    publicBaseUrl: null,
    poller: null,
  })
  expect(f.save.telegramCalls).toEqual(['/bot<T>/getMe'])
  expect(f.storedToken).toBe(true)
  expect(f.storedEnabledAt).toBeNull()
})

dbTest('botToken absent keeps the stored token and makes no Telegram call', () => {
  const f = fact('enable')
  expect(f.enable.status).toBe(200)
  expect(f.enable.telegramCalls).toEqual([])
  expect(f.afterEnable.tokenKept).toBe(true)
  expect(f.afterDisable.tokenKept).toBe(true)
})

dbTest('a token Telegram rejects (401) is 400 invalid_token and stores nothing', () => {
  const f = fact('invalidToken').unauthorized
  expect(f.status).toBe(400)
  expect(f.body).toEqual({ error: 'invalid_token' })
  expect(f.storedUnchanged).toBe(true)
  expect(f.telegramCalls).toEqual(['/bot<T>/getMe'])
})

dbTest('a token Telegram answers 404 for is 400 invalid_token and stores nothing', () => {
  const f = fact('invalidToken').notFound
  expect(f.status).toBe(400)
  expect(f.body).toEqual({ error: 'invalid_token' })
  expect(f.storedUnchanged).toBe(true)
})

dbTest('a token with URL-significant characters is refused without being sent', () => {
  const f = fact('invalidToken').badCharset
  expect(f.status).toBe(400)
  expect(f.body).toEqual({ error: 'invalid_token' })
  expect(f.telegramCalls).toEqual([])
  expect(f.storedUnchanged).toBe(true)
})

dbTest('a blank token is invalid_token, not a silent clear', () => {
  const f = fact('invalidToken').empty
  expect(f.status).toBe(400)
  expect(f.body).toEqual({ error: 'invalid_token' })
  expect(f.storedUnchanged).toBe(true)
})

for (const name of ['echo500', 'rateLimited', 'html', 'networkThrow', 'networkReal', 'timeout']) {
  dbTest(`Telegram ${name}: 503 telegram_unreachable, nothing stored`, () => {
    const f = fact('unreachable')[name]
    expect(f.status).toBe(503)
    expect(f.body).toEqual(UNREACHABLE)
    expect(f.storedUnchanged).toBe(true)
  })
}

dbTest('a hung Telegram is given up on at the 10s token-check limit, not later', () => {
  const f = fact('unreachable').timeout
  expect(f.ms).toBeGreaterThanOrEqual(9_900)
  expect(f.ms).toBeLessThan(15_000)
})

dbTest('null clears the token, bot id and username, and forces enabled off', () => {
  const f = fact('clear')
  expect(f.replace.status).toBe(200)
  expect(f.replace.body.botId).toBe(5151)
  expect(f.replace.body.botUsername).toBe('other_test_bot')
  expect(f.afterReplaceIsOther).toBe(true)
  expect(f.clear).toEqual({
    status: 200,
    body: {
      enabled: false,
      configured: false,
      botId: null,
      botUsername: null,
      publicBaseUrl: 'https://x.example.org',
      poller: null,
    },
  })
  expect(f.afterClear).toEqual({
    enabled: false,
    botToken: null,
    botId: null,
    botUsername: null,
    publicBaseUrl: 'https://x.example.org',
  })
})

// --- PUT: enabled / token_required / timestamps -------------------------------------

dbTest(
  'enabling with no token is 400 token_required, and leaves no row behind on a fresh database',
  () => {
    const f = fact('fresh').enableNoToken
    expect(f.status).toBe(400)
    expect(f.body).toEqual({ error: 'token_required' })
    expect(f.rowAfter).toBeNull()
    expect(f.telegramCalls).toEqual([])
  },
)

dbTest('enabling after the token was cleared is 400 token_required and stores nothing', () => {
  const f = fact('clear').enableAfterClear
  expect(f.status).toBe(400)
  expect(f.body).toEqual({ error: 'token_required' })
  expect(f.storedUnchanged).toBe(true)
})

dbTest(
  'enabledAt is set on false→true, kept on true→true and on true→false, and moves on the next false→true',
  () => {
    const f = fact('enable')
    expect(f.afterEnable.enabled).toBe(true)
    expect(f.afterEnable.enabledAt).toMatch(ISO)
    expect(f.afterAgain.enabledAt).toBe(f.afterEnable.enabledAt)
    expect(f.afterDisable.enabled).toBe(false)
    expect(f.afterDisable.enabledAt).toBe(f.afterEnable.enabledAt)
    expect(f.disable.status).toBe(200)
    expect(f.reenable.status).toBe(200)
    expect(Date.parse(f.afterReenable.enabledAt)).toBeGreaterThan(
      Date.parse(f.afterEnable.enabledAt),
    )
  },
)

dbTest(
  'updatedAt is bumped on every write and strictly increasing, even for back-to-back writes',
  () => {
    const f = fact('updatedAt')
    expect(f.concurrentStatuses).toEqual([200, 200, 200, 200, 200])
    const times = f.sequence.map((s: string) => Date.parse(s))
    expect(times.length).toBeGreaterThan(10)
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1])
  },
)

// --- PUT: publicBaseUrl --------------------------------------------------------------

dbTest('publicBaseUrl: the trailing slash is stripped, from a bare origin and from a path', () => {
  const f = fact('enable')
  expect(f.afterEnable.publicBaseUrl).toBe('https://agentoo.example.org')
  expect(f.afterAgain.publicBaseUrl).toBe('https://agentoo.example.org/app')
})

for (const name of ['http', 'notAUrl', 'credentials', 'query', 'fragment', 'javascript']) {
  dbTest(`publicBaseUrl ${name}: 400 invalid_public_url, refused before the token is sent`, () => {
    const f = fact('publicUrl').results[name]
    expect(f).toEqual({
      status: 400,
      body: { error: 'invalid_public_url' },
      storedUnchanged: true,
      telegramCalls: 0,
    })
  })
}

dbTest('a blank publicBaseUrl is 400 invalid_public_url (null is how to say none)', () => {
  expect(fact('publicUrl').blank).toEqual({ status: 400, body: { error: 'invalid_public_url' } })
})

// --- PUT: malformed bodies -------------------------------------------------------------

for (const name of ['tooLong', 'wrongType', 'missingEnabled', 'malformedJson']) {
  dbTest(`a malformed body (${name}) is a 400 that stores nothing and calls nobody`, () => {
    const f = fact('validation')[name]
    expect(f.status).toBe(400)
    expect(f.storedUnchanged).toBe(true)
    expect(f.telegramCalls).toEqual([])
  })
}

// --- token hygiene, across the whole run ---------------------------------------------

dbTest('the capture is live: the unreachable cases did log, with the token path redacted', () => {
  expect(facts.capturedSomething).toBe(true)
  const echoed = fact('unreachable').echo500.logs.join('\n')
  expect(echoed).toContain('Could not check the Telegram bot token')
  expect(echoed).toContain('/bot<redacted>')
})

dbTest('no bot token, nor its secret half, appears in any log line or any response body', () => {
  const haystacks: string[] = [...facts.allLogs, ...facts.allBodies]
  expect(haystacks.length).toBeGreaterThan(50)
  const needles = Object.values(facts.tokens as Record<string, string>).flatMap((t) => [
    t,
    t.slice(t.indexOf(':') + 1),
    encodeURIComponent(t),
  ])
  const leaks = haystacks.flatMap((h) =>
    needles.filter((n) => h.includes(n)).map((n) => ({ n, h: h.slice(0, 300) })),
  )
  expect(leaks).toEqual([])
})

// --- the allowlist ----------------------------------------------------------------------

dbTest('GET /telegram/users starts empty', () => {
  expect(fact('users').list0).toEqual({ status: 200, body: [] })
})

dbTest('POST /telegram/users returns 201 with the trimmed label and defaults', () => {
  const f = fact('users').add
  expect(f.status).toBe(201)
  expect(f.body).toEqual({
    telegramUserId: 123456789,
    label: 'My phone',
    displayName: null,
    defaultMode: 'code',
    unreachableAt: null,
    createdAt: expect.stringMatching(ISO),
  })
})

dbTest('POST of an id already allowed is 409 already_exists', () => {
  expect(fact('users').dup).toEqual({ status: 409, body: { error: 'already_exists' } })
})

dbTest('an id above 32 bits round-trips exactly; a blank label is stored as none', () => {
  const f = fact('users').big
  expect(f.status).toBe(201)
  expect(f.body.telegramUserId).toBe(7_123_456_789)
  expect(f.body.label).toBeNull()
})

dbTest('ids must be positive safe integers', () => {
  expect(fact('users').invalidIds).toEqual({
    zero: 400,
    negative: 400,
    fraction: 400,
    string: 400,
    unsafe: 400,
    missing: 400,
  })
  expect(fact('users').longLabel).toBe(400)
})

dbTest('PATCH changes label and defaultMode; label: null clears it; {} changes nothing', () => {
  const f = fact('users')
  expect(f.patched.status).toBe(200)
  expect(f.patched.body).toMatchObject({
    telegramUserId: 123456789,
    label: 'Renamed',
    defaultMode: 'qa',
  })
  expect(f.cleared.status).toBe(200)
  expect(f.cleared.body).toMatchObject({ label: null, defaultMode: 'qa' })
  expect(f.emptyPatch.status).toBe(200)
  expect(f.emptyPatch.body).toEqual(f.cleared.body)
})

dbTest('PATCH: unknown mode 400, unknown user 404, non-positive or non-numeric id 400', () => {
  const f = fact('users')
  expect(f.badMode).toBe(400)
  expect(f.patchMissing).toEqual({ status: 404, body: { error: 'Telegram user not found' } })
  expect(f.patchBadId).toBe(400)
  expect(f.patchZero).toBe(400)
})

dbTest('GET /telegram/users lists oldest first', () => {
  expect(fact('users').list1.map((u: { telegramUserId: number }) => u.telegramUserId)).toEqual([
    123456789, 7_123_456_789,
  ])
})

dbTest('DELETE is 204 with no body, then 404; a bad id is 400', () => {
  const f = fact('users')
  expect(f.del).toEqual({ status: 204, text: '' })
  expect(f.delAgain).toEqual({ status: 404, body: { error: 'Telegram user not found' } })
  expect(f.delBad).toBe(400)
  expect(f.list2.map((u: { telegramUserId: number }) => u.telegramUserId)).toEqual([7_123_456_789])
})

dbTest('all three paths are in the OpenAPI document', () => {
  expect(fact<Record<string, string[]>>('openapi')).toEqual({
    settings: ['get', 'put'],
    users: ['get', 'post'],
    user: ['delete', 'patch'],
  })
})
