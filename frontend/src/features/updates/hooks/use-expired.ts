import { useEffect, useState } from 'react'

/** Whether `windowMs` has passed since `startedAt` (a `Date.now()` value);
 *  false for `null`. A timer, not arithmetic at render time, so the answer
 *  flips on its own without waiting for something else to re-render. */
export function useExpired(startedAt: number | null, windowMs: number): boolean {
  const [expired, setExpired] = useState(false)
  useEffect(() => {
    if (startedAt === null) {
      setExpired(false)
      return
    }
    const remaining = startedAt + windowMs - Date.now()
    if (remaining <= 0) {
      setExpired(true)
      return
    }
    setExpired(false)
    const timer = setTimeout(() => setExpired(true), remaining)
    return () => clearTimeout(timer)
  }, [startedAt, windowMs])
  return expired
}
