// The seam between the mux and a socket. The mux speaks to `FrameTransport` and
// nothing else, so a test runs it over an in-memory pair and the real thing runs
// over Bun's server-side `ServerWebSocket` or a client-side `WebSocket` through
// the thin adapters below.

import type { ServerWebSocket, WebSocketHandler } from 'bun'
import type { TunnelLog } from './clock'
import { TunnelError } from './errors'
import { CloseCode, MAX_FRAME_BYTES } from './protocol'

export type FrameHandler = (frame: Uint8Array) => void
export type CloseHandler = (code: number, reason: string) => void

export interface FrameTransport {
  /** Queues one frame. Never throws: a send on a dead link is dropped, and the
   * close handler is what reports the death. */
  send(frame: Uint8Array): void
  /** Bytes handed to `send` that the link has not taken yet. */
  readonly bufferedAmount: number
  close(code?: number, reason?: string): void
  /**
   * Sets the one receiver of inbound frames, replacing any earlier one. Frames
   * that arrive while there is none (before the first call, or after `null`)
   * are held and handed over the moment the next receiver is set, so the
   * handshake can finish and give the link to the mux without a frame falling
   * into the gap between them.
   */
  onFrame(cb: FrameHandler | null): void
  /** Adds a close listener; there can be several. Called at once if the link is
   * already closed. */
  onClose(cb: CloseHandler): void
}

/** Frames held while nobody listens. Only an authenticated, handshaken peer can
 * reach this, but it is capped anyway. */
const MAX_HELD_BYTES = 4 * MAX_FRAME_BYTES

/**
 * The receive-side bookkeeping every transport shares: one replaceable frame
 * handler with a hold queue behind it, and close listeners that fire once.
 * Handlers are called inside try/catch — a throwing listener must not take the
 * socket's event loop callback down with it.
 */
export class FrameInbox {
  private handler: FrameHandler | null = null
  private held: Uint8Array[] = []
  private heldBytes = 0
  private closeHandlers: CloseHandler[] = []
  private closeInfo: { code: number; reason: string } | null = null

  constructor(
    private readonly onOverflow: () => void,
    private readonly log: TunnelLog = {},
  ) {}

  get closed(): boolean {
    return this.closeInfo !== null
  }

  setHandler(cb: FrameHandler | null): void {
    this.handler = cb
    // The handler may swap itself out while draining (the handshake does), so
    // look at `this.handler` afresh on every turn.
    while (this.handler && this.held.length > 0) {
      const frame = this.held.shift()
      if (!frame) break
      this.heldBytes -= frame.byteLength
      this.deliver(this.handler, frame)
    }
  }

  push(frame: Uint8Array): void {
    if (this.handler) {
      this.deliver(this.handler, frame)
      return
    }
    this.held.push(frame)
    this.heldBytes += frame.byteLength
    if (this.heldBytes > MAX_HELD_BYTES) {
      this.held = []
      this.heldBytes = 0
      this.onOverflow()
    }
  }

  addCloseHandler(cb: CloseHandler): void {
    if (this.closeInfo) {
      this.callClose(cb, this.closeInfo.code, this.closeInfo.reason)
      return
    }
    this.closeHandlers.push(cb)
  }

  fireClose(code: number, reason: string): void {
    if (this.closeInfo) return
    this.closeInfo = { code, reason }
    const handlers = this.closeHandlers
    this.closeHandlers = []
    for (const cb of handlers) this.callClose(cb, code, reason)
  }

  private deliver(handler: FrameHandler, frame: Uint8Array): void {
    try {
      handler(frame)
    } catch (error) {
      this.log.error?.('tunnel frame handler threw', { error: String(error) })
    }
  }

  private callClose(cb: CloseHandler, code: number, reason: string): void {
    try {
      cb(code, reason)
    } catch (error) {
      this.log.error?.('tunnel close handler threw', { error: String(error) })
    }
  }
}

// --- in-memory pair ---------------------------------------------------------------------

/**
 * One end of an in-memory link. Frames are copied (so aliasing bugs show up the
 * way they would on a wire) and delivered on a microtask, in order, so a send
 * never re-enters the peer's receive path. A test can hold delivery back with
 * `pauseDelivery`, set `bufferedAmount` to look like a congested socket, and
 * tap everything sent through `onSend`.
 */
export class MemoryTransport implements FrameTransport {
  /** Settable, so a test can make the link look congested. */
  bufferedAmount = 0
  /** Sees every frame this end sends, before delivery. */
  onSend: ((frame: Uint8Array) => void) | null = null

  private peer: MemoryTransport | null = null
  private readonly inbox: FrameInbox
  private outbound: Array<() => void> = []
  private paused = false
  private scheduled = false
  private closedLocally = false

  constructor() {
    this.inbox = new FrameInbox(() => this.close(CloseCode.PolicyViolation, 'too many held frames'))
  }

  /** @internal Wires two ends together; use `createMemoryTransportPair`. */
  connect(peer: MemoryTransport): void {
    this.peer = peer
  }

  get closed(): boolean {
    return this.closedLocally
  }

  send(frame: Uint8Array): void {
    if (this.closedLocally || !this.peer) return
    this.onSend?.(frame)
    const copy = frame.slice()
    const peer = this.peer
    this.enqueue(() => peer.inbox.push(copy))
  }

  close(code: number = CloseCode.Normal, reason = ''): void {
    if (this.closedLocally) return
    this.closedLocally = true
    const peer = this.peer
    // Queued behind any frame already sent, like a close frame on a socket.
    this.enqueue(() => {
      this.inbox.fireClose(code, reason)
      peer?.markClosedByPeer(code, reason)
    })
  }

  onFrame(cb: FrameHandler | null): void {
    this.inbox.setHandler(cb)
  }

  onClose(cb: CloseHandler): void {
    this.inbox.addCloseHandler(cb)
  }

  /** Holds delivery of everything this end sends until `resumeDelivery`. */
  pauseDelivery(): void {
    this.paused = true
  }

  resumeDelivery(): void {
    this.paused = false
    this.schedule()
  }

  /** @internal */
  markClosedByPeer(code: number, reason: string): void {
    this.closedLocally = true
    this.inbox.fireClose(code, reason)
  }

  private enqueue(job: () => void): void {
    this.outbound.push(job)
    this.schedule()
  }

  private schedule(): void {
    if (this.scheduled || this.paused) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      while (!this.paused && this.outbound.length > 0) this.outbound.shift()?.()
    })
  }
}

export function createMemoryTransportPair(): [MemoryTransport, MemoryTransport] {
  const a = new MemoryTransport()
  const b = new MemoryTransport()
  a.connect(b)
  b.connect(a)
  return [a, b]
}

// --- Bun, server side -------------------------------------------------------------------

/** The part of Bun's `ServerWebSocket` the adapter uses. */
export interface ServerSocketLike {
  sendBinary(data: Uint8Array): number
  close(code?: number, reason?: string): void
  getBufferedAmount(): number
}

/**
 * A `FrameTransport` over one accepted `ServerWebSocket`. Bun delivers socket
 * events to handlers rather than to the socket, so the adapter is fed through
 * `receive` and `handleClose`; `tunnelWebSocketHandlers` does the wiring.
 */
export class ServerWebSocketTransport implements FrameTransport {
  private readonly inbox: FrameInbox

  constructor(
    private readonly ws: ServerSocketLike,
    private readonly log: TunnelLog = {},
  ) {
    this.inbox = new FrameInbox(
      () => this.close(CloseCode.PolicyViolation, 'too many held frames'),
      log,
    )
  }

  get bufferedAmount(): number {
    try {
      return this.ws.getBufferedAmount()
    } catch {
      return 0
    }
  }

  send(frame: Uint8Array): void {
    try {
      // 0 means Bun dropped the message. A stream that has lost a frame cannot be
      // told apart from a healthy one, so the link is ended rather than carried
      // on with a hole in it. (-1 only means "queued behind backpressure".)
      if (this.ws.sendBinary(frame) === 0) {
        this.log.warn?.('tunnel send was dropped; closing the link')
        this.close(CloseCode.InternalError, 'send dropped')
      }
    } catch (error) {
      this.log.warn?.('tunnel send failed', { error: String(error) })
    }
  }

  close(code: number = CloseCode.Normal, reason = ''): void {
    try {
      this.ws.close(code, reason)
    } catch (error) {
      this.log.warn?.('tunnel close failed', { error: String(error) })
    }
  }

  onFrame(cb: FrameHandler | null): void {
    this.inbox.setHandler(cb)
  }

  onClose(cb: CloseHandler): void {
    this.inbox.addCloseHandler(cb)
  }

  /** Feed one WebSocket message. Text is not part of the protocol. */
  receive(message: string | Uint8Array): void {
    if (typeof message === 'string') {
      this.close(1003, 'binary frames only')
      return
    }
    // A copy, because the buffer Bun hands over is its own to reuse.
    this.inbox.push(new Uint8Array(message))
  }

  handleClose(code: number, reason: string): void {
    this.inbox.fireClose(code, reason)
  }
}

/**
 * The `websocket` option for `Bun.serve` that turns each accepted connection
 * into a `ServerWebSocketTransport` and hands it to `onTransport`. The frame
 * cap is applied at the socket, so an oversized message is refused before it is
 * buffered.
 */
export function tunnelWebSocketHandlers<D = undefined>(
  onTransport: (transport: ServerWebSocketTransport, ws: ServerWebSocket<D>) => void,
  options: { log?: TunnelLog } = {},
): WebSocketHandler<D> {
  const transports = new WeakMap<ServerWebSocket<D>, ServerWebSocketTransport>()
  const log = options.log ?? {}
  return {
    maxPayloadLength: MAX_FRAME_BYTES,
    // Past this much queued, Bun would drop messages and a stream cannot lose a
    // frame unnoticed; closing the connection is the failure the mux can handle.
    // The mux itself stops queueing near HIGH_WATER_MARK_BYTES, so this is a
    // backstop and not a working limit.
    backpressureLimit: 32 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    perMessageDeflate: false,
    open(ws) {
      const transport = new ServerWebSocketTransport(ws, log)
      transports.set(ws, transport)
      try {
        onTransport(transport, ws)
      } catch (error) {
        log.error?.('tunnel onTransport threw', { error: String(error) })
        transport.close(CloseCode.InternalError, 'internal error')
      }
    },
    message(ws, message) {
      transports.get(ws)?.receive(message)
    },
    close(ws, code, reason) {
      transports.get(ws)?.handleClose(code, reason)
      transports.delete(ws)
    },
  }
}

// --- the standard WebSocket, client side ------------------------------------------------

/**
 * A `FrameTransport` over a client `WebSocket` that is already open. Build one
 * with `connectWebSocketTransport`, which waits for the open event.
 */
export class ClientWebSocketTransport implements FrameTransport {
  private readonly inbox: FrameInbox

  constructor(
    private readonly ws: WebSocket,
    private readonly log: TunnelLog = {},
  ) {
    this.inbox = new FrameInbox(
      () => this.close(CloseCode.PolicyViolation, 'too many held frames'),
      log,
    )
    ws.binaryType = 'arraybuffer'
    ws.addEventListener('message', (event) => {
      const data: unknown = event.data
      if (data instanceof ArrayBuffer) this.inbox.push(new Uint8Array(data))
      else this.close(1003, 'binary frames only')
    })
    ws.addEventListener('close', (event) => this.inbox.fireClose(event.code, event.reason))
  }

  get bufferedAmount(): number {
    return this.ws.bufferedAmount
  }

  send(frame: Uint8Array): void {
    if (this.ws.readyState !== WebSocket.OPEN) return
    try {
      this.ws.send(frame)
    } catch (error) {
      this.log.warn?.('tunnel send failed', { error: String(error) })
    }
  }

  close(code: number = CloseCode.Normal, reason = ''): void {
    try {
      this.ws.close(code, reason)
    } catch (error) {
      this.log.warn?.('tunnel close failed', { error: String(error) })
    }
  }

  onFrame(cb: FrameHandler | null): void {
    this.inbox.setHandler(cb)
  }

  onClose(cb: CloseHandler): void {
    this.inbox.addCloseHandler(cb)
  }
}

export interface ConnectOptions {
  /** Give up if the socket is not open by then. Default 10 s. */
  timeoutMs?: number
  signal?: AbortSignal
  log?: TunnelLog
}

/** Opens a client WebSocket and resolves with its transport once it is open. */
export function connectWebSocketTransport(
  url: string,
  options: ConnectOptions = {},
): Promise<ClientWebSocketTransport> {
  const { timeoutMs = 10_000, signal, log } = options
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TunnelError('connect_aborted', 'connect was aborted'))
      return
    }
    let settled = false
    let ws: WebSocket
    try {
      ws = new WebSocket(url)
    } catch (cause) {
      reject(new TunnelError('connect_failed', 'could not open the WebSocket', { cause }))
      return
    }

    const settle = (outcome: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      outcome()
    }
    const failWith = (code: string, message: string): void =>
      settle(() => {
        try {
          ws.close()
        } catch {
          // Already closing; the point was to stop waiting for it.
        }
        reject(new TunnelError(code, message))
      })
    const onAbort = (): void => failWith('connect_aborted', 'connect was aborted')
    const timer = setTimeout(
      () => failWith('connect_timeout', `no connection after ${timeoutMs} ms`),
      timeoutMs,
    )
    signal?.addEventListener('abort', onAbort, { once: true })

    ws.addEventListener(
      'open',
      () => settle(() => resolve(new ClientWebSocketTransport(ws, log))),
      {
        once: true,
      },
    )
    ws.addEventListener('error', () => failWith('connect_failed', 'the WebSocket failed to open'), {
      once: true,
    })
    ws.addEventListener(
      'close',
      () => failWith('connect_failed', 'the WebSocket closed before it opened'),
      {
        once: true,
      },
    )
  })
}
