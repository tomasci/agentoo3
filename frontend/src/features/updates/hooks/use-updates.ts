import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  getApiSystemUpdateQueryKey,
  getApiSystemUpdateQueryOptions,
} from '@/shared/api/generated/hooks/useGetApiSystemUpdate'
import { postApiSystemUpdateCheckMutationOptions } from '@/shared/api/generated/hooks/usePostApiSystemUpdateCheck'
import { postApiSystemUpdateRunMutationOptions } from '@/shared/api/generated/hooks/usePostApiSystemUpdateRun'
import { advanceCheckWatch, NEW_CHECK_PROGRESS } from '../lib/check'
import { errorCode, errorMessage, isServerGone } from '../lib/outage'
import { restartUnderway } from '../lib/run-phase'
import { isUpdating, type RunView, runView, shouldPoll } from '../lib/run-view'
import {
  CHECK_TIMEOUT_MS,
  pollDelayMs,
  RESTART_WINDOW_MS,
  RUN_START_TIMEOUT_MS,
} from '../lib/timing'
import type { UpdateState } from '../model/types'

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
 * The update state, read fresh every time the page mounts. Whether and how
 * fast it is re-read afterwards is `useUpdates`'s call, not a fixed interval
 * here — most of the time nothing is happening and nothing should be polling.
 * `retry: false` because failing reads are handled by that polling, which
 * backs off and keeps going; a retry inside the query would only hide how
 * long the server has been gone.
 */
export function useUpdateState() {
  return useQuery({ ...getApiSystemUpdateQueryOptions(), staleTime: 0, retry: false })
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

/** Whether `windowMs` has passed since `startedAt` (a `Date.now()` value);
 *  false for `null`. A timer, not arithmetic at render time, so the answer
 *  flips on its own without waiting for something else to re-render. */
function useExpired(startedAt: number | null, windowMs: number): boolean {
  const [expired, setExpired] = useState(false)
  useEffect(() => {
    if (startedAt === null) {
      setExpired(false)
      return
    }
    const remaining = startedAt + windowMs - Date.now()
    if (remaining <= 0) {
      setExpired(true)
      return
    }
    setExpired(false)
    const timer = setTimeout(() => setExpired(true), remaining)
    return () => clearTimeout(timer)
  }, [startedAt, windowMs])
  return expired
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
 * Everything the Updates page does with the server: the state, the two things
 * it can ask for, and the waiting in between.
 *
 * Both asks are the same shape — a POST that only records a request (202), a
 * state that changes some time later, and a page that has to notice. What is
 * easy to get wrong is the middle: the updater deletes its request file
 * *before* it writes any progress, so for a moment the state shows neither
 * "requested" nor the new work, and a page that polled only while something
 * was visibly pending would stop there and show a stale answer as the result.
 * So the page remembers what it asked for (`watch`, `awaiting`) and keeps
 * going until it has seen the answer or run out of patience.
 */
export function useUpdates() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const query = useUpdateState()
  const state: UpdateState | undefined = query.data

  const checkMutation = useMutation(postApiSystemUpdateCheckMutationOptions())
  const runMutation = useMutation(postApiSystemUpdateRunMutationOptions())

  // A check the reader asked for and has no answer to yet. `progress` is what
  // has been seen of it; a ref because it is only read when the next state
  // arrives, never rendered.
  const [watch, setWatch] = useState<{ askedAt: number } | null>(null)
  const [checkTimedOut, setCheckTimedOut] = useState(false)
  const progress = useRef(NEW_CHECK_PROGRESS)
  // An update the reader asked for and whose run has not appeared yet.
  const [awaiting, setAwaiting] = useState<{ since: number; baselineRunId: string | null } | null>(
    null,
  )

  const awaitingExpired = useExpired(awaiting?.since ?? null, RUN_START_TIMEOUT_MS)
  const awaitingRun =
    awaiting !== null && !awaitingExpired && (state?.run?.runId ?? null) === awaiting.baselineRunId

  usePoll(
    shouldPoll(state, { failed: query.isError, watchingCheck: watch !== null, awaitingRun }),
    query.refetch,
  )

  // Each new read is a chance for the watched check to have finished.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `dataUpdatedAt` is the trigger, not a value read here — structural sharing keeps `state` the same object across identical reads, and a second identical read is exactly what the "one more quiet poll" rule counts.
  useEffect(() => {
    if (!watch || !state) return
    const next = advanceCheckWatch(progress.current, state, watch.askedAt)
    progress.current = next.progress
    if (next.done) setWatch(null)
  }, [watch, state, query.dataUpdatedAt])

  const checkExpired = useExpired(watch?.askedAt ?? null, CHECK_TIMEOUT_MS)
  useEffect(() => {
    if (watch && checkExpired) {
      setWatch(null)
      setCheckTimedOut(true)
    }
  }, [watch, checkExpired])

  const view: RunView | null = state ? runView(state, awaitingRun) : null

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

  const startCheck = () => {
    const askedAt = Date.now()
    setCheckTimedOut(false)
    checkMutation.mutate(undefined, {
      onSuccess: (data) => {
        queryClient.setQueryData(getApiSystemUpdateQueryKey(), data)
        progress.current = NEW_CHECK_PROGRESS
        setWatch({ askedAt })
      },
      // 503 `update_unsupported` is the one that matters: the state says so,
      // and the page should switch to saying it.
      onError: refresh,
    })
  }

  /** `onStarted` runs once the update is under way *or already was*: the two
   *  outcomes after which the confirmation has nothing left to say. */
  const startRun = (onStarted?: () => void) => {
    runMutation.mutate(undefined, {
      onSuccess: (data) => {
        queryClient.setQueryData(getApiSystemUpdateQueryKey(), data)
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
    checking: checkMutation.isPending || watch !== null,
    checkTimedOut,
    checkError: checkMutation.isError
      ? errorMessage(checkMutation.error, t('updates.check.requestFailed'))
      : null,
    runPending: runMutation.isPending,
    runError:
      runMutation.isError && !handledByState
        ? errorMessage(runMutation.error, t('updates.confirm.requestFailed'))
        : null,
    startCheck,
    startRun,
    resetRun: runMutation.reset,
    refresh,
  }
}
