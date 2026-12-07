import { useUpdateCheck } from '../hooks/use-update-check'
import { UpdateReadmeDrawer } from './update-readme-drawer'

/**
 * The whole update notice as one mountable piece: the hourly check and the
 * drawer its toast opens. Renders nothing visible until a release is found.
 * Mounted once in app/root-layout.tsx's `Shell`, never providers.tsx — the
 * bare editor launcher route has no Shell, and must not run the check.
 */
export function UpdateCheck() {
  useUpdateCheck()
  return <UpdateReadmeDrawer />
}
