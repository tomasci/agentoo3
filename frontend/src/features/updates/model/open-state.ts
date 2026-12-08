import { atom } from 'jotai'

/**
 * Whether the README drawer is open. Not persisted: a reload should never
 * come back with the drawer already up.
 *
 * An atom rather than state inside the drawer component because what opens it
 * lives far from where it is mounted: a button in the notification bell's
 * popover (portalled out of the tab bar) and one on the System → Updates
 * page, while the drawer itself is mounted once in `Shell`. `app/
 * providers.tsx` wraps all of them in the same `<JotaiProvider>`, so they open
 * it through `useOpenUpdateDrawer` (which sets the atom) and the drawer reads
 * it through `useAtom`.
 */
export const updateDrawerOpenAtom = atom(false)
