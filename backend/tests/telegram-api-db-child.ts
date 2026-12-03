// The Telegram settings and allowlist API (features/telegram/routes.ts,
// settings.ts, bindings.ts) through the real createApp(), against the
// throwaway Postgres its parent (telegram-api-db.test.ts) started, with the
// Bot API pointed at a fake Telegram (Bun.serve) via TELEGRAM_API_BASE_URL.
//
// Everything the process logs while the scenarios run — the app logger's
// reporters, console.*, and raw stdout/stderr writes — is captured, so the
// parent can assert the bot token never appears in any of it, nor in any
// response body. The token below is a made-up string in Telegram's shape; no
// real token is ever used, and nothing here dials api.telegram.org.
//
// Faked: BullMQ, ioredis and the Claude Agent SDK, exactly as
// notifications-db-child.ts fakes them (createApp() reaches all three through
// other routers). Prints facts as JSON; the parent asserts.

import { mock } from 'bun:test'
import { assertDisposableTestDb } from './disposable-db-guard'

// Before anything below can reach DATABASE_URL: refuse to run unless it is a
// throwaway cluster from pg-cluster.ts (see disposable-db-guard.ts).
await assertDisposableTestDb()

// Exported to the parent through the facts, so both sides agree on it.
const TOKEN = '987654321:AAH-fake_test_token_never_real_0123456789'
const OTHER_TOKEN = '123123123:AAG-another_fake_test_token_abcdefghij'
const BAD_TOKEN = '555555555:AAB-rejected_fake_test_token_zyxwvuts'

// --- a fake Telegram ---------------------------------------------------------

type Mode = 'ok' | 'unauthorized' | 'not_found' | 'echo500' | 'rate_limited' | 'html' | 'hang'
let mode: Mode = 'ok'
const calls: string[] = []
let releaseHang: (() => void) | undefined

const fakeTelegram = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  idleTimeout: 60,
  async fetch(req) {
    const path = new URL(req.url).pathname
    calls.push(path)
    const json = (status: number, body: unknown) => Response.json(body, { status })
    switch (mode) {
      case 'ok':
        if (!path.endsWith('/getMe'))
          return json(404, { ok: false, error_code: 404, description: 'Not Found' })
        return json(200, {
          ok: true,
          result: {
            id: path.includes(OTHER_TOKEN) ? 5151 : 4242,
            is_bot: true,
            first_name: 'Agentoo',
            username: path.includes(OTHER_TOKEN) ? 'other_test_bot' : 'agentoo_test_bot',
          },
        })
      case 'unauthorized':
        return json(401, { ok: false, error_code: 401, description: 'Unauthorized' })
      case 'not_found':
        return json(404, { ok: false, error_code: 404, description: 'Not Found' })
      case 'echo500':
        // A misbehaving proxy that quotes the request URL back, token and all.
        return json(500, {
          ok: false,
          error_code: 500,
          description: `Internal error while handling ${req.url} (path ${path})`,
        })
      case 'rate_limited':
        return json(429, {
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 5',
          parameters: { retry_after: 5 },
        })
      case 'html':
        return new Response(`<html><body>Bad gateway for ${path}</body></html>`, {
          status: 502,
          headers: { 'content-type': 'text/html' },
        })
      case 'hang':
        await new Promise<void>((resolve) => {
          releaseHang = resolve
          setTimeout(resolve, 20_000)
        })
        return json(200, { ok: true, result: { id: 1, is_bot: true, first_name: 'late' } })
    }
  },
})
process.env.TELEGRAM_API_BASE_URL = `http://127.0.0.1:${fakeTelegram.port}`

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

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: () => ({
    async *[Symbol.asyncIterator]() {},
  }),
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY: '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__',
}))

const { eq, sql } = await import('drizzle-orm')
const { closeDb, db } = await import('@/db/client')
const { systemSettings } = await import('@/db/schema')
const { logger } = await import('@/lib/logger')
const settingsModule = await import('@/features/telegram/settings')
const { createApp } = await import('@/app')

// --- capture everything the process says -------------------------------------

/** Restores the real stdout/stderr writers first (the captured ones would
 * swallow the facts line), and resolves once the line is flushed: the facts
 * are large, and exiting straight after a write can truncate it on a pipe. */
const printFacts = (line: string) => {
  for (const [stream, write] of originalWrites) stream.write = write
  return new Promise<void>((resolve) => process.stdout.write(`${line}\n`, () => resolve()))
}
const logs: string[] = []
const render = (value: unknown): string => {
  if (value instanceof Error) {
    const cause = (value as { cause?: unknown }).cause
    return `${value.name}: ${value.message}\n${value.stack ?? ''}${cause === undefined ? '' : `\ncause: ${render(cause)}`}`
  }
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
logger.setReporters([
  {
    log: (entry: { type: string; args?: unknown[]; message?: string }) => {
      logs.push(
        `[logger.${entry.type}] ${[entry.message, ...(entry.args ?? [])]
          .filter((x) => x !== undefined)
          .map(render)
          .join(' ')}`,
      )
    },
  },
])
logger.level = 5
for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) {
  console[method] = (...args: unknown[]) => {
    logs.push(`[console.${method}] ${args.map(render).join(' ')}`)
  }
}
const originalWrites = [
  [process.stdout, process.stdout.write],
  [process.stderr, process.stderr.write],
] as const
for (const stream of [process.stdout, process.stderr]) {
  const name = stream === process.stdout ? 'stdout' : 'stderr'
  stream.write = ((chunk: unknown) => {
    logs.push(
      `[${name}] ${typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString()}`,
    )
    return true
  }) as typeof stream.write
}

const app = createApp()
const facts: Record<string, unknown> = {
  tokens: { TOKEN, OTHER_TOKEN, BAD_TOKEN },
}
/** Every response body any scenario saw, for the parent's leak check. */
const bodies: string[] = []

type Res = { status: number; body: any; text: string }

async function request(method: string, path: string, body?: unknown): Promise<Res> {
  const res = await app.request(path, {
    method,
    ...(body !== undefined && {
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    }),
  })
  const text = await res.text()
  bodies.push(text)
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = { raw: text }
  }
  return { status: res.status, body: parsed, text }
}

const put = (body: unknown) => request('PUT', '/api/telegram/settings', body)

async function storedRaw(): Promise<unknown> {
  const rows = await db
    .select({ value: systemSettings.value })
    .from(systemSettings)
    .where(eq(systemSettings.key, 'telegram'))
  return rows.length === 0 ? null : rows[0]?.value
}

/** Runs `fn`, and reports the response plus whether the stored row and the
 * fake's call log changed while it ran. */
async function probe(fn: () => Promise<Res>) {
  const before = JSON.stringify(await storedRaw())
  const callsBefore = calls.length
  const logsBefore = logs.length
  const started = Date.now()
  const res = await fn()
  return {
    status: res.status,
    body: res.body,
    storedUnchanged: JSON.stringify(await storedRaw()) === before,
    telegramCalls: calls.slice(callsBefore).map((p) => p.replace(/\/bot[^/]+\//, '/bot<T>/')),
    logs: logs.slice(logsBefore),
    ms: Date.now() - started,
  }
}

async function main() {
  // --- 1. a fresh database ---------------------------------------------------
  {
    const get = await request('GET', '/api/telegram/settings')
    const enableNoToken = await probe(() => put({ enabled: true, publicBaseUrl: null }))
    facts.fresh = {
      get: { status: get.status, body: get.body },
      enableNoToken: { ...enableNoToken, rowAfter: await storedRaw() },
    }
  }

  // --- 2. saving a token ---------------------------------------------------------
  const updatedAts: string[] = []
  const track = async () => {
    const s = await settingsModule.readTelegramSettings()
    updatedAts.push(s.updatedAt)
    return s
  }
  {
    mode = 'ok'
    const save = await probe(() =>
      put({ enabled: false, publicBaseUrl: null, botToken: `  ${TOKEN}  ` }),
    )
    const stored = await track()
    const get = await request('GET', '/api/telegram/settings')
    facts.saveToken = {
      save,
      storedToken: stored.botToken === TOKEN,
      storedEnabledAt: stored.enabledAt,
      get: { status: get.status, body: get.body, keys: Object.keys(get.body ?? {}).sort() },
    }
  }

  // --- 3. enabling, keeping the token; https + trailing slash ----------------
  {
    const enable = await probe(() =>
      put({ enabled: true, publicBaseUrl: 'https://agentoo.example.org/' }),
    )
    const afterEnable = await track()
    const again = await probe(() =>
      put({ enabled: true, publicBaseUrl: 'https://agentoo.example.org/app/' }),
    )
    const afterAgain = await track()
    const disable = await probe(() => put({ enabled: false, publicBaseUrl: null }))
    const afterDisable = await track()
    await Bun.sleep(5)
    const reenable = await probe(() => put({ enabled: true, publicBaseUrl: null }))
    const afterReenable = await track()
    facts.enable = {
      enable,
      afterEnable: {
        tokenKept: afterEnable.botToken === TOKEN,
        enabled: afterEnable.enabled,
        enabledAt: afterEnable.enabledAt,
        publicBaseUrl: afterEnable.publicBaseUrl,
      },
      again,
      afterAgain: { enabledAt: afterAgain.enabledAt, publicBaseUrl: afterAgain.publicBaseUrl },
      disable: { status: disable.status },
      afterDisable: {
        enabled: afterDisable.enabled,
        enabledAt: afterDisable.enabledAt,
        tokenKept: afterDisable.botToken === TOKEN,
      },
      reenable: { status: reenable.status },
      afterReenable: { enabledAt: afterReenable.enabledAt },
    }
  }

  // --- 4. rapid writes still get strictly increasing updatedAt ----------------
  {
    for (let i = 0; i < 5; i++) {
      await settingsModule.writeTelegramSettings({ publicBaseUrl: null })
      await track()
    }
    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () => put({ enabled: true, publicBaseUrl: null })),
    )
    await track()
    facts.updatedAt = {
      sequence: updatedAts,
      concurrentStatuses: concurrent.map((r) => r.status),
    }
  }

  // --- 5. public URL validation, before any network call ------------------------
  {
    const cases: Record<string, string> = {
      http: 'http://agentoo.example.org',
      notAUrl: 'not a url',
      credentials: 'https://user:pw@agentoo.example.org',
      query: 'https://agentoo.example.org/?a=1',
      fragment: 'https://agentoo.example.org/#x',
      javascript: 'javascript:alert(1)',
    }
    const results: Record<string, unknown> = {}
    for (const [name, url] of Object.entries(cases)) {
      const r = await probe(() => put({ enabled: true, publicBaseUrl: url, botToken: OTHER_TOKEN }))
      results[name] = {
        status: r.status,
        body: r.body,
        storedUnchanged: r.storedUnchanged,
        telegramCalls: r.telegramCalls.length,
      }
    }
    const blank = await probe(() => put({ enabled: true, publicBaseUrl: '   ' }))
    facts.publicUrl = { results, blank: { status: blank.status, body: blank.body } }
  }

  // --- 6. a token Telegram rejects -------------------------------------------------
  {
    mode = 'unauthorized'
    const unauthorized = await probe(() =>
      put({ enabled: true, publicBaseUrl: null, botToken: BAD_TOKEN }),
    )
    mode = 'not_found'
    const notFound = await probe(() =>
      put({ enabled: true, publicBaseUrl: null, botToken: BAD_TOKEN }),
    )
    mode = 'ok'
    const badCharset = await probe(() =>
      put({ enabled: true, publicBaseUrl: null, botToken: '123:abc/../getUpdates?x' }),
    )
    const empty = await probe(() => put({ enabled: true, publicBaseUrl: null, botToken: '   ' }))
    facts.invalidToken = { unauthorized, notFound, badCharset, empty }
  }

  // --- 7. Telegram unreachable, slow, or answering nonsense ------------------------
  {
    const realFetch = globalThis.fetch
    const results: Record<string, unknown> = {}

    mode = 'echo500'
    results.echo500 = await probe(() =>
      put({ enabled: true, publicBaseUrl: null, botToken: BAD_TOKEN }),
    )
    mode = 'rate_limited'
    results.rateLimited = await probe(() =>
      put({ enabled: true, publicBaseUrl: null, botToken: BAD_TOKEN }),
    )
    mode = 'html'
    results.html = await probe(() =>
      put({ enabled: true, publicBaseUrl: null, botToken: BAD_TOKEN }),
    )

    // A fetch failure whose own message and properties quote the URL, as
    // real runtimes' do.
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input)
      throw Object.assign(new TypeError(`fetch failed: unable to connect to ${url}`), {
        code: 'ECONNREFUSED',
        path: url,
        cause: new Error(`connect ECONNREFUSED ${url}`),
      })
    }) as unknown as typeof fetch
    try {
      results.networkThrow = await probe(() =>
        put({ enabled: true, publicBaseUrl: null, botToken: BAD_TOKEN }),
      )
    } finally {
      globalThis.fetch = realFetch
    }

    // A real refused connection: the same request, sent to a port nobody holds.
    const dead = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
    const deadPort = dead.port
    dead.stop(true)
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input))
      url.port = String(deadPort)
      return realFetch(url, init)
    }) as typeof fetch
    try {
      results.networkReal = await probe(() =>
        put({ enabled: true, publicBaseUrl: null, botToken: BAD_TOKEN }),
      )
    } finally {
      globalThis.fetch = realFetch
    }

    mode = 'hang'
    results.timeout = await probe(() =>
      put({ enabled: true, publicBaseUrl: null, botToken: BAD_TOKEN }),
    )
    releaseHang?.()
    mode = 'ok'
    facts.unreachable = results
  }

  // --- 8. validation errors never echo the token -----------------------------------
  {
    const longToken = `${TOKEN}${'x'.repeat(300)}`
    const tooLong = await probe(() =>
      put({ enabled: true, publicBaseUrl: null, botToken: longToken }),
    )
    const wrongType = await probe(() =>
      put({ enabled: 'yes', publicBaseUrl: null, botToken: TOKEN }),
    )
    const missingEnabled = await probe(() => put({ publicBaseUrl: null, botToken: TOKEN }))
    const malformedJson = await probe(() => put(`{"enabled": true, "botToken": "${TOKEN}"`))
    facts.validation = { tooLong, wrongType, missingEnabled, malformedJson }
  }

  // --- 9. replacing, then clearing the token -----------------------------------------
  {
    mode = 'ok'
    const replace = await probe(() =>
      put({ enabled: true, publicBaseUrl: null, botToken: OTHER_TOKEN }),
    )
    const afterReplace = await settingsModule.readTelegramSettings()
    const clear = await probe(() =>
      put({ enabled: true, publicBaseUrl: 'https://x.example.org', botToken: null }),
    )
    const afterClear = await settingsModule.readTelegramSettings()
    const enableAfterClear = await probe(() => put({ enabled: true, publicBaseUrl: null }))
    facts.clear = {
      replace: { status: replace.status, body: replace.body },
      afterReplaceIsOther: afterReplace.botToken === OTHER_TOKEN,
      clear: { status: clear.status, body: clear.body },
      afterClear: {
        enabled: afterClear.enabled,
        botToken: afterClear.botToken,
        botId: afterClear.botId,
        botUsername: afterClear.botUsername,
        publicBaseUrl: afterClear.publicBaseUrl,
      },
      enableAfterClear: {
        status: enableAfterClear.status,
        body: enableAfterClear.body,
        storedUnchanged: enableAfterClear.storedUnchanged,
      },
    }
  }

  // --- 10. the poller block, and a malformed stored row ---------------------------------
  {
    mode = 'ok'
    await put({ enabled: true, publicBaseUrl: null, botToken: TOKEN })
    await settingsModule.writePollerState({
      botId: 4242,
      lastUpdateId: 99,
      state: 'running',
      detail: null,
      heartbeatAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      allowlistSnapshot: [1, 2],
    })
    const withPoller = await request('GET', '/api/telegram/settings')

    // The token is still in there, next to a field of the wrong type.
    await db.execute(sql`
      update system_settings
         set value = jsonb_set(value, '{enabled}', '"definitely"'::jsonb)
       where key = 'telegram'`)
    const logsBefore = logs.length
    const malformed = await request('GET', '/api/telegram/settings')
    facts.poller = {
      withPoller: { status: withPoller.status, body: withPoller.body },
      malformed: { status: malformed.status, body: malformed.body, logs: logs.slice(logsBefore) },
    }
  }

  // --- 11. the allowlist ------------------------------------------------------------------
  {
    const list0 = await request('GET', '/api/telegram/users')
    const add = await request('POST', '/api/telegram/users', {
      telegramUserId: 123456789,
      label: '  My phone  ',
    })
    const dup = await request('POST', '/api/telegram/users', { telegramUserId: 123456789 })
    const big = await request('POST', '/api/telegram/users', {
      telegramUserId: 7_123_456_789,
      label: '   ',
    })
    const invalidIds: Record<string, number> = {}
    for (const [name, id] of Object.entries({
      zero: 0,
      negative: -5,
      fraction: 1.5,
      string: '123' as unknown as number,
      unsafe: 2 ** 53,
      missing: undefined as unknown as number,
    })) {
      invalidIds[name] = (
        await request('POST', '/api/telegram/users', { telegramUserId: id })
      ).status
    }
    const longLabel = await request('POST', '/api/telegram/users', {
      telegramUserId: 42,
      label: 'x'.repeat(101),
    })

    const patch = (id: string | number, body: unknown) =>
      request('PATCH', `/api/telegram/users/${id}`, body)
    const patched = await patch(123456789, { label: 'Renamed', defaultMode: 'qa' })
    const cleared = await patch(123456789, { label: null })
    const emptyPatch = await patch(123456789, {})
    const badMode = await patch(123456789, { defaultMode: 'bogus' })
    const patchMissing = await patch(999, { label: 'x' })
    const patchBadId = await patch('abc', { label: 'x' })
    const patchZero = await patch(0, { label: 'x' })

    const list1 = await request('GET', '/api/telegram/users')
    const del = await request('DELETE', '/api/telegram/users/123456789')
    const delAgain = await request('DELETE', '/api/telegram/users/123456789')
    const delBad = await request('DELETE', '/api/telegram/users/-1')
    const list2 = await request('GET', '/api/telegram/users')

    facts.users = {
      list0: { status: list0.status, body: list0.body },
      add: { status: add.status, body: add.body },
      dup: { status: dup.status, body: dup.body },
      big: { status: big.status, body: big.body },
      invalidIds,
      longLabel: longLabel.status,
      patched: { status: patched.status, body: patched.body },
      cleared: { status: cleared.status, body: cleared.body },
      emptyPatch: { status: emptyPatch.status, body: emptyPatch.body },
      badMode: badMode.status,
      patchMissing: { status: patchMissing.status, body: patchMissing.body },
      patchBadId: patchBadId.status,
      patchZero: patchZero.status,
      list1: list1.body,
      del: { status: del.status, text: del.text },
      delAgain: { status: delAgain.status, body: delAgain.body },
      delBad: delBad.status,
      list2: list2.body,
    }
  }

  // --- 12. OpenAPI ------------------------------------------------------------------------
  {
    // Straight from the app, not through `request`: the whole document would
    // bloat the leak corpus, and it is static text that never sees a token.
    const doc = (await (await app.request('/api/openapi.json')).json()) as {
      paths?: Record<string, Record<string, unknown>>
    }
    const paths = doc.paths ?? {}
    facts.openapi = {
      settings: Object.keys(paths['/api/telegram/settings'] ?? {}).sort(),
      users: Object.keys(paths['/api/telegram/users'] ?? {}).sort(),
      user: Object.keys(paths['/api/telegram/users/{telegramUserId}'] ?? {}).sort(),
    }
  }

  facts.allLogs = logs
  facts.allBodies = bodies
  facts.capturedSomething = logs.some((l) => l.includes('Could not check the Telegram bot token'))
  await printFacts(`__FACTS__${JSON.stringify(facts)}`)
}

main()
  .then(async () => {
    await closeDb()
    fakeTelegram.stop(true)
    process.exit(0)
  })
  .catch(async (error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    await printFacts(`__ERROR__${detail}`)
    await closeDb().catch(() => {})
    process.exit(1)
  })
