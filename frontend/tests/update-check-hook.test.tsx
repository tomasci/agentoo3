// The update notice as the shell mounts it: `UpdateCheck` (features/updates)
// rendered next to the real `Toaster`, the way app/providers.tsx puts the
// Toaster beside the route tree — the half the pure lib tests in
// tests/update-check.test.ts cannot reach: the 5 s / hourly timers, the
// toast, its "How to update" action, the README drawer, and unmount.
//
// `@/shared/config/env` is mocked (through tests/mock-module.ts, so the fake
// does not leak into later files) because under `bun test` `env.appVersion`
// is `'dev'`, which never compares as older than anything — without the mock
// every "no toast" assertion below would pass for the wrong reason. See the
// header of tests/version-skew-alert.test.tsx for the same reasoning.
//
// Time is a small virtual clock (`clock` below) rather than Bun's
// `jest.useFakeTimers()`. Only `setTimeout`/`setInterval` calls with a delay of
// 1 s or more — the hook's 5 s and 1 h — are taken over and run on a virtual
// timeline; anything shorter (React, base-ui) passes straight through to the
// real timers. So "no fetch before 5 s" is still an actual 4 999 ms-vs-5 000 ms
// observation. Bun's fake timers were tried first and dropped: with them, every
// test here passed, but the *next* file in the run (reproduced 3/3 with
// tests/ports-page-verify.test.tsx) hung forever, because a zero-delay
// `setTimeout` (i18next's `init`) never fired again in that process even after
// `jest.useRealTimers()`. Bun 1.4.0, not reduced to a minimal repro. The global
// `fetch` is replaced by a recording fake answering a version.json body the
// test chooses; it, the clock, the logger.warn spy and the toast.add spy are
// all restored after each test.
//
// `toast.add` is spied (passing through) because the hook gives its toast a
// fixed id: a second notify for the same release would *replace* the first
// toast in place, so counting rendered toasts alone could not tell "no second
// notify" apart from "notified again".

import { afterEach, beforeAll, beforeEach, expect, type Mock, spyOn, test } from 'bun:test'
import { Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { mockModule } from './mock-module'

const ENV_MODULE = new URL('../src/shared/config/env.ts', import.meta.url).pathname
const CURRENT = '1.5.186'

await mockModule(ENV_MODULE, () => ({
  env: { apiUrl: '/api', appName: 'agentoo', appVersion: CURRENT },
  isProd: false,
}))

const { UpdateCheck } = await import('../src/features/updates')
const { VERSION_URL } = await import('../src/features/updates/lib/update-check')
const { Toaster, toast } = await import('../src/shared/ui/toast')
const { logger } = await import('../src/shared/lib/logger')
const { i18n } = await import('../src/shared/i18n')

const STORAGE_KEY = 'agentoo:update-notified-version'
const HOUR = 3_600_000

// --- virtual clock for long timers -------------------------------------------------

/** Delays at or above this run on the virtual clock; shorter ones stay real. */
const VIRTUAL_FROM_MS = 1_000

type VirtualTimer = { id: number; due: number; every: number | null; fn: () => void }

const clock = (() => {
  const real = {
    setTimeout: globalThis.setTimeout,
    setInterval: globalThis.setInterval,
    clearTimeout: globalThis.clearTimeout,
    clearInterval: globalThis.clearInterval,
  }
  let now = 0
  let nextId = 1
  let timers: VirtualTimer[] = []
  // Ids far above anything Bun hands out, so a clear can tell them apart.
  const BASE = 1_000_000_000
  const g = globalThis as unknown as Record<string, unknown>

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

  return {
    install() {
      now = 0
      timers = []
      g.setTimeout = schedule(false)
      g.setInterval = schedule(true)
      g.clearTimeout = clear(real.clearTimeout as (id: unknown) => void)
      g.clearInterval = clear(real.clearInterval as (id: unknown) => void)
    },
    uninstall() {
      Object.assign(g, real)
      timers = []
    },
    /** Move virtual time forward, firing every timer that comes due, in order. */
    tick(ms: number) {
      const target = now + ms
      for (;;) {
        const next = timers.filter((t) => t.due <= target).sort((a, b) => a.due - b.due)[0]
        if (!next) break
        now = next.due
        if (next.every === null) timers = timers.filter((t) => t !== next)
        else next.due += next.every
        next.fn()
      }
      now = target
    },
    pending: () => timers.length,
    realSetTimeout: real.setTimeout,
  }
})()

// --- fetch stub ------------------------------------------------------------------

type Call = { url: string; init: RequestInit | undefined }
let calls: Call[] = []
/** What the next fetch answers; a function so a test can hold it open. */
let answer: () => Promise<unknown> = async () => remote(CURRENT)
/** Set to make the next fetch hang until released (the in-flight case). */
let hold: { release: (r: unknown) => void } | null = null

function remote(version: string, status = 200) {
  const [major, minor, build] = version.split('.').map(Number)
  return { ok: status >= 200 && status < 300, status, json: async () => ({ major, minor, build }) }
}

const realFetch = globalThis.fetch
let toastAdd: Mock<typeof toast.add>
let warn: Mock<typeof logger.warn>
/** consola's LogFn also carries `.raw`; a bare `() => {}` does not type as one. */
const silent = Object.assign(() => {}, { raw: () => {} }) as typeof logger.warn

let container: HTMLDivElement
let root: Root | null = null

beforeAll(async () => {
  await i18n.changeLanguage('en')
})

beforeEach(() => {
  localStorage.clear()
  calls = []
  hold = null
  answer = async () => remote(CURRENT)
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return answer()
  }) as typeof fetch
  toastAdd = spyOn(toast, 'add')
  warn = spyOn(logger, 'warn').mockImplementation(silent)
  clock.install()
})

afterEach(async () => {
  await unmount()
  clock.uninstall()
  globalThis.fetch = realFetch
  toastAdd.mockRestore()
  warn.mockRestore()
  localStorage.clear()
  document.body.innerHTML = ''
})

async function flush() {
  // The check is a chain of awaits (fetch → json → notify → toast state), and
  // base-ui renders the toast/drawer through short real timers: a few real
  // zero-delay turns let all of it land.
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => clock.realSetTimeout(r, 0))
  }
}

async function advance(ms: number) {
  await act(async () => {
    clock.tick(ms)
    await flush()
  })
}

async function mount() {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <JotaiProvider>
        <UpdateCheck />
        <Toaster />
      </JotaiProvider>,
    )
  })
}

async function unmount() {
  if (!root) return
  const r = root
  root = null
  await act(async () => {
    r.unmount()
  })
  container.remove()
}

// The toast root is itself `role="dialog"` (base-ui), so the drawer is found
// by its own slot rather than by role.
const drawer = () => document.querySelector('[data-slot="drawer-popup"]')
const toasts = () => [...document.querySelectorAll('[data-slot="toast"]')]
const howToUpdate = () =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'How to update')

// --- timing ----------------------------------------------------------------------

test('no fetch before 5 s, one at 5 s, one more per hour after', async () => {
  await mount()
  await advance(4_999)
  expect(calls).toHaveLength(0)

  await advance(1)
  expect(calls).toHaveLength(1)
  expect(calls[0]?.url).toBe(VERSION_URL)

  await advance(HOUR)
  expect(calls).toHaveLength(2)
  await advance(HOUR)
  expect(calls).toHaveLength(3)
})

// --- the toast -------------------------------------------------------------------

test('a newer remote shows exactly one "Update available" toast with a "How to update" button', async () => {
  answer = async () => remote('1.5.190')
  await mount()
  await advance(5_000)

  expect(toastAdd).toHaveBeenCalledTimes(1)
  expect(toasts()).toHaveLength(1)
  const text = toasts()[0]?.textContent ?? ''
  expect(text).toContain('Update available')
  // The description names both versions — real translations, not keys.
  expect(text).toContain('1.5.190')
  expect(text).toContain(CURRENT)
  expect(text).not.toContain('updates.')
  expect(howToUpdate()).toBeDefined()
  expect(localStorage.getItem(STORAGE_KEY)).toBe('1.5.190')
})

test('"How to update" opens a drawer rendering the README: the agentoo h1 and an Install heading', async () => {
  answer = async () => remote('1.5.190')
  await mount()
  await advance(5_000)
  expect(drawer()).toBeNull()

  await act(async () => {
    howToUpdate()?.click()
  })
  await advance(1_000)

  const dialog = drawer()
  expect(dialog).not.toBeNull()
  expect(dialog?.getAttribute('role')).toBe('dialog')
  const h1 = [...(dialog?.querySelectorAll('h1') ?? [])].map((h) => h.textContent?.trim())
  expect(h1).toContain('agentoo')
  const headings = [...(dialog?.querySelectorAll('h1, h2, h3') ?? [])].map((h) =>
    h.textContent?.trim(),
  )
  expect(headings).toContain('Install')
  expect(dialog?.textContent).toContain('Updating agentoo')
})

for (const [name, version] of [
  ['an equal', CURRENT],
  ['an older', '1.5.185'],
] as const) {
  test(`${name} remote shows no toast, at 5 s or on the hourly check`, async () => {
    answer = async () => remote(version)
    await mount()
    await advance(5_000)
    await advance(HOUR)
    expect(calls).toHaveLength(2)
    expect(toastAdd).not.toHaveBeenCalled()
    expect(toasts()).toHaveLength(0)
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  })
}

test('the hourly check finding the same release adds no second toast', async () => {
  answer = async () => remote('1.5.190')
  await mount()
  await advance(5_000)
  await advance(HOUR)
  await advance(HOUR)
  expect(calls).toHaveLength(3)
  expect(toastAdd).toHaveBeenCalledTimes(1)
  expect(toasts()).toHaveLength(1)
})

test('a later, newer release on the hourly check does notify again', async () => {
  answer = async () => remote('1.5.190')
  await mount()
  await advance(5_000)
  answer = async () => remote('1.5.191')
  await advance(HOUR)
  expect(toastAdd).toHaveBeenCalledTimes(2)
  expect(
    toasts()
      .map((t) => t.textContent)
      .join(),
  ).toContain('1.5.191')
  expect(localStorage.getItem(STORAGE_KEY)).toBe('1.5.191')
})

test('after a reload (unmount + mount) the same release does not notify again', async () => {
  answer = async () => remote('1.5.190')
  await mount()
  await advance(5_000)
  expect(toastAdd).toHaveBeenCalledTimes(1)
  await unmount()

  await mount()
  await advance(5_000)
  expect(calls).toHaveLength(2)
  expect(toastAdd).toHaveBeenCalledTimes(1)
})

for (const [name, respond] of [
  ['a network error', async () => Promise.reject(new TypeError('Failed to fetch'))],
  ['a 404', async () => remote('1.5.190', 404)],
  ['invalid JSON', async () => ({ ok: true, status: 200, json: async () => JSON.parse('<html>') })],
] as const) {
  test(`${name} shows no toast, throws nothing, and logs a warn`, async () => {
    answer = respond
    await mount()
    await advance(5_000)
    expect(calls).toHaveLength(1)
    expect(toastAdd).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalled()
  })
}

// --- unmount ---------------------------------------------------------------------

test('unmount before 5 s clears both timers: no fetch, ever', async () => {
  answer = async () => remote('1.5.190')
  await mount()
  await advance(4_000)
  await unmount()
  await advance(3 * HOUR)
  expect(calls).toHaveLength(0)
  // Both the 5 s timeout and the hourly interval are gone, not just idle.
  expect(clock.pending()).toBe(0)
})

test('unmount after the first check stops the hourly one', async () => {
  await mount()
  await advance(5_000)
  expect(calls).toHaveLength(1)
  await unmount()
  await advance(3 * HOUR)
  expect(calls).toHaveLength(1)
  expect(clock.pending()).toBe(0)
})

test('a fetch in flight at unmount is aborted, and its late answer neither toasts nor writes storage', async () => {
  answer = () =>
    new Promise((resolve) => {
      hold = { release: resolve }
    })
  await mount()
  await advance(5_000)
  expect(calls).toHaveLength(1)
  expect(calls[0]?.init?.signal?.aborted).toBe(false)

  await unmount()
  expect(calls[0]?.init?.signal?.aborted).toBe(true)

  // This stub ignores the signal and answers anyway: the worst case.
  await act(async () => {
    hold?.release(remote('1.5.190'))
    await flush()
  })
  expect(toastAdd).not.toHaveBeenCalled()
  expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
})
