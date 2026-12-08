import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getApiNotificationsQueryKey } from '@/shared/api/generated/hooks/useGetApiNotifications'
import { getApiUpdatesQueryKey } from '@/shared/api/generated/hooks/useGetApiUpdates'
import {
  getApiUpdatesRunQueryKey,
  getApiUpdatesRunQueryOptions,
} from '@/shared/api/generated/hooks/useGetApiUpdatesRun'
import { postApiUpdatesRunMutationOptions } from '@/shared/api/generated/hooks/usePostApiUpdatesRun'
import { errorCode, errorMessage, isServerGone } from '../lib/outage'
import { restartUnderway } from '../lib/run-phase'
import { isUpdating, type RunView, runView, shouldPoll } from '../lib/run-view'
import { pollDelayMs, RESTART_WINDOW_MS, RUN_START_TIMEOUT_MS } from '../lib/timing'
import type { UpdateRunState } from '../model/types'
import { useExpired } from './use-expired'

/** Whether the page can currently reach the server, and if not, why that is
 *  or is not alarming. `slow` is set once an expected outage has outlasted
 *  `RESTART_WINDOW_MS`. */
export type Connection =
  | { kind: 'online' }
  /** Unreachable while an update is at, or past, the restart of the API. Expected. */
  | { kind: 'restarting'; slow: boolean }
  /** Unreachable earlier in an update, which restarts Redis and reloads nginx
   *  on the way. Just as expected, and worded less specifically. */
  | { kind: 'reconnecting'; slow: boolean }
  /** Unreachable with no update in flight. Not expected. */
  | { kind: 'offline' }

/**
 * The update run state (GET /updates/run), read fresh every time the page
 * mounts. Whether and how fast it is re-read afterwards is `useUpdateRun`'s
 * call, not a fixed interval here — most of the time nothing is happening and
 * nothing should be polling. `retry: false` because failing reads are handled
 * by that polling, which backs off and keeps going; a retry inside the query
 * would only hide how long the server has been gone.
 */
export function useUpdateRunState() {
  return useQuery({ ...getApiUpdatesRunQueryOptions(), staleTime: 0, retry: false })
}

/**
 * Calls `refetch` every `pollDelayMs` while `active`, one request at a time
 * (the next wait starts when the last answer, or failure, arrives), backing
 * off while it fails and snapping back to the normal interval on a success.
 * A `setInterval` would pile requests up behind a server that is slow to
 * answer, which is exactly what one in the middle of a restart is.
 */
function usePoll(active: boolean, refetch: () => Promise<{ isError: boolean }>) {
  useEffect(() => {
    if (!active) return
    let stopped = false
    let failures = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      const result = await refetch()
      if (stopped) return
      failures = result.isError ? failures + 1 : 0
      timer = setTimeout(tick, pollDelayMs(failures))
    }
    timer = setTimeout(tick, pollDelayMs(0))
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [active, refetch])
}

/** When the current run of failed reads began, or `null` while reads work. */
function useFailingSince(failed: boolean, errorUpdatedAt: number): number | null {
  const [since, setSince] = useState<number | null>(null)
  useEffect(() => {
    setSince((previous) => (failed ? (previous ?? errorUpdatedAt) : null))
  }, [failed, errorUpdatedAt])
  return since
}

/**
 * Everything the Updates page does with the update *run*: the state, the one
 * thing it can ask for (Update now), and the waiting in between. Whether a
 * newer release exists is not this hook's — that is `useUpdateStatus`.
 *
 * The ask is a POST that only records a request (202), a state that changes
 * some time later, and a page that has to notice. What is easy to get wrong is
 * the middle: the updater deletes its request file *before* it writes any
 * progress, so for a moment the state shows neither "requested" nor the new
 * work, and a page that polled only while something was visibly pending would
 * stop there and show a stale answer as the result. So the page remembers what
 * it asked for (`awaiting`) and keeps going until it has seen the run or run
 * out of patience.
 */
export function useUpdateRun() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const query = useUpdateRunState()
  const state: UpdateRunState | undefined = query.data

  const runMutation = useMutation(postApiUpdatesRunMutationOptions())

  // An update the reader asked for and whose run has not appeared yet.
  const [awaiting, setAwaiting] = useState<{ since: number; baselineRunId: string | null } | null>(
    null,
  )

  const awaitingExpired = useExpired(awaiting?.since ?? null, RUN_START_TIMEOUT_MS)
  const awaitingRun =
    awaiting !== null && !awaitingExpired && (state?.run?.runId ?? null) === awaiting.baselineRunId

  usePoll(shouldPoll(state, { failed: query.isError, awaitingRun }), query.refetch)

  const view: RunView | null = state ? runView(state, awaitingRun) : null

  // A run this page watched end changes what the rest of it shows: the running
  // version is now the new one, so GET /updates' `updateAvailable` clears, and
  // the bell's update item (which the server drops once what is running has
  // caught up) goes with it. Only a run seen in flight counts — one that was
  // already over when the page opened changed nothing since the page read the
  // status.
  //
  // `settling` is the stretch after such a run, until the status it invalidated
  // has been read again. The status poll (every minute, see `useUpdateStatus`)
  // very likely failed while the API was away, so that query is still in its
  // error state when the run reports success; for the length of one request the
  // page would show the outage's leftover as a fault, next to "Updated". So the
  // page treats it as part of the update (`UpdatesPage`'s `statusFailed`) until
  // the re-read answers — and if that fails too, it is a fresh failure and is
  // shown.
  //
  // Adjusted while rendering rather than in an effect, which would let one
  // render through in which the run has ended and `settling` is not yet set.
  const [watch, setWatch] = useState<'idle' | 'watching' | 'settling'>('idle')
  const viewKind = view?.kind
  if ((viewKind === 'requested' || viewKind === 'running') && watch !== 'watching') {
    setWatch('watching')
  } else if (viewKind === 'finished' && watch === 'watching') {
    setWatch('settling')
  }
  useEffect(() => {
    if (watch !== 'settling') return
    let current = true
    void queryClient.invalidateQueries({ queryKey: getApiNotificationsQueryKey() })
    void queryClient
      .invalidateQueries({ queryKey: getApiUpdatesQueryKey() })
      .then(() => current && setWatch('idle'))
    return () => {
      current = false
    }
  }, [watch, queryClient])

  // Whether an unreachable API is expected hangs on whether an update is in
  // flight at all, not on which phase it was last seen in: the installer
  // restarts Redis and reloads nginx while `installing`, and restarts the API
  // itself about a second after writing `restarting`, so the last state the
  // page read is often one that precedes the outage it is looking at. The
  // state is the last good read — a failed read leaves it in place.
  const failingSince = useFailingSince(query.isError, query.errorUpdatedAt)
  const restartWindowOver = useExpired(failingSince, RESTART_WINDOW_MS)
  const connection: Connection = !query.isError
    ? { kind: 'online' }
    : !isServerGone(query.error) || !view || !isUpdating(view)
      ? { kind: 'offline' }
      : view.kind === 'running' && restartUnderway(view.run)
        ? { kind: 'restarting', slow: restartWindowOver }
        : { kind: 'reconnecting', slow: restartWindowOver }

  const refresh = useCallback(() => {
    void query.refetch()
  }, [query.refetch])

  /** `onStarted` runs once the update is under way *or already was*: the two
   *  outcomes after which the confirmation has nothing left to say. */
  const startRun = (onStarted?: () => void) => {
    runMutation.mutate(undefined, {
      onSuccess: (data) => {
        queryClient.setQueryData(getApiUpdatesRunQueryKey(), data)
        setAwaiting({ since: Date.now(), baselineRunId: data.run?.runId ?? null })
        onStarted?.()
      },
      onError: (error) => {
        refresh()
        // A 409 means an update is already running or requested — that is not
        // a failure, it is the thing the reader wanted, and the state read
        // above is what shows it. A 503 means updating is not available here,
        // which the same read turns into the page saying so. Anything else is
        // shown as the failure it is, in the dialog, so it can be tried again.
        const code = errorCode(error)
        if (code === 'update_running' || code === 'update_unsupported') onStarted?.()
      },
    })
  }

  const handledByState =
    runMutation.isError &&
    ['update_running', 'update_unsupported'].includes(errorCode(runMutation.error) ?? '')

  return {
    isPending: query.isPending,
    loadError: query.isError && !state ? query.error : null,
    state,
    view,
    connection,
    settling: watch === 'settling',
    runPending: runMutation.isPending,
    runError:
      runMutation.isError && !handledByState
        ? errorMessage(runMutation.error, t('updates.confirm.requestFailed'))
        : null,
    startRun,
    resetRun: runMutation.reset,
    refresh,
  }
}
