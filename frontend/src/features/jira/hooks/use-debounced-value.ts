import { useEffect, useState } from 'react'

/**
 * `value`, delayed by `delayMs` of it holding still. `immediate` names the
 * values that must not wait: the search box passes "empty", so clearing it
 * brings the tab's list back at once instead of a quarter second later — and,
 * more to the point, so that typing again straight after clearing does not
 * read the stale text this was still holding.
 */
export function useDebouncedValue<T>(
  value: T,
  delayMs: number,
  immediate?: (value: T) => boolean,
): T {
  const [debounced, setDebounced] = useState(value)

  // biome-ignore lint/correctness/useExhaustiveDependencies: `immediate` is a predicate the caller writes inline, so it is a new function every render; depending on it would restart the timer on each one and nothing would ever settle
  useEffect(() => {
    if (immediate?.(value)) {
      setDebounced(value)
      return
    }
    const id = setTimeout(() => setDebounced(value), delayMs)
    return () => clearTimeout(id)
  }, [value, delayMs])

  return debounced
}
