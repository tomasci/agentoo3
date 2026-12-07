import { useSetAtom } from 'jotai'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from '@/shared/components'
import { env } from '@/shared/config/env'
import { CHECK_INTERVAL_MS, INITIAL_CHECK_DELAY_MS, runUpdateCheck } from '../lib/update-check'
import { updateDrawerOpenAtom } from '../model/open-state'

// A fixed id, so a newer release arriving while the previous notice is still
// on screen (it never times out) replaces that toast in place rather than
// stacking a second one under it.
const TOAST_ID = 'update-available'

/**
 * Checks for a newer release once shortly after mount and then every hour,
 * and shows a toast whose action opens the README drawer. Mounted once, by
 * `UpdateCheck` in the shell.
 *
 * `i18n.t` rather than the hook's `t` inside `notify`: the check fires from a
 * timer, long after this render, and should speak the language the reader has
 * picked *now*. It also keeps `t` out of the effect's dependencies, so
 * switching language never restarts the timers (a restart would re-arm the
 * five-second delay and push the hourly check back by up to an hour).
 */
export function useUpdateCheck() {
  const { i18n } = useTranslation()
  const setDrawerOpen = useSetAtom(updateDrawerOpenAtom)

  useEffect(() => {
    // One controller for everything this mount starts: unmounting aborts a
    // request still in flight, and runUpdateCheck drops its result.
    const controller = new AbortController()

    const check = () => {
      void runUpdateCheck({
        current: env.appVersion,
        signal: controller.signal,
        notify: (version) => {
          toast.add({
            id: TOAST_ID,
            type: 'info',
            title: i18n.t('updates.availableTitle'),
            description: i18n.t('updates.availableDescription', {
              version,
              current: env.appVersion,
            }),
            // Never auto-dismissed: it is shown once per release, so a notice
            // that timed out unread would be gone for good.
            timeout: 0,
            // The toast stays after the click, so the reader can reopen the
            // drawer until they close the toast with its own X.
            actionProps: {
              children: i18n.t('updates.open'),
              onClick: () => setDrawerOpen(true),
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
  }, [i18n, setDrawerOpen])
}
