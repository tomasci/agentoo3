import { Outlet, useLocation, useParams } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { useProjects } from '@/features/projects'
import { Loading } from '@/shared/components'
import { isBareShellPath } from '@/shared/store/tabs'
import { Alert, AlertDescription } from '@/shared/ui/alert'

/**
 * Wraps every page under /projects/$projectId.
 *
 * The lookup lives here rather than in each page, so a project that has been
 * deleted or was never there says so once, instead of each sub-page finding out
 * on its own. Which project is *open* is no longer a question this layout
 * answers — the tab in the URL is the answer.
 */
export function ProjectLayout() {
  const { t } = useTranslation()
  const { projectId } = useParams({ from: '/projects/$projectId' })
  const { pathname } = useLocation()
  const { data: projects, isPending } = useProjects()

  // The bare routes (shared/store/tabs.ts's `isBareShellPath`) are children of
  // this route too, but this lookup must not gate them the way it gates every
  // ordinary page: the editor launcher already tells an unknown
  // project/session apart from a healthy one through its own status GET (a
  // 404 there becomes its own message and its own back link), so making it
  // wait on *this* lookup first only bought a second, off-centre "Loading…"
  // above the launcher's own centred one, and — for a project this list
  // genuinely doesn't have — this layout's alert with no way back, in place
  // of the launcher's own. The Jira task picker likewise reads its own
  // project and session and shows its own failure, with a way out that works
  // inside Telegram's webview. `useProjects` is still called unconditionally
  // above (rules of hooks); this just skips acting on it.
  if (isBareShellPath(pathname)) return <Outlet />

  const project = projects?.find((p) => p.id === projectId)

  if (isPending) return <Loading label={t('common.loading')} block />
  if (!project) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{t('projects.notFound')}</AlertDescription>
      </Alert>
    )
  }

  return <Outlet />
}
