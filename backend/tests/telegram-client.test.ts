// features/telegram/client.ts on its own: the token never leaves through an
// error, whatever went wrong (Telegram said no, the network failed, the call
// timed out, the answer was garbage, a fetch error quoted the URL), and
// redactBotToken strips it from URL-shaped text. A local Bun.serve stands in
// for Telegram; the token is a made-up string in Telegram's shape.
//
// The client imports nothing from the app (no env, no db, no logger), so this
// runs in the shared `bun test tests/` process without a child.

import { afterAll, describe, expect, test } from 'bun:test'
import {
  createTelegramClient,
  type FetchLike,
  hasBotTokenCharset,
  redactBotToken,
  TelegramApiError,
  TelegramNetworkError,
} from '../src/features/telegram/client'

const TOKEN = '987654321:AAH-fake_client_test_token_0123456789'
const SECRET = TOKEN.slice(TOKEN.indexOf(':') + 1)

type Mode = 'ok' | 'unauthorized' | 'not_found' | 'echo' | 'html' | 'hang' | 'wrong_result'
let mode: Mode = 'ok'
const seen: { method: string; path: string; contentType: string | null; body: string }[] = []

const fake = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  idleTimeout: 30,
  async fetch(req) {
    const url = new URL(req.url)
    seen.push({
      method: req.method,
      path: url.pathname,
      contentType: req.headers.get('content-type'),
      body: await req.text(),
    })
    const json = (status: number, body: unknown) => Response.json(body, { status })
    switch (mode) {
      case 'ok':
        return json(200, {
          ok: true,
          result: { id: 42, is_bot: true, first_name: 'B', username: 'b_bot', extra: 1 },
        })
      case 'unauthorized':
        return json(401, { ok: false, error_code: 401, description: 'Unauthorized' })
      case 'not_found':
        return json(404, { ok: false, error_code: 404, description: 'Not Found' })
      case 'echo':
        return json(400, {
          ok: false,
          error_code: 400,
          description: `Bad Request: cannot handle ${req.url} for token ${TOKEN} (${encodeURIComponent(TOKEN)})`,
        })
      case 'html':
        return new Response(`<html>${req.url}</html>`, { status: 502 })
      case 'wrong_result':
        return json(200, { ok: true, result: { first_name: TOKEN } })
      case 'hang':
        await Bun.sleep(3_000)
        return json(200, { ok: true, result: {} })
    }
  },
})
afterAll(() => fake.stop(true))
const BASE = `http://127.0.0.1:${fake.port}`

/** Every way an error might be printed or shipped somewhere. */
function everyRendering(error: unknown): string {
  const e = error as Record<string, unknown> & Error
  return [
    String(error),
    e.message,
    e.stack ?? '',
    JSON.stringify(error),
    JSON.stringify(Object.fromEntries(Object.entries(e))),
    Bun.inspect(error),
    e.cause === undefined ? '' : Bun.inspect(e.cause),
  ].join('\n')
}

async function failure(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to fail')
}

function expectNoToken(text: string) {
  expect(text).not.toContain(TOKEN)
  expect(text).not.toContain(SECRET)
  expect(text).not.toContain(encodeURIComponent(TOKEN))
}

// --- redactBotToken -------------------------------------------------------------

describe('redactBotToken', () => {
  test('removes the token from a Bot API URL without being told the token', () => {
    const out = redactBotToken(`https://api.telegram.org/bot${TOKEN}/getUpdates?offset=5`)
    expect(out).toBe('https://api.telegram.org/bot<redacted>/getUpdates?offset=5')
  })

  test('removes it from a file-download URL', () => {
    const out = redactBotToken(`https://api.telegram.org/file/bot${TOKEN}/photos/file_1.jpg`)
    expect(out).toBe('https://api.telegram.org/file/bot<redacted>/photos/file_1.jpg')
  })

  test('removes every occurrence, and a different token’s path too', () => {
    const other = '111:BBB_other-secret'
    const out = redactBotToken(`a /bot${TOKEN}/x b /bot${TOKEN}/y c /bot${other}/z`)
    expectNoToken(out)
    expect(out).not.toContain('BBB_other-secret')
    expect(out).toBe('a /bot<redacted>/x b /bot<redacted>/y c /bot<redacted>/z')
  })

  test('with the token given, removes it outside a URL and percent-encoded', () => {
    const out = redactBotToken(
      `token ${TOKEN} encoded ${encodeURIComponent(TOKEN)} path /bot${TOKEN}/getMe`,
      TOKEN,
    )
    expectNoToken(out)
  })

  test('leaves text without a token alone', () => {
    expect(redactBotToken('Bad Request: chat not found', TOKEN)).toBe('Bad Request: chat not found')
    expect(redactBotToken('/robot42:abc is not a bot path')).toBe('/robot42:abc is not a bot path')
  })
})

describe('hasBotTokenCharset', () => {
  test('accepts a token-shaped string and refuses URL-significant characters', () => {
    expect(hasBotTokenCharset(TOKEN)).toBe(true)
    for (const bad of ['', '1:a/b', '1:a?b', '1:a#b', '1:a b', '1:a%2F', '1:..', '1:a\nb']) {
      expect(hasBotTokenCharset(bad)).toBe(false)
    }
  })
})

// --- the happy path ----------------------------------------------------------------

test('getMe POSTs JSON to /bot<token>/getMe and returns the parsed bot', async () => {
  mode = 'ok'
  seen.length = 0
  const me = await createTelegramClient(TOKEN, { baseUrl: `${BASE}/` }).getMe()
  expect(me.id).toBe(42)
  expect(me.username).toBe('b_bot')
  expect(seen).toEqual([
    { method: 'POST', path: `/bot${TOKEN}/getMe`, contentType: 'application/json', body: '{}' },
  ])
})

test('a token with URL-significant characters is refused at construction, without echoing it', () => {
  const bad = `${TOKEN}/../../getUpdates`
  let thrown: unknown
  try {
    createTelegramClient(bad)
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(Error)
  expectNoToken(everyRendering(thrown))
})

// --- errors never carry the token -------------------------------------------------------

test('401: a TelegramApiError flagged isInvalidToken, with no token anywhere in it', async () => {
  mode = 'unauthorized'
  const error = await failure(() => createTelegramClient(TOKEN, { baseUrl: BASE }).getMe())
  expect(error).toBeInstanceOf(TelegramApiError)
  const e = error as TelegramApiError
  expect(e.code).toBe(401)
  expect(e.isInvalidToken).toBe(true)
  expect(e.method).toBe('getMe')
  expect(e.message).toBe('Telegram getMe failed: 401 Unauthorized')
  expectNoToken(everyRendering(error))
})

test('404: also isInvalidToken (Telegram’s answer to a malformed token)', async () => {
  mode = 'not_found'
  const error = await failure(() => createTelegramClient(TOKEN, { baseUrl: BASE }).getMe())
  expect((error as TelegramApiError).isInvalidToken).toBe(true)
  expectNoToken(everyRendering(error))
})

test('a description that quotes the URL and the token is redacted in message and description', async () => {
  mode = 'echo'
  const error = await failure(() => createTelegramClient(TOKEN, { baseUrl: BASE }).getMe())
  const e = error as TelegramApiError
  expect(e).toBeInstanceOf(TelegramApiError)
  expect(e.description).toContain('<redacted>')
  expect(e.isInvalidToken).toBe(false)
  expectNoToken(everyRendering(error))
})

test('connection refused: TelegramNetworkError kind network, no token, no cause', async () => {
  const dead = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const deadPort = dead.port
  dead.stop(true)
  const error = await failure(() =>
    createTelegramClient(TOKEN, { baseUrl: `http://127.0.0.1:${deadPort}` }).getMe(),
  )
  expect(error).toBeInstanceOf(TelegramNetworkError)
  expect((error as TelegramNetworkError).kind).toBe('network')
  expect((error as Error).cause).toBeUndefined()
  expectNoToken(everyRendering(error))
})

test('a fetch error whose message, path and cause quote the URL does not carry it through', async () => {
  const leakyFetch: FetchLike = async (input) => {
    const url = String(input)
    throw Object.assign(new TypeError(`fetch failed: ${url}`), {
      code: 'ECONNRESET',
      path: url,
      cause: new Error(`socket hang up ${url}`),
    })
  }
  const error = await failure(() => createTelegramClient(TOKEN, { fetch: leakyFetch }).getMe())
  expect(error).toBeInstanceOf(TelegramNetworkError)
  expect((error as Error).message).toBe('Telegram getMe request failed: TypeError (ECONNRESET)')
  expectNoToken(everyRendering(error))
})

test('an error code that itself contains the token is not echoed', async () => {
  const leakyFetch: FetchLike = async () => {
    throw Object.assign(new Error('x'), { code: TOKEN })
  }
  const error = await failure(() => createTelegramClient(TOKEN, { fetch: leakyFetch }).getMe())
  expectNoToken(everyRendering(error))
})

test('timeout against a server that never answers in time: kind timeout, bounded, no token', async () => {
  mode = 'hang'
  const started = Date.now()
  const error = await failure(() =>
    createTelegramClient(TOKEN, { baseUrl: BASE, timeoutMs: 200 }).getMe(),
  )
  const elapsed = Date.now() - started
  expect(error).toBeInstanceOf(TelegramNetworkError)
  expect((error as TelegramNetworkError).kind).toBe('timeout')
  expect(elapsed).toBeLessThan(2_000)
  expectNoToken(everyRendering(error))
})

test('timeout with an injected fetch that ignores the abort signal still ends the call', async () => {
  const deafFetch: FetchLike = () => new Promise<Response>(() => {})
  const started = Date.now()
  const error = await failure(() =>
    createTelegramClient(TOKEN, { fetch: deafFetch, timeoutMs: 150 }).getMe(),
  )
  expect((error as TelegramNetworkError).kind).toBe('timeout')
  expect(Date.now() - started).toBeLessThan(1_500)
  expectNoToken(everyRendering(error))
})

test('a caller abort is kind aborted, not timeout', async () => {
  const deafFetch: FetchLike = () => new Promise<Response>(() => {})
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 50)
  const error = await failure(() =>
    createTelegramClient(TOKEN, { fetch: deafFetch, timeoutMs: 5_000 }).getUpdates({
      timeout: 0,
      signal: controller.signal,
    }),
  )
  expect((error as TelegramNetworkError).kind).toBe('aborted')
  expectNoToken(everyRendering(error))
})

test('a non-JSON answer is kind bad_response and does not quote the body', async () => {
  mode = 'html'
  const error = await failure(() => createTelegramClient(TOKEN, { baseUrl: BASE }).getMe())
  expect((error as TelegramNetworkError).kind).toBe('bad_response')
  expectNoToken(everyRendering(error))
})

test('a result of the wrong shape names the fields, never the values', async () => {
  mode = 'wrong_result'
  const error = await failure(() => createTelegramClient(TOKEN, { baseUrl: BASE }).getMe())
  expect((error as TelegramNetworkError).kind).toBe('bad_response')
  expect((error as Error).message).toContain('id')
  expectNoToken(everyRendering(error))
})

// --- downloadFile ---------------------------------------------------------------------

test('downloadFile refuses a path that could climb out or smuggle a query, without sending it', async () => {
  mode = 'ok'
  seen.length = 0
  const client = createTelegramClient(TOKEN, { baseUrl: BASE })
  for (const path of ['../x', 'a/../b', 'a//b', '/abs', 'a?b', 'a#b', 'a\\b', './a']) {
    const error = await failure(() => client.downloadFile(path))
    expect(error).toBeInstanceOf(Error)
    expectNoToken(everyRendering(error))
  }
  expect(seen).toEqual([])
})

test('a failed download is an error with no token in it', async () => {
  mode = 'not_found'
  const error = await failure(() =>
    createTelegramClient(TOKEN, { baseUrl: BASE }).downloadFile('documents/file_1.txt'),
  )
  expect(error).toBeInstanceOf(TelegramApiError)
  expectNoToken(everyRendering(error))
})
