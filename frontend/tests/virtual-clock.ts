// A virtual clock for the long timers a component sets, so a test can sit
// through a two-minute check window or a five-minute restart in milliseconds.
//
// Only `setTimeout`/`setInterval` calls with a delay of one second or more are
// taken over and run on a virtual timeline; anything shorter (React, Base UI,
// TanStack Query's zero-delay scheduling) passes straight through to the real
// timers. `Date.now` moves with the virtual time too, so code that measures an
// elapsed time against it agrees with the timers. `new Date()` with no
// argument is *not* moved — the code under test must read the clock through
// `Date.now()`.
//
// Bun's `jest.useFakeTimers()` was tried first and dropped: with it, every test
// passed, but the *next* file in the run (reproduced 3/3 with
// tests/ports-page-verify.test.tsx) hung forever, because a zero-delay
// `setTimeout` (i18next's `init`) never fired again in that process even after
// `jest.useRealTimers()`. Bun 1.4.0, not reduced to a minimal repro.
//
// `advance` fires due timers one at a time and lets real, zero-delay turns pass
// after each, so work a timer kicks off (a fetch, its state update, the next
// timer it sets) lands before the clock moves on. A chain such as "poll, wait
// two seconds, poll" therefore takes the number of polls it would in real
// time, instead of collapsing into one.

type VirtualTimer = { id: number; due: number; every: number | null; fn: () => void }

/** Delays at or above this run on the virtual clock; shorter ones stay real. */
const VIRTUAL_FROM_MS = 1_000
// Ids far above anything Bun hands out, so a clear can tell them apart.
const BASE = 1_000_000_000

export function createVirtualClock() {
  const g = globalThis as unknown as Record<string, unknown>
  const real = {
    setTimeout: globalThis.setTimeout,
    setInterval: globalThis.setInterval,
    clearTimeout: globalThis.clearTimeout,
    clearInterval: globalThis.clearInterval,
    now: Date.now,
  }
  let now = 0
  let wallStart = 0
  let nextId = 1
  let timers: VirtualTimer[] = []

  const schedule = (every: boolean) =>
    ((fn: () => void, ms = 0, ...args: unknown[]) => {
      if (ms < VIRTUAL_FROM_MS) {
        const realFn = (every ? real.setInterval : real.setTimeout) as (...a: unknown[]) => unknown
        return realFn(fn, ms, ...args)
      }
      const id = BASE + nextId++
      timers.push({ id, due: now + ms, every: every ? ms : null, fn: () => fn(...(args as [])) })
      return id
    }) as unknown

  const clear = (realClear: (id: unknown) => void) => (id: unknown) => {
    if (typeof id === 'number' && id > BASE) timers = timers.filter((t) => t.id !== id)
    else realClear(id)
  }

  /** A few real zero-delay turns: enough for a promise chain and the React
   *  and TanStack scheduling behind it to settle. */
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => real.setTimeout(r, 0))
  }

  return {
    install() {
      now = 0
      wallStart = real.now()
      timers = []
      g.setTimeout = schedule(false)
      g.setInterval = schedule(true)
      g.clearTimeout = clear(real.clearTimeout as (id: unknown) => void)
      g.clearInterval = clear(real.clearInterval as (id: unknown) => void)
      Date.now = () => wallStart + now
    },
    uninstall() {
      Object.assign(g, {
        setTimeout: real.setTimeout,
        setInterval: real.setInterval,
        clearTimeout: real.clearTimeout,
        clearInterval: real.clearInterval,
      })
      Date.now = real.now
      timers = []
    },
    /** Move virtual time forward by `ms`, firing every timer that comes due in
     *  order. Call it inside `await act(async () => …)`. */
    async advance(ms: number) {
      const target = now + ms
      for (;;) {
        const next = timers.filter((t) => t.due <= target).sort((a, b) => a.due - b.due)[0]
        if (!next) break
        now = next.due
        if (next.every === null) timers = timers.filter((t) => t !== next)
        else next.due += next.every
        next.fn()
        await flush()
      }
      now = target
      await flush()
    },
    /** Let real turns pass without moving the virtual clock. */
    flush,
    /** Virtual timers still waiting. */
    pending: () => timers.length,
    realSetTimeout: real.setTimeout,
  }
}
