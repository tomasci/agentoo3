// Time, injectable. The heartbeat, RPC timeouts, handshake deadlines and
// reconnect backoff all read the clock through this, so a test advances it by
// hand instead of sleeping.

export interface Clock {
  now(): number
  /**
   * The handle is opaque; hand it back to `clearTimeout` unchanged. A timer
   * does not keep the process alive unless `keepAlive` says so: the heartbeat
   * and the RPC and handshake deadlines only matter while a socket is open, and
   * the socket is what holds a connection up. A reconnect wait is the exception —
   * between attempts there is no socket, and the wait is what keeps a node's
   * tunnel going.
   */
  setTimeout(fn: () => void, ms: number, options?: { keepAlive?: boolean }): unknown
  clearTimeout(handle: unknown): void
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms, options) => {
    const handle = setTimeout(fn, ms)
    if (!options?.keepAlive) handle.unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** The logging surface the package takes in place of a logger module. Every
 * method is optional, and a consola instance satisfies it as it is. Nothing
 * secret is ever passed to it: no keys, signatures, nonces or pairing hashes. */
export type TunnelLog = Partial<
  Record<
    'debug' | 'info' | 'warn' | 'error',
    (message: string, meta?: Record<string, unknown>) => void
  >
>
