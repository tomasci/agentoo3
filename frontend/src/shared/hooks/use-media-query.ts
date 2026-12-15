import { useCallback, useSyncExternalStore } from 'react'

/**
 * Whether a CSS media query matches right now, and keeps answering as it
 * changes.
 *
 * `useSyncExternalStore` rather than the state-plus-effect `useIsMobile`
 * (use-mobile.ts) uses: that one starts `undefined` and only learns the real
 * answer after the first commit, which for a layout that *branches* on it —
 * a side panel on a wide screen, a drawer on a narrow one — means mounting
 * the wrong branch for a frame and tearing it down again. Here the snapshot
 * is read during render, so the first paint is already the right one.
 */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const list = window.matchMedia(query)
      list.addEventListener('change', onChange)
      return () => list.removeEventListener('change', onChange)
    },
    [query],
  )
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches)
}
