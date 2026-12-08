// The node's reconnect loop: connect, wait for the link to drop, wait out a
// backoff, connect again. Time and randomness are injected so a test runs the
// whole schedule without waiting for it.
//
// The backoff grows exponentially from 1 s to 30 s. Each wait is drawn from a
// band around the nominal value — not the nominal value itself — so a hub that
// restarts does not meet every node again at the same instant. The nominal
// value stops growing short of the maximum so the band's top never passes it:
// every wait is between `minDelayMs` and `maxDelayMs`, and the long waits are
// still spread out.

import { type Clock, systemClock, type TunnelLog } from './clock'

export interface ReconnectOptions {
  /**
   * One attempt. Resolve once the link is up and handshaken, with a promise that
   * settles when it later drops; reject if the attempt failed. `signal` aborts
   * on `stop()`: close the link when it does, or `stop()` leaves it open.
   */
  connect(attempt: { attempt: number; signal: AbortSignal }): Promise<{ closed: Promise<unknown> }>
  /** True for a failure no retry can fix (a revoked key): the loop stops instead. */
  isFatal?(error: unknown): boolean
  /** Called before each wait, for logs and status. */
  onRetry?(info: { attempt: number; delayMs: number; error?: unknown }): void
  clock?: Clock
  /** Uniform in [0, 1). Default `Math.random`. */
  random?: () => number
  minDelayMs?: number
  maxDelayMs?: number
  /** A link that stayed up this long counts as healthy, and the next failure
   * starts the backoff over. A link that drops sooner does not. Default 30 s. */
  stableAfterMs?: number
  log?: TunnelLog
}

export const RECONNECT_MIN_MS = 1_000
export const RECONNECT_MAX_MS = 30_000
const JITTER = 0.25

/**
 * The wait before retry number `failures` (0 for the first retry). The nominal
 * value doubles from `minMs`, stopping where its upper jitter edge reaches
 * `maxMs`; the wait is drawn uniformly from ±25% of it, then held within
 * [`minMs`, `maxMs`].
 */
export function backoffDelay(
  failures: number,
  random: () => number,
  minMs = RECONNECT_MIN_MS,
  maxMs = RECONNECT_MAX_MS,
): number {
  const nominal = Math.min(minMs * 2 ** Math.max(0, failures), maxMs / (1 + JITTER))
  const jittered = nominal * (1 - JITTER + 2 * JITTER * random())
  return Math.round(Math.min(maxMs, Math.max(minMs, jittered)))
}

export type ReconnectState = 'idle' | 'connecting' | 'connected' | 'waiting' | 'stopped'

export class Reconnector {
  private readonly options: ReconnectOptions
  private readonly clock: Clock
  private readonly random: () => number
  private readonly stopController = new AbortController()
  private loop: Promise<void> | null = null
  private currentState: ReconnectState = 'idle'

  constructor(options: ReconnectOptions) {
    this.options = options
    this.clock = options.clock ?? systemClock
    this.random = options.random ?? Math.random
  }

  get state(): ReconnectState {
    return this.currentState
  }

  /** Starts the loop. Calling it again is harmless. */
  start(): void {
    if (this.loop || this.stopController.signal.aborted) return
    this.loop = this.run()
  }

  /** Stops retrying and resolves once the loop has wound down. */
  async stop(): Promise<void> {
    this.stopController.abort()
    await this.loop
    this.currentState = 'stopped'
  }

  private get stopped(): boolean {
    return this.stopController.signal.aborted
  }

  private async run(): Promise<void> {
    const minMs = this.options.minDelayMs ?? RECONNECT_MIN_MS
    const maxMs = this.options.maxDelayMs ?? RECONNECT_MAX_MS
    const stableMs = this.options.stableAfterMs ?? 30_000
    const log = this.options.log ?? {}
    let attempt = 0
    let failures = 0

    while (!this.stopped) {
      attempt++
      this.currentState = 'connecting'
      let lastError: unknown

      try {
        const session = await this.options.connect({ attempt, signal: this.stopController.signal })
        this.currentState = 'connected'
        const upSince = this.clock.now()
        await Promise.race([session.closed.catch(() => {}), this.whenStopped()])
        if (this.stopped) break
        failures = this.clock.now() - upSince >= stableMs ? 0 : failures + 1
      } catch (error) {
        if (this.stopped) break
        if (this.options.isFatal?.(error)) {
          log.error?.('tunnel reconnect stopped on a fatal error', { error: String(error) })
          break
        }
        lastError = error
        failures++
      }

      const delayMs = backoffDelay(failures - 1, this.random, minMs, maxMs)
      this.currentState = 'waiting'
      this.options.onRetry?.({ attempt, delayMs, error: lastError })
      await this.sleep(delayMs)
    }
    this.currentState = 'stopped'
  }

  private whenStopped(): Promise<void> {
    const { signal } = this.stopController
    if (signal.aborted) return Promise.resolve()
    return new Promise((resolve) =>
      signal.addEventListener('abort', () => resolve(), { once: true }),
    )
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const { signal } = this.stopController
      const onAbort = (): void => {
        this.clock.clearTimeout(timer)
        resolve()
      }
      const timer = this.clock.setTimeout(
        () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        },
        ms,
        { keepAlive: true },
      )
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}
