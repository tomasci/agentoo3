import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { deleteApiTelegramUsersTelegramuseridMutationOptions } from '@/shared/api/generated/hooks/useDeleteApiTelegramUsersTelegramuserid'
import {
  getApiTelegramSettingsQueryKey,
  getApiTelegramSettingsQueryOptions,
} from '@/shared/api/generated/hooks/useGetApiTelegramSettings'
import {
  getApiTelegramUsersQueryKey,
  getApiTelegramUsersQueryOptions,
} from '@/shared/api/generated/hooks/useGetApiTelegramUsers'
import { patchApiTelegramUsersTelegramuseridMutationOptions } from '@/shared/api/generated/hooks/usePatchApiTelegramUsersTelegramuserid'
import { postApiTelegramUsersMutationOptions } from '@/shared/api/generated/hooks/usePostApiTelegramUsers'
import { putApiTelegramSettingsMutationOptions } from '@/shared/api/generated/hooks/usePutApiTelegramSettings'
import type { GetApiTelegramSettingsStatus200 } from '@/shared/api/generated/types/GetApiTelegramSettings'
import type { GetApiTelegramUsersStatus200 } from '@/shared/api/generated/types/GetApiTelegramUsers'

export type TelegramSettings = GetApiTelegramSettingsStatus200
// The 200 response is an array, so a user is its element type.
export type TelegramUser = GetApiTelegramUsersStatus200[number]
export type TelegramUserMode = TelegramUser['defaultMode']

/** How often the bot's state is re-read while the page is open. */
export const STATUS_POLL_MS = 5_000

/**
 * The bot's configuration and, with it, what its poller last reported.
 *
 * Polled because the state is the point of the page: whether the bot is
 * answering is something that changes under the reader (the service starts,
 * another process grabs the token) with no action of theirs to refetch on.
 * `refetchInterval` pauses by itself while the browser tab is hidden, so a
 * page left open in the background does not keep hitting the server.
 * `staleTime: 0` so that arriving on the page shows the current state
 * straight away instead of whatever the app-wide 60s freshness left in cache.
 */
export function useTelegramSettings() {
  return useQuery({
    ...getApiTelegramSettingsQueryOptions(),
    refetchInterval: STATUS_POLL_MS,
    staleTime: 0,
  })
}

/**
 * Saves the bot's settings. Every card on the page saves through this, each
 * with its own instance so one card's pending state and error never show on
 * another.
 *
 * `gcTime: 0` because a save can carry the bot token: React Query keeps a
 * mutation's variables around for `gcTime` after it settles, and a secret
 * should not sit in the mutation cache for the default five minutes.
 * Callers also `reset()` once they have what they need.
 *
 * The response is the same body as the GET, so it is written straight into
 * the cache rather than refetched (a refetch would leave the old value on
 * screen for a round trip, which reads as the switch snapping back). The
 * in-flight poll is cancelled first: one that started before the save could
 * otherwise land after it and put the old state back.
 */
export function useSaveTelegramSettings() {
  const queryClient = useQueryClient()
  return useMutation({
    ...putApiTelegramSettingsMutationOptions(),
    gcTime: 0,
    onSuccess: async (settings) => {
      const queryKey = getApiTelegramSettingsQueryKey()
      await queryClient.cancelQueries({ queryKey })
      queryClient.setQueryData(queryKey, settings)
    },
  })
}

/**
 * The allowlist. Not polled: the user's own edits refresh it, and
 * `refetchOnWindowFocus` covers the one change that happens elsewhere — the
 * operator presses Start in Telegram (which is what fills in the display
 * name, and clears "unreachable") and then comes back to this page. The app
 * turns that refetch off globally (app/providers.tsx); here it is the point.
 */
export function useTelegramUsers() {
  return useQuery({
    ...getApiTelegramUsersQueryOptions(),
    staleTime: 0,
    refetchOnWindowFocus: true,
  })
}

// `onSettled`, not `onSuccess`: a failure (the user was already removed from
// another tab, say) means the list on screen is wrong too, and re-reading it is
// the fix.
function useInvalidateUsers() {
  const queryClient = useQueryClient()
  return () => queryClient.invalidateQueries({ queryKey: getApiTelegramUsersQueryKey() })
}

// Returns the refetch, so the mutation stays pending until the list is fresh
// and a caller never sees the old rows after its own success.
export function useAddTelegramUser() {
  const invalidate = useInvalidateUsers()
  return useMutation({ ...postApiTelegramUsersMutationOptions(), onSettled: invalidate })
}

export function useUpdateTelegramUser() {
  const invalidate = useInvalidateUsers()
  return useMutation({
    ...patchApiTelegramUsersTelegramuseridMutationOptions(),
    onSettled: invalidate,
  })
}

export function useRemoveTelegramUser() {
  const invalidate = useInvalidateUsers()
  return useMutation({
    ...deleteApiTelegramUsersTelegramuseridMutationOptions(),
    // Not awaited, unlike the two above: the refetch drops this user's row, and
    // a mutation's own `mutate(…, { onSuccess })` callbacks never run once the
    // component that made the call has unmounted — so awaiting here would
    // swallow the row's "removed" toast every time.
    onSettled: () => {
      void invalidate()
    },
  })
}
