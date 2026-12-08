import { useUpdateCheck } from '../hooks/use-update-check'

/**
 * The hourly "is there a newer release" notice as a mountable piece. Renders
 * nothing: the toast it raises is the app's own, and the page it points at is
 * the `/updates` route. Mounted once in app/root-layout.tsx's `Shell`, never
 * providers.tsx — the bare editor launcher route has no Shell, and must not
 * run the check.
 */
export function UpdateCheck() {
  useUpdateCheck()
  return null
}
