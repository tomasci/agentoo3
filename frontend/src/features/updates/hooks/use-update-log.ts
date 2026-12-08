import { useQuery } from '@tanstack/react-query'
import { getApiSystemUpdateLogQueryOptions } from '@/shared/api/generated/hooks/useGetApiSystemUpdateLog'

/** How much of the end of a log the page asks for. The server caps it at 1000. */
export const LOG_TAIL_LINES = 200

/**
 * The tail of one run's log. Only ever asked for a run that is over, so it is
 * read once rather than polled: a finished run's log does not change.
 * `retry: false` because a 404 (the log was pruned, or never written) will not
 * get better, and the page says so instead of spinning.
 */
export function useUpdateLog(runId: string) {
  return useQuery({
    ...getApiSystemUpdateLogQueryOptions({ query: { runId, lines: LOG_TAIL_LINES } }),
    retry: false,
    staleTime: 0,
  })
}
