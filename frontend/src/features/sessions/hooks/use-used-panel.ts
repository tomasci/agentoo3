import { useAtom } from 'jotai'
import { useEffect, useId, useMemo, useState } from 'react'
import { useMediaQuery } from '@/shared/hooks/use-media-query'
import { usedPanelOpenAtom } from '@/shared/store/ui'
import { usedGroups, usedRowCount } from '../lib/used-files'
import type { AttachmentUpload, SessionFile } from './use-session-files'

/** From here up the panel sits beside the transcript. The left navigation
 * takes 288px from 768px up (`app/root-layout.tsx`), so a tablet is still too
 * narrow for a 16rem column next to a readable transcript: below this the same
 * list is a drawer instead. */
export const USED_PANEL_WIDE_QUERY = '(min-width: 1024px)'

/**
 * Everything the session page and the panel both need to know about "Used in
 * this session", worked out once: what the list holds, whether it is a side
 * panel or a drawer on this screen, and whether it is showing.
 *
 * `showing` is the one answer to "is the list on screen": the stored
 * preference on a wide screen, the drawer on a narrow one. The header button
 * reads it for `aria-expanded` and to decide whether to say anything about
 * uploads in progress — it only has to, while the list is out of sight.
 */
export function useUsedPanel(
  files: readonly SessionFile[] | undefined,
  uploads: readonly AttachmentUpload[],
) {
  const wide = useMediaQuery(USED_PANEL_WIDE_QUERY)
  const panelId = useId()
  const [stored, setPreference] = useAtom(usedPanelOpenAtom)
  // Only the literal `false` collapses it — see the atom.
  const preference = stored !== false
  const [drawerOpen, setDrawerOpen] = useState(false)

  const groups = useMemo(() => usedGroups(files, uploads), [files, uploads])
  const count = usedRowCount(groups)

  // A drawer left open when the window grows past the breakpoint would be open
  // again the next time it shrinks, which nobody asked for.
  useEffect(() => {
    if (wide) setDrawerOpen(false)
  }, [wide])

  const showing = wide ? preference : drawerOpen

  return {
    /** The element the header button controls: the aside on a wide screen, the
     * drawer on a narrow one. */
    panelId,
    wide,
    groups,
    count,
    /** Nothing to list: neither the panel nor its button exists. */
    empty: count === 0,
    showing,
    drawerOpen,
    setDrawerOpen,
    /** The wide panel's stored open state. */
    setOpen: setPreference,
    toggle: () => (wide ? setPreference(!preference) : setDrawerOpen(!drawerOpen)),
    uploading: uploads.some((upload) => upload.status === 'uploading'),
    failed: uploads.some((upload) => upload.status === 'error'),
  }
}

export type UsedPanelState = ReturnType<typeof useUsedPanel>
