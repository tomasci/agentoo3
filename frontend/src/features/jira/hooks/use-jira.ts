import {
  keepPreviousData,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { useCallback } from 'react'
import { attachSessionJiraIssue } from '@/shared/api/generated/clients/attachSessionJiraIssue'
import { listProjectJiraIssues } from '@/shared/api/generated/clients/listProjectJiraIssues'
import { notifyTelegramAttached } from '@/shared/api/generated/clients/notifyTelegramAttached'
import { createJiraConnectionMutationOptions } from '@/shared/api/generated/hooks/useCreateJiraConnection'
import { deleteJiraConnectionMutationOptions } from '@/shared/api/generated/hooks/useDeleteJiraConnection'
import { deleteProjectJiraMutationOptions } from '@/shared/api/generated/hooks/useDeleteProjectJira'
import {
  getApiSessionsIdFilesQueryKey,
  getApiSessionsIdFilesQueryOptions,
} from '@/shared/api/generated/hooks/useGetApiSessionsIdFiles'
import {
  getProjectJiraQueryKey,
  getProjectJiraQueryOptions,
} from '@/shared/api/generated/hooks/useGetProjectJira'
import { getProjectJiraIssueQueryOptions } from '@/shared/api/generated/hooks/useGetProjectJiraIssue'
import { getSessionFileTextQueryOptions } from '@/shared/api/generated/hooks/useGetSessionFileText'
import {
  listJiraConnectionsQueryKey,
  listJiraConnectionsQueryOptions,
} from '@/shared/api/generated/hooks/useListJiraConnections'
import { listProjectJiraIssuesQueryKey } from '@/shared/api/generated/hooks/useListProjectJiraIssues'
import { putProjectJiraMutationOptions } from '@/shared/api/generated/hooks/usePutProjectJira'
import { updateJiraConnectionMutationOptions } from '@/shared/api/generated/hooks/useUpdateJiraConnection'
import { verifyJiraConnectionMutationOptions } from '@/shared/api/generated/hooks/useVerifyJiraConnection'
import type { GetApiSessionsIdFilesStatus200 } from '@/shared/api/generated/types/GetApiSessionsIdFiles'
import type { GetProjectJiraStatus200 } from '@/shared/api/generated/types/GetProjectJira'
import type { GetProjectJiraIssueStatus200 } from '@/shared/api/generated/types/GetProjectJiraIssue'
import type { ListJiraConnectionsStatus200 } from '@/shared/api/generated/types/ListJiraConnections'
import type {
  ListProjectJiraIssuesQuery,
  ListProjectJiraIssuesStatus200,
} from '@/shared/api/generated/types/ListProjectJiraIssues'

export type JiraConnection = ListJiraConnectionsStatus200['connections'][number]
export type ProjectJira = GetProjectJiraStatus200
export type JiraIssueSummary = ListProjectJiraIssuesStatus200['issues'][number]
export type JiraIssueDetail = GetProjectJiraIssueStatus200
export type JiraIssueTab = NonNullable<ListProjectJiraIssuesQuery['tab']>

/** Rows per request. The API's own default, spelled out because the picker's
 * "is there more" logic is built around a page being full-sized. */
export const ISSUES_PAGE_SIZE = 25

// --- connections -------------------------------------------------------------

export function useJiraConnections() {
  return useQuery(listJiraConnectionsQueryOptions())
}

// Every project's own Jira state embeds its connection's name, account and
// last error, so a change to a connection makes all of them stale at once.
// The prefix is read off the generated key rather than typed out, so a route
// rename in the API cannot silently leave this matching nothing.
const PROJECT_JIRA_PREFIX = [{ url: getProjectJiraQueryKey({ path: { id: '' } })[0].url }] as const

function invalidateProjectJira(queryClient: QueryClient) {
  return queryClient.invalidateQueries({ queryKey: PROJECT_JIRA_PREFIX })
}

/** Writes one connection's new state into the list the page renders, in place,
 * so a save or a re-check does not leave the old row on screen for the round
 * trip a refetch would take. */
function replaceConnection(queryClient: QueryClient, next: JiraConnection) {
  queryClient.setQueryData<ListJiraConnectionsStatus200>(listJiraConnectionsQueryKey(), (old) =>
    old ? { connections: old.connections.map((c) => (c.id === next.id ? next : c)) } : old,
  )
}

/**
 * `gcTime: 0` on the two mutations that can carry the API token, same as the
 * Telegram bot token's save (`features/telegram/hooks/use-telegram.ts`):
 * React Query keeps a mutation's variables for `gcTime` after it settles, and a
 * secret should not sit in the mutation cache for the default five minutes.
 * Callers also `reset()` once they have what they need.
 */
export function useCreateJiraConnection() {
  const queryClient = useQueryClient()
  return useMutation({
    ...createJiraConnectionMutationOptions(),
    gcTime: 0,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: listJiraConnectionsQueryKey() }),
  })
}

export function useUpdateJiraConnection() {
  const queryClient = useQueryClient()
  return useMutation({
    ...updateJiraConnectionMutationOptions(),
    gcTime: 0,
    onSuccess: (connection) => {
      replaceConnection(queryClient, connection)
      void invalidateProjectJira(queryClient)
    },
  })
}

/** Always answers 200, also when the check itself failed — that is what puts a
 * `lastError` on the row, so the result is shown from the list, not from here. */
export function useVerifyJiraConnection() {
  const queryClient = useQueryClient()
  return useMutation({
    ...verifyJiraConnectionMutationOptions(),
    onSuccess: (connection) => {
      replaceConnection(queryClient, connection)
      void invalidateProjectJira(queryClient)
    },
  })
}

export function useDeleteJiraConnection() {
  const queryClient = useQueryClient()
  return useMutation({
    ...deleteJiraConnectionMutationOptions(),
    onSuccess: () => {
      void invalidateProjectJira(queryClient)
      return queryClient.invalidateQueries({ queryKey: listJiraConnectionsQueryKey() })
    },
  })
}

// --- a project's own Jira ----------------------------------------------------

/**
 * `enabled` only once there is a project id: the session page asks before its
 * own session has loaded, and a request for the empty id would be a 404 that
 * means nothing.
 */
export function useProjectJira(projectId: string) {
  return useQuery({
    ...getProjectJiraQueryOptions({ path: { id: projectId } }),
    enabled: projectId !== '',
  })
}

/** Nothing configured — what a DELETE leaves behind, which has no body of its
 * own to write into the cache. */
export const NO_PROJECT_JIRA: ProjectJira = {
  connectionId: null,
  connection: null,
  projectKeys: [],
  defaultJql: null,
  agentChanges: true,
  agentInstructions: null,
}

// A project's scope changing (or its connection going away) makes every list it
// had loaded say something other than what Jira would now answer, so they are
// dropped rather than refetched: the picker is not open while this happens.
function dropIssueLists(queryClient: QueryClient, projectId: string) {
  queryClient.removeQueries({
    queryKey: listProjectJiraIssuesQueryKey({ path: { id: projectId } }),
  })
}

export function usePutProjectJira(projectId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    ...putProjectJiraMutationOptions(),
    onSuccess: (data) => {
      queryClient.setQueryData(getProjectJiraQueryKey({ path: { id: projectId } }), data)
      dropIssueLists(queryClient, projectId)
    },
  })
}

export function useDeleteProjectJira(projectId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    ...deleteProjectJiraMutationOptions(),
    onSuccess: () => {
      queryClient.setQueryData(getProjectJiraQueryKey({ path: { id: projectId } }), NO_PROJECT_JIRA)
      dropIssueLists(queryClient, projectId)
    },
  })
}

// --- picking a task ----------------------------------------------------------

/**
 * One list or search of a project's Jira issues, a page at a time.
 *
 * A non-empty `search` ignores `tab` on the server (it searches the whole
 * scope), so it is left out of both the request and the key: switching tabs
 * while a search is showing must not refetch what the search already has.
 * The `'infinite'` marker keeps this cache entry apart from a plain
 * `listProjectJiraIssues` query with the same arguments — the two hold
 * different shapes under otherwise identical keys.
 *
 * `signal` is handed to the request, so typing on cancels the search before it
 * rather than letting a slow answer for old text land after a fast one for the
 * new. `retry: false` because the failures that matter (not configured, token
 * refused, Jira down) do not get better by asking again a second later; the
 * picker offers a Retry for the one that might. `keepPreviousData` keeps the
 * old rows on screen, dimmed, while the next query loads, rather than
 * flashing the skeleton on every keystroke.
 */
export function useJiraIssues(projectId: string, search: string, tab: JiraIssueTab) {
  const query: ListProjectJiraIssuesQuery = search ? { q: search } : { tab }
  return useInfiniteQuery({
    queryKey: [
      ...listProjectJiraIssuesQueryKey({ path: { id: projectId }, query }),
      'infinite',
    ] as const,
    queryFn: async ({ pageParam, signal }) => {
      const { data } = await listProjectJiraIssues({
        path: { id: projectId },
        query: { ...query, limit: ISSUES_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) },
        signal,
        throwOnError: true,
      })
      return data
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
    retry: false,
    staleTime: 15_000,
  })
}

/** One issue as Jira has it right now, with the Markdown attaching it would
 * save. Fetched only for the row being previewed (`enabled`). */
export function useJiraIssue(projectId: string, key: string | null, enabled: boolean) {
  return useQuery({
    ...getProjectJiraIssueQueryOptions({ path: { id: projectId, key: key ?? '' } }),
    enabled: enabled && key !== null,
    retry: false,
    staleTime: 30_000,
  })
}

/** A stored task copy's text. The file is immutable once saved — a changed
 * task is a new file — so it never goes stale. */
export function useSessionFileText(sessionId: string, fileId: string) {
  return useQuery({
    ...getSessionFileTextQueryOptions({ path: { id: sessionId, fileId } }),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  })
}

// --- the task picker page (the Telegram Mini App) --------------------------------

/**
 * The Jira keys of the tasks waiting for the next message in a session: the
 * session's files the server says are waiting (`waiting`) and readable, that
 * came from Jira. Whoever attached them — the web composer, this page on an
 * earlier visit — they are the ones the picker marks. A module-level function,
 * so `select` hands back the same set until the list itself changes.
 */
function waitingJiraKeys(data: GetApiSessionsIdFilesStatus200): ReadonlySet<string> {
  const keys = new Set<string>()
  for (const file of data.files) {
    if (file.waiting && file.status === 'ready' && file.origin?.kind === 'jira') {
      keys.add(file.origin.key)
    }
  }
  return keys
}

/** Same query as the session page's own files list (same key), so the two
 * share one cache entry and an attach here refreshes what the composer shows. */
export function useWaitingJiraKeys(sessionId: string) {
  return useQuery({
    ...getApiSessionsIdFilesQueryOptions({ path: { id: sessionId } }),
    select: waitingJiraKeys,
  })
}

/** How one key's attach ended. `already`: an identical copy had gone with an
 * earlier message, so the server added nothing and there is nothing waiting. */
export type JiraAttachOutcome =
  | { kind: 'saved'; fileId: string }
  | { kind: 'already' }
  | { kind: 'failed'; error: unknown }

async function attachOne(sessionId: string, key: string): Promise<JiraAttachOutcome> {
  try {
    const { data } = await attachSessionJiraIssue({
      path: { id: sessionId },
      body: { key },
      throwOnError: true,
    })
    return data.alreadyInSession ? { kind: 'already' } : { kind: 'saved', fileId: data.file.id }
  } catch (error) {
    return { kind: 'failed', error }
  }
}

/**
 * Attaches tasks to a session, every key at once, and says how each one ended —
 * a failed key is an outcome, not a rejection, so one bad task never hides what
 * happened to the others. `onOutcome` hears each as it lands (the page shows
 * them one by one); the promise resolves, in key order, once all have. The
 * session's files list is read again afterwards, whatever happened, so the
 * waiting marks and the composer's tray catch up.
 */
export function useAttachJiraTasks(sessionId: string) {
  const queryClient = useQueryClient()
  return useCallback(
    async (
      keys: string[],
      onOutcome: (key: string, outcome: JiraAttachOutcome) => void,
    ): Promise<JiraAttachOutcome[]> => {
      const outcomes = await Promise.all(
        keys.map(async (key) => {
          const outcome = await attachOne(sessionId, key)
          onOutcome(key, outcome)
          return outcome
        }),
      )
      void queryClient.invalidateQueries({
        queryKey: getApiSessionsIdFilesQueryKey({ path: { id: sessionId } }),
      })
      return outcomes
    },
    [sessionId, queryClient],
  )
}

/** Tells the bot these files were just attached from its task picker, so it
 * can post its confirmation in the session's topic. Not a hook: the page calls
 * it once, from the middle of its attach flow. */
export async function notifyAttached(sessionId: string, fileIds: string[]): Promise<void> {
  await notifyTelegramAttached({
    path: { id: sessionId },
    body: { fileIds },
    throwOnError: true,
  })
}
