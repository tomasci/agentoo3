import { atom } from 'jotai'

/**
 * Whether the README drawer is open. Not persisted: a reload should never
 * come back with the drawer already up — the toast that opens it is the only
 * way in, and it is shown once per release.
 *
 * An atom rather than state inside the drawer component because the thing
 * that opens it is a toast action (hooks/use-update-check.ts), rendered by
 * the Toaster in a portal far from where the drawer is mounted; `app/
 * providers.tsx` wraps both in the same `<JotaiProvider>`, so the hook sets
 * it through `useSetAtom` and the drawer reads it through `useAtom`.
 */
export const updateDrawerOpenAtom = atom(false)
