// Detection and loading for Telegram Mini Apps. No React: the hook that uses
// this lives in use-telegram-mini-app.ts.

const SDK_URL = 'https://telegram.org/js/telegram-web-app.js'
const SDK_TIMEOUT_MS = 5000

const MINI_APP_KEY = 'agentoo:tg-mini-app'

// The SDK's own sessionStorage slot for the launch parameters (it prefixes
// every key it stores with `__telegram__`). Verified against the script
// itself: at load it parses `location.hash`, fills any gaps from this slot,
// and writes the merge back. See `seedSdkLaunchParams` for why we write to it.
const SDK_INIT_PARAMS_KEY = '__telegram__initParams'

/**
 * The parts of `window.Telegram.WebApp` this app calls, and nothing else —
 * not the SDK's full surface. https://core.telegram.org/bots/webapps
 */
export interface TelegramWebApp {
  isVersionAtLeast(version: string): boolean
  ready(): void
  expand(): void
  /** Closes the Mini App's webview — what the Jira task picker does once its
   * tasks are attached, so the reader lands back in the chat. */
  close(): void
  disableVerticalSwipes(): void
  setHeaderColor(color: string): void
  setBackgroundColor(color: string): void
  BackButton: {
    show(): void
    hide(): void
    onClick(callback: () => void): void
    offClick(callback: () => void): void
  }
}

// `window.Telegram` is whatever the page put there, so it is checked rather
// than cast — a stub or a future SDK that lost one of these fails here as
// "no WebApp" instead of as a TypeError somewhere inside the hook.
function isTelegramWebApp(value: unknown): value is TelegramWebApp {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  const backButton = candidate.BackButton as Record<string, unknown> | undefined
  return (
    typeof candidate.isVersionAtLeast === 'function' &&
    typeof candidate.ready === 'function' &&
    typeof candidate.expand === 'function' &&
    typeof candidate.close === 'function' &&
    typeof backButton === 'object' &&
    backButton !== null &&
    typeof backButton.show === 'function'
  )
}

function currentWebApp(): TelegramWebApp | null {
  const webApp = (window as { Telegram?: { WebApp?: unknown } }).Telegram?.WebApp
  return isTelegramWebApp(webApp) ? webApp : null
}

function hashParams(): URLSearchParams {
  return new URLSearchParams(window.location.hash.replace(/^#/, ''))
}

// Telegram appends launch parameters to the hash on every launch, and for a
// `t.me/<bot>?startapp=…` link also puts the parameter in the query string.
function urlHasLaunchMarkers(): boolean {
  return (
    window.location.hash.includes('tgWebAppData=') ||
    new URLSearchParams(window.location.search).has('tgWebAppStartParam')
  )
}

// `start_param` is also inside initData (itself a URL-encoded query string
// inside the `tgWebAppData` value) for every launch that had one.
function readStartParam(): string | null {
  const fromQuery = new URLSearchParams(window.location.search).get('tgWebAppStartParam')
  if (fromQuery) return fromQuery
  const initData = hashParams().get('tgWebAppData')
  return (initData && new URLSearchParams(initData).get('start_param')) || null
}

// Held in memory only. A URL (or sessionStorage) copy would outlive the launch:
// a reload would find it again and yank the reader back to the launch page.
let launchStartParam: string | null = null
let launchHashParams: Record<string, string> | null = null

function storage(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    // Blocked storage (some privacy modes) throws on access, not on use.
    return null
  }
}

/**
 * Whether this page is running inside Telegram's webview.
 *
 * Telegram only puts its parameters in the URL of the launch itself — the
 * first client-side navigation (the router's `/` redirect, our own start
 * param navigation) drops the hash for good — so a positive is remembered in
 * sessionStorage, which lives exactly as long as the webview.
 */
export function isTelegramMiniApp(): boolean {
  const store = storage()
  if (urlHasLaunchMarkers()) {
    launchStartParam = readStartParam()
    const params = Object.fromEntries(hashParams())
    launchHashParams = 'tgWebAppData' in params ? params : null
    try {
      store?.setItem(MINI_APP_KEY, 'true')
    } catch {
      // Storage full or blocked: the URL check above still answers for this
      // call, which is all the launch itself needs.
    }
    return true
  }
  try {
    return store?.getItem(MINI_APP_KEY) === 'true'
  } catch {
    return false
  }
}

// Evaluated at import, on purpose: `web-app.ts` is pulled in by the root
// layout, which main.tsx imports before the router has loaded anything, so
// this runs before the `/` redirect has had the chance to erase the hash.
// Waiting for the hook's first render would be too late for a launch at `/`.
isTelegramMiniApp()

/**
 * The start parameter this launch carried, once. Taking it clears it, so
 * StrictMode's second effect run (or a remount of the layout) cannot
 * navigate to the same place twice.
 */
export function takeStartParam(): string | null {
  const param = launchStartParam
  launchStartParam = null
  return param
}

// The SDK reads the launch hash when the script *executes*, which is after a
// network round trip — by then the router's redirect has usually removed it,
// and an SDK that finds nothing falls back to version "6.0" with an unknown
// platform: BackButton, swipe control and hex colours would all be reported
// unsupported. The SDK fills any hash key it lacks from its sessionStorage
// slot, so writing the params captured at boot there gives it the same
// answer it would have had if it had loaded in time.
function seedSdkLaunchParams(): void {
  if (!launchHashParams) return
  const store = storage()
  if (!store) return
  try {
    const stored: unknown = JSON.parse(store.getItem(SDK_INIT_PARAMS_KEY) ?? 'null')
    const merged = { ...(typeof stored === 'object' && stored ? stored : {}), ...launchHashParams }
    store.setItem(SDK_INIT_PARAMS_KEY, JSON.stringify(merged))
  } catch {
    // Unwritable or corrupt: the SDK still loads, just without the fallback.
  }
}

let sdkLoad: Promise<TelegramWebApp | null> | null = null

function injectSdk(): Promise<TelegramWebApp | null> {
  return new Promise((resolve) => {
    seedSdkLaunchParams()

    const script = document.createElement('script')
    script.src = SDK_URL
    script.async = true

    let timer: ReturnType<typeof setTimeout> | undefined
    const settle = (webApp: TelegramWebApp | null) => {
      clearTimeout(timer)
      script.onload = null
      script.onerror = null
      resolve(webApp)
    }
    // The app must never wait on telegram.org: a slow or blocked request
    // costs the Telegram niceties, not the page.
    timer = setTimeout(() => settle(null), SDK_TIMEOUT_MS)
    script.onload = () => settle(currentWebApp())
    script.onerror = () => settle(null)

    document.head.appendChild(script)
  })
}

/**
 * Injects the official SDK (once) and resolves with `window.Telegram.WebApp`,
 * or `null` if the script errors, never defines it, or takes longer than
 * ~5s. Never rejects. Only ever call this after `isTelegramMiniApp()` — a
 * normal browser must not make this request.
 */
export function loadTelegramWebApp(): Promise<TelegramWebApp | null> {
  const existing = currentWebApp()
  if (existing) return Promise.resolve(existing)
  sdkLoad ??= injectSdk()
  return sdkLoad
}
