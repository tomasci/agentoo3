import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { getApiSystemUpdateQueryOptions } from '@/shared/api/generated/hooks/useGetApiSystemUpdate'
import { toast } from '@/shared/components'
import { CHECK_INTERVAL_MS, INITIAL_CHECK_DELAY_MS, runUpdateCheck } from '../lib/update-check'

// A fixed id, so a newer release arriving while the previous notice is still
// on screen (it never times out) replaces that toast in place rather than
// stacking a second one under it.
const TOAST_ID = 'update-available'

/**
 * Reads the server's verdict on updates once shortly after mount and then
 * every hour, and shows a toast whose action opens System → Updates. Mounted
 * once, by `UpdateCheck` in the shell.
 *
 * Read, not asked: this only does the `GET`, never the `POST .../check` — the
 * updater runs its own hourly check, and a browser tab has no business
 * starting git operations on the server behind the reader's back.
 *
 * It goes through the query client rather than calling the endpoint bare, so
 * the Updates page, if it is open, sees the same fresh answer.
 *
 * `i18n.t` rather than the hook's `t` inside `notify`: the check fires from a
 * timer, long after this render, and should speak the language the reader has
 * picked *now*. It also keeps `t` out of the effect's dependencies, so
 * switching language never restarts the timers (a restart would re-arm the
 * five-second delay and push the hourly check back by up to an hour).
 */
export function useUpdateCheck() {
  const { i18n } = useTranslation()
  const queryClient = useQueryClient()
  const navigate = useNavigate()

  useEffect(() => {
    // One controller for everything this mount starts: unmounting aborts a
    // request still in flight, and runUpdateCheck drops its result.
    const controller = new AbortController()

    const check = () => {
      void runUpdateCheck({
        signal: controller.signal,
        // `staleTime: 0` because the page may have read it a moment ago, and
        // the point of this timer is to see what the server says *now*.
        fetchState: (signal) =>
          queryClient.fetchQuery({ ...getApiSystemUpdateQueryOptions({ signal }), staleTime: 0 }),
        notify: ({ version, current }) => {
          toast.add({
            id: TOAST_ID,
            type: 'info',
            title: i18n.t('updates.availableTitle'),
            description: i18n.t('updates.availableDescription', { version, current }),
            // Never auto-dismissed: it is shown once per release, so a notice
            // that timed out unread would be gone for good.
            timeout: 0,
            actionProps: {
              children: i18n.t('updates.toastAction'),
              onClick: () => {
                // The notice has done its job once the reader is on the page
                // that has everything it only hinted at.
                toast.close(TOAST_ID)
                void navigate({ to: '/updates' })
              },
            },
          })
        },
      })
    }

    const initial = setTimeout(check, INITIAL_CHECK_DELAY_MS)
    const interval = setInterval(check, CHECK_INTERVAL_MS)
    return () => {
      controller.abort()
      clearTimeout(initial)
      clearInterval(interval)
    }
  }, [i18n, navigate, queryClient])
}
