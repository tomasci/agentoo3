import { useSetAtom } from 'jotai'
import { useCallback } from 'react'
import { updateDrawerOpenAtom } from '../model/open-state'

/**
 * A function that opens the README drawer, for the places that offer it: the
 * bell's update row and the System → Updates page. Callers outside this
 * feature go through the hook rather than the atom, which stays internal. The
 * function is stable, so it is safe in an effect's dependencies; the drawer
 * itself is mounted once, in `Shell`.
 */
export function useOpenUpdateDrawer(): () => void {
  const setOpen = useSetAtom(updateDrawerOpenAtom)
  return useCallback(() => setOpen(true), [setOpen])
}
