// The reconnect helper: the backoff schedule, jitter bounds, when the schedule
// resets, and stopping. The clock and the randomness are injected.

import { expect, test } from 'bun:test'
import { backoffDelay, Reconnector } from '../src/tunnel'
import { FakeClock, settle } from './tunnel-harness'

test('without jitter the schedule doubles from 1 s and flattens below the 30 s ceiling', () => {
  // random() = 0.5 is the middle of the jitter band, i.e. the nominal value.
  const middle = Array.from({ length: 9 }, (_, n) => backoffDelay(n, () => 0.5))
  expect(middle.slice(0, 5)).toEqual([1000, 2000, 4000, 8000, 16000])
  expect(middle.slice(5)).toEqual([24_000, 24_000, 24_000, 24_000])
})

test('every delay is between 1 s and 30 s, and the extremes of the jitter are reached', () => {
  for (let n = 0; n < 40; n++) {
    for (const r of [0, 0.001, 0.25, 0.5, 0.75, 0.999, 1]) {
      const delay = backoffDelay(n, () => r)
      expect(delay, `n=${n} r=${r}`).toBeGreaterThanOrEqual(1000)
      expect(delay, `n=${n} r=${r}`).toBeLessThanOrEqual(30_000)
    }
  }
  expect(backoffDelay(0, () => 0)).toBe(1000)
  expect(backoffDelay(50, () => 1)).toBe(30_000)
  expect(backoffDelay(50, () => 0)).toBe(18_000)
})

test('jitter spreads the waits: the same failure count gives different delays', () => {
  const delays = new Set<number>()
  let x = 0.1
  for (let i = 0; i < 50; i++) {
    x = (x * 9301 + 0.49297) % 1
    delays.add(backoffDelay(6, () => x))
  }
  expect(delays.size).toBeGreaterThan(30)
})

test('the delay never shrinks as failures mount, for a fixed random draw', () => {
  for (const r of [0, 0.3, 0.7, 1]) {
    let previous = 0
    for (let n = 0; n < 12; n++) {
      const delay = backoffDelay(n, () => r)
      expect(delay).toBeGreaterThanOrEqual(previous)
      previous = delay
    }
  }
})

test('custom bounds are honoured', () => {
  expect(backoffDelay(0, () => 0.5, 200, 1000)).toBe(200)
  for (let n = 0; n < 10; n++) expect(backoffDelay(n, () => 1, 200, 1000)).toBeLessThanOrEqual(1000)
})

// --- the loop --------------------------------------------------------------------------------------

function loop(options: {
  connect: (attempt: number) => Promise<{ closed: Promise<unknown> }>
  isFatal?: (error: unknown) => boolean
}) {
  const clock = new FakeClock()
  const retries: Array<{ attempt: number; delayMs: number; error?: unknown }> = []
  const attempts: number[] = []
  const reconnector = new Reconnector({
    connect: ({ attempt }) => {
      attempts.push(attempt)
      return options.connect(attempt)
    },
    isFatal: options.isFatal,
    onRetry: (info) => retries.push(info),
    clock,
    random: () => 0.5,
  })
  return { clock, retries, attempts, reconnector }
}

test('failed attempts back off along the schedule and the loop keeps going', async () => {
  const { clock, retries, attempts, reconnector } = loop({
    connect: async () => {
      throw new Error('hub unreachable')
    },
  })
  reconnector.start()
  await settle()
  expect(attempts).toEqual([1])
  expect(retries.map((r) => r.delayMs)).toEqual([1000])
  expect(reconnector.state).toBe('waiting')

  const expected = [1000, 2000, 4000, 8000, 16000, 24000, 24000]
  for (let i = 0; i < expected.length; i++) {
    clock.advance(expected[i] ?? 0)
    await settle()
  }
  expect(attempts).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  expect(retries.map((r) => r.delayMs)).toEqual([
    1000, 2000, 4000, 8000, 16000, 24000, 24000, 24000,
  ])
  expect(String(retries[0]?.error)).toContain('hub unreachable')
  await reconnector.stop()
})

test('it does not reconnect early', async () => {
  const { clock, attempts, reconnector } = loop({
    connect: async () => Promise.reject(new Error('no')),
  })
  reconnector.start()
  await settle()
  clock.advance(999)
  await settle()
  expect(attempts).toEqual([1])
  clock.advance(1)
  await settle()
  expect(attempts).toEqual([1, 2])
  await reconnector.stop()
})

test('a link that stays up long enough resets the backoff when it drops', async () => {
  const sessions: Array<() => void> = []
  let calls = 0
  const { clock, retries, attempts, reconnector } = loop({
    connect: async () => {
      calls++
      if (calls <= 3) throw new Error('not yet')
      return { closed: new Promise<void>((resolve) => sessions.push(resolve)) }
    },
  })
  reconnector.start()
  await settle()
  clock.advance(1000)
  await settle()
  clock.advance(2000)
  await settle()
  clock.advance(4000)
  await settle()
  expect(attempts).toEqual([1, 2, 3, 4])
  expect(reconnector.state).toBe('connected')

  clock.advance(31_000) // up for longer than the stable threshold
  sessions[0]?.()
  await settle()
  // Back to the start of the schedule, not on to the next step.
  expect(retries.at(-1)?.delayMs).toBe(1000)
  expect(reconnector.state).toBe('waiting')
  await reconnector.stop()
})

test('a link that drops quickly does not reset the backoff', async () => {
  const sessions: Array<() => void> = []
  const { clock, retries, reconnector } = loop({
    connect: async () => ({ closed: new Promise<void>((resolve) => sessions.push(resolve)) }),
  })
  reconnector.start()
  await settle()
  sessions[0]?.() // up for 0 ms
  await settle()
  expect(retries.at(-1)?.delayMs).toBe(1000)
  clock.advance(1000)
  await settle()
  clock.advance(5_000)
  sessions[1]?.() // up for 5 s: still flapping
  await settle()
  expect(retries.at(-1)?.delayMs).toBe(2000)
  clock.advance(2000)
  await settle()
  sessions[2]?.()
  await settle()
  expect(retries.at(-1)?.delayMs).toBe(4000)
  await reconnector.stop()
})

test('a fatal error stops the loop', async () => {
  const { clock, attempts, reconnector } = loop({
    connect: async () => {
      throw new Error('this key was revoked')
    },
    isFatal: (error) => String(error).includes('revoked'),
  })
  reconnector.start()
  await settle()
  expect(attempts).toEqual([1])
  expect(reconnector.state).toBe('stopped')
  clock.advance(60_000)
  await settle()
  expect(attempts).toEqual([1])
  expect(clock.pendingTimers).toBe(0)
})

test('stop() during a wait ends the loop and clears the timer', async () => {
  const { clock, attempts, reconnector } = loop({
    connect: async () => Promise.reject(new Error('no')),
  })
  reconnector.start()
  await settle()
  expect(clock.pendingTimers).toBe(1)
  await reconnector.stop()
  expect(reconnector.state).toBe('stopped')
  expect(clock.pendingTimers).toBe(0)
  clock.advance(60_000)
  await settle()
  expect(attempts).toEqual([1])
})

test('stop() while connected ends the loop, and the connect signal tells the link to close', async () => {
  let signal: AbortSignal | undefined
  const reconnector = new Reconnector({
    connect: async (attempt) => {
      signal = attempt.signal
      return { closed: new Promise(() => {}) }
    },
    clock: new FakeClock(),
    random: () => 0.5,
  })
  reconnector.start()
  await settle()
  expect(reconnector.state).toBe('connected')
  expect(signal?.aborted).toBe(false)
  await reconnector.stop()
  expect(signal?.aborted).toBe(true)
  expect(reconnector.state).toBe('stopped')
})

test('a failure that arrives after stop() is ignored, and start() after stop() does nothing', async () => {
  let fail: (() => void) | undefined
  const { attempts, retries, reconnector } = loop({
    connect: () =>
      new Promise((_, reject) => {
        fail = () => reject(new Error('late'))
      }),
  })
  reconnector.start()
  await settle()
  const stopping = reconnector.stop()
  fail?.()
  await stopping
  expect(retries).toEqual([])
  reconnector.start()
  await settle()
  expect(attempts).toEqual([1])
})

test('start() twice runs one loop', async () => {
  const { attempts, reconnector } = loop({ connect: async () => Promise.reject(new Error('no')) })
  reconnector.start()
  reconnector.start()
  await settle()
  expect(attempts).toEqual([1])
  await reconnector.stop()
})

test('a reconnect wait keeps the process alive; nothing else the tunnel schedules does', async () => {
  const { clock, reconnector } = loop({ connect: async () => Promise.reject(new Error('no')) })
  reconnector.start()
  await settle()
  expect(clock.keepAlive).toEqual([true])
  await reconnector.stop()
})
