// The connection: one `TunnelMux` per link, whichever side it is on. It owns
// the frame loop, the streams, RPC, events and the heartbeat, and nothing in it
// knows what a request or a WebSocket means — `http.ts` and `ws.ts` give the
// streams their meaning.
//
// The receive path never throws. A malformed frame closes the link with a
// protocol error, a malformed message about a stream resets that stream, and
// anything else odd is logged and dropped; a peer cannot crash this side by
// what it sends.

import { type Clock, systemClock, type TunnelLog } from './clock'
import { decodeFrame, encodeFrame, parseMessage } from './codec'
import { StreamLimitError, TunnelClosedError, TunnelError } from './errors'
import {
  CloseCode,
  DEAD_AFTER_MS,
  DRAIN_POLL_MS,
  FIRST_STREAM_ID,
  type FrameHeader,
  type HeaderPairs,
  HIGH_WATER_MARK_BYTES,
  MAX_STREAMS,
  PING_INTERVAL_MS,
  type ReqMsg,
  ResetCode,
  RpcErrorCode,
  type TunnelMessage,
  type TunnelSide,
} from './protocol'
import { type CallOptions, Rpc, type RpcHandler } from './rpc'
import { type StreamHost, type StreamKind, TunnelStream } from './stream'
import type { FrameTransport } from './transport'

export interface MuxOptions {
  /** Which end this is. It decides the parity of the stream ids it opens. */
  side: TunnelSide
  log?: TunnelLog
  /** Injectable for tests; the heartbeat, RPC timeouts and drain polling use it. */
  clock?: Clock
  maxStreams?: number
  highWaterMarkBytes?: number
  drainPollMs?: number
  /** `false` turns the heartbeat off (a test that wants silence). */
  heartbeat?: false | { pingIntervalMs?: number; deadAfterMs?: number }
  rpcTimeoutMs?: number
  /** Peer calls handled at once before the rest are answered `busy`. */
  maxInflightRpc?: number
}

export interface MuxCloseInfo {
  code: number
  reason: string
  /** True when this side closed the link, including by declaring it dead. */
  local: boolean
}

/** Called for each stream the peer opens, once it is registered. A rejection or
 * a throw resets the stream. */
export type StreamAcceptor = (stream: TunnelStream) => void | Promise<void>

export interface OpenStreamInit {
  kind: StreamKind
  method: string
  path: string
  headers: HeaderPairs
}

export class TunnelMux {
  readonly side: TunnelSide
  /** Settles once, when the link is closed for whatever reason. Never rejects. */
  readonly closed: Promise<MuxCloseInfo>

  private readonly transport: FrameTransport
  private readonly clock: Clock
  private readonly log: TunnelLog
  private readonly maxStreams: number
  private readonly highWaterMark: number
  private readonly drainPollMs: number
  private readonly rpc: Rpc
  private readonly streams = new Map<number, TunnelStream>()
  private readonly acceptors: Partial<Record<StreamKind, StreamAcceptor>> = {}
  private readonly eventListeners = new Map<string, Set<(data: unknown, type: string) => void>>()
  private readonly closeListeners: Array<(info: MuxCloseInfo) => void> = []
  private readonly streamHost: StreamHost

  private nextStreamId: number
  /** Highest stream id the peer has opened; its ids must keep rising. */
  private lastPeerStreamId = 0
  private lastInbound: number
  private closeInfo: MuxCloseInfo | null = null
  private resolveClosed!: (info: MuxCloseInfo) => void
  private pingTimer: unknown
  private deadTimer: unknown
  private drainWaiters: Array<() => void> = []
  private drainTimer: unknown

  constructor(transport: FrameTransport, options: MuxOptions) {
    this.transport = transport
    this.side = options.side
    this.clock = options.clock ?? systemClock
    this.log = options.log ?? {}
    this.maxStreams = options.maxStreams ?? MAX_STREAMS
    this.highWaterMark = options.highWaterMarkBytes ?? HIGH_WATER_MARK_BYTES
    this.drainPollMs = options.drainPollMs ?? DRAIN_POLL_MS
    this.nextStreamId = FIRST_STREAM_ID[options.side]
    this.lastInbound = this.clock.now()
    this.closed = new Promise<MuxCloseInfo>((resolve) => {
      this.resolveClosed = resolve
    })
    this.rpc = new Rpc({
      send: (message) => this.sendFrame(message),
      clock: this.clock,
      log: this.log,
      defaultTimeoutMs: options.rpcTimeoutMs,
      maxInflight: options.maxInflightRpc,
    })
    this.streamHost = {
      log: this.log,
      sendFrame: (header, payload) => this.sendFrame(header, payload),
      isCongested: () => this.transport.bufferedAmount > this.highWaterMark,
      waitDrain: () => this.waitForDrain(),
      release: (stream) => {
        if (this.streams.get(stream.id) === stream) this.streams.delete(stream.id)
      },
    }

    if (options.heartbeat !== false) {
      this.startHeartbeat(
        options.heartbeat?.pingIntervalMs ?? PING_INTERVAL_MS,
        options.heartbeat?.deadAfterMs ?? DEAD_AFTER_MS,
      )
    }
    // Frames wait in the transport until a receiver is set. Attaching on the next
    // microtask, not now, lets the caller register its RPC handlers and stream
    // acceptors right after construction without a frame the peer sent first
    // (it may have written the moment the handshake ended) finding them missing.
    queueMicrotask(() => transport.onFrame(this.receive))
    // Last, because a transport that is already closed calls this straight away.
    transport.onClose((code, reason) => this.shutdown(code, reason, false))
  }

  // --- lifecycle --------------------------------------------------------------------------

  get isClosed(): boolean {
    return this.closeInfo !== null
  }

  get streamCount(): number {
    return this.streams.size
  }

  get pendingCalls(): number {
    return this.rpc.pendingCalls
  }

  /** Closes the link. Every stream is reset and every pending call rejects. */
  close(code: number = CloseCode.Normal, reason = ''): void {
    this.fail(code, reason)
  }

  onClose(listener: (info: MuxCloseInfo) => void): void {
    if (this.closeInfo) {
      this.callCloseListener(listener, this.closeInfo)
      return
    }
    this.closeListeners.push(listener)
  }

  // --- rpc and events ---------------------------------------------------------------------

  call(method: string, params?: unknown, options?: CallOptions): Promise<unknown> {
    return this.rpc.call(method, params, options)
  }

  handle(method: string, handler: RpcHandler): () => void {
    return this.rpc.handle(method, handler)
  }

  /** Fire-and-forget. False when the link is closed; throws only for a payload
   * that cannot be sent at all (over the header limit, or not serialisable). */
  sendEvent(type: string, data?: unknown): boolean {
    if (this.closeInfo) return false
    this.sendFrame({ t: 'event', type, data })
    return true
  }

  /** Listens for one event type, or `'*'` for all of them. Returns the unsubscribe. */
  onEvent(type: string, listener: (data: unknown, type: string) => void): () => void {
    let listeners = this.eventListeners.get(type)
    if (!listeners) {
      listeners = new Set()
      this.eventListeners.set(type, listeners)
    }
    listeners.add(listener)
    return () => this.eventListeners.get(type)?.delete(listener)
  }

  // --- streams ----------------------------------------------------------------------------

  /** Registers what serves streams of this kind that the peer opens, one server
   * per kind. Returns the unregister. With nothing registered the peer's stream
   * is reset `Refused`. */
  onStream(kind: StreamKind, acceptor: StreamAcceptor): () => void {
    if (this.acceptors[kind]) {
      throw new TunnelError('handler_exists', `${kind} streams already have a server on this link`)
    }
    this.acceptors[kind] = acceptor
    return () => {
      if (this.acceptors[kind] === acceptor) delete this.acceptors[kind]
    }
  }

  /**
   * Opens a stream to the peer: sends `req` and returns the stream, whose
   * `response` settles when the peer answers. Throws `StreamLimitError` when
   * the connection is already at its cap, `TunnelClosedError` when it is closed.
   */
  openStream(init: OpenStreamInit): TunnelStream {
    if (this.closeInfo) throw new TunnelClosedError()
    if (this.streams.size >= this.maxStreams) throw new StreamLimitError(this.maxStreams)
    const id = this.nextStreamId
    const stream = this.createStream(
      id,
      init.kind,
      {
        method: init.method,
        path: init.path,
        headers: init.headers,
      },
      true,
    )
    try {
      this.sendFrame({
        t: 'req',
        sid: id,
        method: init.method,
        path: init.path,
        headers: init.headers,
        ...(init.kind === 'ws' ? { ws: true } : {}),
      })
    } catch (error) {
      this.streams.delete(id)
      throw error
    }
    this.nextStreamId += 2
    return stream
  }

  private createStream(
    id: number,
    kind: StreamKind,
    request: { method: string; path: string; headers: HeaderPairs },
    locallyOpened: boolean,
  ): TunnelStream {
    const stream = new TunnelStream(this.streamHost, { id, kind, request, locallyOpened })
    this.streams.set(id, stream)
    return stream
  }

  // --- sending ----------------------------------------------------------------------------

  private sendFrame(header: FrameHeader, payload?: Uint8Array): void {
    if (this.closeInfo) throw new TunnelClosedError()
    const frame = encodeFrame(header, payload)
    this.transport.send(frame)
  }

  /** For frames that need no answer if the link is gone (`pong`, a bare `reset`). */
  private trySend(header: FrameHeader): void {
    try {
      this.sendFrame(header)
    } catch {
      // Closed, which is already being handled everywhere that matters.
    }
  }

  private waitForDrain(): Promise<void> {
    if (this.closeInfo) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve)
      if (this.drainTimer === undefined) {
        this.drainTimer = this.clock.setTimeout(() => {
          this.drainTimer = undefined
          this.wakeDrainWaiters()
        }, this.drainPollMs)
      }
    })
  }

  private wakeDrainWaiters(): void {
    const waiters = this.drainWaiters
    this.drainWaiters = []
    for (const wake of waiters) wake()
  }

  // --- receiving --------------------------------------------------------------------------

  private readonly receive = (frame: Uint8Array): void => {
    if (this.closeInfo) return
    this.lastInbound = this.clock.now()
    try {
      this.dispatch(frame)
    } catch (error) {
      this.log.error?.('tunnel receive path failed', { error: String(error) })
      this.fail(CloseCode.InternalError, 'internal error')
    }
  }

  private dispatch(frame: Uint8Array): void {
    const decoded = decodeFrame(frame)
    if (!decoded.ok) {
      this.log.warn?.('tunnel closing on a bad frame', { reason: decoded.code })
      // Both size violations are "message too big"; every other defect is a protocol error.
      const tooBig = decoded.code === 'frame_too_large' || decoded.code === 'payload_too_large'
      this.fail(tooBig ? CloseCode.MessageTooBig : CloseCode.ProtocolError, decoded.code)
      return
    }

    const parsed = parseMessage(decoded.header)
    if (!parsed.ok) {
      if (parsed.reason === 'unknown_type') {
        // A newer peer's message. Additive changes must not break an older side.
        this.log.debug?.('tunnel ignoring an unknown message type', { type: parsed.t })
        return
      }
      this.onInvalid(parsed.t, parsed.sid, decoded.header)
      return
    }
    this.handleMessage(parsed.msg, decoded.payload)
  }

  private handleMessage(msg: TunnelMessage, payload: Uint8Array): void {
    switch (msg.t) {
      case 'ping':
        this.trySend({ t: 'pong' })
        return
      case 'pong':
        return
      case 'event':
        this.deliverEvent(msg.type, msg.data)
        return
      case 'rpc':
        void this.rpc.onRequest(msg)
        return
      case 'rpc_result':
        this.rpc.onResult(msg)
        return
      case 'req':
        this.onRequest(msg)
        return
      case 'res':
        this.streams.get(msg.sid)?.receiveRes(msg.status, msg.headers)
        return
      case 'data':
        this.streams.get(msg.sid)?.receivePayload('data', payload, { binary: true, fin: true })
        return
      case 'ws_msg':
        this.streams
          .get(msg.sid)
          ?.receivePayload('ws_msg', payload, { binary: msg.binary, fin: msg.fin })
        return
      case 'end':
        this.streams.get(msg.sid)?.receiveEnd()
        return
      case 'window':
        this.streams.get(msg.sid)?.receiveWindow(msg.bytes)
        return
      case 'reset':
        this.streams.get(msg.sid)?.receiveReset(msg.code)
        return
      case 'ws_close':
        this.streams.get(msg.sid)?.receiveWsClose(msg.code, msg.reason)
        return
      case 'hello':
      case 'challenge':
      case 'auth':
      case 'welcome':
      case 'pending':
      case 'reject':
        this.fail(CloseCode.ProtocolError, 'handshake message after the handshake')
        return
    }
  }

  /** A known message type with bad fields. Only what can be answered is answered. */
  private onInvalid(type: string, sid: number | undefined, header: Record<string, unknown>): void {
    this.log.warn?.('tunnel dropping an invalid message', { type })
    if (type === 'rpc' && typeof header.id === 'number' && Number.isSafeInteger(header.id)) {
      this.trySend({
        t: 'rpc_result',
        id: header.id,
        ok: false,
        error: { code: RpcErrorCode.BadRequest, message: 'malformed rpc request' },
      })
      return
    }
    if (sid === undefined) return
    const stream = this.streams.get(sid)
    if (stream) stream.reset(ResetCode.ProtocolError)
    else if (type === 'req') this.trySend({ t: 'reset', sid, code: ResetCode.ProtocolError })
  }

  private onRequest(msg: ReqMsg): void {
    // The hub opens odd ids and the node even ones; a peer using ours is wrong.
    const peerOpensOdd = this.side === 'node'
    if ((msg.sid % 2 === 1) !== peerOpensOdd) {
      this.trySend({ t: 'reset', sid: msg.sid, code: ResetCode.ProtocolError })
      return
    }
    if (msg.sid <= this.lastPeerStreamId) {
      // An id may be opened once. Repeating one is a replay or a confused peer;
      // a live stream under it is ended along with the attempt.
      const live = this.streams.get(msg.sid)
      if (live) live.reset(ResetCode.ProtocolError)
      else this.trySend({ t: 'reset', sid: msg.sid, code: ResetCode.ProtocolError })
      return
    }
    this.lastPeerStreamId = msg.sid

    if (this.streams.size >= this.maxStreams) {
      this.trySend({ t: 'reset', sid: msg.sid, code: ResetCode.StreamLimit })
      return
    }
    const kind: StreamKind = msg.ws ? 'ws' : 'http'
    const acceptor = this.acceptors[kind]
    if (!acceptor) {
      this.trySend({ t: 'reset', sid: msg.sid, code: ResetCode.Refused })
      return
    }

    const stream = this.createStream(
      msg.sid,
      kind,
      { method: msg.method, path: msg.path, headers: msg.headers },
      false,
    )
    const failed = (error: unknown): void => {
      this.log.error?.('tunnel stream acceptor failed', { error: String(error) })
      stream.reset(ResetCode.Internal)
    }
    try {
      const result = acceptor(stream)
      if (result instanceof Promise) result.catch(failed)
    } catch (error) {
      failed(error)
    }
  }

  private deliverEvent(type: string, data: unknown): void {
    for (const key of [type, '*']) {
      for (const listener of [...(this.eventListeners.get(key) ?? [])]) {
        try {
          listener(data, type)
        } catch (error) {
          this.log.error?.('tunnel event listener threw', { type, error: String(error) })
        }
      }
    }
  }

  // --- liveness ---------------------------------------------------------------------------

  /**
   * Two timers, deliberately. The ping goes out every interval whatever else is
   * happening, so the peer's own deadline keeps being fed. The deadline is
   * checked lazily instead of reset on every frame: when it fires it measures
   * how long the link has really been silent and, if it has not been long
   * enough, sleeps for exactly the remainder. A busy link costs one integer
   * write per frame and a silent one is declared dead at the deadline, not up
   * to a ping interval late.
   *
   * What counts as activity, stated plainly because it is easy to assume
   * something stricter: ANY frame the transport hands the mux counts, of any
   * type, valid or not. `receive` stamps the time before it decodes, so the
   * peer's own pings, a message type this version does not know and a malformed
   * stream message all keep the link alive. A pong is not required and this
   * side never checks that its own pings were answered. The consequence,
   * accepted as designed: a peer that sends nothing but pings and never answers
   * ours stays alive for as long as it keeps pinging. The heartbeat establishes
   * that the link carries frames in both directions of time, not that the
   * peer's mux is responsive. Frames this side sends never count.
   */
  private startHeartbeat(pingIntervalMs: number, deadAfterMs: number): void {
    const ping = (): void => {
      if (this.closeInfo) return
      this.trySend({ t: 'ping' })
      this.pingTimer = this.clock.setTimeout(ping, pingIntervalMs)
    }
    const checkDeadline = (): void => {
      if (this.closeInfo) return
      const silentFor = this.clock.now() - this.lastInbound
      if (silentFor >= deadAfterMs) {
        this.log.warn?.('tunnel link is dead: no inbound frame', { silentMs: silentFor })
        this.fail(CloseCode.HeartbeatTimeout, 'heartbeat timeout')
        return
      }
      this.deadTimer = this.clock.setTimeout(checkDeadline, deadAfterMs - silentFor)
    }
    this.pingTimer = this.clock.setTimeout(ping, pingIntervalMs)
    this.deadTimer = this.clock.setTimeout(checkDeadline, deadAfterMs)
  }

  // --- closing ----------------------------------------------------------------------------

  /** This side ends the link: tell the transport, then wind everything down
   * without waiting for it to confirm — a half-dead socket never would. */
  private fail(code: number, reason: string): void {
    if (this.closeInfo) return
    try {
      this.transport.close(code, reason)
    } catch (error) {
      this.log.warn?.('tunnel transport close failed', { error: String(error) })
    }
    this.shutdown(code, reason, true)
  }

  private shutdown(code: number, reason: string, local: boolean): void {
    if (this.closeInfo) return
    const info: MuxCloseInfo = { code, reason, local }
    this.closeInfo = info

    if (this.pingTimer !== undefined) this.clock.clearTimeout(this.pingTimer)
    if (this.deadTimer !== undefined) this.clock.clearTimeout(this.deadTimer)
    if (this.drainTimer !== undefined) this.clock.clearTimeout(this.drainTimer)
    this.drainTimer = undefined
    this.wakeDrainWaiters()

    for (const stream of [...this.streams.values()]) stream.abortFromTransport()
    this.streams.clear()
    this.rpc.failAll(new TunnelClosedError(`the tunnel closed (${code} ${reason})`.trim()))

    this.resolveClosed(info)
    const listeners = this.closeListeners.splice(0)
    for (const listener of listeners) this.callCloseListener(listener, info)
  }

  private callCloseListener(listener: (info: MuxCloseInfo) => void, info: MuxCloseInfo): void {
    try {
      listener(info)
    } catch (error) {
      this.log.error?.('tunnel close listener threw', { error: String(error) })
    }
  }
}
