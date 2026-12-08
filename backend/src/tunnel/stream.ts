// One multiplexed stream: the credit window in each direction, the inbound
// queue, the cancellation signal. An HTTP exchange and a WebSocket channel are
// both a `TunnelStream`; `http.ts` and `ws.ts` are the two things built on it.
//
// Flow control, in one place:
//
//   - Each direction starts with INITIAL_WINDOW_BYTES of credit. A sender spends
//     credit for every `data` / `ws_msg` payload byte and waits when it has none.
//   - The receiver queues what arrives and grants credit back (`window`) only
//     when its consumer *takes* the bytes — a read of `readable`, or a
//     `takePayload` — never on arrival. A consumer that stops reading therefore
//     stops the sender within one window, and the hub never holds more than a
//     window per stream however slow a browser is.
//   - Grants are batched (WINDOW_UPDATE_MIN_BYTES). That cannot strand a sender:
//     the bytes consumed but not yet granted stay under the batch size, which is
//     a fraction of the window.
//   - Before each frame the sender also looks at the transport's own queue and
//     waits while it is above the high-water mark, so credit alone is not the
//     only brake.

import type { TunnelLog } from './clock'
import { StreamResetError, TunnelError } from './errors'
import {
  type FrameHeader,
  type HeaderPairs,
  INITIAL_WINDOW_BYTES,
  MAX_PAYLOAD_BYTES,
  MIN_FRAME_CREDIT_BYTES,
  ResetCode,
  WINDOW_UPDATE_MIN_BYTES,
} from './protocol'

export type StreamKind = 'http' | 'ws'

export interface StreamRequest {
  method: string
  path: string
  headers: HeaderPairs
}

export interface StreamResponse {
  status: number
  headers: HeaderPairs
}

export interface WsCloseInfo {
  code: number
  reason: string
  /** True when the peer closed, false when this side did or the stream died. */
  remote: boolean
}

/** One inbound payload frame. `binary` and `fin` mean something for WebSocket messages only. */
export interface InboundPayload {
  bytes: Uint8Array
  binary: boolean
  fin: boolean
  /** The credit this frame cost, which is what is granted back when it is taken. */
  cost: number
}

/** What a stream needs from the mux that owns it. */
export interface StreamHost {
  readonly log: TunnelLog
  /** Throws `TunnelClosedError` once the connection is gone. */
  sendFrame(header: FrameHeader, payload?: Uint8Array): void
  isCongested(): boolean
  waitDrain(): Promise<void>
  /** Forget the stream: it is finished and no frame for it will be accepted. */
  release(stream: TunnelStream): void
}

/** Credit cannot grow past this; it only has to keep the arithmetic exact. */
const MAX_CREDIT_BYTES = 2 ** 31 - 1

/** What a frame of `bytes` payload costs in credit: its length, but not under the floor. */
const creditCost = (bytes: number): number => Math.max(bytes, MIN_FRAME_CREDIT_BYTES)

export class TunnelStream {
  readonly id: number
  readonly kind: StreamKind
  readonly request: StreamRequest
  /** True for the side that sent `req`. */
  readonly locallyOpened: boolean
  /** Aborts when either side resets the stream or the transport dies. It does not
   * abort when the exchange ends normally. The reason is a `StreamResetError`. */
  readonly signal: AbortSignal
  /** The opener's `res`, or the status this side answered with. */
  readonly response: Promise<StreamResponse>
  /** Settles when the stream is finished on the wire, normally or not. Never rejects. */
  readonly closed: Promise<void>

  private readonly host: StreamHost
  private readonly abortController = new AbortController()
  private resolveClosed!: () => void
  private resolveResponse!: (response: StreamResponse) => void
  private rejectResponse!: (error: unknown) => void
  private responseSettled = false

  private sendCredit = INITIAL_WINDOW_BYTES
  private recvCredit = INITIAL_WINDOW_BYTES
  private pendingAck = 0
  private localEnded = false
  private peerEnded = false
  private wireClosed = false
  private abortReason: StreamResetError | null = null
  private wsCloseInfo: WsCloseInfo | undefined

  private inbox: InboundPayload[] = []
  private inboxBytes = 0
  private inboundWaiter: (() => void) | null = null
  private creditWaiters: Array<() => void> = []
  private writeTail: Promise<void> = Promise.resolve()

  private readableStream: ReadableStream<Uint8Array> | null = null
  private readController: ReadableStreamDefaultController<Uint8Array> | null = null
  private reading = false
  private readableDone = false
  private discarding = false

  constructor(
    host: StreamHost,
    init: { id: number; kind: StreamKind; request: StreamRequest; locallyOpened: boolean },
  ) {
    this.host = host
    this.id = init.id
    this.kind = init.kind
    this.request = init.request
    this.locallyOpened = init.locallyOpened
    this.signal = this.abortController.signal
    this.response = new Promise<StreamResponse>((resolve, reject) => {
      this.resolveResponse = resolve
      this.rejectResponse = reject
    })
    // Nobody is obliged to await `response` (a responder never does); a reset
    // must not surface as an unhandled rejection because they did not.
    this.response.catch(() => {})
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve
    })
  }

  // --- state for callers and tests --------------------------------------------------------

  /** Finished on the wire: no more frames will be sent or accepted. */
  get isClosed(): boolean {
    return this.wireClosed
  }

  /** The peer has sent everything it will (`end` or `ws_close` arrived). */
  get remoteEnded(): boolean {
    return this.peerEnded
  }

  /** This side has sent `end` or `ws_close`. */
  get locallyEnded(): boolean {
    return this.localEnded
  }

  /** Credit this side still has to send with. */
  get availableCredit(): number {
    return this.sendCredit
  }

  /** Inbound payload bytes queued and not yet taken by the consumer. */
  get bufferedInboundBytes(): number {
    return this.inboxBytes
  }

  get closeInfo(): WsCloseInfo | undefined {
    return this.wsCloseInfo
  }

  get resetReason(): StreamResetError | null {
    return this.abortReason
  }

  // --- reading ----------------------------------------------------------------------------

  /**
   * The inbound `data` frames as a byte stream, for an HTTP stream. Pull-driven
   * with a zero high-water mark: a chunk leaves the queue, and its credit is
   * granted, only when a read asks for it.
   */
  get readable(): ReadableStream<Uint8Array> {
    if (this.readableStream) return this.readableStream
    this.readableStream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.readController = controller
          this.settleReadable()
        },
        pull: () => {
          this.reading = true
          this.pumpReadable()
        },
        cancel: () => this.onReadableCancelled(),
      },
      { highWaterMark: 0 },
    )
    return this.readableStream
  }

  /**
   * Takes the next inbound payload, granting its credit back; resolves `null`
   * once the peer has finished (or the stream died) and the queue is empty.
   * This is the pull a WebSocket channel reads through.
   */
  async takeNextPayload(): Promise<InboundPayload | null> {
    for (;;) {
      const entry = this.takePayload()
      if (entry) return entry
      if (this.peerEnded || this.wireClosed) return null
      await new Promise<void>((resolve) => {
        this.inboundWaiter = resolve
      })
    }
  }

  private takePayload(): InboundPayload | undefined {
    const entry = this.inbox.shift()
    if (!entry) return undefined
    this.inboxBytes -= entry.bytes.byteLength
    this.consumed(entry.cost)
    return entry
  }

  private consumed(credit: number): void {
    // Once the peer has finished sending there is nothing left to grant credit for.
    if (credit === 0 || this.wireClosed || this.peerEnded) return
    this.pendingAck += credit
    if (this.pendingAck >= WINDOW_UPDATE_MIN_BYTES) this.flushAck()
  }

  private flushAck(): void {
    const bytes = this.pendingAck
    this.pendingAck = 0
    this.recvCredit += bytes
    try {
      this.host.sendFrame({ t: 'window', sid: this.id, bytes })
    } catch {
      // The tunnel is closing and takes this stream with it; the grant is moot.
    }
  }

  private pumpReadable(): void {
    const controller = this.readController
    if (!controller || this.readableDone) return
    while (this.reading) {
      const entry = this.takePayload()
      if (!entry) {
        if (this.peerEnded) {
          this.readableDone = true
          this.reading = false
          controller.close()
        }
        return
      }
      // `enqueue` can call `pull` again synchronously if more reads are waiting,
      // so the flag is cleared first and re-read by the loop.
      this.reading = false
      controller.enqueue(entry.bytes)
    }
  }

  private settleReadable(): void {
    const controller = this.readController
    if (!controller || this.readableDone) return
    if (this.abortReason && !this.peerEnded) {
      this.readableDone = true
      controller.error(this.abortReason)
      return
    }
    this.pumpReadable()
  }

  private onReadableCancelled(): void {
    this.readableDone = true
    this.reading = false
    if (this.locallyOpened) {
      // The opener's response body going away is the caller walking off
      // (a browser closing a tab): the whole exchange is over.
      this.dropInbox()
      if (!this.peerEnded && !this.wireClosed) this.reset(ResetCode.Cancelled)
      return
    }
    // A handler that abandons the request body has not abandoned the exchange —
    // it may still be answering. Keep draining so the sender is not stalled on
    // credit; the whole stream is reset when the answer is complete.
    this.discarding = true
    while (this.takePayload()) {
      // taking is what grants the credit back
    }
  }

  private dropInbox(): void {
    this.inbox = []
    this.inboxBytes = 0
  }

  private notifyInbound(): void {
    this.pumpReadable()
    const waiter = this.inboundWaiter
    this.inboundWaiter = null
    waiter?.()
  }

  // --- writing ----------------------------------------------------------------------------

  /** Sends bytes as `data` frames of at most MAX_PAYLOAD_BYTES, waiting for credit
   * and for the transport to drain. Calls on one stream run one after another. */
  write(bytes: Uint8Array): Promise<void> {
    return this.exclusive(() => this.sendPayload('data', bytes, false))
  }

  /** Sends one WebSocket message as `ws_msg` frames, `fin` on the last. */
  sendMessage(binary: boolean, bytes: Uint8Array): Promise<void> {
    return this.exclusive(() => this.sendPayload('ws_msg', bytes, binary))
  }

  /** Says this side is done sending. Ordered after writes already requested. */
  end(): Promise<void> {
    return this.exclusive(async () => {
      if (this.localEnded || this.wireClosed) return
      this.host.sendFrame({ t: 'end', sid: this.id })
      this.localEnded = true
      this.finishIfBothEnded()
    })
  }

  /** The responder's `res`. Sent at once, ahead of any body. */
  respond(status: number, headers: HeaderPairs): void {
    if (this.locallyOpened)
      throw new TunnelError('bad_state', 'only the side that received the request can respond')
    if (this.responseSettled)
      throw new TunnelError('bad_state', 'this stream already has a response')
    this.assertWritable()
    this.host.sendFrame({ t: 'res', sid: this.id, status, headers })
    this.responseSettled = true
    this.resolveResponse({ status, headers })
  }

  /** Sends `ws_close` and finishes the stream. Ordered after messages already requested. */
  closeWs(code: number, reason: string): Promise<void> {
    return this.exclusive(async () => {
      if (this.wireClosed) return
      this.host.sendFrame({ t: 'ws_close', sid: this.id, code, reason })
      this.wsCloseInfo = { code, reason, remote: false }
      this.localEnded = true
      // Whatever the peer had queued for us is of no interest to a side that closed.
      this.dropInbox()
      this.peerEnded = true
      this.finish()
    })
  }

  /** Cancels the stream now, whatever is queued: the peer is told, the signal
   * aborts, writers fail and the stream's slot and credit are freed. */
  reset(code: number = ResetCode.Cancelled): void {
    if (this.wireClosed) return
    try {
      this.host.sendFrame({ t: 'reset', sid: this.id, code })
    } catch {
      // The transport is gone; tearing the stream down is the same either way.
    }
    this.teardown(new StreamResetError(code, false))
  }

  private exclusive(job: () => Promise<void>): Promise<void> {
    const run = this.writeTail.then(job)
    this.writeTail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private assertWritable(): void {
    if (this.abortReason) throw this.abortReason
    if (this.wireClosed || this.localEnded) {
      throw new TunnelError('stream_closed', 'the stream is closed for writing')
    }
  }

  private async sendPayload(
    type: 'data' | 'ws_msg',
    bytes: Uint8Array,
    binary: boolean,
  ): Promise<void> {
    if (type === 'data' && bytes.byteLength === 0) return
    let offset = 0
    for (;;) {
      this.assertWritable()
      // Below the floor not even an empty frame can be paid for.
      if (this.sendCredit < MIN_FRAME_CREDIT_BYTES) {
        await this.waitForCredit()
        continue
      }
      if (this.host.isCongested()) {
        await this.host.waitDrain()
        continue
      }
      // Nothing awaits between the checks above and the send below. Several
      // writers can be woken together, and each must see what the one before it
      // just queued, or they would all pass the check and send at once.
      const remaining = bytes.byteLength - offset
      const n = Math.min(remaining, this.sendCredit, MAX_PAYLOAD_BYTES)
      const slice = bytes.subarray(offset, offset + n)
      const fin = offset + n >= bytes.byteLength
      this.host.sendFrame(
        type === 'data' ? { t: 'data', sid: this.id } : { t: 'ws_msg', sid: this.id, binary, fin },
        slice,
      )
      this.sendCredit -= creditCost(n)
      offset += n
      if (fin) return
    }
  }

  private waitForCredit(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.creditWaiters.push(resolve)
    })
  }

  private wakeCreditWaiters(): void {
    const waiters = this.creditWaiters
    this.creditWaiters = []
    for (const wake of waiters) wake()
  }

  // --- frames from the peer, called by the mux --------------------------------------------

  receiveRes(status: number, headers: HeaderPairs): void {
    if (!this.locallyOpened || this.responseSettled) {
      this.reset(ResetCode.ProtocolError)
      return
    }
    this.responseSettled = true
    this.resolveResponse({ status, headers })
  }

  receivePayload(
    type: 'data' | 'ws_msg',
    bytes: Uint8Array,
    meta: { binary: boolean; fin: boolean },
  ): void {
    const wrongKind = (type === 'data') !== (this.kind === 'http')
    // A response body before the response is a peer out of order.
    const beforeResponse = this.locallyOpened && !this.responseSettled
    if (wrongKind || beforeResponse || this.peerEnded) {
      this.reset(ResetCode.ProtocolError)
      return
    }
    // Zero-length `data` has nothing to deliver and is not worth charging for.
    if (type === 'data' && bytes.byteLength === 0) return
    const cost = creditCost(bytes.byteLength)
    if (cost > this.recvCredit) {
      this.reset(ResetCode.FlowControl)
      return
    }
    this.recvCredit -= cost
    if (this.discarding) {
      this.consumed(cost)
      return
    }
    // `bytes` is a view into the frame it arrived in, and a queued view keeps the
    // whole frame alive: its header too, which can be padded (or carry fields
    // this version strips) up to MAX_HEADER_BYTES around a one-byte payload.
    // Charged 1 KiB, such a frame would hold 256 KiB. Copying the payload out
    // makes what a stream holds equal what it was charged for, whatever the
    // frame around it carried, and lets the frame go.
    this.inbox.push({ bytes: bytes.slice(), binary: meta.binary, fin: meta.fin, cost })
    this.inboxBytes += bytes.byteLength
    this.notifyInbound()
  }

  receiveEnd(): void {
    if (this.kind !== 'http' || this.peerEnded) {
      this.reset(ResetCode.ProtocolError)
      return
    }
    this.peerEnded = true
    this.notifyInbound()
    this.finishIfBothEnded()
  }

  receiveWsClose(code: number, reason: string): void {
    if (this.kind !== 'ws' || this.peerEnded) {
      this.reset(ResetCode.ProtocolError)
      return
    }
    this.wsCloseInfo = { code, reason, remote: true }
    this.peerEnded = true
    this.localEnded = true
    this.finish()
    this.notifyInbound()
  }

  receiveWindow(bytes: number): void {
    if (this.wireClosed) return
    this.sendCredit = Math.min(this.sendCredit + bytes, MAX_CREDIT_BYTES)
    this.wakeCreditWaiters()
  }

  receiveReset(code: number): void {
    this.teardown(new StreamResetError(code, true))
  }

  /** The transport died: this is `reset` without a peer left to tell. */
  abortFromTransport(): void {
    this.teardown(
      new StreamResetError(ResetCode.TransportClosed, false, 'the tunnel closed under the stream'),
    )
  }

  // --- ending -----------------------------------------------------------------------------

  private finishIfBothEnded(): void {
    if (this.localEnded && this.peerEnded) this.finish()
  }

  /** Both directions are done on the wire. Nothing is aborted; what the consumer
   * already has queued stays readable. */
  private finish(): void {
    if (this.wireClosed) return
    this.wireClosed = true
    this.host.release(this)
    this.wakeCreditWaiters()
    this.resolveClosed()
  }

  private teardown(error: StreamResetError): void {
    if (this.wireClosed) return
    this.wireClosed = true
    this.abortReason = error
    this.host.release(this)
    // A reset that lands after the peer finished sending does not take back
    // what it had already sent; the consumer reads that out, then sees the end.
    if (!this.peerEnded) this.dropInbox()
    this.pendingAck = 0
    this.abortController.abort(error)
    if (!this.responseSettled) {
      this.responseSettled = true
      this.rejectResponse(error)
    }
    this.wakeCreditWaiters()
    this.settleReadable()
    const waiter = this.inboundWaiter
    this.inboundWaiter = null
    waiter?.()
    this.resolveClosed()
  }
}
