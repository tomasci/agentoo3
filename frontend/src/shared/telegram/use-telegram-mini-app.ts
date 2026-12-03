import { type QueryClient, useQueryClient } from '@tanstack/react-query'
import { type RouterHistory, useRouter } from '@tanstack/react-router'
import { useEffect, useLayoutEffect, useState } from 'react'
import { getApiSessionsIdQueryOptions } from '@/shared/api/generated/hooks/useGetApiSessionsId'
import { logger } from '@/shared/lib/logger'
import { cssColorToHex } from './css-color'
import { routeForStartParam } from './start-param'
import {
  isTelegramMiniApp,
  loadTelegramWebApp,
  type TelegramWebApp,
  takeStartParam,
} from './web-app'

const ATTRIBUTE = 'data-telegram-mini-app'

// The surface behind the page on a phone, where Telegram runs: the shell's
// own wrapper only paints `--sidebar` when the desktop inset sidebar is
// mounted (shared/ui/sidebar.tsx's `has-data-[variant=inset]`), so below the
// `md` breakpoint the top and bottom bands show `body`'s `bg-background`.
const BACKGROUND_TOKEN = '--background'

// Every SDK call below can throw (a hex colour on a client too old for hex
// throws by design) and a failed cosmetic call must not stop the ones after it.
function safely(label: string, call: () => void): void {
  try {
    call()
  } catch (error) {
    logger.warn(`Telegram WebApp ${label} failed`, error)
  }
}

type AppRouter = ReturnType<typeof useRouter>

/**
 * Opens a session from a start parameter. The parameter carries only the
 * session's id (start-param.ts explains the 64-character cap that leaves no
 * room for the project), and its page lives under its project, so the
 * project is read off the session itself.
 *
 * `fetchQuery` rather than a bare request so the session lands in the cache
 * the session page reads from, and so a launch for a session that is already
 * cached costs nothing.
 */
async function navigateToSession(
  router: AppRouter,
  queryClient: QueryClient,
  sessionId: string,
): Promise<void> {
  let projectId: string
  try {
    const session = await queryClient.fetchQuery(
      getApiSessionsIdQueryOptions({ path: { id: sessionId } }),
    )
    projectId = session.projectId
  } catch (error) {
    // A deleted session or an unreachable server: staying on the page the
    // reader landed on beats an error page for a link they did not type.
    logger.warn('Telegram start parameter session lookup failed', error)
    return
  }
  // `replace`: the launch page is not somewhere the reader should be able
  // to step back to.
  await router.navigate({
    to: '/projects/$projectId/sessions/$sessionId',
    params: { projectId, sessionId },
    replace: true,
  })
}

/**
 * Keeps Telegram's header and background colour equal to the app's own
 * background, now and whenever the theme flips. The theme is observed through
 * `<html>`'s class rather than `themeAtom`: the class is the one thing every
 * token actually keys off, so this stays right however it got toggled and
 * does not depend on the order effects run in `RootLayout`.
 */
function syncChromeColor(webApp: TelegramWebApp): () => void {
  let applied: string | null = null

  const apply = () => {
    const token = getComputedStyle(document.documentElement).getPropertyValue(BACKGROUND_TOKEN)
    const hex = cssColorToHex(token)
    if (!hex || hex === applied) return
    applied = hex
    // `isVersionAtLeast` first so an old client is skipped quietly instead of
    // logging a console warning on every theme change.
    if (webApp.isVersionAtLeast('6.9')) {
      safely('setHeaderColor', () => webApp.setHeaderColor(hex))
    }
    if (webApp.isVersionAtLeast('6.1')) {
      safely('setBackgroundColor', () => webApp.setBackgroundColor(hex))
    }
  }

  apply()
  const observer = new MutationObserver(apply)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  return () => observer.disconnect()
}

/**
 * Shows Telegram's own back arrow exactly while the router has an earlier
 * entry in this webview. `canGoBack()` is "history index is not 0": the
 * start-param navigation is a replace and keeps index 0, so the arrow does not
 * appear on a page the reader just opened (where it would have nothing to go
 * back to — Telegram's own close/minimise button is the exit there).
 */
function syncBackButton(webApp: TelegramWebApp, history: RouterHistory): () => void {
  if (!webApp.isVersionAtLeast('6.1')) return () => {}

  const goBack = () => history.back()
  const sync = () =>
    safely('BackButton', () => {
      if (history.canGoBack()) webApp.BackButton.show()
      else webApp.BackButton.hide()
    })

  safely('BackButton.onClick', () => webApp.BackButton.onClick(goBack))
  const unsubscribe = history.subscribe(sync)
  sync()

  return () => {
    unsubscribe()
    safely('BackButton cleanup', () => {
      webApp.BackButton.offClick(goBack)
      webApp.BackButton.hide()
    })
  }
}

/**
 * Makes the app behave inside Telegram's Mini App webview, and does nothing
 * at all anywhere else — no listener, no attribute, no request. Mounted once,
 * in root-layout.tsx's `RootLayout`.
 *
 * Inside Telegram: marks `<html>` so the stylesheet can add safe-area
 * padding; follows the launch's start parameter to its page; and, once the
 * official SDK is in, tells Telegram the app is ready and expanded, stops a
 * downward swipe from closing it, matches the header colours and wires the
 * back arrow to the router. Navigation does not wait for the SDK — a blocked
 * telegram.org must not cost the reader the page they asked for.
 */
export function useTelegramMiniApp(): void {
  const router = useRouter()
  const queryClient = useQueryClient()
  // Decided once per mount. With sessionStorage blocked the answer would
  // otherwise turn false the moment the first navigation drops the launch
  // hash, tearing the Telegram wiring down halfway through the session.
  const [inTelegram] = useState(isTelegramMiniApp)

  // Layout effect: the padding must be in place for the first paint, not one
  // frame after content already sat under Telegram's header.
  useLayoutEffect(() => {
    if (!inTelegram) return
    const root = document.documentElement
    root.setAttribute(ATTRIBUTE, 'true')
    return () => root.removeAttribute(ATTRIBUTE)
  }, [inTelegram])

  // Deliberately not cancelled on cleanup: `takeStartParam` hands the
  // parameter out once, so StrictMode's simulated unmount would otherwise
  // cancel the only run that has it, and the second run would find nothing.
  useEffect(() => {
    if (!inTelegram) return
    const param = takeStartParam()
    const target = param ? routeForStartParam(param) : null
    if (!target) return

    const navigation =
      target.kind === 'project'
        ? // `replace`: see `navigateToSession`.
          router.navigate({
            to: '/projects/$projectId/sessions',
            params: { projectId: target.projectId },
            replace: true,
          })
        : navigateToSession(router, queryClient, target.sessionId)
    navigation.catch((error: unknown) => {
      logger.warn('Telegram start parameter navigation failed', error)
    })
  }, [inTelegram, router, queryClient])

  useEffect(() => {
    if (!inTelegram) return

    let disposed = false
    const cleanups: Array<() => void> = []

    loadTelegramWebApp()
      .then((webApp) => {
        if (disposed) return
        if (!webApp) {
          logger.warn('telegram-web-app.js did not load; Telegram chrome keeps its defaults')
          return
        }

        safely('ready', () => webApp.ready())
        safely('expand', () => webApp.expand())
        // Without this Telegram turns a downward swipe at the top of a long
        // transcript into "minimise the Mini App".
        if (webApp.isVersionAtLeast('7.7')) {
          safely('disableVerticalSwipes', () => webApp.disableVerticalSwipes())
        }

        cleanups.push(syncChromeColor(webApp), syncBackButton(webApp, router.history))
      })
      .catch((error: unknown) => {
        logger.warn('Telegram Mini App setup failed', error)
      })

    return () => {
      disposed = true
      for (const cleanup of cleanups) cleanup()
    }
  }, [inTelegram, router])
}
