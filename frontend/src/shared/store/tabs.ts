import { atom } from 'jotai'
import { atomWithLazy } from 'jotai/utils'

/**
 * The workspace is a row of tabs, the way a file manager is.
 *
 * One system tab holds everything that is not a project — the library, ssh keys,
 * configuration — and every other tab holds one project, or the picker offering
 * to choose one. A tab remembers where it was looking, so coming back to it
 * lands where you left rather than at its front page.
 *
 * The URL stays the single source of truth for *which* tab is showing: a tab is
 * identified by its content, so `/projects/<id>` can only be that project's tab
 * and a shared link opens the same thing it did for the sender. This module is
 * deliberately free of React and the router so the rules below can be tested as
 * plain functions.
 */

export type TabKind = 'system' | 'project' | 'new'

export type Tab = {
  id: string
  kind: TabKind
  /** Only on project tabs. */
  projectId?: string
  /** The tab's last location, so switching back restores it. */
  path: string
}

export const SYSTEM_TAB_ID = 'system'

/** Opening the system tab with nothing remembered lands on the Sessions dashboard. */
export const SYSTEM_HOME = '/sessions'

export const systemTab = (): Tab => ({ id: SYSTEM_TAB_ID, kind: 'system', path: SYSTEM_HOME })

export const projectTabId = (projectId: string) => `project-${projectId}`
// Opening a project with nothing remembered lands on Sessions — the project's
// own index redirects here too, so an old link or a stale tab path lands
// somewhere sensible (see `projectIndexRoute` in app/router.tsx).
export const projectHome = (projectId: string) => `/projects/${projectId}/sessions`

export const projectTab = (projectId: string): Tab => ({
  id: projectTabId(projectId),
  kind: 'project',
  projectId,
  path: projectHome(projectId),
})

export const newTabPath = (tabId: string) => `/tab/${tabId}`
export const newTabId = (seq: number) => `new-${seq}`

export const newTab = (seq: number): Tab => {
  const id = newTabId(seq)
  return { id, kind: 'new', path: newTabPath(id) }
}

/**
 * The lowest unused sequence number, so ids stay short and predictable and a
 * closed tab's number can be reused rather than climbing forever.
 */
export function nextNewTabSeq(tabs: Tab[]): number {
  const taken = new Set(
    tabs
      .filter((tab) => tab.kind === 'new')
      .map((tab) => Number(tab.id.slice('new-'.length)))
      .filter((seq) => Number.isInteger(seq)),
  )
  let seq = 1
  while (taken.has(seq)) seq += 1
  return seq
}

/** Which tab a URL belongs to. Anything unrecognised is system business. */
export function activeTabIdForPath(pathname: string): string {
  const project = /^\/projects\/([^/]+)/.exec(pathname)
  if (project?.[1]) return projectTabId(decodeURIComponent(project[1]))

  const picker = /^\/tab\/([^/]+)/.exec(pathname)
  if (picker?.[1]) return decodeURIComponent(picker[1])

  return SYSTEM_TAB_ID
}

/**
 * The routes that render with no app shell around them at all — not the
 * sidebar, the tab bar or the status bar this module otherwise draws around
 * every route. Two of them, both under a session:
 *
 * - `.../editor`: features/editor's `EditorLauncher`, mounted at this exact
 *   path (see project-routes.tsx's `SessionEditorRoute`), opened as its own
 *   browser tab, target="_blank";
 * - `.../jira`: features/jira's `JiraAttachPage`, the task picker the Telegram
 *   bot opens as a Mini App (and a plain browser can open too). It is a
 *   one-purpose screen inside Telegram's own webview, which already has its
 *   own header; the workspace chrome around it would only be in the way.
 *
 * `RootLayout` renders a bare `<Outlet />` for these paths instead of its
 * usual shell (see its own comment), and this predicate is also the guard
 * `projectIdForPath`, `shellModeForPath` and `adoptTab` below use so neither
 * can ever be picked up as that project's tab even if something calls them
 * directly against such a path. The trailing `/?` matters: the router matches
 * `.../editor/` to the very same route as `.../editor` (a link with a stray
 * trailing slash, or one typed by hand), and without it here that form would
 * fall through to the ordinary shell and get adopted as the project's own
 * tab — which for the launcher then auto-starts the editor and, per its own
 * redirect effect, hands the *workspace* tab to code-server instead of a
 * disposable one.
 */
export function isBareShellPath(pathname: string): boolean {
  return /^\/projects\/[^/]+\/sessions\/[^/]+\/(?:editor|jira(?:\/drafts\/[^/]+)?)\/?$/.test(
    pathname,
  )
}

/**
 * Which shell a URL wants: project navigation, system navigation, or the bare
 * picker with no sidebar at all. Read from the path rather than from the tab
 * list so the layout is right on the first render, before any tab is adopted.
 */
export function shellModeForPath(pathname: string): TabKind {
  if (isBareShellPath(pathname)) return 'system'
  if (/^\/tab\//.test(pathname)) return 'new'
  if (/^\/projects\/[^/]+/.test(pathname)) return 'project'
  return 'system'
}

/** The project a URL is about, if any — never a bare route (see
 *  `isBareShellPath`), which belongs to no tab at all. */
export function projectIdForPath(pathname: string): string | null {
  if (isBareShellPath(pathname)) return null
  const match = /^\/projects\/([^/]+)/.exec(pathname)
  return match?.[1] ? decodeURIComponent(match[1]) : null
}

/**
 * Routes that own their whole region: no body padding, no body scroll.
 *
 * A session's own live page draws its own scrolling transcript and composer
 * edge to edge — the shell's usual page padding would just be a second frame
 * around one the page already drew itself. The editor launcher used to be
 * the other member of this set, but it no longer renders inside the shell at
 * all (see `isBareShellPath`), so it has nothing here to opt out of. Matches
 * the session *detail* route only — `/projects/:id/sessions` (the list) and
 * the session's `/docker` dashboard still want the ordinary page body.
 */
export function isFullBleedPath(pathname: string): boolean {
  return /^\/projects\/[^/]+\/sessions\/[^/]+$/.test(pathname)
}

/**
 * Repairs whatever came out of storage.
 *
 * localStorage outlives any one build of the app, so the list has to be treated
 * as untrusted input: an older shape, a hand-edited value or a half-written
 * array must not be able to leave the workspace with no tabs to show.
 */
export function normalizeTabs(value: unknown): Tab[] {
  const raw = Array.isArray(value) ? value : []
  const seen = new Set<string>()
  const tabs: Tab[] = []

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const { id, kind, projectId, path } = entry as Partial<Tab>
    if (typeof id !== 'string' || typeof path !== 'string') continue
    if (kind !== 'system' && kind !== 'project' && kind !== 'new') continue
    // A project tab without its project is not a tab, it is a dangling label.
    if (kind === 'project' && typeof projectId !== 'string') continue
    if (seen.has(id)) continue
    seen.add(id)
    tabs.push(kind === 'project' ? { id, kind, projectId, path } : { id, kind, path })
  }

  // The system tab is permanent and always leftmost — it is the one tab that
  // cannot be closed, so it is also the fallback when everything else goes.
  const system = tabs.find((tab) => tab.kind === 'system') ?? systemTab()
  return [system, ...tabs.filter((tab) => tab.kind !== 'system')]
}

/**
 * Opens a project in the workspace.
 *
 * A project is never open twice: asking for one already open focuses that tab
 * instead of making a second view of the same checkout, and the picker that
 * asked is retired since it has served its purpose.
 */
export function openProject(
  tabs: Tab[],
  projectId: string,
  fromTabId?: string,
): { tabs: Tab[]; activeId: string } {
  const id = projectTabId(projectId)
  const existing = tabs.find((tab) => tab.id === id)
  const from = fromTabId ? tabs.find((tab) => tab.id === fromTabId) : undefined
  const retiring = from?.kind === 'new' ? from.id : null

  if (existing) {
    return { tabs: tabs.filter((tab) => tab.id !== retiring), activeId: existing.id }
  }

  const opened = projectTab(projectId)
  // The picker becomes the project, keeping its place in the row: the tab you
  // were filling in is the tab you end up in.
  const next = retiring
    ? tabs.map((tab) => (tab.id === retiring ? opened : tab))
    : [...tabs, opened]

  return { tabs: next, activeId: opened.id }
}

/** Closes a tab and says which one should take over. The system tab stays. */
export function closeTab(tabs: Tab[], id: string): { tabs: Tab[]; activeId: string } {
  const index = tabs.findIndex((tab) => tab.id === id)
  if (index < 1) return { tabs, activeId: id }

  // Prefer the tab to the right, as browsers do; index 0 is the system tab, so
  // there is always something to fall back to on the left.
  const heir = tabs[index + 1] ?? tabs[index - 1] ?? tabs[0]
  return {
    tabs: tabs.filter((tab) => tab.id !== id),
    activeId: heir?.id ?? SYSTEM_TAB_ID,
  }
}

/**
 * Takes in a tab named by the URL but missing from the list, so a pasted link
 * or a restored session opens a real tab rather than an unselected shell.
 *
 * The URL has to vouch for the tab and the server has to vouch for the project:
 * adopting a project that is not in `projectIds` would fight with the pruning
 * that removed it, each undoing the other on every render. A bare route
 * (`isBareShellPath`) vouches for nothing at all: opening one in a fresh
 * browser tab (or Telegram's webview) must never add, change or reorder the
 * workspace's own tabs.
 * The row is saved (see `storedTabsAtom`), so whatever it held is the row the
 * next window or reload starts from — not one this window keeps in step with
 * while it stays open.
 */
export function adoptTab(tabs: Tab[], id: string, pathname: string, projectIds: string[]): Tab[] {
  if (tabs.some((tab) => tab.id === id)) return tabs
  if (isBareShellPath(pathname)) return tabs

  const projectId = projectIdForPath(pathname)
  if (projectId && id === projectTabId(projectId)) {
    if (!projectIds.includes(projectId)) return tabs
    return [...tabs, { ...projectTab(projectId), path: pathname }]
  }
  if (/^new-\d+$/.test(id)) return [...tabs, { id, kind: 'new', path: newTabPath(id) }]

  return tabs
}

/**
 * Drops tabs for projects that no longer exist — deleted here or elsewhere.
 *
 * Returns the *same array* when every project is still there. This is load
 * bearing: the effect that calls this compares by identity to decide whether to
 * write, and `filter` alone always returns a new array — which read as a change
 * on every render and looped until the tab died.
 */
export function pruneProjectTabs(tabs: Tab[], projectIds: string[]): Tab[] {
  const live = new Set(projectIds)
  const keep = (tab: Tab) => tab.kind !== 'project' || live.has(tab.projectId ?? '')
  return tabs.every(keep) ? tabs : tabs.filter(keep)
}

/** Records where a tab is looking. Returns the same array when nothing moved. */
export function rememberPath(tabs: Tab[], id: string, path: string): Tab[] {
  const tab = tabs.find((candidate) => candidate.id === id)
  if (!tab || tab.path === path) return tabs
  return tabs.map((candidate) => (candidate.id === id ? { ...candidate, path } : candidate))
}

const TABS_STORAGE_KEY = 'agentoo:tabs'

/**
 * Reads the persisted row. localStorage outlives this build of the app and
 * can be edited by hand or run out of quota, so a read that throws — bad
 * JSON, storage unavailable — falls back to the same empty row a first-ever
 * visit gets, rather than throwing out of an atom's initializer. A read that
 * *doesn't* throw still goes through `normalizeTabs` below, same as every
 * other shape storage can hand back.
 */
function readStoredTabs(): Tab[] {
  try {
    const raw = localStorage.getItem(TABS_STORAGE_KEY)
    return raw === null ? [systemTab()] : JSON.parse(raw)
  } catch {
    return [systemTab()]
  }
}

function writeStoredTabs(tabs: Tab[]): void {
  try {
    localStorage.setItem(TABS_STORAGE_KEY, JSON.stringify(tabs))
  } catch {
    // Storage unavailable or full: the row still works for this window, it
    // just will not be there to read back after a reload.
  }
}

/**
 * Persisted, so the workspace is still open the way you left it after a
 * reload — but *per window*, unlike `ui.ts`'s `themeAtom` and
 * `sidebarOpenAtom`, which really do stay in step live across every
 * same-origin window via `atomWithStorage`'s default `storage` subscription.
 * Those two are only ever written by a deliberate click, so mirroring them
 * live is harmless. This row is not: the sync effects below (`adoptTab`,
 * `rememberPath`, `pruneProjectTabs` in `useWorkspaceSync`) write it from
 * facts only *this* window has — its own URL, its own project list, its own
 * dismissed ids — so two windows that disagreed about any of those would
 * answer each other's write with one of their own, forever (reproduced: two
 * real Chromium windows disagreeing about one tab drove ~110-140 writes/sec
 * each, the tab visibly blinking, until whichever window wrote last decided
 * both windows' tabs). `atomWithLazy`'s initializer runs once per jotai
 * store — i.e. once per window — the first time that store reads the atom,
 * and the row is never read again after that: the write side (`tabsAtom`'s
 * setter, below) writes straight through to storage with no read-back and no
 * subscription, so the last write standing is always this window's own, made
 * in answer to its own facts, and reloading (or a fresh window) simply
 * starts from whatever the previous window last wrote.
 */
const storedTabsAtom = atomWithLazy<Tab[]>(readStoredTabs)

export const tabsAtom = atom(
  (get) => normalizeTabs(get(storedTabsAtom)),
  (_get, set, next: Tab[]) => {
    const normalized = normalizeTabs(next)
    set(storedTabsAtom, normalized)
    writeStoredTabs(normalized)
  },
)

/**
 * Tabs closed on purpose, until the URL catches up.
 *
 * Removing a tab leaves the address bar pointing at it for the moment it takes
 * the navigation away to land, and a URL is otherwise taken as reason enough to
 * open a tab. Held in the store rather than in a component, because the closing
 * happens in the tab bar while the adopting happens in the shell: a ref in
 * either one would be invisible to the other. Not persisted — it describes a
 * navigation in flight, which no reload can be in the middle of.
 */
export const dismissedTabIdsAtom = atom<string[]>([])
