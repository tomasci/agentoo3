import { useParams } from '@tanstack/react-router'
import { AutomationDetailPage, AutomationsListPage } from '@/features/automations'
import { DockerPage } from '@/features/docker'
import { EditorLauncher } from '@/features/editor'
import { EnvFilesPage } from '@/features/env-files'
import { IdeaBoardPage, IdeaDetailPage } from '@/features/ideas'
import { JiraAttachPage, JiraDraftPage } from '@/features/jira'
import { ProjectLibraryPage } from '@/features/library'
import { ProjectOverview, ProjectPicker, useProjects } from '@/features/projects'
import { ProjectSessions, SessionPage } from '@/features/sessions'
import { projectTabId } from '@/shared/store/tabs'
import { useTabs } from './use-tabs'

/** Thin adapters: the route supplies the id, the feature supplies the page. */
// The project's Settings page — `ProjectOverview` keeps its component name,
// but it now lives at /projects/$projectId/settings rather than the index.
export function ProjectSettingsRoute() {
  const { projectId } = useParams({ from: '/projects/$projectId' })
  const { data: projects } = useProjects()
  const { closeTab } = useTabs()
  const project = projects?.find((p) => p.id === projectId)

  // A deleted project has no tab worth keeping: closing it moves the reader to
  // a neighbouring tab rather than leaving them on a page about nothing.
  return project ? (
    <ProjectOverview project={project} onDeleted={() => closeTab(projectTabId(projectId))} />
  ) : null
}

export function ProjectSessionsRoute() {
  const { projectId } = useParams({ from: '/projects/$projectId' })
  return <ProjectSessions projectId={projectId} />
}

export function ProjectLibraryRoute() {
  const { projectId } = useParams({ from: '/projects/$projectId' })
  return <ProjectLibraryPage projectId={projectId} />
}

export function ProjectDockerRoute() {
  const { projectId } = useParams({ from: '/projects/$projectId' })
  return <DockerPage projectId={projectId} />
}

export function ProjectEnvRoute() {
  const { projectId } = useParams({ from: '/projects/$projectId' })
  return <EnvFilesPage projectId={projectId} />
}

export function ProjectIdeasRoute() {
  const { projectId } = useParams({ from: '/projects/$projectId' })
  return <IdeaBoardPage projectId={projectId} />
}

export function IdeaDetailRoute() {
  const { projectId, ideaId } = useParams({ from: '/projects/$projectId/ideas/$ideaId' })
  return <IdeaDetailPage projectId={projectId} ideaId={ideaId} />
}

export function ProjectAutomationsRoute() {
  const { projectId } = useParams({ from: '/projects/$projectId' })
  return <AutomationsListPage projectId={projectId} />
}

export function AutomationDetailRoute() {
  const { projectId, automationId } = useParams({
    from: '/projects/$projectId/automations/$automationId',
  })
  return <AutomationDetailPage projectId={projectId} automationId={automationId} />
}

export function SessionRoute() {
  const { projectId, sessionId } = useParams({ from: '/projects/$projectId/sessions/$sessionId' })
  return <SessionPage projectId={projectId} sessionId={sessionId} />
}

export function SessionDockerRoute() {
  const { projectId, sessionId } = useParams({
    from: '/projects/$projectId/sessions/$sessionId/docker',
  })
  return <DockerPage projectId={projectId} sessionId={sessionId} />
}

export function SessionEditorRoute() {
  const { projectId, sessionId } = useParams({
    from: '/projects/$projectId/sessions/$sessionId/editor',
  })
  return <EditorLauncher projectId={projectId} sessionId={sessionId} />
}

// The Jira task picker the Telegram bot opens as a Mini App (and any browser
// can open): a bare route, see `isBareShellPath` in shared/store/tabs.ts.
export function SessionJiraRoute() {
  const { projectId, sessionId } = useParams({
    from: '/projects/$projectId/sessions/$sessionId/jira',
  })
  return <JiraAttachPage projectId={projectId} sessionId={sessionId} />
}

// One Jira draft, opened from the Telegram bot's card (its Edit button): a bare
// route like the picker's.
export function SessionJiraDraftRoute() {
  const { projectId, sessionId, actionId } = useParams({
    from: '/projects/$projectId/sessions/$sessionId/jira/drafts/$actionId',
  })
  return <JiraDraftPage projectId={projectId} sessionId={sessionId} actionId={actionId} />
}

/**
 * An empty tab: choose what it is for.
 *
 * Picking settles the project into this tab, which then becomes a project tab in
 * the same position — the tab you were filling in is the tab you end up in.
 */
export function NewTabRoute() {
  const { openProject } = useTabs()
  return <ProjectPicker onPick={(projectId) => openProject(projectId)} />
}
