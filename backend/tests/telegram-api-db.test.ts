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
      menuButton: 'app',
      showThoughts: true,
      poller: null,
    },
  })
})

dbTest(
  'GET returns exactly the eight documented fields once a token is stored, never the token',
  () => {
    const f = fact('saveToken')
    expect(f.get.keys).toEqual([
      'botId',
      'botUsername',
      'configured',
      'enabled',
      'menuButton',
      'poller',
      'publicBaseUrl',
      'showThoughts',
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
    menuButton: 'app',
    showThoughts: true,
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
      menuButton: 'app',
      showThoughts: true,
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

// --- menuButton ------------------------------------------------------------------------
// See section 13 of the child. The legacy row is written straight into
// system_settings in the shape every row had before menuButton existed.

const LEGACY_URL = 'https://legacy.example.org'

dbTest(
  'a stored row from before menuButton (and showThoughts) reads as app / true, with the token and everything else kept',
  () => {
    const f = fact('menuButton')
    expect(f.rawLegacyHasMenuButton).toBe(false)
    expect(f.rawLegacyHasShowThoughts).toBe(false)
    expect(f.legacyGet).toEqual({
      status: 200,
      body: {
        enabled: true,
        configured: true,
        botId: 4242,
        botUsername: 'agentoo_test_bot',
        publicBaseUrl: LEGACY_URL,
        menuButton: 'app',
        showThoughts: true,
        poller: expect.anything(),
      },
    })
    expect(f.legacyRead).toEqual({
      tokenKept: true,
      enabled: true,
      botId: 4242,
      botUsername: 'agentoo_test_bot',
      publicBaseUrl: LEGACY_URL,
      menuButton: 'app',
      showThoughts: true,
      enabledAt: '2026-06-01T10:00:00.000Z',
      updatedAt: '2026-06-01T10:00:00.000Z',
    })
    expect(f.legacyWarned).toBe(false)
  },
)

dbTest('the bot reading that old row starts with its token and the web_app menu button', () => {
  const f = fact('menuButton').legacyBot
  expect(f.tokensUsed).toEqual([true])
  expect(f.menuButtons).toEqual([
    { type: 'web_app', text: 'agentoo', web_app: { url: LEGACY_URL } },
  ])
  expect(f.state).toBe('running')
})

dbTest('a PUT without menuButton on the old row keeps the token and stores the default', () => {
  const f = fact('menuButton')
  expect(f.legacyPut.status).toBe(200)
  expect(f.legacyPut.body.configured).toBe(true)
  expect(f.legacyPut.body.menuButton).toBe('app')
  expect(f.afterLegacyPut).toEqual({ tokenKept: true, menuButton: 'app' })
})

dbTest('PUT menuButton commands: stored, returned, updatedAt bumped, token kept', () => {
  const f = fact('menuButton')
  expect(f.toCommands.status).toBe(200)
  expect(f.toCommands.body.menuButton).toBe('commands')
  expect(f.commandsStored).toBe('commands')
  expect(f.commandsTokenKept).toBe(true)
  expect(f.updatedAtBumped).toBe(true)
})

dbTest('the bot re-applies a changed menuButton on its next tick, and only then', () => {
  const f = fact('menuButton')
  expect(f.commandsBot).toEqual([{ type: 'commands' }])
  expect(f.unchangedTick).toEqual([])
  expect(f.backBot).toEqual([{ type: 'web_app', text: 'agentoo', web_app: { url: LEGACY_URL } }])
})

dbTest('a PUT without menuButton keeps the stored choice (and still bumps updatedAt)', () => {
  const f = fact('menuButton')
  expect(f.keep).toEqual({ status: 200, menuButton: 'commands' })
  expect(f.keepStored).toBe('commands')
  expect(f.keepBumped).toBe(true)
  expect(f.back).toEqual({ status: 200, menuButton: 'app' })
  expect(f.backStored).toBe('app')
})

for (const name of ['unknown', 'null', 'capitalised', 'empty', 'number', 'object']) {
  dbTest(`PUT menuButton ${name}: 400 Validation failed, nothing stored, nobody called`, () => {
    expect(fact('menuButton').invalid[name]).toEqual({
      status: 400,
      error: 'Validation failed',
      storedUnchanged: true,
      telegramCalls: 0,
    })
  })
}

for (const name of ['unknown', 'null']) {
  dbTest(
    `a stored menuButton ${name} is a malformed row: the default, with a warning naming it`,
    () => {
      const f = fact('menuButton').storedInvalid[name]
      expect(f.status).toBe(200)
      expect(f.body).toMatchObject({ enabled: false, configured: false, menuButton: 'app' })
      expect(f.warning).toContain('menuButton')
    },
  )
}

// --- showThoughts ------------------------------------------------------------------------
// See section 14 of the child: the same kind of legacy row, then the API.

dbTest('an old row without showThoughts (or menuButton) reads true through GET and keeps its token', () => {
  const f = fact('showThoughts')
  expect(f.rawHas).toEqual({ menuButton: false, showThoughts: false })
  expect(f.legacyGet.status).toBe(200)
  expect(f.legacyGet.body).toMatchObject({
    enabled: true,
    configured: true,
    botId: 4242,
    menuButton: 'app',
    showThoughts: true,
  })
  expect(f.legacyWarned).toBe(false)
})

dbTest('readTelegramSettings on that row: showThoughts true, the token kept', () => {
  expect(fact('showThoughts').legacyRead).toEqual({
    tokenKept: true,
    showThoughts: true,
    menuButton: 'app',
    enabled: true,
    botId: 4242,
  })
})

dbTest('a PUT without showThoughts on the old row stores true and keeps the token', () => {
  const f = fact('showThoughts')
  expect(f.absentOnLegacy).toEqual({ status: 200, showThoughts: true })
  expect(f.afterAbsent).toEqual({ tokenKept: true, showThoughts: true })
})

dbTest('PUT showThoughts false: stored, returned by PUT and GET, updatedAt bumped, token kept, nobody called', () => {
  const f = fact('showThoughts')
  expect(f.off).toEqual({ status: 200, showThoughts: false, telegramCalls: [] })
  expect(f.afterOff).toEqual({ tokenKept: true, showThoughts: false })
  expect(f.readOff).toBe(false)
  expect(f.getOff).toBe(false)
  expect(f.offBumped).toBe(true)
})

dbTest('PUT without showThoughts keeps false; PUT true turns it back on', () => {
  const f = fact('showThoughts')
  expect(f.keep).toEqual({ status: 200, showThoughts: false })
  expect(f.afterKeep).toEqual({ tokenKept: true, showThoughts: false })
  expect(f.on).toEqual({ status: 200, showThoughts: true })
  expect(f.afterOn).toBe(true)
})

for (const name of ['string', 'yes', 'number', 'one', 'null', 'object', 'array']) {
  dbTest(`PUT showThoughts ${name}: 400 Validation failed, nothing stored, nobody called`, () => {
    expect(fact('showThoughts').invalid[name]).toEqual({
      status: 400,
      error: 'Validation failed',
      storedUnchanged: true,
      telegramCalls: 0,
    })
  })
}

dbTest('a stored showThoughts that is not a boolean is a malformed row: the default, with a warning naming it', () => {
  const f = fact('showThoughts').storedBad
  expect(f.status).toBe(200)
  expect(f.body).toMatchObject({ enabled: false, configured: false, showThoughts: true })
  expect(f.warning).toContain('showThoughts')
})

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
    // Auto since migration 0020: a user added now has not chosen a mode.
    defaultMode: 'auto',
    unreachableAt: null,
    autoLink: false,
    autoLinkAutomations: false,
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

dbTest('PATCH accepts auto, code and qa as the default mode, and echoes each back', () => {
  expect(fact('users').modeRoundTrip).toEqual([
    { sent: 'auto', status: 200, defaultMode: 'auto' },
    { sent: 'code', status: 200, defaultMode: 'code' },
    { sent: 'qa', status: 200, defaultMode: 'qa' },
  ])
})

dbTest('PATCH refuses a mode by any other spelling (talk, Q&A, wrong case, blank, null, a number) and keeps the stored one', () => {
  const f = fact('users')
  expect(f.modeRefused).toEqual({
    Auto: 400,
    AUTO: 400,
    talk: 400,
    'Q&A': 400,
    '': 400,
    null: 400,
    '1': 400,
  })
  expect(f.modeAfterRefused).toBe('qa')
})

dbTest('PATCH: unknown mode 400, unknown user 404, non-positive or non-numeric id 400', () => {
  const f = fact('users')
  expect(f.badMode).toBe(400)
  expect(f.patchMissing).toEqual({ status: 404, body: { error: 'Telegram user not found' } })
  expect(f.patchBadId).toBe(400)
  expect(f.patchZero).toBe(400)
})

const USER_KEYS = [
  'autoLink',
  'autoLinkAutomations',
  'createdAt',
  'defaultMode',
  'displayName',
  'label',
  'telegramUserId',
  'unreachableAt',
]

dbTest('GET, POST and PATCH user bodies carry autoLink and autoLinkAutomations, never the since stamp', () => {
  const f = fact('users')
  expect(Object.keys(f.add.body).sort()).toEqual(USER_KEYS)
  expect(Object.keys(f.auto.on.body).sort()).toEqual(USER_KEYS)
  for (const item of f.list1) expect(Object.keys(item).sort()).toEqual(USER_KEYS)
  expect(f.list1.map((u: Record<string, unknown>) => [u.autoLink, u.autoLinkAutomations])).toEqual([
    [false, false],
    [false, false],
  ])
})

dbTest('PATCH autoLink true switches it on and stamps auto_link_since; true again keeps the stamp', () => {
  const a = fact('users').auto
  expect(a.sinceBefore).toBeNull()
  expect(a.on.status).toBe(200)
  expect(a.on.body).toMatchObject({ autoLink: true, autoLinkAutomations: false })
  expect(a.sinceOn).not.toBeNull()
  expect(a.onAgain.status).toBe(200)
  expect(a.onAgain.body).toMatchObject({ autoLink: true })
  expect(a.sinceOnAgain).toBe(a.sinceOn)
})

dbTest('PATCH: absent booleans keep the stored choice', () => {
  const a = fact('users').auto
  expect(a.automations.body).toMatchObject({ autoLink: true, autoLinkAutomations: true })
  expect(a.absent.status).toBe(200)
  expect(a.absent.body).toMatchObject({ label: 'Renamed', autoLink: true, autoLinkAutomations: true })
})

dbTest('PATCH: a non-boolean autoLink or autoLinkAutomations is 400 and changes nothing', () => {
  const a = fact('users').auto
  expect(a.invalid).toEqual({ string: 400, number: 400, null: 400, automationsString: 400, automationsNull: 400 })
  const row = a.afterInvalid.find((u: { telegramUserId: number }) => u.telegramUserId === 123456789)
  expect(row).toMatchObject({ autoLink: true, autoLinkAutomations: true })
})

dbTest('PATCH false turns both off and keeps the stamp; on again restamps', () => {
  const a = fact('users').auto
  expect(a.off.status).toBe(200)
  expect(a.off.body).toMatchObject({ autoLink: false, autoLinkAutomations: false })
  expect(a.sinceOff).toBe(a.sinceOn)
  expect(a.reOn.body).toMatchObject({ autoLink: true, autoLinkAutomations: false })
  expect(a.sinceReOn).not.toBeNull()
  expect(a.sinceReOn).not.toBe(a.sinceOn)
  expect(a.finalOff.body).toMatchObject({ autoLink: false })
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
