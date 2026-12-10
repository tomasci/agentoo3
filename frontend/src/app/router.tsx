import { createRootRoute, createRoute, createRouter, Link, redirect } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { DockerSystemPage } from '@/features/docker'
import { JiraPage } from '@/features/jira'
import {
  AgentEditorPage,
  LibraryPage,
  PromptEditorPage,
  RejectedPage,
  SkillEditorPage,
  SuggestedPage,
  SuggestionReviewPage,
} from '@/features/library'
import { SessionsDashboardPage } from '@/features/sessions'
import { SettingsPage } from '@/features/settings'
import { SshKeysPage } from '@/features/ssh-keys'
import { StoragePage } from '@/features/storage'
import { PortsPage, UsagePage } from '@/features/system'
import { TelegramPage } from '@/features/telegram'
import { UpdatesPage } from '@/features/updates'
import { SYSTEM_HOME } from '@/shared/store/tabs'
import { buttonVariants } from '@/shared/ui/button'
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from '@/shared/ui/empty'
import { ProjectLayout } from './project-layout'
import {
  AutomationDetailRoute,
  IdeaDetailRoute,
  NewTabRoute,
  ProjectAutomationsRoute,
  ProjectDockerRoute,
  ProjectEnvRoute,
  ProjectIdeasRoute,
  ProjectLibraryRoute,
  ProjectSessionsRoute,
  ProjectSettingsRoute,
  SessionDockerRoute,
  SessionEditorRoute,
  SessionJiraDraftRoute,
  SessionJiraRoute,
  SessionRoute,
} from './project-routes'
import { RootLayout } from './root-layout'

// Code-based routes rather than the file-based convention: file-based needs a
// Vite plugin and a generated routeTree, and this project already generates its
// API client at install time. One codegen step is enough.
const rootRoute = createRootRoute({ component: RootLayout })

// `/` is not a page of its own. Every page belongs to a tab, and the one tab
// that is always open is the system tab, so that is where a bare visit lands.
const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  beforeLoad: () => {
    throw redirect({ to: SYSTEM_HOME })
  },
})

// An empty tab, showing the picker. The tab id is in the URL so a reload — or a
// second window — restores the same empty tab rather than inventing another.
const newTabRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/tab/$tabId',
  component: NewTabRoute,
})

// The System tab's default page (`SYSTEM_HOME`, shared/store/tabs.ts):
// everything running or waiting on the operator right now, across every
// project — not scoped under `projectRoute` below, since it is precisely the
// page for not having to already know which project to look in.
const sessionsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sessions',
  component: SessionsDashboardPage,
})

// The System tab's Docker page: every container on the host, across every
// project — the host-wide counterpart to `projectDockerRoute` below, which
// only ever shows one project's own containers. Not nested under
// `projectRoute`: it takes no `$projectId` of its own, and
// `activeTabIdForPath` (shared/store/tabs.ts) already resolves any path
// outside `/projects/...` to the system tab.
const dockerSystemRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/docker',
  component: DockerSystemPage,
})

// A layout route, so /projects/$projectId/* shares the project lookup and the
// current-project selection instead of repeating them per page.
const projectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/projects/$projectId',
  component: ProjectLayout,
})

// `/projects/$projectId` is not a page of its own any more — Settings moved
// to its own path below, so an old link or a tab path saved before that move
// (localStorage's `agentoo:tabs`) has to land somewhere, and Sessions is that
// project's default page (`projectHome`, shared/store/tabs.ts).
const projectIndexRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/',
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/projects/$projectId/sessions', params })
  },
})

// The project's own page: details, SSH key, retry, delete. `ProjectOverview`
// (features/projects) keeps its name — the page still shows an overview of
// the project — but the route lives at /settings and the sidebar calls it
// Settings, pinned to the bottom of the nav (sidebar.tsx).
const projectSettingsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/settings',
  component: ProjectSettingsRoute,
})

const projectSessionsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/sessions',
  component: ProjectSessionsRoute,
})

// One session, with its transcript. A child of the project layout, so the
// sidebar keeps showing which project you are in.
const sessionRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/sessions/$sessionId',
  component: SessionRoute,
})

// A session's own Docker dashboard: the same page as `projectDockerRoute`
// below, scoped to this session's own git worktree instead of the project's
// repo/ checkout (DockerPage's `sessionId` prop — see docker-page.tsx and
// backend/src/features/docker/scope.ts). A path segment, not a `?sessionId=`
// search param: this app has no `validateSearch` anywhere, and a tab
// remembers its own `path` (shared/store/tabs.ts) — a search param would be
// the one piece of state that path forgot. `activeTabIdForPath`'s
// `^/projects/([^/]+)` match still resolves this to the same project tab as
// every other route below.
const sessionDockerRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/sessions/$sessionId/docker',
  component: SessionDockerRoute,
})

// A session's own code-server (VS Code in the browser), scoped to this
// session's own git worktree — see features/editor/components/editor-launcher.tsx
// and the design doc it was built from. Opened only as its own browser tab
// (the session header's Editor link sets target="_blank"), and rendered with
// no app shell at all — not merely full-bleed inside one, as it used to be:
// `RootLayout` matches this exact path (`isBareShellPath`,
// shared/store/tabs.ts) and renders a bare `<Outlet />` instead of its usual
// tab bar/sidebar/status bar. This route still nests under `projectRoute`
// for the same lookup every other project route gets — `ProjectLayout` is
// not part of that shell, only `RootLayout`'s own chrome is.
const sessionEditorRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/sessions/$sessionId/editor',
  component: SessionEditorRoute,
})

// The Jira task picker for one session, as a page of its own: the address the
// Telegram bot opens as a Mini App from a session's topic (a web_app button),
// and one a browser can open too. Rendered with no app shell, like the editor
// launcher above, and for the same reason: `RootLayout` matches this exact
// path (`isBareShellPath`, shared/store/tabs.ts) and renders a bare
// `<Outlet />`, and `ProjectLayout` skips its project lookup — the page reads
// its own project and shows its own failures. Never a tab of the workspace.
const sessionJiraRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/sessions/$sessionId/jira',
  component: SessionJiraRoute,
})

// One of the agent's Jira drafts on a page of its own: what the Telegram bot's
// draft card opens as a Mini App (its Edit button). Bare like the picker above,
// for the same reasons.
const sessionJiraDraftRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/sessions/$sessionId/jira/drafts/$actionId',
  component: SessionJiraDraftRoute,
})

const projectLibraryRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/library',
  component: ProjectLibraryRoute,
})

// The project's Docker / Docker Compose dashboard — always a child of the
// project layout, and always in the sidebar (sidebar.tsx's `nav.docker`),
// regardless of whether anything was actually detected: the page is what
// explains that, not the nav.
const projectDockerRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/docker',
  component: ProjectDockerRoute,
})

// The project's stored env files — copied into every *new* session worktree
// at the same relative paths (backend/src/features/env-files), which is what
// lets that worktree's own Docker Compose (projectDockerRoute above) find a
// `.env` it would otherwise start without, since `.env` files are
// git-ignored by convention. A child of the project layout like every other
// project route, not of `projectDockerRoute`: it manages the store, not one
// scope's live containers.
const projectEnvRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/env',
  component: ProjectEnvRoute,
})

// The Idea Manager's board: six fixed columns, one project's worth of ideas.
const projectIdeasRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/ideas',
  component: ProjectIdeasRoute,
})

// One idea's canvas, comments, generated prompt and run history. A child of
// the project layout for the same reason `sessionRoute` is — the sidebar
// keeps showing which project this idea belongs to.
const ideaDetailRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/ideas/$ideaId',
  component: IdeaDetailRoute,
})

// Project Automations: a per-project schedule that fires a prompt into a
// brand-new session on a cron — the list.
const projectAutomationsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/automations',
  component: ProjectAutomationsRoute,
})

// One automation's own settings and run history. A child of the project
// layout, same reason `ideaDetailRoute` above is.
const automationDetailRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/automations/$automationId',
  component: AutomationDetailRoute,
})

// The global library. Editors are their own pages rather than dialogs: a prompt
// is the length of a document, and a document deserves an address.
const libraryRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/library',
  component: LibraryPage,
})

// The learning feature's three extra list/detail views — real URLs, same as
// every other page here, registered before `newAgentRoute`/`agentRoute` below
// so a literal segment like `suggested` can never be shadowed by `$name`
// (TanStack Router ranks a literal segment over a dynamic one regardless of
// registration order, but putting the literal routes first keeps that
// invariant obvious from the file alone, the same reason `new` sits before
// `$name` for agents/skills).
const suggestedRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/library/suggested',
  component: SuggestedPage,
})

const rejectedRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/library/rejected',
  component: RejectedPage,
})

const suggestionReviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/library/suggestions/$id',
  component: function SuggestionReviewRoute() {
    const { id } = suggestionReviewRoute.useParams()
    return <SuggestionReviewPage id={id} />
  },
})

const newAgentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/library/agents/new',
  component: () => <AgentEditorPage />,
})

const agentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/library/agents/$name',
  component: function AgentRoute() {
    const { name } = agentRoute.useParams()
    return <AgentEditorPage name={name} />
  },
})

const newSkillRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/library/skills/new',
  component: () => <SkillEditorPage />,
})

const skillRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/library/skills/$name',
  component: function SkillRoute() {
    const { name } = skillRoute.useParams()
    return <SkillEditorPage name={name} />
  },
})

// An operator-editable instruction, addressed by the backend's fixed name for
// it (KNOWN_PROMPTS in backend/src/features/system/prompts.ts) — there is no
// "new prompt" route because this is not a collection. The UI lists it under
// the Library because the operator edits it like an agent or skill; the API
// stays under /system because it is a fixed registry, not a library kind.
const libraryPromptRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/library/prompts/$name',
  component: function LibraryPromptRoute() {
    const { name } = libraryPromptRoute.useParams()
    return <PromptEditorPage name={name} />
  },
})

const sshKeysRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/ssh-keys',
  component: SshKeysPage,
})

// Preferences for the whole installation, and so a system-tab page: a project
// tab has no business changing the language of the app around it.
const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/settings',
  component: SettingsPage,
})

// The System tab's storage dashboard: attachment usage and the
// reconciliation job's open anomalies, across every session.
const storageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/storage',
  component: StoragePage,
})

// The System tab's live port table (a structured `ss -tulpn`): which
// process, if any, owns each socket on the host.
const portsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/ports',
  component: PortsPage,
})

// The System tab's Usage page: the Claude subscription's plan limits, the
// account Claude Code is authenticated as, and what has been consuming that
// usage — see backend/src/features/system/usage.ts for the full contract.
const usageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/usage',
  component: UsagePage,
})

// The System tab's Telegram page: the one place the bot is configured end to
// end (token, app address, allowed users) and where its live state shows.
// Here rather than on /settings because it configures the installation's
// bot, not a reader preference, and a system page needs nothing else:
// `activeTabIdForPath` (shared/store/tabs.ts) already resolves any path
// outside `/projects/...` to the system tab.
const telegramRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/telegram',
  component: TelegramPage,
})

// The System tab's Updates page: the running version against the latest
// release the server found, and a Check now button. Like the pages above, no
// tab handling of its own — `activeTabIdForPath` resolves it to the system tab.
const updatesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/updates',
  component: UpdatesPage,
})

// The System tab's Jira page: the connections (site, account, token) projects
// pick from in their own Settings. Global like SSH keys, so a system page —
// `activeTabIdForPath` (shared/store/tabs.ts) already resolves it to the
// system tab, like the pages above.
const jiraRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/jira',
  component: JiraPage,
})

// The prompt editor's old address, before it moved under /library. Kept as a
// redirect, not deleted: a tab's path persists in localStorage
// (shared/store/tabs.ts), so a tab or bookmark saved under the old URL still
// needs somewhere to land.
const legacyPromptRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/prompts/$name',
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/library/prompts/$name', params })
  },
})

// Exported so a test can build its own router over the same tree, with a
// history it controls, rather than the browser one this module's router uses.
export const routeTree = rootRoute.addChildren([
  indexRoute,
  newTabRoute,
  sessionsRoute,
  dockerSystemRoute,
  projectRoute.addChildren([
    projectIndexRoute,
    projectSessionsRoute,
    sessionRoute,
    sessionDockerRoute,
    sessionEditorRoute,
    sessionJiraRoute,
    sessionJiraDraftRoute,
    projectDockerRoute,
    projectEnvRoute,
    projectLibraryRoute,
    projectIdeasRoute,
    ideaDetailRoute,
    projectAutomationsRoute,
    automationDetailRoute,
    projectSettingsRoute,
  ]),
  // Literal segments before the agents/skills `$name` routes, the same
  // reason `new` sits before `$name` right below.
  suggestedRoute,
  rejectedRoute,
  suggestionReviewRoute,
  // `new` before `$name`, or "new" would be read as a name.
  newAgentRoute,
  agentRoute,
  newSkillRoute,
  skillRoute,
  libraryPromptRoute,
  libraryRoute,
  sshKeysRoute,
  settingsRoute,
  storageRoute,
  portsRoute,
  usageRoute,
  telegramRoute,
  jiraRoute,
  updatesRoute,
  legacyPromptRoute,
])

/** An unknown URL should say so, not render an empty layout. */
function NotFound() {
  const { t } = useTranslation()
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>{t('notFound.message')}</EmptyTitle>
      </EmptyHeader>
      <EmptyContent>
        <Link to={SYSTEM_HOME} className={buttonVariants({ variant: 'secondary' })}>
          {t('notFound.back')}
        </Link>
      </EmptyContent>
    </Empty>
  )
}

export const router = createRouter({
  routeTree,
  // React Query owns data freshness; the router only needs to render.
  defaultPreload: 'intent',
  defaultNotFoundComponent: NotFound,
})

// Makes `to`, `params` and `search` type-checked across the app.
declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
