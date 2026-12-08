// The errors the tunnel throws or rejects with. Every one carries a stable
// `code` so a caller (the hub mapping a failed relay to a 503, say) can switch
// on it without matching message text.

import { ResetCode } from './protocol'

const RESET_CODE_NAMES = new Map<number, string>(
  Object.entries(ResetCode).map(([name, code]) => [code, name]),
)

/** The name of a protocol reset code (`Cancelled`, `StreamLimit` …), or the number. */
export function resetCodeName(code: number): string {
  return RESET_CODE_NAMES.get(code) ?? `code ${code}`
}

export class TunnelError extends Error {
  readonly code: string

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = new.target.name
    this.code = code
  }
}

/** The connection is gone, or was never usable. */
export class TunnelClosedError extends TunnelError {
  constructor(message = 'the tunnel is closed') {
    super('tunnel_closed', message)
  }
}

/** Opening a stream would exceed the connection's concurrent-stream cap. */
export class StreamLimitError extends TunnelError {
  constructor(limit: number) {
    super('stream_limit', `too many concurrent streams (the limit is ${limit})`)
  }
}

/** A stream was reset by either side, or died with the transport. */
export class StreamResetError extends TunnelError {
  /** The `ResetCode` (or an application code) the reset carried. */
  readonly resetCode: number
  /** True when the peer reset it, false when this side did or the transport died. */
  readonly remote: boolean

  constructor(resetCode: number, remote: boolean, message?: string) {
    super('stream_reset', message ?? `stream reset: ${resetCodeName(resetCode)} (${resetCode})`)
    this.resetCode = resetCode
    this.remote = remote
  }
}

/** A frame, or a header, bigger than the protocol allows. */
export class FrameTooLargeError extends TunnelError {
  constructor(message: string) {
    super('frame_too_large', message)
  }
}

/** An RPC call that got no answer in time. Distinct from `RpcError`: the peer
 * may still be working on it, and may even complete it. */
export class RpcTimeoutError extends TunnelError {
  readonly method: string

  constructor(method: string, timeoutMs: number) {
    super('rpc_timeout', `rpc ${method} timed out after ${timeoutMs} ms`)
    this.method = method
  }
}

/**
 * An RPC that failed on the peer: `code` is the peer's own (`unknown_method`,
 * `handler_error`, or one a handler chose). A handler that throws one of these
 * deliberately chooses what the caller sees; anything else it throws becomes a
 * generic `handler_error`, so internals never cross the wire.
 */
export class RpcError extends TunnelError {}

/** A WebSocket channel the peer would not open. */
export class WsOpenError extends TunnelError {
  readonly status: number

  constructor(status: number) {
    super('ws_open_failed', `the peer refused the WebSocket channel (status ${status})`)
    this.status = status
  }
}

/** A key, signature or signed message that cannot be built or read. */
export class IdentityError extends TunnelError {
  constructor(message: string) {
    super('bad_identity', message)
  }
}
