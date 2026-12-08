// The tunnel wire protocol, version 1: every message and every frozen constant.
//
// This is the one place that says what goes over the wire. Later changes are
// additive only — a new optional field, a new message type — which is why a
// receiver strips fields it does not know (zod objects do by default) and
// ignores message types it does not know, instead of failing on them.
//
// Nothing here may import from the application: the package is bound to a hub
// server and a node client by later phases, and must stay usable in both.

import { z } from 'zod'

// --- frozen constants -------------------------------------------------------------------

export const PROTOCOL_VERSION = 1

/** Most payload bytes one `data` / `ws_msg` frame carries. Larger writes are split.
 * A receiver enforces it: a frame whose payload is over this is malformed, however
 * small its header, and ends the link (`MessageTooBig`). */
export const MAX_PAYLOAD_BYTES = 256 * 1024

/**
 * The most bytes one WebSocket message may total across its `ws_msg` fragments.
 * A receiver reassembles a message whole before handing it over, so this is the
 * most memory one channel's reassembly can hold; a message that would pass it
 * resets the channel (`ResetCode.MessageTooBig`) and the sender's `send()`
 * refuses to start one.
 *
 * 64 MiB. The traffic this carries is code-server's editor socket, where the
 * biggest single message is a whole file going one way or the other (its
 * remote protocol does not split a file's contents across messages). The
 * editor itself is not meant to open files much past the tens of MiB, so 64 MiB
 * leaves headroom over anything an editor session honestly sends, while still
 * putting a hard, small ceiling — a few such channels, not hundreds — on what a
 * misbehaving peer can make the other side hold. I could not measure
 * code-server's real maximum from here, so this is a judgement, not a
 * measurement. It is frozen with the rest: a later version may not lower it (a
 * sender that stays under the old number would be reset), and raising it is
 * only safe once no deployed receiver enforces the old one.
 *
 * It counts payload bytes, and that is enough: a fragment is copied out of its
 * frame when it is queued and a message is accumulated into one compact buffer,
 * so a message of a million one-byte fragments holds a megabyte, not a million
 * queue entries.
 */
export const MAX_WS_MESSAGE_BYTES = 64 * 1024 * 1024

/** Most bytes the JSON header of a frame may take. RPC params and results ride in
 * the header, so this is also their size limit; anything bigger belongs in a stream. */
export const MAX_HEADER_BYTES = 256 * 1024

/** The u32 big-endian header length at the front of every frame. */
export const FRAME_PREFIX_BYTES = 4

/** A frame over this is a protocol error. Hand it to `maxPayloadLength` of the
 * WebSocket server so an oversized message is refused before it is buffered. */
export const MAX_FRAME_BYTES = FRAME_PREFIX_BYTES + MAX_HEADER_BYTES + MAX_PAYLOAD_BYTES

/** The credit each side starts with, per stream and per direction. There is no
 * negotiation: both sides use this number. */
export const INITIAL_WINDOW_BYTES = 1024 * 1024

/**
 * A `data` or `ws_msg` frame costs its payload length in credit, but never less
 * than this. Without a floor a peer could spend a 1 MiB window on a million
 * one-byte frames, and the receiver — which queues frames until its consumer
 * reads them — would hold a million queue entries for one stream. With it a
 * window is at most 1024 frames, so what is buffered stays bounded in entries
 * as well as in bytes. The receiver grants back exactly what a frame cost.
 */
export const MIN_FRAME_CREDIT_BYTES = 1024

/** A receiver batches its `window` grants until this many consumed bytes are
 * owed. It can never strand a sender: unacknowledged-but-consumed bytes stay
 * under this, which is far below the window. */
export const WINDOW_UPDATE_MIN_BYTES = INITIAL_WINDOW_BYTES / 8

/** Concurrent streams per connection, both directions together. */
export const MAX_STREAMS = 512

/** A send waits while the transport has more than this many bytes queued. */
export const HIGH_WATER_MARK_BYTES = 1024 * 1024

/** How often a sender blocked on the high-water mark looks at the transport again.
 * The transport interface has no drain event, so it is polled. */
export const DRAIN_POLL_MS = 10

export const PING_INTERVAL_MS = 15_000

/** No inbound frame of any kind for this long and the link is dead. "Any kind"
 * is literal — see `TunnelMux.startHeartbeat` for exactly what counts. */
export const DEAD_AFTER_MS = 45_000

export const HANDSHAKE_TIMEOUT_MS = 10_000
export const DEFAULT_RPC_TIMEOUT_MS = 30_000

/** Peer RPC calls being handled at once; beyond it they answer `busy`. */
export const MAX_INFLIGHT_RPC = 256

export const NONCE_BYTES = 32
export const ED25519_KEY_BYTES = 32
export const ED25519_SIGNATURE_BYTES = 64

/**
 * Stream ids are chosen by whoever opens the stream, and the two sides use
 * different parities so they can never collide without talking to each other:
 * the hub (the side that accepts the connection) opens odd ids, 1, 3, 5 …, and
 * the node opens even ids, 2, 4, 6 …. A receiver also requires the ids a peer
 * opens to be strictly increasing, which makes an id single-use for the
 * connection's lifetime — a late frame for a closed stream can never be
 * mistaken for a new one.
 */
export type TunnelSide = 'hub' | 'node'
export const FIRST_STREAM_ID: Record<TunnelSide, number> = { hub: 1, node: 2 }

// --- codes ------------------------------------------------------------------------------

/** What `reset{code}` carries. 1–99 are for the protocol; applications use 100 and up. */
export const ResetCode = {
  /** One side no longer wants the stream: the consumer cancelled, a browser went away. */
  Cancelled: 1,
  /** The peer broke a rule of the protocol. */
  ProtocolError: 2,
  /** The connection already carries the maximum number of streams. */
  StreamLimit: 3,
  /** Nobody is serving this kind of stream here. */
  Refused: 4,
  /** The side serving the stream failed. */
  Internal: 5,
  /** The peer sent more than the credit it had been given. */
  FlowControl: 6,
  /** Never sent: the transport died, so every stream ended with this locally. */
  TransportClosed: 7,
  /** A WebSocket message grew past `MAX_WS_MESSAGE_BYTES`. */
  MessageTooBig: 8,
} as const

/** WebSocket close codes the tunnel itself closes the transport with. */
export const CloseCode = {
  Normal: 1000,
  ProtocolError: 1002,
  PolicyViolation: 1008,
  MessageTooBig: 1009,
  InternalError: 1011,
  /** 4000–4999 are for applications. */
  HeartbeatTimeout: 4000,
} as const

/** Codes of an `rpc_result` error the protocol itself produces. A handler may add its own. */
export const RpcErrorCode = {
  UnknownMethod: 'unknown_method',
  HandlerError: 'handler_error',
  Busy: 'busy',
  BadRequest: 'bad_request',
  ResultUnsendable: 'result_unsendable',
} as const

/** `reject{reason}` values the handshake produces. The field is free text on the
 * wire — a hub may send its own — but a node can switch on these. */
export const RejectReason = {
  UnsupportedProtocol: 'unsupported_protocol',
  BadHello: 'bad_hello',
  FingerprintMismatch: 'fingerprint_mismatch',
  BadSignature: 'bad_signature',
  UnexpectedMessage: 'unexpected_message',
  UnknownNode: 'unknown_node',
  Revoked: 'revoked',
  Unavailable: 'unavailable',
} as const

// --- field schemas ----------------------------------------------------------------------

const sid = z.number().int().positive()
const base64url = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/)
const headerPairs = z.array(z.tuple([z.string().min(1).max(256), z.string().max(65_536)])).max(512)

// An opaque identifier the hub picked. It ends up inside a signed string whose
// parts are joined with `|`, so it must not be able to contain one.
export const HUB_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/
const hubId = z.string().regex(HUB_ID_PATTERN)

// --- handshake --------------------------------------------------------------------------

export const helloSchema = z.object({
  t: z.literal('hello'),
  protocol: z.number().int(),
  /** The node's raw Ed25519 public key, base64url. */
  nodePublicKey: base64url(64),
  /** Additive in v1: what the node believes its key's fingerprint is. If present
   * the hub checks it against its own computation and refuses a mismatch. */
  nodeFingerprint: base64url(64).optional(),
  pairingCodeHash: base64url(128).optional(),
  version: z.string().max(256),
  ref: z.string().max(256),
  hostname: z.string().max(255),
})

export const challengeSchema = z.object({
  t: z.literal('challenge'),
  hubId,
  hubPublicKey: base64url(64),
  nonce: base64url(64),
})

export const authSchema = z.object({
  t: z.literal('auth'),
  signature: base64url(128),
  nodeNonce: base64url(64),
})

export const welcomeSchema = z.object({
  t: z.literal('welcome'),
  nodeId: z.string().min(1).max(128),
  hubSignature: base64url(128),
  config: z.record(z.string(), z.unknown()),
  versionOk: z.boolean(),
})

export const pendingSchema = z.object({
  t: z.literal('pending'),
  requestId: z.string().min(1).max(128),
})

export const rejectSchema = z.object({
  t: z.literal('reject'),
  reason: z.string().max(256),
})

// --- rpc, events, liveness --------------------------------------------------------------

export const rpcSchema = z.object({
  t: z.literal('rpc'),
  id: z.number().int().nonnegative(),
  method: z.string().min(1).max(200),
  params: z.unknown().optional(),
})

export const rpcResultSchema = z
  .object({
    t: z.literal('rpc_result'),
    id: z.number().int().nonnegative(),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.object({ code: z.string().max(64), message: z.string().max(1024) }).optional(),
  })
  .refine((m) => m.ok || m.error !== undefined, { message: 'a failed result needs an error' })

export const eventSchema = z.object({
  t: z.literal('event'),
  type: z.string().min(1).max(200),
  data: z.unknown().optional(),
})

export const pingSchema = z.object({ t: z.literal('ping') })
export const pongSchema = z.object({ t: z.literal('pong') })

// --- streams ----------------------------------------------------------------------------

// A request target starts with `/` and holds no whitespace or control
// characters. Written as a loop because a regex for it trips the control-
// character lint, and for good reason: this is the one place they are the point.
function isOriginForm(path: string): boolean {
  if (!path.startsWith('/')) return false
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return false
  }
  return true
}

export const reqSchema = z.object({
  t: z.literal('req'),
  sid,
  method: z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,32}$/),
  // Structure only — it must be an origin-form request target. Whether a path
  // is allowed is a later phase's decision.
  path: z.string().max(8192).refine(isOriginForm, { message: 'not an origin-form request target' }),
  headers: headerPairs,
  ws: z.boolean().optional(),
})

export const resSchema = z.object({
  t: z.literal('res'),
  sid,
  status: z.number().int().min(100).max(599),
  headers: headerPairs,
})

export const dataSchema = z.object({ t: z.literal('data'), sid })
export const endSchema = z.object({ t: z.literal('end'), sid })
export const resetSchema = z.object({ t: z.literal('reset'), sid, code: z.number().int() })
export const windowSchema = z.object({
  t: z.literal('window'),
  sid,
  bytes: z
    .number()
    .int()
    .positive()
    .max(2 ** 31 - 1),
})
export const wsMsgSchema = z.object({
  t: z.literal('ws_msg'),
  sid,
  binary: z.boolean(),
  fin: z.boolean(),
})
export const wsCloseSchema = z.object({
  t: z.literal('ws_close'),
  sid,
  code: z.number().int().min(0).max(65_535),
  reason: z.string().max(123),
})

// --- the message set --------------------------------------------------------------------

export type HelloMsg = z.infer<typeof helloSchema>
export type ChallengeMsg = z.infer<typeof challengeSchema>
export type AuthMsg = z.infer<typeof authSchema>
export type WelcomeMsg = z.infer<typeof welcomeSchema>
export type PendingMsg = z.infer<typeof pendingSchema>
export type RejectMsg = z.infer<typeof rejectSchema>
export type RpcMsg = z.infer<typeof rpcSchema>
export type RpcResultMsg = z.infer<typeof rpcResultSchema>
export type EventMsg = z.infer<typeof eventSchema>
export type PingMsg = z.infer<typeof pingSchema>
export type PongMsg = z.infer<typeof pongSchema>
export type ReqMsg = z.infer<typeof reqSchema>
export type ResMsg = z.infer<typeof resSchema>
export type DataMsg = z.infer<typeof dataSchema>
export type EndMsg = z.infer<typeof endSchema>
export type ResetMsg = z.infer<typeof resetSchema>
export type WindowMsg = z.infer<typeof windowSchema>
export type WsMsgMsg = z.infer<typeof wsMsgSchema>
export type WsCloseMsg = z.infer<typeof wsCloseSchema>

export type TunnelMessage =
  | HelloMsg
  | ChallengeMsg
  | AuthMsg
  | WelcomeMsg
  | PendingMsg
  | RejectMsg
  | RpcMsg
  | RpcResultMsg
  | EventMsg
  | PingMsg
  | PongMsg
  | ReqMsg
  | ResMsg
  | DataMsg
  | EndMsg
  | ResetMsg
  | WindowMsg
  | WsMsgMsg
  | WsCloseMsg

export type MessageType = TunnelMessage['t']

export const messageSchemas = {
  hello: helloSchema,
  challenge: challengeSchema,
  auth: authSchema,
  welcome: welcomeSchema,
  pending: pendingSchema,
  reject: rejectSchema,
  rpc: rpcSchema,
  rpc_result: rpcResultSchema,
  event: eventSchema,
  ping: pingSchema,
  pong: pongSchema,
  req: reqSchema,
  res: resSchema,
  data: dataSchema,
  end: endSchema,
  reset: resetSchema,
  window: windowSchema,
  ws_msg: wsMsgSchema,
  ws_close: wsCloseSchema,
} as const satisfies Record<MessageType, z.ZodType>

/** What the encoder accepts: a message, minus nothing — `t` is part of it. */
export type FrameHeader = TunnelMessage

/** Header pairs as they cross the wire: names lower-cased, duplicates kept in order. */
export type HeaderPairs = Array<[string, string]>
