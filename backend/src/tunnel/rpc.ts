// Request/response calls in both directions over the one link. Either side
// registers handlers and either side calls; ids are chosen by the caller and
// echoed back, so the two sides' counters never need to agree.
//
// What a handler throws is the handler's business and not the peer's: unless it
// throws an `RpcError` on purpose, the peer is told `handler_error` and a fixed
// sentence, and the real error goes to this side's log. A stack trace or an
// internal message never crosses the wire.

import type { Clock, TunnelLog } from './clock'
import {
  FrameTooLargeError,
  RpcError,
  RpcTimeoutError,
  TunnelClosedError,
  TunnelError,
} from './errors'
import {
  DEFAULT_RPC_TIMEOUT_MS,
  MAX_INFLIGHT_RPC,
  RpcErrorCode,
  type RpcMsg,
  type RpcResultMsg,
  type TunnelMessage,
} from './protocol'

export type RpcHandler = (params: unknown) => unknown | Promise<unknown>

export interface CallOptions {
  /** Default 30 s. `Infinity` waits for as long as the link lives. */
  timeoutMs?: number
  /** Aborting rejects the call; the peer is not told, and may still finish the work. */
  signal?: AbortSignal
}

export interface RpcDeps {
  /** Throws `TunnelClosedError` once the link is gone. */
  send(message: TunnelMessage): void
  clock: Clock
  log: TunnelLog
  defaultTimeoutMs?: number
  maxInflight?: number
}

interface Pending {
  method: string
  resolve(value: unknown): void
  reject(error: unknown): void
  timer: unknown
  cleanup(): void
}

// A code that came from a handler is passed through, so it has to be something
// a caller can safely switch on and log.
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/

export class Rpc {
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly handlers = new Map<string, RpcHandler>()
  private inflight = 0
  private failure: Error | null = null

  constructor(private readonly deps: RpcDeps) {}

  get pendingCalls(): number {
    return this.pending.size
  }

  handle(method: string, handler: RpcHandler): () => void {
    if (this.handlers.has(method)) {
      throw new TunnelError('handler_exists', `an rpc handler for ${method} is already registered`)
    }
    this.handlers.set(method, handler)
    return () => {
      if (this.handlers.get(method) === handler) this.handlers.delete(method)
    }
  }

  call(method: string, params?: unknown, options: CallOptions = {}): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure)
    const timeoutMs = options.timeoutMs ?? this.deps.defaultTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
    const { signal } = options
    if (signal?.aborted)
      return Promise.reject(new TunnelError('rpc_aborted', `rpc ${method} was aborted`))

    return new Promise<unknown>((resolve, reject) => {
      const id = this.nextId++
      const entry: Pending = {
        method,
        resolve,
        reject,
        timer: undefined,
        cleanup: () => {
          if (entry.timer !== undefined) this.deps.clock.clearTimeout(entry.timer)
          signal?.removeEventListener('abort', onAbort)
          this.pending.delete(id)
        },
      }
      const onAbort = (): void => {
        entry.cleanup()
        reject(new TunnelError('rpc_aborted', `rpc ${method} was aborted`))
      }
      if (Number.isFinite(timeoutMs)) {
        entry.timer = this.deps.clock.setTimeout(() => {
          entry.cleanup()
          reject(new RpcTimeoutError(method, timeoutMs))
        }, timeoutMs)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, entry)
      try {
        this.deps.send({ t: 'rpc', id, method, params })
      } catch (error) {
        entry.cleanup()
        reject(error)
      }
    })
  }

  /** A result for one of our calls. One for a call that already timed out, was
   * aborted or never existed is ignored. */
  onResult(msg: RpcResultMsg): void {
    const entry = this.pending.get(msg.id)
    if (!entry) {
      this.deps.log.debug?.('rpc result for an unknown call', { id: msg.id })
      return
    }
    entry.cleanup()
    if (msg.ok) entry.resolve(msg.result)
    else entry.reject(new RpcError(msg.error?.code ?? 'error', msg.error?.message ?? 'rpc failed'))
  }

  /** A call from the peer: run the handler and answer. Never rejects. */
  async onRequest(msg: RpcMsg): Promise<void> {
    const handler = this.handlers.get(msg.method)
    if (!handler) {
      this.reply({
        t: 'rpc_result',
        id: msg.id,
        ok: false,
        error: { code: RpcErrorCode.UnknownMethod, message: `unknown method: ${msg.method}` },
      })
      return
    }
    if (this.inflight >= (this.deps.maxInflight ?? MAX_INFLIGHT_RPC)) {
      this.reply({
        t: 'rpc_result',
        id: msg.id,
        ok: false,
        error: { code: RpcErrorCode.Busy, message: 'too many calls in progress' },
      })
      return
    }

    this.inflight++
    try {
      const result = await handler(msg.params)
      this.reply({ t: 'rpc_result', id: msg.id, ok: true, result })
    } catch (error) {
      this.reply(this.failureResult(msg, error))
    } finally {
      this.inflight--
    }
  }

  /** The link is gone: every call still waiting fails, and so does every later one. */
  failAll(error: Error = new TunnelClosedError()): void {
    this.failure = error
    for (const entry of [...this.pending.values()]) {
      entry.cleanup()
      entry.reject(error)
    }
  }

  private failureResult(msg: RpcMsg, error: unknown): RpcResultMsg {
    if (error instanceof RpcError && SAFE_CODE.test(error.code)) {
      return {
        t: 'rpc_result',
        id: msg.id,
        ok: false,
        error: { code: error.code, message: error.message.slice(0, 1024) },
      }
    }
    this.deps.log.warn?.('rpc handler failed', { method: msg.method, error: String(error) })
    return {
      t: 'rpc_result',
      id: msg.id,
      ok: false,
      error: { code: RpcErrorCode.HandlerError, message: 'the handler failed' },
    }
  }

  private reply(result: RpcResultMsg): void {
    try {
      this.deps.send(result)
    } catch (error) {
      if (error instanceof TunnelClosedError) return
      // A result that cannot be sent (too big, or not serialisable) must still
      // answer, or the caller waits for its timeout.
      this.deps.log.warn?.('rpc result could not be sent', {
        error: error instanceof FrameTooLargeError ? error.code : String(error),
      })
      try {
        this.deps.send({
          t: 'rpc_result',
          id: result.id,
          ok: false,
          error: { code: RpcErrorCode.ResultUnsendable, message: 'the result could not be sent' },
        })
      } catch {
        // The link went away in between; the caller's pending call is failed by that.
      }
    }
  }
}
