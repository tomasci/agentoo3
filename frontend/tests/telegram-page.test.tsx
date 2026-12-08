// System → Telegram (features/telegram): the one page where the bot is set up
// end to end — the enable switch and live status, the bot token, the app
// link, and the allowlist.
//
// The six generated clients behind it are replaced through
// tests/mock-module.ts with a small stateful fake of the backend's
// /api/telegram routes: a PUT really changes what the next GET answers, and
// the failures are the backend's own `{ error: <code> }` bodies wrapped in a
// real AxiosError — including the request body in `config.data`, exactly where
// axios leaves it, because that is how a bot token could end up inside a
// failed mutation's cached error.
//
// Most cases render `<TelegramPage />` directly (it reads no router state),
// which is what lets the 5-second poll run under fake timers; the route and
// the sidebar entry are checked separately through the real router and shell,
// the way tests/session-limit-card.test.tsx mounts /settings.
//
// A private English `I18nextProvider`, as tests/session-limit-card.test.tsx
// explains: the wording is part of what is checked.

import { afterAll, afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import { AxiosError, AxiosHeaders } from 'axios'
import i18next from 'i18next'
import { Provider as JotaiProvider } from 'jotai'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import en from '../src/shared/i18n/locales/en.json'
import { mockModule } from './mock-module'

const CLIENTS = '@/shared/api/generated/clients'

// --- the fake backend ----------------------------------------------------------

type Poller = {
  state: 'idle' | 'running' | 'conflict' | 'error'
  detail: string | null
  heartbeatAt: string | null
  botId: number | null
}
type User = {
  telegramUserId: number
  label: string | null
  displayName: string | null
  defaultMode: 'auto' | 'code' | 'qa'
  unreachableAt: string | null
  /** Both required on the GET, false by default, like the real route. */
  autoLink: boolean
  autoLinkAutomations: boolean
  createdAt: string
}
type MenuButton = 'app' | 'commands'
type PutBody = {
  enabled: boolean
  publicBaseUrl: string | null
  botToken?: string | null
  /** Optional, like the real route: absent keeps the stored choice. */
  menuButton?: MenuButton
  /** Optional too: absent keeps the stored choice. */
  showThoughts?: boolean
}

const GOOD_TOKEN = '7012345678:AAH-test-token-value-xyz'

let server: {
  enabled: boolean
  token: string | null
  botUsername: string | null
  publicBaseUrl: string | null
  menuButton: MenuButton
  showThoughts: boolean
  /** Computed at GET time, so "heartbeat N seconds ago" is relative to the read. */
  poller: () => Poller | null
}
let users: User[] = []

let getCalls = 0
let usersGetCalls = 0
let putCalls: PutBody[] = []
let postCalls: unknown[] = []
let patchCalls: unknown[] = []
let deleteCalls: unknown[] = []
/** When set, the next PUT rejects with this `{ error }` code and status. */
let putFailure: { status: number; code: string } | null = null
/** When set, a GET waits on it before answering. */
let getGate: Promise<void> | null = null
/** When set, a PUT (already recorded in `putCalls`) waits on it before answering. */
let putGate: Promise<void> | null = null
let releasePutGate: (() => void) | null = null
/** Holds every PUT until the returned function is called. afterEach calls it
 * too, so a test that fails mid-hold does not leave a request hanging into the
 * next test. */
function holdPuts(): () => void {
  let release = () => {}
  putGate = new Promise<void>((r) => {
    release = r
  })
  releasePutGate = () => {
    putGate = null
    releasePutGate = null
    release()
  }
  return releasePutGate
}
/** When set, the next successful PUT answers with these fields overriding the stored state. */
let putAnswerOverride: Record<string, unknown> | null = null
let postFailure: { status: number; code: string } | null = null
/** When set, the next PATCH (already recorded in `patchCalls`) rejects with this
 * code and status, or, for 'network', with an axios error that has no response. */
let patchFailure: { status: number; code: string } | 'network' | null = null
/** When set, a PATCH (already recorded in `patchCalls`) waits on it before answering. */
let patchGate: Promise<void> | null = null
let releasePatchGate: (() => void) | null = null
/** When set, the next successful PATCH stores these fields on top of the body,
 * the way a server that keeps its own value would. */
let patchStoreOverride: Partial<User> | null = null
/** Holds every PATCH until the returned function is called; afterEach calls it too. */
function holdPatches(): () => void {
  let release = () => {}
  patchGate = new Promise<void>((r) => {
    release = r
  })
  releasePatchGate = () => {
    patchGate = null
    releasePatchGate = null
    release()
  }
  return releasePatchGate
}

/** A real axios error, carrying the request body where axios carries it. */
function httpError(status: number, data: unknown, requestBody: unknown): AxiosError {
  const config = {
    headers: new AxiosHeaders(),
    method: 'put',
    url: '/api/telegram/settings',
    data: JSON.stringify(requestBody),
  }
  return new AxiosError(
    `Request failed with status code ${status}`,
    status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
    config,
    {},
    { status, statusText: '', data, headers: {}, config },
  )
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const settingsBody = () => ({
  enabled: server.enabled,
  configured: server.token !== null,
  botId: server.token ? 7012345678 : null,
  botUsername: server.botUsername,
  publicBaseUrl: server.publicBaseUrl,
  menuButton: server.menuButton,
  showThoughts: server.showThoughts,
  poller: server.poller(),
})

await mockModule(`${CLIENTS}/getApiTelegramSettings`, () => ({
  getApiTelegramSettings: async () => {
    getCalls++
    // Snapshotted when the request arrives, then held: what an in-flight poll
    // carries back is the state at the moment it was asked.
    const body = settingsBody()
    if (getGate) await getGate
    return { data: body }
  },
}))
await mockModule(`${CLIENTS}/putApiTelegramSettings`, () => ({
  putApiTelegramSettings: async (opts: { body: PutBody }) => {
    putCalls.push(structuredClone(opts.body))
    if (putGate) await putGate
    const fail = (status: number, code: string) => {
      throw httpError(status, { error: code }, opts.body)
    }
    if (putFailure) {
      const { status, code } = putFailure
      putFailure = null
      fail(status, code)
    }
    const body = opts.body
    if (body.publicBaseUrl !== null && !body.publicBaseUrl.startsWith('https://')) {
      fail(400, 'invalid_public_url')
    }
    if (typeof body.botToken === 'string' && !/^\d+:[\w-]+$/.test(body.botToken)) {
      fail(400, 'invalid_token')
    }
    let token = server.token
    if (body.botToken === null) token = null
    else if (typeof body.botToken === 'string') token = body.botToken
    if (body.enabled && token === null) fail(400, 'token_required')
    server.token = token
    server.botUsername = token ? 'agentoo_bot' : null
    server.enabled = token === null ? false : body.enabled
    server.publicBaseUrl = body.publicBaseUrl
    if (body.menuButton !== undefined) server.menuButton = body.menuButton
    if (body.showThoughts !== undefined) server.showThoughts = body.showThoughts
    const override = putAnswerOverride
    putAnswerOverride = null
    return { data: { ...settingsBody(), ...override } }
  },
}))
await mockModule(`${CLIENTS}/getApiTelegramUsers`, () => ({
  getApiTelegramUsers: async () => {
    usersGetCalls++
    return { data: structuredClone(users) }
  },
}))
await mockModule(`${CLIENTS}/postApiTelegramUsers`, () => ({
  postApiTelegramUsers: async (opts: { body: { telegramUserId: number; label?: string } }) => {
    postCalls.push(structuredClone(opts.body))
    if (postFailure) throw httpError(postFailure.status, { error: postFailure.code }, opts.body)
    if (users.some((u) => u.telegramUserId === opts.body.telegramUserId)) {
      throw httpError(409, { error: 'already_exists' }, opts.body)
    }
    const user: User = {
      telegramUserId: opts.body.telegramUserId,
      label: opts.body.label ?? null,
      displayName: null,
      defaultMode: 'code',
      unreachableAt: null,
      autoLink: false,
      autoLinkAutomations: false,
      createdAt: '2026-12-01T00:00:00.000Z',
    }
    users.push(user)
    return { data: user }
  },
}))
await mockModule(`${CLIENTS}/patchApiTelegramUsersTelegramuserid`, () => ({
  patchApiTelegramUsersTelegramuserid: async (opts: {
    path: { telegramUserId: number }
    body: Partial<User>
  }) => {
    patchCalls.push(structuredClone({ path: opts.path, body: opts.body }))
    if (patchGate) await patchGate
    if (patchFailure === 'network') {
      patchFailure = null
      throw new AxiosError('Network Error', AxiosError.ERR_NETWORK)
    }
    if (patchFailure) {
      const { status, code } = patchFailure
      patchFailure = null
      throw httpError(status, { error: code }, opts.body)
    }
    const user = users.find((u) => u.telegramUserId === opts.path.telegramUserId)
    if (!user) throw httpError(404, { error: 'not_found' }, opts.body)
    // Only the fields the body carries: an absent key keeps the stored value,
    // as on the real route (and `undefined` would not survive JSON either).
    for (const [k, v] of Object.entries(opts.body)) {
      if (v !== undefined) (user as Record<string, unknown>)[k] = v
    }
    if (patchStoreOverride) Object.assign(user, patchStoreOverride)
    patchStoreOverride = null
    return { data: structuredClone(user) }
  },
}))
await mockModule(`${CLIENTS}/deleteApiTelegramUsersTelegramuserid`, () => ({
  deleteApiTelegramUsersTelegramuserid: async (opts: { path: { telegramUserId: number } }) => {
    deleteCalls.push(structuredClone(opts.path))
    users = users.filter((u) => u.telegramUserId !== opts.path.telegramUserId)
    return { data: null }
  },
}))

const { TelegramPage } = await import('../src/features/telegram')
const { Toaster, toast } = await import('../src/shared/ui/toast')
const { routeTree } = await import('../src/app/router')

const english = i18next.createInstance()
await english.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en } },
  interpolation: { escapeValue: false },
})

// --- harness ----------------------------------------------------------------------

const problems: string[] = []
const realError = console.error
afterAll(() => {
  console.error = realError
})

let container: HTMLDivElement
let root: Root | null = null
let client: QueryClient
let fake = false

const settle = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      if (fake) jest.advanceTimersByTime(0)
      else await new Promise((r) => setTimeout(r, 5))
      await Promise.resolve()
    })
  }
}
async function advance(ms: number) {
  await act(async () => {
    jest.advanceTimersByTime(ms)
    await Promise.resolve()
  })
  await settle()
}

async function mount() {
  container = document.createElement('div')
  document.body.append(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={english}>
        <QueryClientProvider client={client}>
          <Toaster />
          <TelegramPage />
        </QueryClientProvider>
      </I18nextProvider>,
    )
  })
  await settle()
}

let router: ReturnType<typeof createRouter> | null = null
async function mountApp(path: string) {
  container = document.createElement('div')
  document.body.append(container)
  router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [path] }) })
  await router.load()
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  client.setQueryData([{ url: '/api/projects' }], [])
  client.setQueryData([{ url: '/api/ssh-keys' }], [])
  client.setQueryData([{ url: '/api/health' }], { claudeCredential: true, version: '0.1.41' })
  client.setQueryData([{ url: '/api/whats-new' }], {
    installedVersion: null,
    installedAt: null,
    pending: false,
  })
  client.setQueryData([{ url: '/api/notifications' }], {
    items: [],
    hasUnread: false,
    truncated: false,
  })
  client.setQueryData([{ url: '/api/docker/detection' }], { enabled: true, projects: [] })
  client.setQueryData([{ url: '/api/sessions/overview' }, { window: '1d' }], {
    running: [],
    unchecked: [],
    recent: [],
    window: '1d',
  })
  client.setQueryData([{ url: '/api/system/settings' }], {
    maxConcurrentSessions: { value: 2, source: 'default', defaultValue: 2 },
  })
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={english}>
        <JotaiProvider>
          <QueryClientProvider client={client}>
            <RouterProvider router={router as ReturnType<typeof createRouter>} />
          </QueryClientProvider>
        </JotaiProvider>
      </I18nextProvider>,
    )
  })
  await settle()
}

beforeEach(() => {
  localStorage.clear()
  document.body.innerHTML = ''
  problems.length = 0
  console.error = (...args: unknown[]) => {
    problems.push(
      args
        .map((a) => String(a))
        .join(' ')
        .slice(0, 300),
    )
    realError(...args)
  }
  server = {
    enabled: false,
    token: null,
    botUsername: null,
    publicBaseUrl: null,
    menuButton: 'app',
    // The backend's default.
    showThoughts: true,
    poller: () => null,
  }
  users = []
  getCalls = 0
  usersGetCalls = 0
  putCalls = []
  postCalls = []
  patchCalls = []
  deleteCalls = []
  putFailure = null
  postFailure = null
  patchFailure = null
  patchGate = null
  patchStoreOverride = null
  getGate = null
  putGate = null
  putAnswerOverride = null
  router = null
})

afterEach(async () => {
  await act(async () => {
    releasePutGate?.()
    releasePatchGate?.()
  })
  await act(async () => {
    root?.unmount()
  })
  root = null
  container?.remove()
  client?.clear()
  toast.close()
  if (fake) {
    // Run whatever is still queued on the fake clock before handing the real
    // one back: a scheduler tick left behind there never fires, and the next
    // test's renders silently stall behind it (seen as a users card stuck on
    // "Loading…" after the in-flight-poll race test below).
    jest.runOnlyPendingTimers()
    jest.useRealTimers()
    fake = false
  }
  document.body.innerHTML = ''
  console.error = realError
})

/** A configured, running bot. */
function connectedBot(over: Partial<typeof server> = {}) {
  server = {
    enabled: true,
    token: GOOD_TOKEN,
    botUsername: 'agentoo_bot',
    publicBaseUrl: 'https://agentoo.example.org',
    menuButton: 'app',
    showThoughts: true,
    poller: () => ({ state: 'running', detail: null, heartbeatAt: ago(1_000), botId: 7012345678 }),
    ...over,
  }
}

// --- queries ------------------------------------------------------------------------

const text = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? ''

const card = (title: string): HTMLElement => {
  const heading = [...container.querySelectorAll('[data-slot="card-title"]')].find(
    (el) => text(el) === title,
  )
  const found = heading?.closest('[data-slot="card"]') as HTMLElement | null | undefined
  if (!found) throw new Error(`no "${title}" card on the page`)
  return found
}
const statusCard = () => card('Status')
const tokenCard = () => card('Bot token')
const appLinkCard = () => card('App link')
const usersCard = () => card('Allowed users')

const statusText = () => text(statusCard().querySelector('[role="status"]'))
const badgeText = () => text(statusCard().querySelector('[role="status"] [data-slot="badge"]'))

/** The input a `<label>` with exactly this text points at, inside `scope`. */
const labelled = (scope: Element, label: string): HTMLInputElement => {
  const el = [...scope.querySelectorAll('label')].find((l) => text(l) === label)
  const id = el?.getAttribute('for')
  const input = id ? (document.getElementById(id) as HTMLInputElement | null) : null
  if (!input) throw new Error(`no input labelled ${JSON.stringify(label)}`)
  return input
}
const tokenInput = () => {
  const input = tokenCard().querySelector('input[name="telegram-bot-token"]')
  return input as HTMLInputElement | null
}
const button = (scope: Element, label: string): HTMLButtonElement => {
  const found = [...scope.querySelectorAll('button')].find((b) => text(b) === label)
  if (!found) throw new Error(`no "${label}" button`)
  return found as HTMLButtonElement
}
const maybeButton = (scope: Element, label: string) =>
  [...scope.querySelectorAll('button')].find((b) => text(b) === label) ?? null
const alertDialog = () => document.querySelector('[role="alertdialog"]')
const toastTitles = () =>
  [...document.body.querySelectorAll('[data-slot="toast-title"]')].map((el) => text(el))
const fieldErrors = (scope: Element) =>
  [...scope.querySelectorAll('[data-slot="field-error"]')].map((el) => text(el))
const links = (scope: Element) =>
  [...scope.querySelectorAll('a')].map((a) => ({
    text: text(a),
    href: a.getAttribute('href'),
    target: a.getAttribute('target'),
    rel: a.getAttribute('rel'),
  }))

const type = async (el: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  if (!setter) throw new Error('no native value setter to type through')
  await act(async () => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const click = async (el: Element | null | undefined, what = 'element') => {
  if (!el) throw new Error(`no ${what} to click`)
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await settle()
}
const submit = async (form: HTMLFormElement | null | undefined) => {
  if (!form) throw new Error('no form to submit')
  await act(async () => {
    form.requestSubmit()
  })
  await settle()
}

/** Every value React Query holds for this client, serialised. Cycles are cut. */
function cacheDump(qc: QueryClient): string {
  const seen = new WeakSet<object>()
  const safe = (value: unknown) =>
    JSON.stringify(value, (_k, v: unknown) => {
      if (v && typeof v === 'object') {
        if (seen.has(v)) return '[cycle]'
        seen.add(v)
      }
      return v
    })
  const queries = qc
    .getQueryCache()
    .getAll()
    .map((q) => safe({ key: q.queryKey, state: q.state, meta: q.meta }))
  const mutations = qc
    .getMutationCache()
    .getAll()
    .map((m) => safe({ key: m.options.mutationKey, state: m.state }))
  return [...queries, ...mutations].join('\n')
}

// --- 1. everything on one page ----------------------------------------------------

test('the page holds the whole configuration: enable switch, token, app link and allowlist', async () => {
  await mount()
  expect(text(container.querySelector('h1, h2'))).toBe('Telegram')
  expect(statusCard().querySelector('[role="switch"]') ? 'switch' : 'none').toBe('switch')
  expect(tokenInput()?.type).toBe('password')
  expect(labelled(appLinkCard(), 'App address').type).toBe('url')
  expect(labelled(usersCard(), 'Telegram user ID').name).toBe('telegram-user-id')
  expect(labelled(usersCard(), 'Label (optional)').name).toBe('telegram-user-label')
  expect(getCalls).toBe(1)
  expect(problems).toEqual([])
})

test('no other source file talks to the Telegram API: this page is the only place it is configured', async () => {
  const glob = new Bun.Glob('**/*.{ts,tsx}')
  const srcDir = new URL('../src/', import.meta.url).pathname
  const outside: string[] = []
  for await (const file of glob.scan(srcDir)) {
    if (file.startsWith('features/telegram/') || file.startsWith('shared/api/generated/')) continue
    const body = await Bun.file(`${srcDir}${file}`).text()
    if (/ApiTelegram|\/api\/telegram/.test(body)) outside.push(file)
  }
  expect(outside).toEqual([])
})

test('next to the user-ID field, a hint links to @userinfobot in a new tab with rel=noopener', async () => {
  await mount()
  const input = labelled(usersCard(), 'Telegram user ID')
  // The hint is the field's own description, so it is announced with it.
  const describedBy = (input.getAttribute('aria-describedby') ?? '').split(/\s+/)
  const hint = describedBy.map((id) => document.getElementById(id)).find((el) => el)
  expect(text(hint)).toBe(
    "Don't know your ID? Open @userinfobot in Telegram, press Start, and it replies with your numeric ID.",
  )
  const link = hint?.querySelector('a')
  expect(link?.getAttribute('href')).toBe('https://t.me/userinfobot')
  expect(text(link)).toBe('@userinfobot')
  expect(link?.getAttribute('target')).toBe('_blank')
  expect((link?.getAttribute('rel') ?? '').split(/\s+/)).toContain('noopener')
  // Still there, and still the description, with an error showing.
  await submit(input.form)
  expect(fieldErrors(usersCard())).toEqual(['Enter a Telegram user ID.'])
  const after = (input.getAttribute('aria-describedby') ?? '').split(/\s+/)
  expect(after).toContain(hint?.id ?? '<no id>')
  expect(
    document.getElementById(hint?.id ?? '')?.querySelector('a[href="https://t.me/userinfobot"]')
      ? 1
      : 0,
  ).toBe(1)
})

// --- 2. the route and the sidebar ---------------------------------------------------

test('/telegram renders the page in the system tab, and its sidebar item sits between Usage and Configuration', async () => {
  await mountApp('/telegram')
  expect(router?.state.location.pathname).toBe('/telegram')
  expect(text(card('Bot token').querySelector('[data-slot="card-title"]'))).toBe('Bot token')
  const nav = [...container.querySelectorAll('[data-slot="sidebar-content"] a')]
  const hrefs = nav.map((a) => a.getAttribute('href'))
  const at = hrefs.indexOf('/telegram')
  expect(hrefs.slice(at - 1, at + 2)).toEqual(['/usage', '/telegram', '/settings'])
  const item = nav[at]
  expect(text(item)).toBe('Telegram')
  expect(item?.getAttribute('aria-current')).toBe('page')
  expect(problems).toEqual([])
})

test('clicking the sidebar’s Telegram item from Usage opens the page', async () => {
  await mountApp('/settings')
  const item = [...container.querySelectorAll('[data-slot="sidebar-content"] a')].find(
    (a) => a.getAttribute('href') === '/telegram',
  )
  await click(item, 'Telegram sidebar link')
  expect(router?.state.location.pathname).toBe('/telegram')
  expect(item?.getAttribute('aria-current')).toBe('page')
  expect(maybeButton(container, 'Add user') ? 'form' : 'none').toBe('form')
})

// --- 3. status ----------------------------------------------------------------------

test('disabled: the badge says Off, whatever the poller last reported', async () => {
  connectedBot({ enabled: false })
  await mount()
  expect(badgeText()).toBe('Off')
  expect(
    (statusCard().querySelector('[role="switch"]') as HTMLElement).getAttribute('aria-checked'),
  ).toBe('false')
})

test('enabled with no poller row yet: "Bot process isn\'t running", with the service named', async () => {
  connectedBot({ poller: () => null })
  await mount()
  expect(badgeText()).toBe("Bot process isn't running")
  expect(statusText()).toContain('agentoo-telegram')
})

test('enabled, running, but the heartbeat is 31 s old: "Bot process isn\'t running"', async () => {
  connectedBot({
    poller: () => ({ state: 'running', detail: null, heartbeatAt: ago(31_000), botId: 1 }),
  })
  await mount()
  expect(badgeText()).toBe("Bot process isn't running")
})

test('enabled, running with a null heartbeat: "Bot process isn\'t running"', async () => {
  connectedBot({ poller: () => ({ state: 'running', detail: null, heartbeatAt: null, botId: 1 }) })
  await mount()
  expect(badgeText()).toBe("Bot process isn't running")
})

test('enabled, running, heartbeat fresh: Connected', async () => {
  connectedBot()
  await mount()
  expect(badgeText()).toBe('Connected')
  expect(statusText()).not.toContain('agentoo-telegram')
})

test('conflict: the badge names it and the detail is shown', async () => {
  connectedBot({
    poller: () => ({
      state: 'conflict',
      detail: 'Conflict: terminated by other getUpdates request',
      heartbeatAt: ago(2_000),
      botId: 1,
    }),
  })
  await mount()
  expect(badgeText()).toBe('Another process is polling this bot token')
  expect(statusText()).toContain('Conflict: terminated by other getUpdates request')
})

test('error: the badge says Error and the detail is shown', async () => {
  connectedBot({
    poller: () => ({
      state: 'error',
      detail: 'ETIMEDOUT api.telegram.org',
      heartbeatAt: ago(2_000),
      botId: 1,
    }),
  })
  await mount()
  expect(badgeText()).toBe('Error')
  expect(statusText()).toContain('ETIMEDOUT api.telegram.org')
})

test('a stale heartbeat beats a reported error: still "isn\'t running"', async () => {
  connectedBot({
    poller: () => ({ state: 'error', detail: 'boom', heartbeatAt: ago(60_000), botId: 1 }),
  })
  await mount()
  expect(badgeText()).toBe("Bot process isn't running")
})

test('settings are polled every 5 s, and a poll that changes the state changes the badge', async () => {
  jest.useFakeTimers({ now: new Date('2026-12-03T12:00:00.000Z') })
  fake = true
  connectedBot()
  await mount()
  expect(getCalls).toBe(1)
  expect(badgeText()).toBe('Connected')

  await advance(4_900)
  expect(getCalls).toBe(1)
  await advance(100)
  expect(getCalls).toBe(2)

  // Another process grabs the token between polls.
  server.poller = () => ({
    state: 'conflict',
    detail: 'terminated by other getUpdates request',
    heartbeatAt: ago(500),
    botId: 1,
  })
  await advance(5_000)
  expect(getCalls).toBe(3)
  expect(badgeText()).toBe('Another process is polling this bot token')

  // The bot dies without saying so: its last heartbeat just gets older.
  const frozen = ago(0)
  server.poller = () => ({ state: 'running', detail: null, heartbeatAt: frozen, botId: 1 })
  await advance(5_000)
  expect(badgeText()).toBe('Connected')
  for (let i = 0; i < 7; i++) await advance(5_000)
  expect(badgeText()).toBe("Bot process isn't running")
})

test('the enable switch PUTs enabled with the stored app address and no botToken key', async () => {
  connectedBot({ enabled: false })
  await mount()
  await click(statusCard().querySelector('[role="switch"]'), 'switch')
  expect(putCalls).toEqual([{ enabled: true, publicBaseUrl: 'https://agentoo.example.org' }])
  expect('botToken' in (putCalls[0] ?? {})).toBe(false)
  expect('showThoughts' in (putCalls[0] ?? {})).toBe(false)
  expect(badgeText()).toBe('Connected')
})

// `toEqual` passes over a key whose value is undefined, so the key itself is
// checked: absent is what tells the server to keep the stored menu-button choice.
test('the enable switch PUT has no menuButton key, and a stored Command menu stays chosen', async () => {
  connectedBot({ enabled: false, menuButton: 'commands' })
  await mount()
  await click(statusCard().querySelector('[role="switch"]'), 'switch')
  expect(putCalls).toHaveLength(1)
  expect(Object.keys(putCalls[0] ?? {}).sort()).toEqual(['enabled', 'publicBaseUrl'])
  expect('menuButton' in (putCalls[0] ?? {})).toBe(false)
  expect(checkedMenuOption()).toBe('Command menu')
})

test('with no token the switch cannot be turned on, and says why', async () => {
  await mount()
  const sw = statusCard().querySelector('[role="switch"]') as HTMLElement
  expect(sw.getAttribute('aria-disabled') === 'true' || sw.hasAttribute('data-disabled')).toBe(true)
  expect(text(statusCard())).toContain('Add a bot token below to turn the bot on.')
  await click(sw, 'switch')
  expect(putCalls).toEqual([])
})

// --- 3b. "Show agent thoughts" ----------------------------------------------------------

const THOUGHTS = 'Show agent thoughts'
const THOUGHTS_HINT =
  'While an agent works, its status message in Telegram also shows its latest thought.'

/** The status card's switches, in document order. */
const statusSwitches = () => [...statusCard().querySelectorAll<HTMLElement>('[role="switch"]')]
const enableSwitch = () => {
  const found = statusSwitches().find((s) => s.getAttribute('aria-label') === 'Enabled')
  if (!found) throw new Error('no enable switch')
  return found
}
const thoughtsSwitch = () => {
  const found = statusSwitches().find((s) => s.getAttribute('aria-label') === THOUGHTS)
  if (!found) throw new Error(`no switch named "${THOUGHTS}"`)
  return found
}
const thoughtsOn = () => thoughtsSwitch().getAttribute('aria-checked')
const statusAlerts = () =>
  [...statusCard().querySelectorAll('[data-slot="alert"]')].map((el) => text(el))
const isDisabled = (el: HTMLElement) =>
  el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('data-disabled')

for (const stored of [true, false]) {
  test(`the thoughts switch shows the stored value (${stored})`, async () => {
    connectedBot({ showThoughts: stored })
    await mount()
    expect(thoughtsOn()).toBe(String(stored))
    expect(putCalls).toEqual([])
    expect(problems).toEqual([])
  })
}

test('the thoughts switch is labelled, described by its hint, and sits after the enable switch and status behind a separator', async () => {
  connectedBot()
  await mount()
  const sw = thoughtsSwitch()
  // The visible label points at the same control (its hidden input or the root).
  const label = [...statusCard().querySelectorAll('label')].find((l) => text(l) === THOUGHTS)
  expect(label ? 'label' : 'none').toBe('label')
  const forId = label?.getAttribute('for') ?? ''
  const target = document.getElementById(forId)
  expect(target === sw || (target !== null && sw.parentElement?.contains(target))).toBe(true)
  expect(idrefText(sw, 'aria-describedby')).toBe(THOUGHTS_HINT)
  // Order: enable switch, status, separator, thoughts switch.
  const order = (a: Element, b: Element) =>
    a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? 'before' : 'after'
  const status = statusCard().querySelector('[role="status"]') as Element
  const separator = statusCard().querySelector('[data-slot="separator"]')
  expect(separator ? 'separator' : 'none').toBe('separator')
  expect(order(enableSwitch(), status)).toBe('before')
  expect(order(status, separator as Element)).toBe('before')
  expect(order(separator as Element, sw)).toBe('before')
})

test('flipping it sends ONE PUT with the stored enabled and address, not the draft typed into the address field', async () => {
  connectedBot({ enabled: true, showThoughts: true })
  await mount()
  await type(labelled(appLinkCard(), 'App address'), 'https://draft.example.net')
  await click(thoughtsSwitch(), 'thoughts switch')
  expect(putCalls).toEqual([
    { enabled: true, publicBaseUrl: 'https://agentoo.example.org', showThoughts: false },
  ])
  expect(Object.keys(putCalls[0] ?? {}).sort()).toEqual(['enabled', 'publicBaseUrl', 'showThoughts'])
  expect(server.showThoughts).toBe(false)
  expect(server.publicBaseUrl).toBe('https://agentoo.example.org')
  expect(thoughtsOn()).toBe('false')
  // The draft is untouched and still unsaved.
  expect(labelled(appLinkCard(), 'App address').value).toBe('https://draft.example.net')
  expect(text(appLinkCard())).toContain('You have unsaved changes.')
  expect(toastTitles()).not.toContain('App address saved')
  expect(statusAlerts()).toEqual([])
  expect(problems).toEqual([])
})

test('with nothing stored, the flip sends enabled: false and publicBaseUrl: null, not the prefilled origin', async () => {
  server.showThoughts = false
  await mount()
  expect(labelled(appLinkCard(), 'App address').value).toBe(window.location.origin)
  await click(thoughtsSwitch(), 'thoughts switch')
  expect(putCalls).toEqual([{ enabled: false, publicBaseUrl: null, showThoughts: true }])
  expect(thoughtsOn()).toBe('true')
})

test('it stays usable while the bot is off: the enable switch is disabled without a token, this one is not', async () => {
  await mount()
  expect(isDisabled(enableSwitch())).toBe(true)
  expect(isDisabled(thoughtsSwitch())).toBe(false)
})

test('after a successful flip the switch shows what the server answered', async () => {
  connectedBot({ showThoughts: true })
  await mount()
  putAnswerOverride = { showThoughts: true }
  await click(thoughtsSwitch(), 'thoughts switch')
  expect(putCalls).toHaveLength(1)
  expect(putCalls[0]?.showThoughts).toBe(false)
  expect(thoughtsOn()).toBe('true')
  expect(statusAlerts()).toEqual([])
})

test('a successful flip is written to the cache without a refetch', async () => {
  connectedBot({ showThoughts: false })
  await mount()
  expect(getCalls).toBe(1)
  await click(thoughtsSwitch(), 'thoughts switch')
  expect(getCalls).toBe(1)
  const cached = client.getQueryData<{ showThoughts?: boolean }>([
    { url: '/api/telegram/settings' },
  ])
  expect(cached?.showThoughts).toBe(true)
  expect(thoughtsOn()).toBe('true')
})

test('a failed flip reverts to the stored value and shows the error in an alert; the next flip clears it', async () => {
  connectedBot({ showThoughts: true })
  await mount()
  putFailure = { status: 500, code: 'Something odd happened' }
  await click(thoughtsSwitch(), 'thoughts switch')
  expect(putCalls).toHaveLength(1)
  expect(server.showThoughts).toBe(true)
  expect(thoughtsOn()).toBe('true')
  expect(statusAlerts()).toEqual(['Something odd happened'])
  // Trying again: the alert goes as the new save starts, and this one lands.
  await click(thoughtsSwitch(), 'thoughts switch')
  expect(putCalls).toHaveLength(2)
  expect(thoughtsOn()).toBe('false')
  expect(statusAlerts()).toEqual([])
})

test('a failed flip with a known code shows its translated message', async () => {
  connectedBot({ showThoughts: false })
  await mount()
  putFailure = { status: 400, code: 'invalid_public_url' }
  await click(thoughtsSwitch(), 'thoughts switch')
  expect(thoughtsOn()).toBe('false')
  expect(statusAlerts()).toEqual([
    'The app address must be a full https:// address, for example https://agentoo.example.org.',
  ])
})

test('while saving, the switch has already moved and stays enabled, and a second flip is ignored', async () => {
  connectedBot({ showThoughts: true })
  await mount()
  const release = holdPuts()
  await click(thoughtsSwitch(), 'thoughts switch')
  expect(putCalls).toHaveLength(1)
  expect(thoughtsOn()).toBe('false')
  expect(isDisabled(thoughtsSwitch())).toBe(false)
  // Flipping back while the first save is in flight sends nothing more.
  await click(thoughtsSwitch(), 'thoughts switch')
  expect(putCalls).toHaveLength(1)
  expect(thoughtsOn()).toBe('false')
  await act(async () => {
    release()
  })
  await settle()
  expect(putCalls).toEqual([
    { enabled: true, publicBaseUrl: 'https://agentoo.example.org', showThoughts: false },
  ])
  expect(thoughtsOn()).toBe('false')
  expect(server.showThoughts).toBe(false)
})

test('a stored "off" survives an enable-switch save, which sends no showThoughts key', async () => {
  connectedBot({ enabled: false, showThoughts: false })
  await mount()
  await click(enableSwitch(), 'enable switch')
  expect('showThoughts' in (putCalls[0] ?? {})).toBe(false)
  expect(server.showThoughts).toBe(false)
  expect(thoughtsOn()).toBe('false')
})

// --- 4. token -------------------------------------------------------------------------

test('the token input is a password field', async () => {
  await mount()
  expect(tokenInput()?.getAttribute('type')).toBe('password')
  expect(tokenInput()?.getAttribute('autocomplete')).toBe('off')
})

test('saving sends the token in the PUT, keeps enabled and the app address, and clears the input', async () => {
  server.publicBaseUrl = 'https://agentoo.example.org'
  await mount()
  await type(tokenInput() as HTMLInputElement, `  ${GOOD_TOKEN} `)
  await submit(tokenInput()?.form)
  expect(putCalls).toEqual([
    { enabled: false, publicBaseUrl: 'https://agentoo.example.org', botToken: GOOD_TOKEN },
  ])
  expect('menuButton' in (putCalls[0] ?? {})).toBe(false)
  expect('showThoughts' in (putCalls[0] ?? {})).toBe(false)
  expect(toastTitles()).toContain('Bot token saved')
  // Configured now: the input is gone, and the replace form opens empty.
  expect(tokenInput()).toBeNull()
  await click(button(tokenCard(), 'Replace token'), 'Replace token')
  expect(tokenInput()?.value).toBe('')
  expect(problems).toEqual([])
})

test('after a successful save the token is nowhere in the query or mutation cache, nor in the DOM', async () => {
  await mount()
  await type(tokenInput() as HTMLInputElement, GOOD_TOKEN)
  await submit(tokenInput()?.form)
  expect(putCalls).toHaveLength(1)
  expect(cacheDump(client)).not.toContain(GOOD_TOKEN)
  expect(cacheDump(client)).not.toContain('AAH-test-token')
  expect(document.body.innerHTML).not.toContain(GOOD_TOKEN)
})

const TOKEN_ERRORS: [code: string, status: number, message: string][] = [
  [
    'invalid_token',
    400,
    "Telegram doesn't recognise this token. Copy it again from @BotFather and make sure none of it is missing.",
  ],
  [
    'telegram_unreachable',
    503,
    "Couldn't reach Telegram to check the token, so nothing was saved. Try again in a moment.",
  ],
  ['token_required', 400, 'Add a bot token before turning the bot on.'],
  [
    'invalid_public_url',
    400,
    'The app address must be a full https:// address, for example https://agentoo.example.org.',
  ],
]

for (const [code, status, message] of TOKEN_ERRORS) {
  test(`a ${status} ${code} on save shows its message and keeps the typed token`, async () => {
    await mount()
    putFailure = { status, code }
    await type(tokenInput() as HTMLInputElement, GOOD_TOKEN)
    await submit(tokenInput()?.form)
    expect(putCalls).toHaveLength(1)
    expect(fieldErrors(tokenCard())).toEqual([message])
    expect(tokenInput()?.value).toBe(GOOD_TOKEN)
    expect(tokenInput()?.getAttribute('aria-invalid')).toBe('true')
    expect(toastTitles()).not.toContain('Bot token saved')
  })
}

test('after a FAILED save the token is not left in the mutation cache (axios puts the body in error.config)', async () => {
  await mount()
  putFailure = { status: 503, code: 'telegram_unreachable' }
  await type(tokenInput() as HTMLInputElement, GOOD_TOKEN)
  await submit(tokenInput()?.form)
  expect(fieldErrors(tokenCard())).toHaveLength(1)
  expect(cacheDump(client)).not.toContain(GOOD_TOKEN)
})

test('an unknown error code falls back to the server’s own message', async () => {
  await mount()
  putFailure = { status: 500, code: 'Something odd happened' }
  await type(tokenInput() as HTMLInputElement, GOOD_TOKEN)
  await submit(tokenInput()?.form)
  expect(fieldErrors(tokenCard())).toEqual(['Something odd happened'])
})

test('a blank token sends nothing', async () => {
  await mount()
  await type(tokenInput() as HTMLInputElement, '   ')
  await submit(tokenInput()?.form)
  expect(putCalls).toEqual([])
})

test('when configured: "Connected as @username" and a t.me link to the bot, opening in a new tab', async () => {
  connectedBot()
  await mount()
  expect(text(tokenCard())).toContain('Connected as @agentoo_bot')
  const botLinks = links(container).filter((l) => l.href === 'https://t.me/agentoo_bot')
  expect(botLinks.length).toBeGreaterThan(0)
  for (const l of botLinks) {
    expect(l.target).toBe('_blank')
    expect((l.rel ?? '').split(/\s+/)).toContain('noopener')
  }
  expect(botLinks[0]?.text).toBe('Open @agentoo_bot in Telegram')
})

test('a bot username with URL-special characters is encoded in the link', async () => {
  connectedBot({ botUsername: 'evil/../x?y' })
  await mount()
  const hrefs = links(statusCard()).map((l) => l.href)
  expect(hrefs).toEqual([`https://t.me/${encodeURIComponent('evil/../x?y')}`])
})

test('"Remove token" asks first; cancelling sends nothing', async () => {
  connectedBot()
  await mount()
  await click(button(tokenCard(), 'Remove token'), 'Remove token')
  const dialog = alertDialog()
  expect(text(dialog?.querySelector('h2'))).toBe('Remove the bot token?')
  expect(putCalls).toEqual([])
  await click(dialog ? button(dialog, 'Cancel') : null, 'Cancel')
  expect(alertDialog()).toBeNull()
  expect(putCalls).toEqual([])
})

test('"Remove token", confirmed, PUTs botToken: null and the page shows no bot', async () => {
  connectedBot()
  await mount()
  await click(button(tokenCard(), 'Remove token'), 'Remove token')
  const dialog = alertDialog()
  await click(dialog ? button(dialog, 'Remove token') : null, 'confirm')
  expect(putCalls).toHaveLength(1)
  expect(putCalls[0]?.botToken).toBeNull()
  expect('botToken' in (putCalls[0] ?? {})).toBe(true)
  expect(putCalls[0]?.publicBaseUrl).toBe('https://agentoo.example.org')
  expect('menuButton' in (putCalls[0] ?? {})).toBe(false)
  expect('showThoughts' in (putCalls[0] ?? {})).toBe(false)
  expect(toastTitles()).toContain('Bot token removed')
  expect(alertDialog()).toBeNull()
  expect(badgeText()).toBe('Off')
  expect(text(tokenCard())).not.toContain('Connected as')
  expect(tokenInput()?.type).toBe('password')
})

// --- 5. app link ----------------------------------------------------------------------

test('with nothing stored, the app address is prefilled with this page’s origin and marked unsaved', async () => {
  await mount()
  const input = labelled(appLinkCard(), 'App address')
  expect(input.value).toBe(window.location.origin)
  expect(text(appLinkCard())).toContain('Not saved yet.')
  expect(button(appLinkCard(), 'Save').disabled).toBe(false)
})

test('a stored app address is shown as saved, with Save disabled until it is edited', async () => {
  server.publicBaseUrl = 'https://agentoo.example.org'
  await mount()
  const input = labelled(appLinkCard(), 'App address')
  expect(input.value).toBe('https://agentoo.example.org')
  expect(text(appLinkCard())).toContain('Saved. The bot opens this address.')
  expect(button(appLinkCard(), 'Save').disabled).toBe(true)
})

test('saving a non-https address shows invalid_public_url on the field and keeps the text', async () => {
  await mount()
  const input = labelled(appLinkCard(), 'App address')
  // happy-dom's origin is http://localhost: exactly the address a reader on
  // a LAN would be offered, and exactly the one the server refuses.
  await submit(input.form)
  expect(putCalls).toEqual([{ enabled: false, publicBaseUrl: window.location.origin }])
  expect(fieldErrors(appLinkCard())).toEqual([
    'The app address must be a full https:// address, for example https://agentoo.example.org.',
  ])
  expect(labelled(appLinkCard(), 'App address').value).toBe(window.location.origin)
  expect(labelled(appLinkCard(), 'App address').getAttribute('aria-invalid')).toBe('true')
})

test('saving an https address PUTs it, keeps enabled, and the field shows it as saved', async () => {
  await mount()
  const input = labelled(appLinkCard(), 'App address')
  await type(input, ' https://box.tailnet.ts.net ')
  await submit(input.form)
  expect(putCalls).toEqual([{ enabled: false, publicBaseUrl: 'https://box.tailnet.ts.net' }])
  expect('botToken' in (putCalls[0] ?? {})).toBe(false)
  expect('menuButton' in (putCalls[0] ?? {})).toBe(false)
  expect('showThoughts' in (putCalls[0] ?? {})).toBe(false)
  expect(toastTitles()).toContain('App address saved')
  expect(labelled(appLinkCard(), 'App address').value).toBe('https://box.tailnet.ts.net')
  expect(text(appLinkCard())).toContain('Saved. The bot opens this address.')
})

// --- 5b. the menu button choice --------------------------------------------------------

const MENU_LEGEND = 'Bottom-left button in the bot chat'
const NEEDS_LINK = 'Until an app link is saved, Telegram shows its default button.'

/** The `<fieldset>` whose own first `<legend>` reads MENU_LEGEND. */
const menuGroup = (): HTMLFieldSetElement => {
  const found = [...appLinkCard().querySelectorAll('fieldset')].find(
    (fs) => fs.firstElementChild?.tagName === 'LEGEND' && text(fs.firstElementChild) === MENU_LEGEND,
  )
  if (!found) throw new Error('no menu-button fieldset named by its legend')
  return found
}
const idrefText = (el: Element, attr: string) =>
  (el.getAttribute(attr) ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => text(document.getElementById(id)))
    .join(' ')
const menuRadios = () => [...menuGroup().querySelectorAll<HTMLInputElement>('input[type="radio"]')]
/** A radio's accessible name: its aria-labelledby target, else its label's text. */
const radioName = (r: HTMLInputElement) =>
  r.hasAttribute('aria-labelledby') ? idrefText(r, 'aria-labelledby') : text(r.closest('label'))
const menuRadio = (name: string) => {
  const found = menuRadios().find((r) => radioName(r) === name)
  if (!found) throw new Error(`no "${name}" radio`)
  return found
}
const checkedMenuOption = () => {
  const on = menuRadios().filter((r) => r.checked)
  return on.length === 1 ? radioName(on[0] as HTMLInputElement) : `${on.length} checked`
}
const menuAlerts = () => [...menuGroup().querySelectorAll('[role="alert"]')].map((el) => text(el))

for (const [stored, label] of [
  ['app', 'App'],
  ['commands', 'Command menu'],
] as const) {
  test(`the menu-button group is named by its legend, and with "${stored}" stored, ${label} is the one checked`, async () => {
    connectedBot({ menuButton: stored })
    await mount()
    const group = menuGroup()
    // Nothing overrides the legend as the group's name.
    expect(group.hasAttribute('aria-label')).toBe(false)
    expect(group.hasAttribute('aria-labelledby')).toBe(false)
    expect(menuRadios().map((r) => [radioName(r), idrefText(r, 'aria-describedby')])).toEqual([
      ['App', 'Opens agentoo inside Telegram.'],
      ['Command menu', "Shows the bot's commands. Use /app to open agentoo."],
    ])
    // One group for the browser too: a shared, non-empty name.
    const names = new Set(menuRadios().map((r) => r.name))
    expect(names.size).toBe(1)
    expect([...names][0]).not.toBe('')
    expect(checkedMenuOption()).toBe(label)
    expect(problems).toEqual([])
  })
}

test('choosing Command menu sends one PUT with the STORED enabled and address, not the draft typed into the field', async () => {
  connectedBot({ enabled: true, menuButton: 'app' })
  await mount()
  const address = labelled(appLinkCard(), 'App address')
  await type(address, 'https://draft.example.net')
  await click(menuRadio('Command menu'), 'Command menu radio')
  expect(putCalls).toEqual([
    { enabled: true, publicBaseUrl: 'https://agentoo.example.org', menuButton: 'commands' },
  ])
  expect('botToken' in (putCalls[0] ?? {})).toBe(false)
  expect('showThoughts' in (putCalls[0] ?? {})).toBe(false)
  expect(server.publicBaseUrl).toBe('https://agentoo.example.org')
  // The draft is still the reader's, still unsaved, and no "saved" toast claims otherwise.
  expect(labelled(appLinkCard(), 'App address').value).toBe('https://draft.example.net')
  expect(text(appLinkCard())).toContain('You have unsaved changes.')
  expect(toastTitles()).not.toContain('App address saved')
  expect(problems).toEqual([])
})

test('with no address stored, choosing App sends publicBaseUrl: null, not the origin prefilled in the field', async () => {
  // Off, with no token: `enabled` false is what is stored and what must go back.
  server.menuButton = 'commands'
  await mount()
  expect(labelled(appLinkCard(), 'App address').value).toBe(window.location.origin)
  await click(menuRadio('App'), 'App radio')
  expect(putCalls).toEqual([{ enabled: false, publicBaseUrl: null, menuButton: 'app' }])
  expect('botToken' in (putCalls[0] ?? {})).toBe(false)
  expect('showThoughts' in (putCalls[0] ?? {})).toBe(false)
  expect(checkedMenuOption()).toBe('App')
  expect(server.publicBaseUrl).toBeNull()
})

test('while the choice is saving the radio has already moved, and a second change is ignored', async () => {
  connectedBot({ menuButton: 'app' })
  await mount()
  const release = holdPuts()
  await click(menuRadio('Command menu'), 'Command menu radio')
  expect(putCalls).toHaveLength(1)
  expect(checkedMenuOption()).toBe('Command menu')
  // Changing back while the first save is in flight sends nothing more.
  await click(menuRadio('App'), 'App radio')
  expect(putCalls).toHaveLength(1)
  expect(checkedMenuOption()).toBe('Command menu')
  await act(async () => {
    release()
  })
  await settle()
  expect(putCalls).toEqual([
    { enabled: true, publicBaseUrl: 'https://agentoo.example.org', menuButton: 'commands' },
  ])
  expect(checkedMenuOption()).toBe('Command menu')
})

test('a successful choice is shown from the PUT response, written to the cache without a refetch', async () => {
  connectedBot({ menuButton: 'app' })
  await mount()
  expect(getCalls).toBe(1)
  await click(menuRadio('Command menu'), 'Command menu radio')
  expect(putCalls).toHaveLength(1)
  expect(checkedMenuOption()).toBe('Command menu')
  expect(getCalls).toBe(1)
  const cached = client.getQueryData<{ menuButton?: string }>([{ url: '/api/telegram/settings' }])
  expect(cached?.menuButton).toBe('commands')
  expect(menuAlerts()).toEqual([])
})

test('a successful save that the server answers with a different choice shows the server’s', async () => {
  // What the page shows after a save is what the PUT answered, not what was
  // clicked: a server that answers 'app' must be what the radio says.
  connectedBot({ menuButton: 'app' })
  await mount()
  putAnswerOverride = { menuButton: 'app' }
  await click(menuRadio('Command menu'), 'Command menu radio')
  expect(putCalls).toHaveLength(1)
  expect(putCalls[0]?.menuButton).toBe('commands')
  expect(checkedMenuOption()).toBe('App')
  expect(menuAlerts()).toEqual([])
})

test('a failed choice puts the stored option back and shows the error in an alert; the next one clears it', async () => {
  connectedBot({ menuButton: 'app' })
  await mount()
  putFailure = { status: 500, code: 'Something odd happened' }
  await click(menuRadio('Command menu'), 'Command menu radio')
  expect(putCalls).toHaveLength(1)
  expect(server.menuButton).toBe('app')
  expect(checkedMenuOption()).toBe('App')
  expect(menuAlerts()).toEqual(['Something odd happened'])
  // The address form's own error slot is not where it went.
  expect(fieldErrors(appLinkCard())).toEqual([])
  // Trying again: the alert goes as the new save starts, and this one lands.
  await click(menuRadio('Command menu'), 'Command menu radio')
  expect(putCalls).toHaveLength(2)
  expect(checkedMenuOption()).toBe('Command menu')
  expect(menuAlerts()).toEqual([])
})

test('a failure with a known code shows its translated message', async () => {
  connectedBot({ menuButton: 'commands' })
  await mount()
  putFailure = { status: 400, code: 'invalid_public_url' }
  await click(menuRadio('App'), 'App radio')
  expect(checkedMenuOption()).toBe('Command menu')
  expect(menuAlerts()).toEqual([
    'The app address must be a full https:// address, for example https://agentoo.example.org.',
  ])
})

const needsLinkNote = () =>
  [...menuGroup().querySelectorAll('[data-slot="field-description"]')].find(
    (el) => text(el) === NEEDS_LINK,
  ) ?? null

test('App with no stored link: the needs-link note shows and describes the group', async () => {
  server.menuButton = 'app'
  await mount()
  expect(needsLinkNote() ? 'note' : 'none').toBe('note')
  expect(idrefText(menuGroup(), 'aria-describedby')).toBe(NEEDS_LINK)
})

test('Command menu with no stored link: no needs-link note', async () => {
  server.menuButton = 'commands'
  await mount()
  expect(needsLinkNote() ? 'note' : 'none').toBe('none')
  expect(text(appLinkCard())).not.toContain(NEEDS_LINK)
  expect(menuGroup().hasAttribute('aria-describedby')).toBe(false)
})

test('App with a stored link: no needs-link note', async () => {
  connectedBot({ menuButton: 'app' })
  await mount()
  expect(needsLinkNote() ? 'note' : 'none').toBe('none')
  expect(text(appLinkCard())).not.toContain(NEEDS_LINK)
})

test('an unsaved draft in the address field does not count as a link for the note', async () => {
  server.menuButton = 'app'
  await mount()
  await type(labelled(appLinkCard(), 'App address'), 'https://draft.example.net')
  expect(needsLinkNote() ? 'note' : 'none').toBe('note')
})

test('switching from Command menu to App with no stored link brings the note up', async () => {
  server.menuButton = 'commands'
  await mount()
  expect(needsLinkNote() ? 'note' : 'none').toBe('none')
  await click(menuRadio('App'), 'App radio')
  expect(checkedMenuOption()).toBe('App')
  expect(needsLinkNote() ? 'note' : 'none').toBe('note')
})

test('the How to use card lists /app as a command', async () => {
  await mount()
  const commands = [...card('How to use it').querySelectorAll('li code')].map((el) => text(el))
  expect(commands).toContain('/app')
})

// --- 6. allowed users -----------------------------------------------------------------

/** `toEqual` ignores keys whose value is `undefined`, so a body that carried
 * `autoLink: undefined` would still pass it; this checks the keys themselves. */
const patchBody = (call: unknown) => ((call as { body?: object } | undefined)?.body ?? {}) as object
const expectNoAutoLinkKeys = (call: unknown) => {
  const body = patchBody(call)
  expect({ autoLink: 'autoLink' in body, autoLinkAutomations: 'autoLinkAutomations' in body }).toEqual(
    { autoLink: false, autoLinkAutomations: false },
  )
}

const userRow = (id: number) => {
  const row = [...usersCard().querySelectorAll('li')].find(
    (li) => text(li.querySelector('code')) === String(id),
  )
  if (!row) throw new Error(`no row for user ${id}`)
  return row
}

test('the list shows each user’s id, label, display name, and an Unreachable badge only where set', async () => {
  users = [
    {
      telegramUserId: 279058397,
      label: 'Me',
      displayName: 'Vlad T.',
      defaultMode: 'code',
      unreachableAt: null,
      autoLink: false,
      autoLinkAutomations: false,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    {
      telegramUserId: 42,
      label: null,
      displayName: null,
      defaultMode: 'qa',
      unreachableAt: '2026-12-02T00:00:00.000Z',
      autoLink: false,
      autoLinkAutomations: false,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    {
      telegramUserId: 77,
      label: null,
      displayName: null,
      defaultMode: 'auto',
      unreachableAt: null,
      autoLink: false,
      autoLinkAutomations: false,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
  ]
  await mount()
  const me = userRow(279058397)
  expect(text(me)).toContain('Vlad T.')
  expect(
    (me.querySelector('input[aria-label="Label for user 279058397"]') as HTMLInputElement).value,
  ).toBe('Me')
  expect(text(me)).not.toContain('Unreachable')
  expect(text(me.querySelector('[data-slot="select-value"]'))).toBe('Code')

  const other = userRow(42)
  expect(text(other)).toContain('Unreachable')
  expect(
    (other.querySelector('input[aria-label="Label for user 42"]') as HTMLInputElement).value,
  ).toBe('')
  // Stored as `qa`, shown as Talk.
  expect(text(other.querySelector('[data-slot="select-value"]'))).toBe('Talk')
  expect(text(userRow(77).querySelector('[data-slot="select-value"]'))).toBe('Auto')
})

test('an empty list says so', async () => {
  await mount()
  expect(text(usersCard())).toContain('Nobody is allowed yet.')
})

const idField = () => labelled(usersCard(), 'Telegram user ID')
const labelField = () => labelled(usersCard(), 'Label (optional)')

const REJECTED_IDS: [typed: string, message: string][] = [
  ['', 'Enter a Telegram user ID.'],
  ['abc', 'Enter a Telegram user ID.'],
  ['0', 'Enter a whole number greater than zero, digits only.'],
  ['0000', 'Enter a whole number greater than zero, digits only.'],
  // 2^53: one past the largest id JSON can carry exactly.
  ['9007199254740992', 'Enter a whole number greater than zero, digits only.'],
  ['99999999999999999999', 'Enter a whole number greater than zero, digits only.'],
]
for (const [typed, message] of REJECTED_IDS) {
  test(`user ID ${JSON.stringify(typed)} is refused client-side ("${message}") and nothing is POSTed`, async () => {
    await mount()
    await type(idField(), typed)
    await submit(idField().form)
    expect(postCalls).toEqual([])
    expect(fieldErrors(usersCard())).toEqual([message])
    expect(idField().getAttribute('aria-invalid')).toBe('true')
  })
}

test('non-digits are dropped as they are typed', async () => {
  await mount()
  await type(idField(), '279 058-397')
  expect(idField().value).toBe('279058397')
})

test('a valid id with no label POSTs just the id, then shows the Start reminder with the bot link', async () => {
  connectedBot()
  await mount()
  await type(idField(), '279058397')
  await submit(idField().form)
  expect(postCalls).toHaveLength(1)
  expect((postCalls[0] as { telegramUserId: number }).telegramUserId).toBe(279058397)
  expect((postCalls[0] as { label?: string }).label).toBeUndefined()
  // The form is reset…
  expect(idField().value).toBe('')
  // …the new row is listed…
  expect(text(userRow(279058397))).toContain('279058397')
  // …and the reminder says what to do next, with a way to do it.
  const reminder = usersCard().querySelector('[role="status"]')
  expect(text(reminder)).toContain(
    '279058397 was added. They need to open the bot and press Start once',
  )
  expect(links(reminder as Element)).toEqual([
    {
      text: 'Open @agentoo_bot in Telegram',
      href: 'https://t.me/agentoo_bot',
      target: '_blank',
      rel: 'noopener noreferrer',
    },
  ])
})

test('without a known bot username, the reminder has no link', async () => {
  await mount()
  await type(idField(), '42')
  await submit(idField().form)
  const reminder = usersCard().querySelector('[role="status"]')
  expect(text(reminder)).toContain('42 was added.')
  expect(links(reminder as Element)).toEqual([])
})

test('the label is optional but sent trimmed when given', async () => {
  await mount()
  await type(idField(), '42')
  await type(labelField(), '  Anna  ')
  await submit(idField().form)
  expect(postCalls).toEqual([{ telegramUserId: 42, label: 'Anna' }])
})

test('the largest safe id, 9007199254740991, is accepted', async () => {
  await mount()
  await type(idField(), '9007199254740991')
  await submit(idField().form)
  expect(postCalls).toEqual([{ telegramUserId: 9007199254740991 }])
})

test('409 already_exists shows "Already in the list" on the id field, keeps the input, and no reminder', async () => {
  users = [
    {
      telegramUserId: 42,
      label: null,
      displayName: null,
      defaultMode: 'code',
      unreachableAt: null,
      autoLink: false,
      autoLinkAutomations: false,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
  ]
  await mount()
  await type(idField(), '42')
  await submit(idField().form)
  expect(postCalls).toHaveLength(1)
  expect(fieldErrors(usersCard())).toEqual(['Already in the list'])
  expect(idField().value).toBe('42')
  expect(usersCard().querySelector('[role="status"]')).toBeNull()
})

test('another add failure shows the server message in an alert', async () => {
  await mount()
  postFailure = { status: 500, code: 'Database is down' }
  await type(idField(), '42')
  await submit(idField().form)
  expect(text(usersCard().querySelector('[data-slot="alert"]'))).toBe('Database is down')
  expect(idField().value).toBe('42')
})

const modeOptionLabels = () =>
  [...document.body.querySelectorAll('[role="option"]')].map((el) => text(el))

async function pickDefaultMode(label: string) {
  const trigger = userRow(42).querySelector('[aria-label="Default mode for user 42"]')
  await click(trigger, 'mode select')
  const option = [...document.body.querySelectorAll('[role="option"]')].find(
    (el) => text(el) === label,
  )
  await click(option, `${label} option`)
}

test('changing a user’s default mode to Talk PATCHes the stored value, qa', async () => {
  users = [oneUser({ label: null, defaultMode: 'code' })]
  await mount()
  await pickDefaultMode('Talk')
  expect(patchCalls).toEqual([{ path: { telegramUserId: 42 }, body: { defaultMode: 'qa' } }])
  expectNoAutoLinkKeys(patchCalls[0])
  expect(text(userRow(42).querySelector('[data-slot="select-value"]'))).toBe('Talk')
})

test('the default-mode picker offers Auto, Code, Talk in that order, and not Q&A', async () => {
  users = [oneUser({ label: null, defaultMode: 'code' })]
  await mount()
  const trigger = userRow(42).querySelector('[aria-label="Default mode for user 42"]')
  await click(trigger, 'mode select')
  expect(modeOptionLabels()).toEqual(['Auto', 'Code', 'Talk'])
})

test('choosing Auto PATCHes defaultMode "auto", and the row then shows Auto', async () => {
  users = [oneUser({ label: null, defaultMode: 'code' })]
  await mount()
  await pickDefaultMode('Auto')
  expect(patchCalls).toEqual([{ path: { telegramUserId: 42 }, body: { defaultMode: 'auto' } }])
  expectNoAutoLinkKeys(patchCalls[0])
  expect(text(userRow(42).querySelector('[data-slot="select-value"]'))).toBe('Auto')
})

test('choosing the mode a user already has sends nothing', async () => {
  users = [oneUser({ label: null, defaultMode: 'auto' })]
  await mount()
  await pickDefaultMode('Auto')
  expect(patchCalls).toEqual([])
})

test('a failed default-mode save shows the error and the picker goes back to the stored mode', async () => {
  users = [oneUser({ label: null, defaultMode: 'code' })]
  await mount()
  patchFailure = { status: 500, code: 'Database is down' }
  await pickDefaultMode('Auto')
  expect(text(userRow(42))).toContain('Database is down')
  expect(text(userRow(42).querySelector('[data-slot="select-value"]'))).toBe('Code')
})

test('remove asks first; confirmed, it DELETEs the user and the row goes', async () => {
  users = [
    {
      telegramUserId: 42,
      label: 'Anna',
      displayName: null,
      defaultMode: 'code',
      unreachableAt: null,
      autoLink: false,
      autoLinkAutomations: false,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
  ]
  await mount()
  await click(button(userRow(42), 'Remove Anna'), 'Remove')
  const dialog = alertDialog()
  expect(text(dialog)).toContain('Anna (42) will no longer be able to use the bot.')
  expect(deleteCalls).toEqual([])
  await click(dialog ? button(dialog, 'Remove') : null, 'confirm')
  expect(deleteCalls).toEqual([{ telegramUserId: 42 }])
  expect(toastTitles()).toContain('User removed')
  expect([...usersCard().querySelectorAll('li')]).toHaveLength(0)
  expect(text(usersCard())).toContain('Nobody is allowed yet.')
})

test('remove, cancelled, sends nothing', async () => {
  users = [
    {
      telegramUserId: 42,
      label: null,
      displayName: null,
      defaultMode: 'code',
      unreachableAt: null,
      autoLink: false,
      autoLinkAutomations: false,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
  ]
  await mount()
  await click(button(userRow(42), 'Remove 42'), 'Remove')
  const dialog = alertDialog()
  await click(dialog ? button(dialog, 'Cancel') : null, 'Cancel')
  expect(deleteCalls).toEqual([])
  expect(text(userRow(42))).toContain('42')
})

// --- 7. races and inline edits ------------------------------------------------------

test('a poll already in flight when the switch is saved does not put the old state back', async () => {
  jest.useFakeTimers({ now: new Date('2026-12-03T12:00:00.000Z') })
  fake = true
  connectedBot({ enabled: false })
  await mount()
  expect(badgeText()).toBe('Off')

  // The 5 s poll goes out and is held — carrying `enabled: false`.
  let release = () => {}
  getGate = new Promise<void>((r) => {
    release = r
  })
  await advance(5_000)
  expect(getCalls).toBe(2)

  // The switch is turned on and the PUT answers while that poll is out.
  await click(statusCard().querySelector('[role="switch"]'), 'switch')
  expect(putCalls).toEqual([{ enabled: true, publicBaseUrl: 'https://agentoo.example.org' }])
  expect(badgeText()).toBe('Connected')

  // The stale poll lands now.
  getGate = null
  await act(async () => {
    release()
  })
  await settle()
  expect(badgeText()).toBe('Connected')
  expect(
    (statusCard().querySelector('[role="switch"]') as HTMLElement).getAttribute('aria-checked'),
  ).toBe('true')
})

const oneUser = (over: Partial<User> = {}): User => ({
  telegramUserId: 42,
  label: 'Anna',
  displayName: null,
  defaultMode: 'code',
  unreachableAt: null,
  autoLink: false,
  autoLinkAutomations: false,
  createdAt: '2026-12-01T00:00:00.000Z',
  ...over,
})
const labelInput = () =>
  userRow(42).querySelector('input[aria-label="Label for user 42"]') as HTMLInputElement
const blur = async (el: HTMLElement) => {
  await act(async () => {
    el.focus()
    el.blur()
  })
  await settle()
}
const key = async (el: HTMLElement, k: string) => {
  await act(async () => {
    el.focus()
    el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }))
  })
  await settle()
}

test('a row’s label saves on blur, trimmed', async () => {
  users = [oneUser()]
  await mount()
  await type(labelInput(), '  Anna K.  ')
  await blur(labelInput())
  expect(patchCalls).toEqual([{ path: { telegramUserId: 42 }, body: { label: 'Anna K.' } }])
  expectNoAutoLinkKeys(patchCalls[0])
  expect(labelInput().value).toBe('Anna K.')
})

test('a row’s label emptied saves as null', async () => {
  users = [oneUser()]
  await mount()
  await type(labelInput(), '   ')
  await blur(labelInput())
  expect(patchCalls).toEqual([{ path: { telegramUserId: 42 }, body: { label: null } }])
  expectNoAutoLinkKeys(patchCalls[0])
})

test('Escape abandons a label edit: nothing is sent and the old label is back', async () => {
  users = [oneUser()]
  await mount()
  await type(labelInput(), 'Typo')
  await key(labelInput(), 'Escape')
  // Escape blurs the input itself; a further blur must not save either.
  await blur(labelInput())
  expect(patchCalls).toEqual([])
  expect(labelInput().value).toBe('Anna')
})

test('blur with the label unchanged sends nothing', async () => {
  users = [oneUser()]
  await mount()
  await type(labelInput(), 'Anna')
  await blur(labelInput())
  expect(patchCalls).toEqual([])
})

// --- 8. auto-link switches --------------------------------------------------------------
//
// Two switches under each allowed user. They are found by accessible name, the
// way a screen reader announces them: Base UI points the switch's
// `aria-labelledby` at the visible `<label for>`, whose screen-reader-only part
// names the user. `[aria-label]` is only the fallback when nothing labels it.

const AUTO_LINK = 'Auto-link new sessions'
const AUTOMATIONS = 'Include sessions started by automations'
const AUTO_LINK_HINT =
  "Every session created from now on gets its own topic in this user's chat, about 15–20 seconds later. Older sessions aren't linked."
const AUTOMATIONS_HINT =
  'Only applies while auto-link is on. An automation can start a session on every run, which can create many topics.'
const UNREACHABLE_NOTE =
  "Topics can't be created until this user opens the bot and presses Start."

/** A switch's accessible name: its aria-labelledby targets, else its aria-label. */
const switchName = (el: Element) =>
  el.hasAttribute('aria-labelledby')
    ? idrefText(el, 'aria-labelledby')
    : (el.getAttribute('aria-label') ?? '')
const userSwitches = () => [...usersCard().querySelectorAll<HTMLElement>('[role="switch"]')]
/** The one switch with exactly this accessible name; throws on none or several. */
const switchNamed = (name: string): HTMLElement => {
  const found = userSwitches().filter((s) => switchName(s) === name)
  if (found.length !== 1) throw new Error(`${found.length} switches named "${name}"`)
  return found[0] as HTMLElement
}
const autoLinkSwitch = (id = 42) => switchNamed(`${AUTO_LINK} for user ${id}`)
const automationsSwitch = (id = 42) => switchNamed(`${AUTOMATIONS} for user ${id}`)
const checked = (el: HTMLElement) => el.getAttribute('aria-checked')
/** The alert directly under a switch's own field, or '' when there is none. */
const alertUnder = (sw: HTMLElement) => {
  const field = sw.closest('[data-slot="field"]')
  const next = field?.nextElementSibling
  return next?.getAttribute('role') === 'alert' ? text(next) : ''
}
const rowAlerts = (id = 42) =>
  [...userRow(id).querySelectorAll('[role="alert"]')].map((el) => text(el))

for (const [autoLink, autoLinkAutomations] of [
  [false, false],
  [false, true],
  [true, false],
  [true, true],
] as const) {
  test(`both switches show the stored values (autoLink ${autoLink}, automations ${autoLinkAutomations})`, async () => {
    users = [oneUser({ autoLink, autoLinkAutomations })]
    await mount()
    expect(checked(autoLinkSwitch())).toBe(String(autoLink))
    expect(checked(automationsSwitch())).toBe(String(autoLinkAutomations))
    expect(patchCalls).toEqual([])
    expect(problems).toEqual([])
  })
}

test('with auto-link off, the automations switch is still there and shows its stored "on", but is disabled', async () => {
  users = [oneUser({ autoLink: false, autoLinkAutomations: true })]
  await mount()
  const sw = automationsSwitch()
  expect(checked(sw)).toBe('true')
  expect(isDisabled(sw)).toBe(true)
  expect(isDisabled(autoLinkSwitch())).toBe(false)
  // Its visible label and hint are on the row, and the hint is its description.
  expect(text(userRow(42))).toContain(AUTOMATIONS)
  expect(idrefText(sw, 'aria-describedby')).toBe(AUTOMATIONS_HINT)
  // Pressing it does nothing.
  await click(sw, 'automations switch')
  expect(patchCalls).toEqual([])
  expect(checked(automationsSwitch())).toBe('true')
})

test('with auto-link on, the automations switch is enabled', async () => {
  users = [oneUser({ autoLink: true, autoLinkAutomations: false })]
  await mount()
  expect(isDisabled(automationsSwitch())).toBe(false)
})

test('the automations switch is indented beneath the auto-link one, in its own wrapper', async () => {
  users = [oneUser()]
  await mount()
  const link = autoLinkSwitch()
  const automations = automationsSwitch()
  expect(
    link.compareDocumentPosition(automations) & Node.DOCUMENT_POSITION_FOLLOWING ? 'after' : 'before',
  ).toBe('after')
  // Some ancestor of the automations switch, below the block both share,
  // does not hold the auto-link switch: it is nested on its own.
  let node = automations.parentElement
  let nested = false
  while (node && !node.contains(link)) {
    if (/\b(ml|pl)-/.test(node.className)) nested = true
    node = node.parentElement
  }
  expect(nested).toBe(true)
})

test('turning auto-link on sends ONE PATCH with only { autoLink: true }', async () => {
  users = [oneUser({ autoLink: false, autoLinkAutomations: true })]
  await mount()
  await click(autoLinkSwitch(), 'auto-link switch')
  expect(patchCalls).toEqual([{ path: { telegramUserId: 42 }, body: { autoLink: true } }])
  expect(Object.keys(patchBody(patchCalls[0]))).toEqual(['autoLink'])
  expect('autoLinkAutomations' in patchBody(patchCalls[0])).toBe(false)
  // The automations choice the server already had is kept.
  expect(users[0]?.autoLinkAutomations).toBe(true)
  expect(checked(automationsSwitch())).toBe('true')
  expect(isDisabled(automationsSwitch())).toBe(false)
  expect(problems).toEqual([])
})

test('turning auto-link off sends only { autoLink: false } and disables the automations switch', async () => {
  users = [oneUser({ autoLink: true, autoLinkAutomations: true })]
  await mount()
  await click(autoLinkSwitch(), 'auto-link switch')
  expect(patchCalls).toEqual([{ path: { telegramUserId: 42 }, body: { autoLink: false } }])
  expect('autoLinkAutomations' in patchBody(patchCalls[0])).toBe(false)
  expect(checked(autoLinkSwitch())).toBe('false')
  expect(isDisabled(automationsSwitch())).toBe(true)
  expect(checked(automationsSwitch())).toBe('true')
})

test('flipping the automations switch sends ONE PATCH with only { autoLinkAutomations }', async () => {
  users = [oneUser({ autoLink: true, autoLinkAutomations: false })]
  await mount()
  await click(automationsSwitch(), 'automations switch')
  expect(patchCalls).toEqual([
    { path: { telegramUserId: 42 }, body: { autoLinkAutomations: true } },
  ])
  expect(Object.keys(patchBody(patchCalls[0]))).toEqual(['autoLinkAutomations'])
  expect('autoLink' in patchBody(patchCalls[0])).toBe(false)
  expect(users[0]?.autoLink).toBe(true)
  expect(checked(automationsSwitch())).toBe('true')
  expect(checked(autoLinkSwitch())).toBe('true')
})

test('neither switch sends the label or the default mode', async () => {
  users = [oneUser({ autoLink: true, defaultMode: 'qa', label: 'Anna' })]
  await mount()
  await click(autoLinkSwitch(), 'auto-link switch')
  await click(autoLinkSwitch(), 'auto-link switch')
  await click(automationsSwitch(), 'automations switch')
  expect(patchCalls).toHaveLength(3)
  for (const call of patchCalls) {
    const body = patchBody(call)
    expect({ label: 'label' in body, defaultMode: 'defaultMode' in body }).toEqual({
      label: false,
      defaultMode: false,
    })
  }
})

test('after a successful save the switch shows what the server stored, not what was asked', async () => {
  users = [oneUser({ autoLink: false })]
  await mount()
  patchStoreOverride = { autoLink: false }
  await click(autoLinkSwitch(), 'auto-link switch')
  expect(patchCalls).toHaveLength(1)
  expect(patchBody(patchCalls[0])).toEqual({ autoLink: true })
  expect(checked(autoLinkSwitch())).toBe('false')
  expect(rowAlerts()).toEqual([])
})

test('a successful save refetches the list and the switch keeps the saved value', async () => {
  users = [oneUser({ autoLink: true, autoLinkAutomations: false })]
  await mount()
  const before = usersGetCalls
  await click(automationsSwitch(), 'automations switch')
  expect(usersGetCalls).toBeGreaterThan(before)
  expect(checked(automationsSwitch())).toBe('true')
  expect(rowAlerts()).toEqual([])
})

test('a failed auto-link save falls back to the stored value and shows an alert under that switch only', async () => {
  users = [oneUser({ autoLink: false })]
  await mount()
  const before = usersGetCalls
  patchFailure = { status: 500, code: 'Database is down' }
  await click(autoLinkSwitch(), 'auto-link switch')
  expect(patchCalls).toHaveLength(1)
  expect(users[0]?.autoLink).toBe(false)
  expect(checked(autoLinkSwitch())).toBe('false')
  expect(isDisabled(automationsSwitch())).toBe(true)
  expect(alertUnder(autoLinkSwitch())).toBe('Database is down')
  expect(alertUnder(automationsSwitch())).toBe('')
  expect(rowAlerts()).toEqual(['Database is down'])
  // The list is re-read on settle.
  expect(usersGetCalls).toBeGreaterThan(before)
  // Trying again clears the alert, and this one lands.
  await click(autoLinkSwitch(), 'auto-link switch')
  expect(patchCalls).toHaveLength(2)
  expect(checked(autoLinkSwitch())).toBe('true')
  expect(rowAlerts()).toEqual([])
})

test('a failed automations save falls back and alerts under the automations switch only', async () => {
  users = [oneUser({ autoLink: true, autoLinkAutomations: true })]
  await mount()
  patchFailure = { status: 500, code: 'Database is down' }
  await click(automationsSwitch(), 'automations switch')
  expect(checked(automationsSwitch())).toBe('true')
  expect(checked(autoLinkSwitch())).toBe('true')
  expect(alertUnder(automationsSwitch())).toBe('Database is down')
  expect(alertUnder(autoLinkSwitch())).toBe('')
  // The label field's own alert slot stays empty too.
  expect(rowAlerts()).toEqual(['Database is down'])
})

test('a failure with no response (network down) still reverts and shows an alert', async () => {
  users = [oneUser({ autoLink: false })]
  await mount()
  patchFailure = 'network'
  await click(autoLinkSwitch(), 'auto-link switch')
  expect(checked(autoLinkSwitch())).toBe('false')
  expect(alertUnder(autoLinkSwitch())).toBe('Network Error')
})

test('while saving, the switch shows the requested value and stays enabled, and a second flip is ignored', async () => {
  users = [oneUser({ autoLink: false, autoLinkAutomations: false })]
  await mount()
  const release = holdPatches()
  await click(autoLinkSwitch(), 'auto-link switch')
  expect(patchCalls).toHaveLength(1)
  expect(checked(autoLinkSwitch())).toBe('true')
  expect(isDisabled(autoLinkSwitch())).toBe(false)
  // The automations switch follows the requested value, not the stored one.
  expect(isDisabled(automationsSwitch())).toBe(false)
  await click(autoLinkSwitch(), 'auto-link switch')
  expect(patchCalls).toHaveLength(1)
  expect(checked(autoLinkSwitch())).toBe('true')
  await act(async () => {
    release()
  })
  await settle()
  expect(patchCalls).toEqual([{ path: { telegramUserId: 42 }, body: { autoLink: true } }])
  expect(checked(autoLinkSwitch())).toBe('true')
  expect(users[0]?.autoLink).toBe(true)
})

test('each switch has its own save: one in flight does not block or show on the other', async () => {
  users = [oneUser({ autoLink: true, autoLinkAutomations: false })]
  await mount()
  const release = holdPatches()
  await click(automationsSwitch(), 'automations switch')
  expect(checked(automationsSwitch())).toBe('true')
  // The auto-link switch is not pending, so its flip goes out.
  await click(autoLinkSwitch(), 'auto-link switch')
  expect(patchCalls.map(patchBody)).toEqual([{ autoLinkAutomations: true }, { autoLink: false }])
  await act(async () => {
    release()
  })
  await settle()
  expect(users[0]).toMatchObject({ autoLink: false, autoLinkAutomations: true })
  expect(checked(autoLinkSwitch())).toBe('false')
  expect(checked(automationsSwitch())).toBe('true')
})

test('with two users, every switch has its own accessible name and acts on its own user', async () => {
  users = [oneUser({ telegramUserId: 42 }), oneUser({ telegramUserId: 279058397, label: null })]
  await mount()
  const names = userSwitches().map(switchName)
  expect(names).toEqual([
    `${AUTO_LINK} for user 42`,
    `${AUTOMATIONS} for user 42`,
    `${AUTO_LINK} for user 279058397`,
    `${AUTOMATIONS} for user 279058397`,
  ])
  expect(new Set(names).size).toBe(4)
  // Each name lands inside its own user's row.
  expect(userRow(42).contains(autoLinkSwitch(42))).toBe(true)
  expect(userRow(279058397).contains(autoLinkSwitch(279058397))).toBe(true)
  // The user part is screen-reader-only; the visible label is the same per row.
  for (const id of [42, 279058397]) {
    const labels = [...userRow(id).querySelectorAll('label')]
    const visible = labels.map((l) => {
      const clone = l.cloneNode(true) as HTMLElement
      for (const sr of clone.querySelectorAll('.sr-only')) sr.remove()
      return text(clone)
    })
    expect(visible).toContain(AUTO_LINK)
    expect(visible).toContain(AUTOMATIONS)
  }
  await click(autoLinkSwitch(279058397), 'second user switch')
  expect(patchCalls).toEqual([{ path: { telegramUserId: 279058397 }, body: { autoLink: true } }])
  expect(checked(autoLinkSwitch(279058397))).toBe('true')
  expect(checked(autoLinkSwitch(42))).toBe('false')
})

test('the unreachable note shows only for an unreachable user, and is part of that switch’s description', async () => {
  users = [
    oneUser({ telegramUserId: 42, unreachableAt: '2026-12-02T00:00:00.000Z' }),
    oneUser({ telegramUserId: 7, label: null }),
  ]
  await mount()
  expect(text(userRow(42))).toContain(UNREACHABLE_NOTE)
  expect(text(userRow(7))).not.toContain(UNREACHABLE_NOTE)
  expect(idrefText(autoLinkSwitch(42), 'aria-describedby')).toBe(
    `${AUTO_LINK_HINT} ${UNREACHABLE_NOTE}`,
  )
  expect(idrefText(autoLinkSwitch(7), 'aria-describedby')).toBe(AUTO_LINK_HINT)
  // The note sits under the auto-link hint, not the automations switch.
  expect(idrefText(automationsSwitch(42), 'aria-describedby')).toBe(AUTOMATIONS_HINT)
  // Every id an aria-describedby names exists, and none is shared across users.
  const describedBy = userSwitches().flatMap((s) =>
    (s.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean),
  )
  expect(describedBy.every((id) => document.getElementById(id) !== null)).toBe(true)
  expect(new Set(describedBy).size).toBe(describedBy.length)
})

test('an unreachable user can still be switched on', async () => {
  users = [oneUser({ unreachableAt: '2026-12-02T00:00:00.000Z' })]
  await mount()
  expect(isDisabled(autoLinkSwitch())).toBe(false)
  await click(autoLinkSwitch(), 'auto-link switch')
  expect(patchCalls).toEqual([{ path: { telegramUserId: 42 }, body: { autoLink: true } }])
  expect(checked(autoLinkSwitch())).toBe('true')
})

test('the How to use card explains auto-link', async () => {
  await mount()
  const items = [...card('How to use it').querySelectorAll('li')].map((el) => text(el))
  expect(items).toContain(en.telegram.howTo.autoLink)
})
