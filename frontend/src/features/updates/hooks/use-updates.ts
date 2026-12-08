import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getApiNotificationsQueryKey } from '@/shared/api/generated/hooks/useGetApiNotifications'
import {
  getApiUpdatesQueryKey,
  getApiUpdatesQueryOptions,
} from '@/shared/api/generated/hooks/useGetApiUpdates'
import { postApiUpdatesCheckMutationOptions } from '@/shared/api/generated/hooks/usePostApiUpdatesCheck'

/**
 * The server's last update check, as a page can show it. The check itself runs
 * in a worker (once at boot, then hourly), so this is a plain read — polled
 * once a minute, and not while the tab is backgrounded, only so a page left
 * open does not keep saying "up to date" next to a bell that has already
 * learned of a release (the bell polls every 15s, see `useNotifications`). A
 * minute is plenty: nothing here changes more often than the hourly check or
 * the reader's own Check now, and the latter writes its answer straight into
 * this cache.
 */
export function useUpdateStatus() {
  return useQuery({
    ...getApiUpdatesQueryOptions(),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  })
}

/**
 * POST /updates/check — a check run now, which can take several seconds and
 * answers 200 even when the check itself failed (`lastCheckOk: false`), so
 * `isError` here means the request failed, not the check.
 *
 * Writes the answer straight into GET /updates' own cache rather than
 * refetching, the same idiom `useMarkNotificationsRead` (features/
 * notifications/hooks/use-notifications.ts) uses and for the same reason: the
 * response already *is* the status after the check. `onSuccess` first cancels
 * any GET /updates still in flight — the minute poll can be outstanding when
 * this lands, and its snapshot was read before the check ran, so it could
 * resolve afterwards and put the old "last checked" back over the fresh one.
 *
 * `onSettled` invalidates the bell's feed: a check that just found a release
 * is what makes the server add the `update` item, and the bell should light
 * now rather than on its next 15s poll. That is the one place this feature
 * reaches into another's cache, through the generated key (not the
 * notifications feature's internals). It also runs on failure, where the
 * request may have got as far as the server before it died, so the updates
 * status is refetched too rather than trusted as it was.
 */
export function useCheckForUpdates() {
  const queryClient = useQueryClient()
  return useMutation({
    ...postApiUpdatesCheckMutationOptions(),
    onSuccess: async (data) => {
      await queryClient.cancelQueries({ queryKey: getApiUpdatesQueryKey() })
      queryClient.setQueryData(getApiUpdatesQueryKey(), data)
    },
    onSettled: (_data, error) => {
      void queryClient.invalidateQueries({ queryKey: getApiNotificationsQueryKey() })
      if (error) void queryClient.invalidateQueries({ queryKey: getApiUpdatesQueryKey() })
    },
  })
}
