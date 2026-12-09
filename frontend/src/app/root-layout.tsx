import { Outlet, useLocation } from '@tanstack/react-router'
import { useAtom, useAtomValue } from 'jotai'
import type { CSSProperties } from 'react'
import { useEffect } from 'react'
import {
  BackgroundBackdrop,
  GLASS_CLASS_NAME,
  useAccentColor,
  useBackdropActive,
  useHighlightTint,
} from '@/features/appearance'
import { UpdateReadmeDrawer } from '@/features/updates'
import { WhatsNewScreen } from '@/features/whats-new'
import { cn } from '@/shared/lib/utils'
import {
  isBareShellPath,
  isFullBleedPath,
  projectIdForPath,
  shellModeForPath,
} from '@/shared/store/tabs'
import { sidebarOpenAtom, themeAtom } from '@/shared/store/ui'
import { useTelegramMiniApp } from '@/shared/telegram/use-telegram-mini-app'
import { SidebarInset, SidebarProvider, useSidebar } from '@/shared/ui/sidebar'
import { ShellSidebar } from './sidebar'
import { StatusBar } from './status-bar'
import { TabBar } from './tab-bar'
import { useWorkspaceSync } from './use-tabs'
import { useVisualViewport } from './use-visual-viewport'

export function RootLayout() {
  const theme = useAtomValue(themeAtom)

  // The one thing both branches below need: applies regardless of whether
  // this render draws the app's own shell or hands the whole viewport to a
  // bare route. `classList`/`colorScheme` are what shadcn's own tokens (and
  // every native form control) key off.
  useEffect(() => {
    const root = document.documentElement
    root.classList.toggle('dark', theme === 'dark')
    root.style.colorScheme = theme
  }, [theme])

  // Reader-wide, like the theme above — not scoped to `Shell` the way
  // `useHighlightTint` is: the bare-shell editor launcher below still shows
  // its own primary buttons, and those are calls to attention too.
  useAccentColor()

  // Reader-wide too: the Mini App webview wraps the bare launcher route as
  // well as the shell. A no-op outside Telegram.
  useTelegramMiniApp()

  const { pathname } = useLocation()

  // The bare routes (shared/store/tabs.ts's `isBareShellPath`) — the standalone
  // editor launcher, which opens in its own browser tab, and the Jira task
  // picker the Telegram bot opens as a Mini App — have no app shell around
  // them at all: not the tab bar, not the sidebar, not the status bar. Split
  // into a sibling component rather than branching with an early return
  // here: `Shell`'s own hooks (`useWorkspaceSync`, `useVisualViewport`) must
  // still be called unconditionally on every one of *its* renders, and an
  // early return in this component would instead make calling them
  // conditional on `pathname` — a rules-of-hooks violation the moment a
  // reader navigates between a bare and a shelled route without `RootLayout`
  // itself unmounting (the "back to session" link on a launcher error state
  // or on the task picker's result does exactly that, in the same tab).
  if (isBareShellPath(pathname)) return <Outlet />

  return <Shell />
}

/**
 * Base UI's Sheet (the sidebar's phone form) does not close itself on
 * navigation the way a browser tab does — a tap on a nav link would otherwise
 * leave the drawer sitting open over the very page it just opened. Renders
 * nothing: it exists only for the effect, and only needs to live inside
 * `SidebarProvider` to reach `useSidebar()`.
 */
function CloseSidebarOnNavigate() {
  const { pathname } = useLocation()
  const { setOpenMobile } = useSidebar()

  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname is the navigation trigger, not a value read inside this effect
  useEffect(() => {
    setOpenMobile(false)
  }, [pathname, setOpenMobile])

  return null
}

/**
 * The app's ordinary chrome — tab bar, sidebar, status bar — around whatever
 * page is showing. Its own component, not inlined into `RootLayout`, so the
 * bare routes above skip every one of these hooks rather than only
 * their rendered output; `useWorkspaceSync` in particular must never run for
 * those routes; see shared/store/tabs.ts's `isBareShellPath`.
 *
 * Built on shadcn's `Sidebar variant="inset"` + `SidebarInset` (dashboard-01):
 * the `SidebarProvider` wrapper and the inset sidebar share one `bg-sidebar`
 * surface, and `SidebarInset` is the only elevated thing on it — its own
 * `bg-background`, rounded, with a gap on every side. The tab bar and the
 * status bar are plain siblings of that row with no background of their own,
 * so they read as part of the same surface as the sidebar rather than as
 * separate chrome. See sidebar.tsx's `ShellSidebar` for how the sidebar itself
 * ends up positioned in the row between the two bars rather than pinned to
 * the whole viewport.
 */
function Shell() {
  // Publishes --shell-height from the visual viewport, so the iOS keyboard
  // shrinks the shell instead of the composer sitting under 100dvh, which
  // never sees the keyboard at all.
  useVisualViewport()

  // Mounted here, once: the workspace is kept in step with the URL on every
  // page, not only while the tab bar happens to be looking.
  useWorkspaceSync()

  // Tints every hover/selected/open highlight to the reader's chosen
  // background colour or gradient — see features/appearance's own
  // `useHighlightTint` for why this lives in `Shell` rather than
  // `RootLayout`, next to `useBackdropActive` below.
  useHighlightTint()

  const { pathname } = useLocation()
  const mode = shellModeForPath(pathname)
  const projectId = projectIdForPath(pathname)
  const bleed = isFullBleedPath(pathname)

  // Persisted like the theme — but forced closed for an empty tab, which has
  // nothing to navigate yet (see `ShellSidebar`): that is a per-render fact
  // about this mode, not a preference, so it is read past rather than written
  // back when the provider reports it changed.
  const [sidebarOpen, setSidebarOpen] = useAtom(sidebarOpenAtom)

  const backdropActive = useBackdropActive()

  return (
    <SidebarProvider
      open={mode !== 'new' && sidebarOpen}
      onOpenChange={(open) => {
        if (mode !== 'new') setSidebarOpen(open)
      }}
      style={{ '--sidebar-width': 'calc(var(--spacing) * 72)' } as CSSProperties}
      // `relative isolate`: inert on its own (nothing here was positioned
      // against this wrapper before), but it's what lets `BackgroundBackdrop`
      // resolve its `absolute inset-0 -z-10` against this exact box, with its
      // own stacking context, rather than escaping it and competing with
      // whatever `-z-10` means outside the shell entirely.
      className="relative isolate h-[var(--shell-height,100dvh)] min-h-0 flex-col overflow-hidden pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]"
    >
      <BackgroundBackdrop />
      <CloseSidebarOnNavigate />
      <TabBar mode={mode} />

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <ShellSidebar mode={mode} projectId={projectId} />
        <SidebarInset
          className={cn(
            'min-h-0 min-w-0 overflow-hidden',
            // Frosted glass only while a backdrop is actually showing through
            // it. No fixed/sticky descendant of this element relies on the
            // viewport as its containing block (grepped: the one `fixed`
            // element in the app, the version-skew banner, mounts in
            // providers.tsx, outside the shell entirely; every dialog/popover
            // portals out of #root) — `backdrop-blur-xl` (part of
            // `GLASS_CLASS_NAME`) is safe to put directly on the real element
            // rather than behind a `before:` layer.
            backdropActive && GLASS_CLASS_NAME,
          )}
        >
          <div
            className={
              bleed
                ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
                : 'min-h-0 flex-1 overflow-y-auto p-4 lg:p-6'
            }
          >
            <Outlet />
          </div>
        </SidebarInset>
      </div>

      <StatusBar />

      {/* Mounted once, here rather than providers.tsx: the bare routes
          (isBareShellPath, above) render with no Shell at all, and the
          "Update installed" screen must never show there. */}
      <WhatsNewScreen />

      {/* Same reasoning: the README drawer (features/updates) that the
          bell's update row and the System → Updates page open has no
          business on a bare route. Mounted once, here, so both openers share
          one drawer. */}
      <UpdateReadmeDrawer />
    </SidebarProvider>
  )
}
