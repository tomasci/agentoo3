// The Telegram Mini App integration (shared/telegram/web-app.ts and
// use-telegram-mini-app.ts, mounted once by app/root-layout.tsx's RootLayout).
//
// Two halves, and the first one matters most:
//
// - In an ordinary browser the integration must do nothing at all: no
//   `<script src=…telegram-web-app.js>` (a request to telegram.org from every
//   page load), no `data-telegram-mini-app` on `<html>` (which switches on the
//   Mini App safe-area padding in globals.css), nothing in sessionStorage.
//   Checked against the real RootLayout through the real router, the same way
//   tests/settings-page.test.tsx mounts the shell.
// - Inside Telegram — simulated with the launch hash Telegram appends and a
//   stub `window.Telegram.WebApp` — it tells Telegram the app is ready,
//   expands it, turns off swipe-to-close where the client supports it, marks
//   `<html>`, drives Telegram's BackButton from the router's history, and
//   follows a `startapp` parameter to its page.
//
// The hook-level cases mount `useTelegramMiniApp` inside a small route tree of
// their own: the start parameter's targets are the real app's URL shapes, but
// the real pages behind them (a session page, a sessions list) would pull in
// dozens of unrelated queries that say nothing about this hook.
//
// Isolation: web-app.ts keeps launch state at module level and remembers a
// positive detection in sessionStorage, so every test puts the URL, the
// storage keys, `window.Telegram` and the `<html>` attribute back afterwards.
// The SDK is never fetched: either a stub is already on `window.Telegram`
// (which web-app.ts checks first), or — in the one test that exercises the
// injection — the `<script>` is intercepted before happy-dom can load it.

import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { AxiosError, AxiosHeaders } from 'axios'
import i18next from 'i18next'
import { Provider as JotaiProvider } from 'jotai'
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { mockModule } from './mock-module'

const SESSION_CLIENT = '@/shared/api/generated/clients/getApiSessionsId'

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e'
const PROJECT = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

let sessionLookups: string[] = []
/** When set, the session lookup rejects with it. */
let sessionFailure: unknown = null

await mockModule(SESSION_CLIENT, () => ({
  getApiSessionsId: async (opts: { path: { id: string } }) => {
    sessionLookups.push(opts.path.id)
    if (sessionFailure) throw sessionFailure
    return {
      data: { id: opts.path.id, projectId: PROJECT, status: 'idle', title: 'From Telegram' },
    }
  },
}))

const { useTelegramMiniApp } = await import('../src/shared/telegram/use-telegram-mini-app')
const { isTelegramMiniApp, takeStartParam } = await import('../src/shared/telegram/web-app')
const { routeTree: appRouteTree } = await import('../src/app/router')

const ATTRIBUTE = 'data-telegram-mini-app'
const MINI_APP_KEY = 'agentoo:tg-mini-app'
const SDK_PARAMS_KEY = '__telegram__initParams'

// --- a stub of the parts of window.Telegram.WebApp the app calls -------------

/** `isVersionAtLeast` the way the SDK implements it: numeric, per segment. */
const atLeast = (have: string, want: string) => {
  const a = have.split('.').map(Number)
  const b = want.split('.').map(Number)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) return x > y
  }
  return true
}

function stubWebApp(version: string) {
  const calls: string[] = []
  const clickHandlers: Array<() => void> = []
  const stub = {
    calls,
    clickHandlers,
    backVisible: false,
    headerColors: [] as string[],
    backgroundColors: [] as string[],
    isVersionAtLeast: (v: string) => atLeast(version, v),
    ready: () => calls.push('ready'),
    expand: () => calls.push('expand'),
    close: () => calls.push('close'),
    disableVerticalSwipes: () => calls.push('disableVerticalSwipes'),
    setHeaderColor: (c: string) => stub.headerColors.push(c),
    setBackgroundColor: (c: string) => stub.backgroundColors.push(c),
    BackButton: {
      show: () => {
        stub.backVisible = true
        calls.push('BackButton.show')
      },
      hide: () => {
        stub.backVisible = false
        calls.push('BackButton.hide')
      },
      onClick: (fn: () => void) => {
        clickHandlers.push(fn)
      },
      offClick: (fn: () => void) => {
        const i = clickHandlers.indexOf(fn)
        if (i >= 0) clickHandlers.splice(i, 1)
        calls.push('BackButton.offClick')
      },
    },
  }
  ;(window as { Telegram?: unknown }).Telegram = { WebApp: stub }
  return stub
}

/** The hash Telegram appends to the Mini App URL on launch. */
function launchHash(startParam?: string, version = '7.10') {
  const initData = new URLSearchParams({
    query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
    user: JSON.stringify({ id: 279058397, first_name: 'Vlad' }),
    auth_date: '1700000000',
    ...(startParam === undefined ? {} : { start_param: startParam }),
    hash: 'c501b71e775f74ce10e377dea85a7ea24ecd640b223ea86dfe453e0eaed2e2b2',
  }).toString()
  return `#${new URLSearchParams({
    tgWebAppData: initData,
    tgWebAppVersion: version,
    tgWebAppPlatform: 'ios',
    tgWebAppThemeParams: '{}',
  }).toString()}`
}

function setUrl(url: string) {
  history.replaceState(null, '', url)
}

// --- watching for the SDK script --------------------------------------------

/** Every telegram-web-app.js script that was ever added to the document. */
let injectedScripts: string[] = []
let scriptWatcher: MutationObserver | null = null
const isSdkScript = (node: Node) =>
  node.nodeName === 'SCRIPT' &&
  ((node as HTMLScriptElement).src ?? '').includes('telegram-web-app.js')

// --- mounting -----------------------------------------------------------------

const problems: string[] = []
const realError = console.error

let container: HTMLDivElement | null = null
let root: Root | null = null
let client: QueryClient
let router: ReturnType<typeof createRouter>

function Probe() {
  useTelegramMiniApp()
  return <Outlet />
}

function hookRouteTree() {
  const rootRoute = createRootRoute({ component: Probe })
  const page = (path: string) =>
    createRoute({ getParentRoute: () => rootRoute, path, component: () => <p>{path}</p> })
  return rootRoute.addChildren([
    page('/'),
    page('/a'),
    page('/projects/$projectId/sessions'),
    page('/projects/$projectId/sessions/$sessionId'),
  ])
}

const settle = async () => {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5))
    })
  }
}

/** The hook alone, at `path`, inside a router of its own. */
async function mountHook(path = '/', { strict = false } = {}) {
  container = document.createElement('div')
  document.body.append(container)
  router = createRouter({
    routeTree: hookRouteTree(),
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  await router.load()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const tree = (
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  root = createRoot(container)
  await act(async () => {
    root?.render(strict ? <StrictMode>{tree}</StrictMode> : tree)
  })
  await settle()
}

const cimode = i18next.createInstance()
await cimode.init({ lng: 'cimode', fallbackLng: 'cimode' })

/** The real app: routeTree from app/router.tsx, so RootLayout and its shell. */
async function mountApp(path = '/settings') {
  container = document.createElement('div')
  document.body.append(container)
  router = createRouter({
    routeTree: appRouteTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  await router.load()
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  // The shell's own queries, seeded so it never reaches for a backend — the
  // same fixtures tests/session-limit-card.test.tsx seeds.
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
      <I18nextProvider i18n={cimode}>
        <JotaiProvider>
          <QueryClientProvider client={client}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </JotaiProvider>
      </I18nextProvider>,
    )
  })
  await settle()
}

async function unmount() {
  if (root) {
    await act(async () => {
      root?.unmount()
    })
  }
  root = null
  container?.remove()
  container = null
  client?.clear()
}

const path = () => router.state.location.pathname

beforeEach(() => {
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
  sessionLookups = []
  sessionFailure = null
  injectedScripts = []
  scriptWatcher = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (isSdkScript(node)) injectedScripts.push((node as HTMLScriptElement).src)
      }
    }
  })
  scriptWatcher.observe(document, { childList: true, subtree: true })
})

afterEach(async () => {
  await unmount()
  console.error = realError
  scriptWatcher?.disconnect()
  setUrl('/')
  sessionStorage.removeItem(MINI_APP_KEY)
  sessionStorage.removeItem(SDK_PARAMS_KEY)
  delete (window as { Telegram?: unknown }).Telegram
  document.documentElement.removeAttribute(ATTRIBUTE)
  document.documentElement.style.removeProperty('--background')
  // Anything a detection in this test captured and nobody consumed.
  takeStartParam()
})

afterAll(() => {
  for (const s of document.querySelectorAll('script')) if (isSdkScript(s)) s.remove()
})

const sdkScriptsInDocument = () =>
  [...document.querySelectorAll('script')].filter(isSdkScript).length

// --- detection -----------------------------------------------------------------

test('isTelegramMiniApp: a plain URL with nothing stored is not Telegram', () => {
  setUrl('/sessions?tab=1#section')
  expect(isTelegramMiniApp()).toBe(false)
  expect(sessionStorage.getItem(MINI_APP_KEY)).toBeNull()
})

test('isTelegramMiniApp: tgWebAppData= in the hash is Telegram, and is remembered for the webview', () => {
  setUrl(`/${launchHash()}`)
  expect(isTelegramMiniApp()).toBe(true)
  expect(sessionStorage.getItem(MINI_APP_KEY)).toBe('true')
  // After the router's first navigation drops the hash, the memory answers.
  setUrl('/sessions')
  expect(isTelegramMiniApp()).toBe(true)
})

test('isTelegramMiniApp: tgWebAppStartParam= in the query is Telegram', () => {
  setUrl(`/?tgWebAppStartParam=p_${PROJECT}`)
  expect(isTelegramMiniApp()).toBe(true)
})

test('isTelegramMiniApp: the stored flag alone is Telegram', () => {
  sessionStorage.setItem(MINI_APP_KEY, 'true')
  setUrl('/')
  expect(isTelegramMiniApp()).toBe(true)
})

test('isTelegramMiniApp: the markers in the wrong place are not Telegram', () => {
  // tgWebAppData belongs in the hash, tgWebAppStartParam in the query.
  setUrl('/?tgWebAppData=abc')
  expect(isTelegramMiniApp()).toBe(false)
  setUrl(`/#tgWebAppStartParam=p_${PROJECT}`)
  expect(isTelegramMiniApp()).toBe(false)
  setUrl('/#tgWebAppVersion=7.10')
  expect(isTelegramMiniApp()).toBe(false)
  expect(sessionStorage.getItem(MINI_APP_KEY)).toBeNull()
})

// --- an ordinary browser: nothing at all --------------------------------------

test('the real RootLayout in a normal browser injects no SDK script and sets no attribute', async () => {
  setUrl('/')
  await mountApp('/settings')
  // The shell really rendered (so RootLayout and its effects ran)…
  expect(container?.querySelector('[data-slot="sidebar-wrapper"]') ? 'shell' : 'none').toBe('shell')
  // …and the integration stayed out of it.
  expect(injectedScripts).toEqual([])
  expect(sdkScriptsInDocument()).toBe(0)
  expect(document.documentElement.hasAttribute(ATTRIBUTE)).toBe(false)
  expect(sessionStorage.getItem(MINI_APP_KEY)).toBeNull()

  // Navigating around changes nothing either.
  await act(async () => {
    await router.navigate({ to: '/sessions' })
  })
  await settle()
  expect(injectedScripts).toEqual([])
  expect(document.documentElement.hasAttribute(ATTRIBUTE)).toBe(false)
  expect(problems).toEqual([])
})

test('the hook in a normal browser calls nothing on a WebApp that happens to exist', async () => {
  // A page that defines window.Telegram for its own reasons is still not a
  // Mini App launch: without the launch markers, the hook must not touch it.
  const stub = stubWebApp('8.0')
  setUrl('/')
  await mountHook('/')
  await act(async () => {
    await router.navigate({ to: '/a' as '/' })
  })
  await settle()
  expect(stub.calls).toEqual([])
  expect(stub.clickHandlers).toHaveLength(0)
  expect(injectedScripts).toEqual([])
  expect(document.documentElement.hasAttribute(ATTRIBUTE)).toBe(false)
})

// --- inside Telegram ---------------------------------------------------------------

test('the real RootLayout inside Telegram marks <html> and tells Telegram it is ready', async () => {
  const stub = stubWebApp('8.0')
  setUrl(`/${launchHash()}`)
  await mountApp('/settings')
  expect(document.documentElement.getAttribute(ATTRIBUTE)).toBe('true')
  expect(stub.calls.slice(0, 3)).toEqual(['ready', 'expand', 'disableVerticalSwipes'])
  // The stub was already there, so the SDK was never fetched.
  expect(injectedScripts).toEqual([])
  expect(problems).toEqual([])

  await unmount()
  expect(document.documentElement.hasAttribute(ATTRIBUTE)).toBe(false)
})

test('ready() and expand() are called once each, and swipes are disabled on 7.7+', async () => {
  const stub = stubWebApp('7.10')
  setUrl(`/${launchHash(undefined, '7.10')}`)
  await mountHook('/')
  expect(stub.calls.filter((c) => !c.startsWith('BackButton'))).toEqual([
    'ready',
    'expand',
    'disableVerticalSwipes',
  ])
  expect(document.documentElement.getAttribute(ATTRIBUTE)).toBe('true')
})

test('disableVerticalSwipes() is not called on a client older than 7.7', async () => {
  const stub = stubWebApp('7.6')
  setUrl(`/${launchHash(undefined, '7.6')}`)
  await mountHook('/')
  expect(stub.calls).toContain('ready')
  expect(stub.calls).toContain('expand')
  expect(stub.calls).not.toContain('disableVerticalSwipes')
})

test('the BackButton is hidden at the start, shows after a navigation, goes back on click, and hides again', async () => {
  const stub = stubWebApp('8.0')
  setUrl(`/${launchHash()}`)
  await mountHook('/')
  expect(stub.backVisible).toBe(false)
  expect(stub.calls).toContain('BackButton.hide')
  expect(stub.calls).not.toContain('BackButton.show')
  expect(stub.clickHandlers).toHaveLength(1)

  await act(async () => {
    await router.navigate({ to: '/a' as '/' })
  })
  await settle()
  expect(path()).toBe('/a')
  expect(stub.backVisible).toBe(true)

  // Telegram's back arrow pressed.
  await act(async () => {
    stub.clickHandlers[0]?.()
  })
  await settle()
  expect(path()).toBe('/')
  expect(stub.backVisible).toBe(false)

  // Unmounting unhooks the arrow and hides it.
  await unmount()
  expect(stub.clickHandlers).toHaveLength(0)
  expect(stub.backVisible).toBe(false)
  expect(document.documentElement.hasAttribute(ATTRIBUTE)).toBe(false)
})

test('Telegram’s header and background follow the theme’s --background, converted to hex', async () => {
  document.documentElement.style.setProperty('--background', 'oklch(0.145 0 0)')
  const stub = stubWebApp('8.0')
  setUrl(`/${launchHash()}`)
  await mountHook('/')
  expect(stub.headerColors).toEqual(['#0a0a0a'])
  expect(stub.backgroundColors).toEqual(['#0a0a0a'])

  // A theme flip is a class change on <html>.
  await act(async () => {
    document.documentElement.style.setProperty('--background', 'oklch(1 0 0)')
    document.documentElement.classList.toggle('telegram-test-theme')
  })
  await settle()
  document.documentElement.classList.remove('telegram-test-theme')
  expect(stub.headerColors).toEqual(['#0a0a0a', '#ffffff'])
  expect(stub.backgroundColors).toEqual(['#0a0a0a', '#ffffff'])
})

test('a reload inside the webview (flag stored, hash gone) is still Telegram', async () => {
  sessionStorage.setItem(MINI_APP_KEY, 'true')
  const stub = stubWebApp('8.0')
  setUrl('/')
  await mountHook('/')
  expect(document.documentElement.getAttribute(ATTRIBUTE)).toBe('true')
  expect(stub.calls).toContain('ready')
})

// --- the start parameter ----------------------------------------------------------

test('s_<session>: looks the session up, then replaces the launch page with its session page', async () => {
  const stub = stubWebApp('8.0')
  setUrl(`/${launchHash(`s_${SESSION}`)}`)
  await mountHook('/')
  expect(sessionLookups).toEqual([SESSION])
  expect(path()).toBe(`/projects/${PROJECT}/sessions/${SESSION}`)
  // `replace`: there is no launch page to step back to, and so no back arrow.
  expect(router.history.canGoBack()).toBe(false)
  expect(router.history.length).toBe(1)
  expect(stub.backVisible).toBe(false)
  // The lookup landed in the cache the session page reads.
  expect(
    client.getQueryData([{ url: '/api/sessions/:id', params: { id: SESSION } }]),
  ).toMatchObject({ id: SESSION, projectId: PROJECT })
  expect(problems).toEqual([])
})

test('s_<SESSION in upper case>: the lookup and the URL use the lower-cased id', async () => {
  stubWebApp('8.0')
  setUrl(`/${launchHash(`s_${SESSION.toUpperCase()}`)}`)
  await mountHook('/')
  expect(sessionLookups).toEqual([SESSION])
  expect(path()).toBe(`/projects/${PROJECT}/sessions/${SESSION}`)
})

test('p_<project> from the query string replaces the launch page with that project’s sessions', async () => {
  stubWebApp('8.0')
  setUrl(`/?tgWebAppStartParam=p_${PROJECT}${launchHash(`p_${PROJECT}`)}`)
  await mountHook('/')
  expect(path()).toBe(`/projects/${PROJECT}/sessions`)
  expect(router.history.canGoBack()).toBe(false)
  expect(sessionLookups).toEqual([])
})

test('p_<project> with only the query marker (no hash) still navigates', async () => {
  setUrl(`/?tgWebAppStartParam=p_${PROJECT}`)
  stubWebApp('8.0')
  await mountHook('/')
  expect(path()).toBe(`/projects/${PROJECT}/sessions`)
})

test('a failed session lookup leaves the reader where they landed, without crashing', async () => {
  const config = { headers: new AxiosHeaders() }
  sessionFailure = new AxiosError(
    'Request failed with status code 404',
    'ERR_BAD_REQUEST',
    config,
    {},
    {
      status: 404,
      statusText: 'Not Found',
      data: { error: 'Session not found' },
      headers: {},
      config,
    },
  )
  const stub = stubWebApp('8.0')
  setUrl(`/${launchHash(`s_${SESSION}`)}`)
  await mountHook('/')
  expect(sessionLookups).toEqual([SESSION])
  expect(path()).toBe('/')
  // The rest of the integration is unaffected.
  expect(stub.calls).toContain('ready')
  expect(document.documentElement.getAttribute(ATTRIBUTE)).toBe('true')
  expect(problems).toEqual([])
})

const IGNORED_PARAMS = ['garbage', `s_${PROJECT}_${SESSION}`, 's_not-a-uuid', '']
for (const param of IGNORED_PARAMS) {
  test(`start param ${JSON.stringify(param)} is ignored: no lookup, no navigation`, async () => {
    stubWebApp('8.0')
    setUrl(`/a${launchHash(param)}`)
    await mountHook('/a')
    expect(sessionLookups).toEqual([])
    expect(path()).toBe('/a')
    expect(problems).toEqual([])
  })
}

test('under StrictMode the start parameter is followed exactly once', async () => {
  stubWebApp('8.0')
  setUrl(`/${launchHash(`s_${SESSION}`)}`)
  await mountHook('/', { strict: true })
  expect(sessionLookups).toEqual([SESSION])
  expect(path()).toBe(`/projects/${PROJECT}/sessions/${SESSION}`)
  expect(router.history.length).toBe(1)
})

test('a remount in the same webview does not follow the start parameter again', async () => {
  stubWebApp('8.0')
  setUrl(`/${launchHash(`p_${PROJECT}`)}`)
  await mountHook('/')
  expect(path()).toBe(`/projects/${PROJECT}/sessions`)
  await unmount()

  // The router dropped the hash; the flag in sessionStorage remains.
  setUrl('/a')
  await mountHook('/a')
  expect(path()).toBe('/a')
  expect(document.documentElement.getAttribute(ATTRIBUTE)).toBe('true')
})

test('the real app opened at bare / inside Telegram lands on /sessions with no back arrow', async () => {
  // The bot's menu button opens the app address itself; the router redirects
  // `/` to the system home. That redirect must not leave a history entry the
  // BackButton would offer to "go back" to (and bounce off the redirect again).
  const stub = stubWebApp('8.0')
  setUrl(`/${launchHash()}`)
  await mountApp('/')
  expect(path()).toBe('/sessions')
  expect(router.history.canGoBack()).toBe(false)
  expect(stub.backVisible).toBe(false)
  expect(stub.calls).not.toContain('BackButton.show')
  expect(problems).toEqual([])
})

test('the real app opened at bare / with p_<project> lands on that project’s sessions with no back arrow', async () => {
  const stub = stubWebApp('8.0')
  setUrl(`/${launchHash(`p_${PROJECT}`)}`)
  await mountApp('/')
  expect(path()).toBe(`/projects/${PROJECT}/sessions`)
  expect(router.history.canGoBack()).toBe(false)
  expect(stub.backVisible).toBe(false)
})

// --- loading the SDK (last: web-app.ts caches the load for the process) -----------

test('without a WebApp present, the SDK is injected once and seeded with the launch params', async () => {
  const realAppend = document.head.appendChild.bind(document.head)
  const intercepted: HTMLScriptElement[] = []
  // Caught before happy-dom can fetch telegram.org; everything else passes.
  document.head.appendChild = (<T extends Node>(node: T): T => {
    if (isSdkScript(node)) {
      intercepted.push(node as unknown as HTMLScriptElement)
      return node
    }
    return realAppend(node)
  }) as typeof document.head.appendChild
  try {
    setUrl(`/${launchHash(undefined, '8.0')}`)
    await mountHook('/')
    expect(intercepted.map((s) => s.src)).toEqual(['https://telegram.org/js/telegram-web-app.js'])
    expect(intercepted[0]?.async).toBe(true)
    // The launch params were left where the SDK looks for them when the
    // hash is already gone by the time it runs.
    const seeded = JSON.parse(sessionStorage.getItem(SDK_PARAMS_KEY) ?? 'null') as Record<
      string,
      string
    > | null
    expect(seeded?.tgWebAppVersion).toBe('8.0')
    expect(seeded?.tgWebAppData).toContain('query_id=')

    // The script "loads" and defines the WebApp.
    const stub = stubWebApp('8.0')
    await act(async () => {
      intercepted[0]?.onload?.(new Event('load'))
    })
    await settle()
    expect(stub.calls.slice(0, 3)).toEqual(['ready', 'expand', 'disableVerticalSwipes'])
    expect(problems).toEqual([])
  } finally {
    document.head.appendChild = realAppend as typeof document.head.appendChild
  }
})
