// subscribeAllSessions (lib/events.ts) over the wire, against fake-redis.ts's
// PSUBSCRIBE support: one connection for every session's channel, the caller's
// `wants` consulted on the channel suffix before any parsing, malformed
// payloads skipped, and a throwing predicate or handler costing one event and
// never the connection.
//
// Its own process (see run-isolated.ts): session-stream.test.ts starts a fake
// Redis on the shared FAKE_REDIS_PORT in the shared `bun test tests/` process,
// and two fakes on one port would split connections between them.

import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import Redis from 'ioredis'
import { startFakeRedis } from './fake-redis'
import { FAKE_REDIS_PORT } from './setup-env'

const redis = startFakeRedis(FAKE_REDIS_PORT)
afterAll(() => redis.stop())

const events = await import('../src/lib/events')
const { logger } = await import('../src/lib/logger')

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms))

// A raw publisher, for payloads publishSessionEvent would never produce.
const raw = new Redis(`redis://127.0.0.1:${FAKE_REDIS_PORT}`, { enableReadyCheck: false })
afterAll(() => raw.disconnect())

const S1 = '11111111-1111-4111-8111-111111111111'
const S2 = '22222222-2222-4222-8222-222222222222'
const S3 = '33333333-3333-4333-8333-333333333333'

const warnings: string[] = []
const uncaught: unknown[] = []
const originalWarn = logger.warn.bind(logger)
const onUncaught = (error: unknown) => uncaught.push(error)

beforeAll(() => {
  logger.warn = ((...args: unknown[]) => {
    warnings.push(args.map(String).join(' '))
  }) as typeof logger.warn
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onUncaught)
})
afterAll(() => {
  logger.warn = originalWarn
  process.off('uncaughtException', onUncaught)
  process.off('unhandledRejection', onUncaught)
})
afterEach(() => {
  warnings.length = 0
  uncaught.length = 0
})

test('one subscription receives every session’s events, tagged with the id from the channel', async () => {
  const got: [string, unknown][] = []
  const off = events.subscribeAllSessions(
    () => true,
    (id, e) => got.push([id, e]),
  )
  await settle()

  const turn = {
    kind: 'turn' as const,
    sessionId: S1,
    promptMessageId: 'p-1',
    promptSeq: 4,
    outcome: 'completed' as const,
    detail: null,
  }
  const rename = { kind: 'session' as const, sessionId: S2, title: 'Renamed' }
  const failed = { kind: 'status' as const, sessionId: S3, status: 'failed', lastError: 'boom' }
  await events.publishSessionEvent(turn)
  await events.publishSessionEvent(rename)
  await events.publishSessionEvent(failed)
  await settle()
  off()

  expect(got).toEqual([
    [S1, turn],
    [S2, rename],
    [S3, failed],
  ])
})

test('a multi-byte payload arrives intact', async () => {
  const got: unknown[] = []
  const off = events.subscribeAllSessions(
    () => true,
    (_id, e) => got.push(e),
  )
  await settle()
  const event = { kind: 'session' as const, sessionId: S1, title: 'Переименовано — ✓' }
  await events.publishSessionEvent(event)
  await settle()
  off()
  expect(got).toEqual([event])
})

test('control-channel traffic is not picked up by the session pattern', async () => {
  const got: unknown[] = []
  const off = events.subscribeAllSessions(
    () => true,
    (_id, e) => got.push(e),
  )
  await settle()
  await events.publishControl(S1, { kind: 'interrupt' })
  await settle()
  off()
  expect(got).toEqual([])
})

test('`wants` is asked with the bare session id, and an unwanted payload is never JSON.parse’d', async () => {
  const asked: string[] = []
  const got: [string, unknown][] = []
  const parsed: string[] = []
  const realParse = JSON.parse
  // Only the strings this test publishes are recorded; anything else ioredis
  // or bun parse meanwhile passes straight through.
  const marker = '"marker-'
  JSON.parse = ((
    text: string,
    reviver?: (this: unknown, key: string, value: unknown) => unknown,
  ) => {
    if (typeof text === 'string' && text.includes(marker)) parsed.push(text)
    return realParse(text, reviver)
  }) as typeof JSON.parse
  try {
    const off = events.subscribeAllSessions(
      (id) => {
        asked.push(id)
        return id === S1
      },
      (id, e) => got.push([id, e]),
    )
    await settle()
    const unwanted = JSON.stringify({ kind: 'session', sessionId: S2, title: 'marker-unwanted' })
    const wanted = JSON.stringify({ kind: 'session', sessionId: S1, title: 'marker-wanted' })
    await raw.publish(events.sessionChannel(S2), unwanted)
    await raw.publish(events.sessionChannel(S1), wanted)
    await settle()
    off()

    expect(asked).toEqual([S2, S1])
    expect(parsed).toEqual([wanted])
    expect(got).toEqual([[S1, { kind: 'session', sessionId: S1, title: 'marker-wanted' }]])
  } finally {
    JSON.parse = realParse
  }
})

test('malformed payloads are skipped with a warning; the next good one still arrives', async () => {
  const got: unknown[] = []
  const off = events.subscribeAllSessions(
    () => true,
    (_id, e) => got.push(e),
  )
  await settle()
  const ch = events.sessionChannel(S1)
  for (const bad of ['not json', 'null', '42', '"a string"', '{}', '[1,2]', '{"kind"']) {
    await raw.publish(ch, bad)
  }
  const good = { kind: 'status' as const, sessionId: S1, status: 'running' }
  await events.publishSessionEvent(good)
  await settle()
  off()

  expect(got).toEqual([good])
  expect(
    warnings.filter((w) => w.includes(`Dropped a malformed session event for ${S1}`)).length,
  ).toBe(7)
  expect(uncaught).toEqual([])
})

test('a handler that throws costs that one event, not the subscription', async () => {
  const got: unknown[] = []
  let calls = 0
  const off = events.subscribeAllSessions(
    () => true,
    (_id, e) => {
      calls++
      if (calls === 1) throw new Error('handler exploded')
      got.push(e)
    },
  )
  await settle()
  const first = { kind: 'status' as const, sessionId: S1, status: 'running' }
  const second = { kind: 'status' as const, sessionId: S1, status: 'completed' }
  await events.publishSessionEvent(first)
  await settle()
  await events.publishSessionEvent(second)
  await settle()
  off()

  expect(calls).toBe(2)
  expect(got).toEqual([second])
  expect(warnings.some((w) => w.includes('handler threw') && w.includes('handler exploded'))).toBe(
    true,
  )
  expect(uncaught).toEqual([])
})

test('a `wants` that throws skips that event and keeps the subscription', async () => {
  const got: unknown[] = []
  let calls = 0
  const off = events.subscribeAllSessions(
    () => {
      calls++
      if (calls === 1) throw new Error('predicate exploded')
      return true
    },
    (_id, e) => got.push(e),
  )
  await settle()
  const first = { kind: 'status' as const, sessionId: S1, status: 'running' }
  const second = { kind: 'status' as const, sessionId: S2, status: 'completed' }
  await events.publishSessionEvent(first)
  await settle()
  await events.publishSessionEvent(second)
  await settle()
  off()

  expect(got).toEqual([second])
  expect(warnings.some((w) => w.includes('filter threw') && w.includes('predicate exploded'))).toBe(
    true,
  )
  expect(uncaught).toEqual([])
})

test('each publish is delivered exactly once, alongside an ordinary per-session subscriber', async () => {
  const all: unknown[] = []
  const one: unknown[] = []
  const offAll = events.subscribeAllSessions(
    () => true,
    (_id, e) => all.push(e),
  )
  const offOne = events.subscribeSession(S1, (e) => one.push(e))
  await settle()
  const event = { kind: 'status' as const, sessionId: S1, status: 'queued' }
  await events.publishSessionEvent(event)
  await settle()
  offAll()
  offOne()
  expect(all).toEqual([event])
  expect(one).toEqual([event])
})

test('the returned function unsubscribes', async () => {
  const got: unknown[] = []
  const off = events.subscribeAllSessions(
    () => true,
    (_id, e) => got.push(e),
  )
  await settle()
  off()
  await settle()
  await events.publishSessionEvent({ kind: 'status', sessionId: S1, status: 'idle' })
  await settle()
  expect(got).toEqual([])
})
