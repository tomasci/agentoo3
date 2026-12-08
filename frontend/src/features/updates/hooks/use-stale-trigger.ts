import { STALE_TRIGGER_MS } from '../lib/timing'
import { useExpired } from './use-expired'

/**
 * Whether the update request file (`runRequestedAt`, ISO 8601) has sat there
 * for more than a minute, which means nothing is reading it. A timer rather
 * than arithmetic at render time: the state the panel is shown for can be the
 * same, poll after poll, so nothing else would re-render it at the moment the
 * minute is up. An unparseable time is "not stale": there is nothing to measure.
 */
export function useStaleTrigger(requestedAt: string | null): boolean {
  const at = requestedAt === null ? Number.NaN : Date.parse(requestedAt)
  // "More than" a minute, so the timer is set a millisecond past it.
  return useExpired(Number.isFinite(at) ? at : null, STALE_TRIGGER_MS + 1)
}
