import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { discardSessionJiraDraftMutationOptions } from '@/shared/api/generated/hooks/useDiscardSessionJiraDraft'
import { getApiSessionsIdFilesQueryKey } from '@/shared/api/generated/hooks/useGetApiSessionsIdFiles'
import { getProjectJiraPermissionsQueryOptions } from '@/shared/api/generated/hooks/useGetProjectJiraPermissions'
import {
  listSessionJiraActionsQueryKey,
  listSessionJiraActionsQueryOptions,
} from '@/shared/api/generated/hooks/useListSessionJiraActions'
import { reviseSessionJiraDraftMutationOptions } from '@/shared/api/generated/hooks/useReviseSessionJiraDraft'
import { sendSessionJiraDraftMutationOptions } from '@/shared/api/generated/hooks/useSendSessionJiraDraft'
import type { JiraAction } from '@/shared/api/generated/types/JiraAction'
import type { ListSessionJiraActionsStatus200 } from '@/shared/api/generated/types/ListSessionJiraActions'

export type { JiraAction }

/**
 * What the agent did in Jira from a session: the tasks it opened, the changes
 * it made, and its drafts. The transcript shows them under the turn that made
 * each one; the session stream's `jira_actions` event says when to read it
 * again (use-session-stream.ts).
 */
export function useJiraActions(sessionId: string, enabled = true) {
  return useQuery({
    ...listSessionJiraActionsQueryOptions({ path: { id: sessionId } }),
    enabled: enabled && sessionId !== '',
    select: (data) => data.actions,
  })
}

/** Writes one action's new state into the session's list, in place, so a card
 * changes the moment its request answers rather than after a refetch. */
function replaceAction(queryClient: QueryClient, next: JiraAction) {
  queryClient.setQueryData<ListSessionJiraActionsStatus200>(
    listSessionJiraActionsQueryKey({ path: { id: next.sessionId } }),
    (old) => (old ? { actions: old.actions.map((a) => (a.id === next.id ? next : a)) } : old),
  )
}

/**
 * Whatever happened, read the list again: a failed send leaves the draft with
 * its reason, which the error answer does not carry. A sent change can also add
 * the task's fresh copy to the session's files.
 */
function settle(queryClient: QueryClient, sessionId: string) {
  void queryClient.invalidateQueries({
    queryKey: listSessionJiraActionsQueryKey({ path: { id: sessionId } }),
  })
  void queryClient.invalidateQueries({
    queryKey: getApiSessionsIdFilesQueryKey({ path: { id: sessionId } }),
  })
}

export function useSendJiraDraft(sessionId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    ...sendSessionJiraDraftMutationOptions(),
    onSuccess: (action) => replaceAction(queryClient, action),
    onSettled: () => settle(queryClient, sessionId),
  })
}

export function useDiscardJiraDraft(sessionId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    ...discardSessionJiraDraftMutationOptions(),
    onSuccess: (action) => replaceAction(queryClient, action),
    onSettled: () => settle(queryClient, sessionId),
  })
}

export function useReviseJiraDraft(sessionId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    ...reviseSessionJiraDraftMutationOptions(),
    onSuccess: (action) => replaceAction(queryClient, action),
    onSettled: () => settle(queryClient, sessionId),
  })
}

/**
 * What the token may do in the project's Jira projects. Asked only when a
 * person presses Check (`enabled`): it costs a call to Jira per project key,
 * and the answer is only worth anything just after asking.
 */
export function useJiraPermissions(projectId: string, enabled: boolean) {
  return useQuery({
    ...getProjectJiraPermissionsQueryOptions({ path: { id: projectId } }),
    enabled: enabled && projectId !== '',
    retry: false,
    staleTime: 0,
  })
}
