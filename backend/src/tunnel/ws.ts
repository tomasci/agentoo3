// WebSocket channels over streams: the code-server editor's WebSocket, relayed.
// A channel is opened with `req{ws:true}` and answered with `res{status:101}`
// (or a failure status); after that it carries whole text and binary messages,
// each split into `ws_msg` frames with `fin` on the last, and ends with a
// `ws_close` that carries a code and a reason.

import type { TunnelLog } from './clock'
import { FrameTooLargeError, TunnelError, WsOpenError } from './errors'
import { type HeadersLike, pairsToHeaders, toHeaderPairs } from './http'
import type { TunnelMux } from './mux'
import { MAX_WS_MESSAGE_BYTES, ResetCode } from './protocol'
import type { TunnelStream, WsCloseInfo } from './stream'

export type { WsCloseInfo } from './stream'

export interface WsMessage {
  binary: boolean
  /** A string for a text message, the bytes for a binary one. */
  data: string | Uint8Array
}

const encoder = new TextEncoder()
const strictDecoder = new TextDecoder('utf-8', { fatal: true })

/** WebSocket close frames carry at most 123 bytes of reason. */
const MAX_REASON_BYTES = 123

export interface WsChannelOptions {
  /** Refuse inbound messages over this many bytes, if lower than the protocol's
   * own `MAX_WS_MESSAGE_BYTES` (which is also the ceiling: a higher value is
   * ignored). The channel is reset with `ResetCode.MessageTooBig`. */
  maxMessageBytes?: number
}

export class WsChannel {
  /** Aborts if the stream is reset (not on a normal close). */
  readonly signal: AbortSignal
  /** Settles when the channel is over, with how it ended. A reset or a dead
   * link reads as 1006, the code for "no close frame", except a reset for an
   * oversized message, which reads as 1009 on both ends. Never rejects. */
  readonly closed: Promise<WsCloseInfo>

  private readonly stream: TunnelStream
  private readonly maxMessageBytes: number
  private receiving = false

  constructor(stream: TunnelStream, options: WsChannelOptions = {}) {
    this.stream = stream
    this.signal = stream.signal
    this.maxMessageBytes = Math.min(
      options.maxMessageBytes ?? MAX_WS_MESSAGE_BYTES,
      MAX_WS_MESSAGE_BYTES,
    )
    this.closed = stream.closed.then(() => stream.closeInfo ?? abnormalClose(stream))
  }

  /**
   * Sends one message, split into frames of at most 256 KiB, waiting for the
   * peer's credit as it goes. Resolves when the last frame is handed to the
   * transport; rejects if the channel ends first. Messages go out whole and in
   * call order, never interleaved.
   */
  send(data: string | Uint8Array): Promise<void> {
    const text = typeof data === 'string'
    // A string is at least one UTF-8 byte per UTF-16 unit, so one that is already
    // too long need not be encoded to know it.
    const bytes = text ? (data.length > MAX_WS_MESSAGE_BYTES ? null : encoder.encode(data)) : data
    if (bytes === null || bytes.byteLength > MAX_WS_MESSAGE_BYTES) {
      return Promise.reject(
        new FrameTooLargeError(`a WebSocket message is at most ${MAX_WS_MESSAGE_BYTES} bytes`),
      )
    }
    return this.stream.sendMessage(!text, bytes)
  }

  /**
   * The next whole message, or `null` once the channel is over and everything
   * the peer sent before closing has been read. Taking a message is what
   * grants the peer credit to send more, so a reader that stops reading stops
   * the sender. One reader at a time.
   */
  async receive(): Promise<WsMessage | null> {
    if (this.receiving) throw new TunnelError('bad_state', 'receive() is already waiting')
    this.receiving = true
    try {
      return await this.readMessage()
    } finally {
      this.receiving = false
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<WsMessage, void> {
    for (;;) {
      const message = await this.receive()
      if (!message) return
      yield message
    }
  }

  /** Closes the channel with a code and reason, after the messages already
   * requested have been sent. The reason is cut to the 123 bytes a close frame holds. */
  close(code = 1000, reason = ''): Promise<void> {
    if (!Number.isInteger(code) || code < 0 || code > 65_535) {
      return Promise.reject(new RangeError('a close code is an integer from 0 to 65535'))
    }
    return this.stream.closeWs(code, truncateUtf8(reason, MAX_REASON_BYTES))
  }

  /** Ends the channel now, abandoning whatever is queued, with no close code. */
  terminate(): void {
    this.stream.reset(ResetCode.Cancelled)
  }

  private async readMessage(): Promise<WsMessage | null> {
    const message = new MessageBuffer(this.maxMessageBytes)
    let binary: boolean | undefined
    for (;;) {
      const fragment = await this.stream.takeNextPayload()
      // A message cut off by the end of the channel is not a message.
      if (!fragment) return null
      if (binary === undefined) binary = fragment.binary
      else if (binary !== fragment.binary) {
        this.stream.reset(ResetCode.ProtocolError)
        return null
      }
      // Credit for this fragment has already gone back to the sender, so credit
      // is no bound on a message that never ends: the message's own size is.
      if (message.size + fragment.bytes.byteLength > this.maxMessageBytes) {
        this.stream.reset(ResetCode.MessageTooBig)
        return null
      }
      message.add(fragment.bytes)
      if (fragment.fin) break
    }

    const bytes = message.take()
    if (binary) return { binary: true, data: bytes }
    try {
      return { binary: false, data: strictDecoder.decode(bytes) }
    } catch {
      void this.close(1007, 'invalid UTF-8 in a text message').catch(() => {})
      return null
    }
  }
}

/** How a channel that ended without a `ws_close` is reported. */
function abnormalClose(stream: TunnelStream): WsCloseInfo {
  const reset = stream.resetReason
  const remote = reset?.remote ?? false
  if (reset?.resetCode === ResetCode.MessageTooBig) {
    return { code: 1009, reason: 'message too big', remote }
  }
  return {
    code: 1006,
    reason: remote ? 'the peer reset the channel' : 'the channel was reset',
    remote,
  }
}

const MIN_MESSAGE_CAPACITY = 64 * 1024

/**
 * Accumulates the fragments of one message into a single compact buffer. The
 * fragments it is given are already private copies (the stream copies a payload
 * out of its frame when it queues it), and none is kept: a message of a million
 * one-byte fragments is a megabyte here, not a million objects. A message of
 * one fragment — the usual case — is that fragment's own buffer, not copied
 * again. The buffer grows by doubling, never past the message limit.
 */
class MessageBuffer {
  private only: Uint8Array | null = null
  private buffer: Uint8Array | null = null
  private length = 0

  constructor(private readonly limit: number) {}

  get size(): number {
    return this.length
  }

  add(part: Uint8Array): void {
    if (this.buffer === null) {
      if (this.only === null) {
        this.only = part
        this.length = part.byteLength
        return
      }
      const first = this.only
      this.only = null
      this.buffer = new Uint8Array(
        Math.min(
          this.limit,
          Math.max(MIN_MESSAGE_CAPACITY, 2 * (first.byteLength + part.byteLength)),
        ),
      )
      this.buffer.set(first, 0)
    }
    const needed = this.length + part.byteLength
    if (needed > this.buffer.byteLength) {
      const grown = new Uint8Array(
        Math.min(this.limit, Math.max(needed, 2 * this.buffer.byteLength)),
      )
      grown.set(this.buffer.subarray(0, this.length), 0)
      this.buffer = grown
    }
    this.buffer.set(part, this.length)
    this.length = needed
  }

  /** The message, exactly sized, so what the caller keeps is only the message. */
  take(): Uint8Array {
    if (this.only) return this.only
    if (this.buffer === null) return new Uint8Array(0)
    return this.buffer.byteLength === this.length ? this.buffer : this.buffer.slice(0, this.length)
  }
}

/** Cuts `text` to at most `maxBytes` of UTF-8 without splitting a character. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (encoder.encode(text).byteLength <= maxBytes) return text
  let out = ''
  let used = 0
  for (const char of text) {
    const size = encoder.encode(char).byteLength
    if (used + size > maxBytes) break
    out += char
    used += size
  }
  return out
}

/**
 * A close code that can legally be put in a WebSocket close frame. Codes
 * 1005, 1006 and 1015 only ever describe a close, they are never sent, and
 * browsers throw if asked to send them, so a bridge that passes one on from one
 * socket to another maps it first: "no status" becomes 1000, the rest 1011.
 */
export function normalizeWsCloseCode(code: number): number {
  const sendable =
    (code >= 1000 && code <= 1003) ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
  if (sendable) return code
  return code === 1005 ? 1000 : 1011
}

// --- opening ----------------------------------------------------------------------------

export interface OpenWebSocketInit extends WsChannelOptions {
  path: string
  headers?: HeadersLike
  /** Aborting resets the channel. */
  signal?: AbortSignal
}

/**
 * Opens a channel to the peer. Rejects with `WsOpenError` (carrying the
 * status) if the peer answers with anything but 101, and with the stream's own
 * errors if it is reset or the link is closed first.
 */
export async function openWebSocketChannel(
  mux: TunnelMux,
  init: OpenWebSocketInit,
): Promise<WsChannel> {
  const { signal } = init
  if (signal?.aborted)
    throw new TunnelError('request_aborted', 'the channel was aborted before it was opened')

  const stream = mux.openStream({
    kind: 'ws',
    method: 'GET',
    path: init.path,
    headers: toHeaderPairs(init.headers),
  })
  if (signal) {
    const onAbort = (): void => stream.reset(ResetCode.Cancelled)
    signal.addEventListener('abort', onAbort, { once: true })
    void stream.closed.then(() => signal.removeEventListener('abort', onAbort))
  }

  const response = await stream.response
  if (response.status !== 101) {
    stream.reset(ResetCode.Cancelled)
    throw new WsOpenError(response.status)
  }
  return new WsChannel(stream, init)
}

/** What a handler is given for an incoming channel. Decide before returning. */
export interface WsUpgrade {
  /** The request target as the peer sent it. */
  readonly path: string
  readonly headers: Headers
  /** Aborts if the peer gives up on the channel before it is accepted. */
  readonly signal: AbortSignal
  /** Answers 101 and returns the open channel. */
  accept(headers?: HeadersLike): WsChannel
  /** Answers with a failure status; the channel is never opened. */
  refuse(status: number, headers?: HeadersLike): void
}

export type WsUpgradeHandler = (upgrade: WsUpgrade) => void | Promise<void>

/**
 * Serves the WebSocket channels the peer opens. The handler must call `accept`
 * or `refuse` before its promise settles — it can take as long as it needs to
 * decide (connecting to the upstream, say). A handler that returns without
 * deciding gets a 502 sent for it, one that throws before deciding a 500, and
 * one that throws after accepting has its channel reset. Returns the unregister.
 */
export function serveWebSocketChannels(
  mux: TunnelMux,
  handler: WsUpgradeHandler,
  options: WsChannelOptions & { log?: TunnelLog } = {},
): () => void {
  const log = options.log ?? {}
  return mux.onStream('ws', async (stream) => {
    let decided = false
    let handlerDone = false

    const decide = (status: number, headers: HeadersLike | undefined): void => {
      if (decided) throw new TunnelError('bad_state', 'the upgrade was already answered')
      if (handlerDone) throw new TunnelError('bad_state', 'the handler already returned')
      decided = true
      stream.respond(status, toHeaderPairs(headers))
    }
    const refuseNow = (status: number): void => {
      decided = true
      try {
        stream.respond(status, [])
        stream.reset(ResetCode.Cancelled)
      } catch {
        // The stream died first; nobody is left to refuse to.
      }
    }

    const upgrade: WsUpgrade = {
      path: stream.request.path,
      headers: pairsToHeaders(stream.request.headers),
      signal: stream.signal,
      accept: (headers) => {
        decide(101, headers)
        return new WsChannel(stream, options)
      },
      refuse: (status, headers) => {
        if (!Number.isInteger(status) || status < 200 || status > 599) {
          throw new RangeError('a refusal is a status from 200 to 599')
        }
        decide(status, headers)
        stream.reset(ResetCode.Cancelled)
      },
    }

    try {
      await handler(upgrade)
    } catch (error) {
      log.error?.('tunnel websocket handler failed', { error: String(error) })
      handlerDone = true
      if (decided) stream.reset(ResetCode.Internal)
      else refuseNow(500)
      return
    }
    handlerDone = true
    if (!decided && !stream.isClosed) {
      log.warn?.('tunnel websocket handler returned without accepting or refusing')
      refuseNow(502)
    }
  })
}
