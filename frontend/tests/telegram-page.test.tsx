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
  defaultMode: 'code' | 'qa'
  unreachableAt: string | null
  createdAt: string
}
type PutBody = { enabled: boolean; publicBaseUrl: string | null; botToken?: string | null }

const GOOD_TOKEN = '7012345678:AAH-test-token-value-xyz'

let server: {
  enabled: boolean
  token: string | null
  botUsername: string | null
  publicBaseUrl: string | null
  /** Computed at GET time, so "heartbeat N seconds ago" is relative to the read. */
  poller: () => Poller | null
}
let users: User[] = []

let getCalls = 0
let putCalls: PutBody[] = []
let postCalls: unknown[] = []
let patchCalls: unknown[] = []
let deleteCalls: unknown[] = []
/** When set, the next PUT rejects with this `{ error }` code and status. */
let putFailure: { status: number; code: string } | null = null
/** When set, a GET waits on it before answering. */
let getGate: Promise<void> | null = null
let postFailure: { status: number; code: string } | null = null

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
    return { data: settingsBody() }
  },
}))
await mockModule(`${CLIENTS}/getApiTelegramUsers`, () => ({
  getApiTelegramUsers: async () => ({ data: structuredClone(users) }),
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
    const user = users.find((u) => u.telegramUserId === opts.path.telegramUserId)
    if (!user) throw httpError(404, { error: 'not_found' }, opts.body)
    Object.assign(user, opts.body)
    return { data: user }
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
    poller: () => null,
  }
  users = []
  getCalls = 0
  putCalls = []
  postCalls = []
  patchCalls = []
  deleteCalls = []
  putFailure = null
  postFailure = null
  getGate = null
  router = null
})

afterEach(async () => {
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
  expect(badgeText()).toBe('Connected')
})

test('with no token the switch cannot be turned on, and says why', async () => {
  await mount()
  const sw = statusCard().querySelector('[role="switch"]') as HTMLElement
  expect(sw.getAttribute('aria-disabled') === 'true' || sw.hasAttribute('data-disabled')).toBe(true)
  expect(text(statusCard())).toContain('Add a bot token below to turn the bot on.')
  await click(sw, 'switch')
  expect(putCalls).toEqual([])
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
  expect(toastTitles()).toContain('App address saved')
  expect(labelled(appLinkCard(), 'App address').value).toBe('https://box.tailnet.ts.net')
  expect(text(appLinkCard())).toContain('Saved. The bot opens this address.')
})

// --- 6. allowed users -----------------------------------------------------------------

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
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    {
      telegramUserId: 42,
      label: null,
      displayName: null,
      defaultMode: 'qa',
      unreachableAt: '2026-12-02T00:00:00.000Z',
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
  expect(text(other.querySelector('[data-slot="select-value"]'))).toBe('Q&A')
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

test('changing a user’s default mode PATCHes it', async () => {
  users = [
    {
      telegramUserId: 42,
      label: null,
      displayName: null,
      defaultMode: 'code',
      unreachableAt: null,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
  ]
  await mount()
  const trigger = userRow(42).querySelector('[aria-label="Default mode for user 42"]')
  await click(trigger, 'mode select')
  const option = [...document.body.querySelectorAll('[role="option"]')].find(
    (el) => text(el) === 'Q&A',
  )
  await click(option, 'Q&A option')
  expect(patchCalls).toEqual([{ path: { telegramUserId: 42 }, body: { defaultMode: 'qa' } }])
  expect(text(userRow(42).querySelector('[data-slot="select-value"]'))).toBe('Q&A')
})

test('remove asks first; confirmed, it DELETEs the user and the row goes', async () => {
  users = [
    {
      telegramUserId: 42,
      label: 'Anna',
      displayName: null,
      defaultMode: 'code',
      unreachableAt: null,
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
  expect(labelInput().value).toBe('Anna K.')
})

test('a row’s label emptied saves as null', async () => {
  users = [oneUser()]
  await mount()
  await type(labelInput(), '   ')
  await blur(labelInput())
  expect(patchCalls).toEqual([{ path: { telegramUserId: 42 }, body: { label: null } }])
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
