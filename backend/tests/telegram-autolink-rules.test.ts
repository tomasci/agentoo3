// The pure decisions behind auto-linking (autolink-rules.ts): who a session is
// linked for, when a session is held for an automation that may still claim it,
// which Telegram refusals mean "this user cannot be written to", and the retry
// schedule. Plain values in, plain values out; the scan that uses them is driven
// end to end in telegram-bot-autolink.test.ts.

import { describe, expect, test } from 'bun:test'
import './setup-env'
import {
  awaitsOrigin,
  BATCH_SIZE,
  GRACE_MS,
  isUnreachableError,
  MAX_ATTEMPTS,
  MAX_ORIGIN_WAIT_MS,
  retryDelayMs,
  wantsAutoLink,
} from '../src/features/telegram/autolink-rules'
import { TelegramApiError } from '../src/features/telegram/client'

const T = Date.parse('2026-12-01T12:00:00.000Z')
const WEB = '11111111-1111-4111-8111-111111111111'
const API = '22222222-2222-4222-8222-222222222222'

const opted = (p: Partial<Parameters<typeof wantsAutoLink>[0]> = {}) => ({
  autoLink: true,
  autoLinkAutomations: false,
  autoLinkSince: new Date(T),
  unreachableAt: null,
  ...p,
})
const at = (ms: number) => ({ createdAt: new Date(ms) })

describe('constants', () => {
  test('match the documented values', () => {
    expect(GRACE_MS).toBe(15_000)
    expect(MAX_ORIGIN_WAIT_MS).toBe(600_000)
    expect(BATCH_SIZE).toBe(50)
    expect(MAX_ATTEMPTS).toBe(5)
  })
})

describe('wantsAutoLink', () => {
  test('a session created exactly at the switch-on moment counts; one ms before does not', () => {
    expect(wantsAutoLink(opted(), at(T), false)).toBe(true)
    expect(wantsAutoLink(opted(), at(T - 1), false)).toBe(false)
    expect(wantsAutoLink(opted(), at(T + 1), false)).toBe(true)
  })

  test('auto-link off: never, whatever else is set', () => {
    expect(wantsAutoLink(opted({ autoLink: false }), at(T + 1000), false)).toBe(false)
    expect(
      wantsAutoLink(opted({ autoLink: false, autoLinkAutomations: true }), at(T + 1000), true),
    ).toBe(false)
  })

  test('an automation session needs autoLinkAutomations; an ordinary one does not', () => {
    expect(wantsAutoLink(opted({ autoLinkAutomations: false }), at(T + 1), true)).toBe(false)
    expect(wantsAutoLink(opted({ autoLinkAutomations: true }), at(T + 1), true)).toBe(true)
    expect(wantsAutoLink(opted({ autoLinkAutomations: true }), at(T + 1), false)).toBe(true)
  })

  test('the since-check applies to automation sessions too', () => {
    expect(wantsAutoLink(opted({ autoLinkAutomations: true }), at(T - 1), true)).toBe(false)
  })

  test('an unreachable user is never linked', () => {
    expect(wantsAutoLink(opted({ unreachableAt: new Date(T) }), at(T + 1), false)).toBe(false)
  })

  test('on with no since stamp (a hand-edited row) links nothing rather than everything', () => {
    expect(wantsAutoLink(opted({ autoLinkSince: null }), at(T + 1), false)).toBe(false)
  })
})

describe('awaitsOrigin', () => {
  const session = { projectId: WEB, createdAt: new Date(T) }
  const now = T + 20_000

  test('a dispatching run of the same project that started before the session holds it', () => {
    expect(awaitsOrigin(session, [{ projectId: WEB, startedAt: new Date(T - 1) }], now)).toBe(true)
  })

  test('started in the very millisecond of the session still holds it', () => {
    expect(awaitsOrigin(session, [{ projectId: WEB, startedAt: new Date(T) }], now)).toBe(true)
  })

  test('a run that started after the session was created cannot be its origin', () => {
    expect(awaitsOrigin(session, [{ projectId: WEB, startedAt: new Date(T + 1) }], now)).toBe(
      false,
    )
  })

  test("another project's run does not hold it", () => {
    expect(awaitsOrigin(session, [{ projectId: API, startedAt: new Date(T - 1000) }], now)).toBe(
      false,
    )
  })

  test('no open dispatches: not held', () => {
    expect(awaitsOrigin(session, [], now)).toBe(false)
  })

  test('the hold expires exactly 10 minutes after the session was created', () => {
    const open = [{ projectId: WEB, startedAt: new Date(T - 1000) }]
    expect(awaitsOrigin(session, open, T + MAX_ORIGIN_WAIT_MS - 1)).toBe(true)
    expect(awaitsOrigin(session, open, T + MAX_ORIGIN_WAIT_MS)).toBe(false)
  })

  test('one matching run among others is enough', () => {
    const open = [
      { projectId: API, startedAt: new Date(T - 1000) },
      { projectId: WEB, startedAt: new Date(T + 5000) },
      { projectId: WEB, startedAt: new Date(T - 5000) },
    ]
    expect(awaitsOrigin(session, open, now)).toBe(true)
  })
})

describe('isUnreachableError', () => {
  const api = (code: number, description: string) =>
    new TelegramApiError('createForumTopic', code, description)

  test('403 (blocked) is unreachable', () => {
    expect(isUnreachableError(api(403, 'Forbidden: bot was blocked by the user'))).toBe(true)
  })

  test('400 "chat not found" is unreachable, case-insensitively', () => {
    expect(isUnreachableError(api(400, 'Bad Request: chat not found'))).toBe(true)
    expect(isUnreachableError(api(400, 'Bad Request: Chat Not Found'))).toBe(true)
  })

  test('other 400s are not', () => {
    expect(isUnreachableError(api(400, 'Bad Request: message thread not found'))).toBe(false)
    expect(isUnreachableError(api(400, "Bad Request: can't parse entities"))).toBe(false)
  })

  test('500 and 429 are not', () => {
    expect(isUnreachableError(api(500, 'Internal Server Error'))).toBe(false)
    expect(isUnreachableError(api(429, 'Too Many Requests: retry after 5'))).toBe(false)
  })

  test('a non-Telegram error, even one whose message says "chat not found", is not', () => {
    expect(isUnreachableError(new Error('400 chat not found'))).toBe(false)
    expect(isUnreachableError(null)).toBe(false)
  })
})

describe('retryDelayMs', () => {
  test('5, 10, 20, 40 seconds after the 1st to 4th failure', () => {
    expect([1, 2, 3, 4].map(retryDelayMs)).toEqual([5_000, 10_000, 20_000, 40_000])
  })
})
