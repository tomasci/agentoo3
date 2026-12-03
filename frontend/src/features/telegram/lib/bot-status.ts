import type { TelegramSettings } from '../hooks/use-telegram'

/**
 * How old the bot's last heartbeat may be before it counts as gone. The
 * server reports a `running` state with an old heartbeat for a bot that died
 * without saying so — it leaves "old" to the caller, and this is that call.
 */
export const HEARTBEAT_STALE_MS = 30_000

export type BotStatus =
  | { kind: 'off' }
  | { kind: 'notRunning' }
  | { kind: 'connected' }
  | { kind: 'idle' }
  | { kind: 'conflict'; detail: string | null }
  | { kind: 'error'; detail: string | null }

/**
 * What to tell the operator about the bot, from the last read of its state.
 *
 * Turned off beats everything: a stopped bot's poller state is whatever it
 * last was, which says nothing about a bot nobody asked to run. When it is
 * on, a missing or stale heartbeat beats the state it reported — a poller
 * that said `running` and then went silent is not running — and only a live
 * heartbeat makes the reported state worth reading. A heartbeat in the
 * future (the two clocks disagree) is not stale.
 *
 * `now` is a parameter so the answer is a function of its inputs; the page
 * passes the moment of the last successful read.
 */
export function botStatus(settings: TelegramSettings, now: number): BotStatus {
  if (!settings.enabled) return { kind: 'off' }

  const poller = settings.poller
  const heartbeat = poller?.heartbeatAt ? Date.parse(poller.heartbeatAt) : Number.NaN
  if (!poller || Number.isNaN(heartbeat) || now - heartbeat > HEARTBEAT_STALE_MS) {
    return { kind: 'notRunning' }
  }

  switch (poller.state) {
    case 'running':
      return { kind: 'connected' }
    case 'idle':
      return { kind: 'idle' }
    case 'conflict':
      return { kind: 'conflict', detail: poller.detail }
    case 'error':
      return { kind: 'error', detail: poller.detail }
  }
}
