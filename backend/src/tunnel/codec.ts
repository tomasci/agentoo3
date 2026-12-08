// Frames: `[u32 big-endian headerLen][UTF-8 JSON header][payload bytes]`, one per
// WebSocket binary message.
//
// The receive half never throws. A frame comes from a peer, and a peer can send
// anything; every way a frame can be wrong comes back as a value the caller
// turns into a reset or a close.

import { FrameTooLargeError, TunnelError } from './errors'
import {
  FRAME_PREFIX_BYTES,
  type FrameHeader,
  MAX_FRAME_BYTES,
  MAX_HEADER_BYTES,
  MAX_PAYLOAD_BYTES,
  type MessageType,
  messageSchemas,
  type TunnelMessage,
} from './protocol'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

/**
 * Builds one frame. Throws `FrameTooLargeError` when the header or payload is
 * over its cap, and `TunnelError('encode_failed')` when the header cannot be
 * serialised (a BigInt or a cycle in RPC params). Those are the sender's own
 * mistakes, so they are loud; only the receive half is total.
 */
export function encodeFrame(header: FrameHeader, payload?: Uint8Array): Uint8Array {
  let json: string
  try {
    json = JSON.stringify(header)
  } catch (cause) {
    throw new TunnelError('encode_failed', 'the message cannot be serialised', { cause })
  }
  const headerBytes = encoder.encode(json)
  if (headerBytes.byteLength > MAX_HEADER_BYTES) {
    throw new FrameTooLargeError(
      `header is ${headerBytes.byteLength} bytes, over the ${MAX_HEADER_BYTES} byte limit`,
    )
  }
  const payloadLength = payload?.byteLength ?? 0
  if (payloadLength > MAX_PAYLOAD_BYTES) {
    throw new FrameTooLargeError(
      `payload is ${payloadLength} bytes, over the ${MAX_PAYLOAD_BYTES} byte limit`,
    )
  }

  const frame = new Uint8Array(FRAME_PREFIX_BYTES + headerBytes.byteLength + payloadLength)
  new DataView(frame.buffer).setUint32(0, headerBytes.byteLength, false)
  frame.set(headerBytes, FRAME_PREFIX_BYTES)
  if (payload) frame.set(payload, FRAME_PREFIX_BYTES + headerBytes.byteLength)
  return frame
}

export type DecodeErrorCode =
  | 'frame_too_large'
  | 'payload_too_large'
  | 'short_frame'
  | 'bad_header_length'
  | 'bad_json'
  | 'bad_header'

export type DecodeResult =
  | { ok: true; header: { t: string } & Record<string, unknown>; payload: Uint8Array }
  | { ok: false; code: DecodeErrorCode; message: string }

const fail = (code: DecodeErrorCode, message: string): DecodeResult => ({
  ok: false,
  code,
  message,
})

/**
 * Splits a frame into its header and payload. The header is only known to be a
 * JSON object with a string `t`; `parseMessage` checks it against the schema of
 * its type. The payload is a view into `frame`, not a copy, so it keeps the
 * whole frame alive: whatever holds on to one past the end of the receive call
 * must copy it (`TunnelStream` does when it queues a payload).
 */
export function decodeFrame(frame: Uint8Array): DecodeResult {
  try {
    if (frame.byteLength > MAX_FRAME_BYTES) {
      return fail('frame_too_large', `frame is ${frame.byteLength} bytes`)
    }
    if (frame.byteLength < FRAME_PREFIX_BYTES) {
      return fail('short_frame', `frame is ${frame.byteLength} bytes, shorter than its prefix`)
    }
    const headerLength = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(
      0,
      false,
    )
    // `{}` is the shortest header there is, so anything under two bytes is no header.
    if (headerLength < 2 || headerLength > MAX_HEADER_BYTES) {
      return fail('bad_header_length', `header length ${headerLength} is out of range`)
    }
    const headerEnd = FRAME_PREFIX_BYTES + headerLength
    if (headerEnd > frame.byteLength) {
      return fail('bad_header_length', `header length ${headerLength} runs past the frame`)
    }
    // The frame cap leaves room for a full header AND a full payload, so a frame
    // with a small header can still carry more payload than the protocol allows.
    const payloadLength = frame.byteLength - headerEnd
    if (payloadLength > MAX_PAYLOAD_BYTES) {
      return fail('payload_too_large', `payload is ${payloadLength} bytes`)
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(decoder.decode(frame.subarray(FRAME_PREFIX_BYTES, headerEnd)))
    } catch {
      return fail('bad_json', 'header is not valid UTF-8 JSON')
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return fail('bad_header', 'header is not a JSON object')
    }
    const t = (parsed as { t?: unknown }).t
    if (typeof t !== 'string' || t === '') return fail('bad_header', 'header has no type')

    return {
      ok: true,
      header: parsed as { t: string } & Record<string, unknown>,
      payload: frame.subarray(headerEnd),
    }
  } catch {
    // Unreachable for a real Uint8Array; kept because this function's promise is
    // that it does not throw, whatever it is handed.
    return fail('bad_header', 'frame could not be read')
  }
}

export type ParseResult =
  | { ok: true; msg: TunnelMessage }
  /** A type this version does not know. A newer peer may send one; ignore it. */
  | { ok: false; reason: 'unknown_type'; t: string }
  /** A known type whose fields are wrong. `sid` is set when one could be read. */
  | { ok: false; reason: 'invalid'; t: string; sid?: number; issue: string }

const isMessageType = (t: string): t is MessageType => Object.hasOwn(messageSchemas, t)

/** Checks a decoded header against the schema of its type. Total, like `decodeFrame`. */
export function parseMessage(header: { t: string } & Record<string, unknown>): ParseResult {
  const { t } = header
  if (!isMessageType(t)) return { ok: false, reason: 'unknown_type', t }
  const result = messageSchemas[t].safeParse(header)
  if (result.success) return { ok: true, msg: result.data as TunnelMessage }
  const sid = header.sid
  return {
    ok: false,
    reason: 'invalid',
    t,
    sid: typeof sid === 'number' && Number.isSafeInteger(sid) && sid > 0 ? sid : undefined,
    issue: result.error.issues[0]?.message ?? 'invalid message',
  }
}

/** Decode and parse in one step, for the handshake, which has no streams to reset. */
export function decodeMessage(
  frame: Uint8Array,
):
  | { ok: true; msg: TunnelMessage; payload: Uint8Array }
  | { ok: false; code: string; message: string } {
  const decoded = decodeFrame(frame)
  if (!decoded.ok) return decoded
  const parsed = parseMessage(decoded.header)
  if (parsed.ok) return { ok: true, msg: parsed.msg, payload: decoded.payload }
  return {
    ok: false,
    code: parsed.reason,
    message: parsed.reason === 'unknown_type' ? `unknown message type ${parsed.t}` : parsed.issue,
  }
}
