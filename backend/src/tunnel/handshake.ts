// The handshake, as two small state machines — one per side — and a runner that
// drives each over a `FrameTransport`.
//
//   node → hub   hello      { protocol, nodePublicKey, … }
//   hub  → node  challenge  { hubId, hubPublicKey, nonce }
//   node → hub   auth       { signature, nodeNonce }
//   hub  → node  welcome | pending | reject
//
// Both sides prove a key, and each proof is bound to the other side's fresh
// nonce, so a captured `auth` or `welcome` is worthless on another connection:
//
//   node signs   agentoo-tunnel-v1|hub:<hubId>|nonce:<hubNonce>|node:<fingerprint>
//   hub signs    agentoo-tunnel-v1|node:<fingerprint>|nonce:<nodeNonce>|hub:<hubId>
//
// The hub verifies the node's signature before it asks anything of its
// callbacks, so only a holder of the key can create a pairing request for it.
// The fingerprint in both strings is computed from the key each side received,
// never taken from a field, which is what makes "my key, someone else's
// fingerprint" fail as a bad signature.
//
// The signatures do not bind the WebSocket connection itself: they stop
// impersonation and replay, not an on-path relay that forwards every frame. The
// tailnet's own encryption is what keeps the link private.
//
// A node can only authenticate the hub if it already knows the hub's key
// (`pinnedHub`); on first contact it takes the key from the challenge, reports
// it in the outcome so the caller can store it, and a `welcome` is the proof
// the challenge's key really is the hub's. `pending` and `reject` carry no hub
// signature, so those outcomes say `hubVerified: false`.

import type { KeyObject } from 'node:crypto'
import { randomBytes } from 'node:crypto'
import { type Clock, systemClock, type TunnelLog } from './clock'
import { decodeMessage, encodeFrame } from './codec'
import { IdentityError } from './errors'
import {
  decodePublicKey,
  encodePublicKey,
  fingerprint,
  hubAuthMessage,
  type Identity,
  isNonce,
  newNonce,
  nodeAuthMessage,
  signMessage,
  verifyMessage,
} from './identity'
import {
  CloseCode,
  HANDSHAKE_TIMEOUT_MS,
  type HelloMsg,
  HUB_ID_PATTERN,
  PROTOCOL_VERSION,
  RejectReason,
  type TunnelMessage,
} from './protocol'
import type { FrameTransport } from './transport'

type MaybePromise<T> = T | Promise<T>

export type HandshakeFailure =
  | 'timeout'
  | 'closed'
  | 'bad_frame'
  | 'unexpected_message'
  | 'unsupported_protocol'
  | 'bad_hello'
  | 'bad_challenge'
  | 'fingerprint_mismatch'
  | 'bad_signature'
  | 'hub_mismatch'
  | 'bad_hub_signature'
  | 'internal_error'

// --- the hub side -----------------------------------------------------------------------

export interface HubHandshakeOptions {
  hubId: string
  /** The hub's key pair; the private half signs the `welcome`. */
  hubIdentity: Identity
  /** `publicKey` is the node's raw key in base64url, canonical. A rejection or
   * throw is treated as the registry being unavailable, not as "unknown". */
  lookupNodeByKey(publicKey: string): MaybePromise<{ nodeId: string; revoked: boolean } | null>
  /** Asked only for a node whose key proved itself and is not registered. The
   * `requestId` is what a `pending` carries, so a later phase can store it here. */
  onUnknownNode(
    hello: HelloMsg,
    info: { fingerprint: string; requestId: string },
  ): MaybePromise<'pending' | 'reject'>
  /** What goes in `welcome`. Default: empty config, version ok. */
  welcome?(
    node: { nodeId: string; fingerprint: string },
    hello: HelloMsg,
  ): MaybePromise<{ config?: Record<string, unknown>; versionOk?: boolean }>
  newRequestId?: () => string
  log?: TunnelLog
}

export type HubOutcome =
  | { kind: 'welcome'; nodeId: string; fingerprint: string; hello: HelloMsg }
  | { kind: 'pending'; requestId: string; fingerprint: string; hello: HelloMsg }
  | { kind: 'rejected'; reason: string; fingerprint: string; hello: HelloMsg }
  | { kind: 'failed'; code: HandshakeFailure; message: string }

export type HubHandshakeState = 'await_hello' | 'await_auth' | 'deciding' | 'done'

export interface HubHandshake {
  readonly state: HubHandshakeState
  /** Settles once, never rejects. `failed` means the link should be dropped. */
  readonly outcome: Promise<HubOutcome>
  /** Feeds one decoded message. Never rejects. */
  receive(message: TunnelMessage): Promise<void>
  /** Ends the handshake as failed; with `notifyPeer` the node is sent a `reject` first. */
  abort(code: HandshakeFailure, message: string, notifyPeer?: boolean): void
}

export function hubHandshake(
  options: HubHandshakeOptions,
  send: (message: TunnelMessage) => void,
): HubHandshake {
  // Caught here, at setup, not on the first connection: an id with a separator
  // in it could never be signed for, and every node would be turned away.
  if (!HUB_ID_PATTERN.test(options.hubId)) {
    throw new IdentityError('hubId must be 1-128 characters of A-Z a-z 0-9 _ . : -')
  }
  const log = options.log ?? {}
  let state: HubHandshakeState = 'await_hello'
  const isState = (candidate: HubHandshakeState): boolean => state === candidate

  let settle!: (outcome: HubOutcome) => void
  const outcome = new Promise<HubOutcome>((resolve) => {
    settle = resolve
  })

  let hello: HelloMsg | undefined
  let nodeKey: KeyObject | undefined
  let nodeKeyText = ''
  let nodeFingerprint = ''
  let hubNonce = ''

  const finish = (result: HubOutcome): void => {
    if (isState('done')) return
    state = 'done'
    settle(result)
  }

  const trySend = (message: TunnelMessage): boolean => {
    try {
      send(message)
      return true
    } catch (error) {
      log.warn?.('handshake send failed', { error: String(error) })
      return false
    }
  }

  const abort = (code: HandshakeFailure, message: string, notifyPeer = false): void => {
    if (isState('done')) return
    if (notifyPeer) trySend({ t: 'reject', reason: code })
    finish({ kind: 'failed', code, message })
  }

  const onHello = (msg: HelloMsg): void => {
    if (msg.protocol !== PROTOCOL_VERSION) {
      abort('unsupported_protocol', `protocol ${msg.protocol} is not supported`, true)
      return
    }
    const key = decodePublicKey(msg.nodePublicKey)
    if (!key) {
      abort('bad_hello', 'nodePublicKey is not a canonical Ed25519 public key', true)
      return
    }
    const computed = fingerprint(key)
    if (msg.nodeFingerprint !== undefined && msg.nodeFingerprint !== computed) {
      abort('fingerprint_mismatch', "the claimed fingerprint is not the key's fingerprint", true)
      return
    }
    hello = msg
    nodeKey = key
    nodeKeyText = encodePublicKey(key)
    nodeFingerprint = computed
    hubNonce = newNonce()
    state = 'await_auth'
    if (
      !trySend({
        t: 'challenge',
        hubId: options.hubId,
        hubPublicKey: encodePublicKey(options.hubIdentity.publicKey),
        nonce: hubNonce,
      })
    ) {
      abort('internal_error', 'could not send the challenge')
    }
  }

  const onAuth = async (nodeNonce: string, signature: string): Promise<void> => {
    if (!hello || !nodeKey) return abort('internal_error', 'auth before hello')
    if (!isNonce(nodeNonce)) return abort('bad_hello', 'nodeNonce is not 32 bytes', true)
    const expected = nodeAuthMessage({ hubId: options.hubId, hubNonce, nodeFingerprint })
    if (!verifyMessage(nodeKey, expected, signature)) {
      return abort('bad_signature', "the node's signature does not verify", true)
    }
    state = 'deciding'

    const known = await options.lookupNodeByKey(nodeKeyText)
    if (!isState('deciding')) return

    if (known === null) {
      const requestId = (options.newRequestId ?? defaultRequestId)()
      const decision = await options.onUnknownNode(hello, {
        fingerprint: nodeFingerprint,
        requestId,
      })
      if (!isState('deciding')) return
      if (decision === 'pending') {
        if (!trySend({ t: 'pending', requestId })) return abort('internal_error', 'send failed')
        finish({ kind: 'pending', requestId, fingerprint: nodeFingerprint, hello })
        return
      }
      if (!trySend({ t: 'reject', reason: RejectReason.UnknownNode })) {
        return abort('internal_error', 'send failed')
      }
      finish({
        kind: 'rejected',
        reason: RejectReason.UnknownNode,
        fingerprint: nodeFingerprint,
        hello,
      })
      return
    }

    if (known.revoked) {
      if (!trySend({ t: 'reject', reason: RejectReason.Revoked })) {
        return abort('internal_error', 'send failed')
      }
      finish({
        kind: 'rejected',
        reason: RejectReason.Revoked,
        fingerprint: nodeFingerprint,
        hello,
      })
      return
    }

    const extra = await options.welcome?.(
      { nodeId: known.nodeId, fingerprint: nodeFingerprint },
      hello,
    )
    if (!isState('deciding')) return
    const sent = trySend({
      t: 'welcome',
      nodeId: known.nodeId,
      hubSignature: signMessage(
        options.hubIdentity.privateKey,
        hubAuthMessage({ nodeFingerprint, nodeNonce, hubId: options.hubId }),
      ),
      config: extra?.config ?? {},
      versionOk: extra?.versionOk ?? true,
    })
    if (!sent) return abort('internal_error', 'send failed')
    finish({ kind: 'welcome', nodeId: known.nodeId, fingerprint: nodeFingerprint, hello })
  }

  const receive = async (message: TunnelMessage): Promise<void> => {
    try {
      if (isState('done')) return
      if (isState('await_hello') && message.t === 'hello') return onHello(message)
      if (isState('await_auth') && message.t === 'auth') {
        return await onAuth(message.nodeNonce, message.signature)
      }
      abort('unexpected_message', `${message.t} is not expected in state ${state}`, true)
    } catch (error) {
      // A callback threw: the registry or the pairing store is down. Say so
      // without saying what, and let the node try again later.
      log.error?.('handshake callback failed', { error: String(error) })
      trySend({ t: 'reject', reason: RejectReason.Unavailable })
      abort('internal_error', 'a handshake callback failed')
    }
  }

  return {
    get state() {
      return state
    },
    outcome,
    receive,
    abort,
  }
}

const defaultRequestId = (): string => randomBytes(16).toString('base64url')

// --- the node side ----------------------------------------------------------------------

export interface NodeHandshakeOptions {
  identity: Identity
  version: string
  ref: string
  hostname: string
  /** Set while pairing; see `pairingCodeHash` in identity.ts. */
  pairingCodeHash?: string
  /** What the node already knows of its hub. Without it the first hub that
   * answers is accepted and reported in the outcome for the caller to store. */
  pinnedHub?: { hubId?: string; publicKey?: string }
  log?: TunnelLog
}

export type NodeOutcome =
  | {
      kind: 'welcome'
      nodeId: string
      config: Record<string, unknown>
      versionOk: boolean
      hubId: string
      hubPublicKey: string
      hubFingerprint: string
    }
  | { kind: 'pending'; requestId: string; hubId: string; hubPublicKey: string; hubVerified: false }
  | { kind: 'rejected'; reason: string; hubVerified: false }
  | { kind: 'failed'; code: HandshakeFailure; message: string }

export type NodeHandshakeState = 'idle' | 'await_challenge' | 'await_result' | 'done'

export interface NodeHandshake {
  readonly state: NodeHandshakeState
  readonly outcome: Promise<NodeOutcome>
  /** Sends `hello`. */
  start(): void
  receive(message: TunnelMessage): void
  abort(code: HandshakeFailure, message: string): void
}

export function nodeHandshake(
  options: NodeHandshakeOptions,
  send: (message: TunnelMessage) => void,
): NodeHandshake {
  const log = options.log ?? {}
  let state: NodeHandshakeState = 'idle'
  const isState = (candidate: NodeHandshakeState): boolean => state === candidate

  let settle!: (outcome: NodeOutcome) => void
  const outcome = new Promise<NodeOutcome>((resolve) => {
    settle = resolve
  })

  const ownFingerprint = fingerprint(options.identity.publicKey)
  let hubKey: KeyObject | undefined
  let hubKeyText = ''
  let hubId = ''
  let nodeNonce = ''

  const finish = (result: NodeOutcome): void => {
    if (isState('done')) return
    state = 'done'
    settle(result)
  }
  const abort = (code: HandshakeFailure, message: string): void =>
    finish({ kind: 'failed', code, message })

  const trySend = (message: TunnelMessage): boolean => {
    try {
      send(message)
      return true
    } catch (error) {
      log.warn?.('handshake send failed', { error: String(error) })
      return false
    }
  }

  const start = (): void => {
    if (!isState('idle')) return
    state = 'await_challenge'
    const sent = trySend({
      t: 'hello',
      protocol: PROTOCOL_VERSION,
      nodePublicKey: encodePublicKey(options.identity.publicKey),
      nodeFingerprint: ownFingerprint,
      ...(options.pairingCodeHash ? { pairingCodeHash: options.pairingCodeHash } : {}),
      version: options.version,
      ref: options.ref,
      hostname: options.hostname,
    })
    if (!sent) abort('internal_error', 'could not send hello')
  }

  const receive = (message: TunnelMessage): void => {
    try {
      if (isState('done')) return
      if (message.t === 'reject') {
        finish({ kind: 'rejected', reason: message.reason, hubVerified: false })
        return
      }

      if (isState('await_challenge') && message.t === 'challenge') {
        const key = decodePublicKey(message.hubPublicKey)
        if (!key || !isNonce(message.nonce)) {
          abort('bad_challenge', 'the challenge carries an unusable key or nonce')
          return
        }
        const keyText = encodePublicKey(key)
        const pin = options.pinnedHub
        if (
          (pin?.publicKey !== undefined && pin.publicKey !== keyText) ||
          (pin?.hubId !== undefined && pin.hubId !== message.hubId)
        ) {
          abort('hub_mismatch', 'this is not the hub this node is paired with')
          return
        }
        hubKey = key
        hubKeyText = keyText
        hubId = message.hubId
        nodeNonce = newNonce()
        state = 'await_result'
        const signature = signMessage(
          options.identity.privateKey,
          nodeAuthMessage({ hubId, hubNonce: message.nonce, nodeFingerprint: ownFingerprint }),
        )
        if (!trySend({ t: 'auth', signature, nodeNonce }))
          abort('internal_error', 'could not send auth')
        return
      }

      if (isState('await_result') && hubKey) {
        if (message.t === 'welcome') {
          const proof = hubAuthMessage({ nodeFingerprint: ownFingerprint, nodeNonce, hubId })
          if (!verifyMessage(hubKey, proof, message.hubSignature)) {
            abort('bad_hub_signature', "the hub's signature does not verify")
            return
          }
          finish({
            kind: 'welcome',
            nodeId: message.nodeId,
            config: message.config,
            versionOk: message.versionOk,
            hubId,
            hubPublicKey: hubKeyText,
            hubFingerprint: fingerprint(hubKey),
          })
          return
        }
        if (message.t === 'pending') {
          finish({
            kind: 'pending',
            requestId: message.requestId,
            hubId,
            hubPublicKey: hubKeyText,
            hubVerified: false,
          })
          return
        }
      }
      abort('unexpected_message', `${message.t} is not expected in state ${state}`)
    } catch (error) {
      log.error?.('handshake failed', { error: String(error) })
      abort('internal_error', 'the handshake failed')
    }
  }

  return {
    get state() {
      return state
    },
    outcome,
    start,
    receive,
    abort,
  }
}

// --- runners ----------------------------------------------------------------------------

export interface HandshakeRunOptions {
  clock?: Clock
  /** The whole handshake, including the hub's callbacks. Default 10 s. */
  timeoutMs?: number
}

/**
 * Drives a hub handshake over a transport that has just been accepted. On
 * `welcome` the link is left open and the transport's frame handler is cleared:
 * build the `TunnelMux` over it straight away (frames that arrive first are
 * held for it). On any other outcome the transport is closed.
 */
export async function runHubHandshake(
  transport: FrameTransport,
  options: HubHandshakeOptions & HandshakeRunOptions,
): Promise<HubOutcome> {
  const machine = hubHandshake(options, (message) => transport.send(encodeFrame(message)))
  const result = await drive(transport, options, {
    receive: (message) => void machine.receive(message),
    abort: (code, message, notifyPeer) => machine.abort(code, message, notifyPeer),
    outcome: machine.outcome,
    kickOff: () => {},
  })
  if (result.kind === 'welcome') return result
  if (result.kind === 'pending') transport.close(CloseCode.Normal, 'pending approval')
  else transport.close(CloseCode.PolicyViolation, closeReason(result))
  return result
}

/** The node's counterpart of `runHubHandshake`: sends `hello`, answers the
 * challenge, and returns what the hub decided. */
export async function runNodeHandshake(
  transport: FrameTransport,
  options: NodeHandshakeOptions & HandshakeRunOptions,
): Promise<NodeOutcome> {
  const machine = nodeHandshake(options, (message) => transport.send(encodeFrame(message)))
  const result = await drive(transport, options, {
    receive: (message) => machine.receive(message),
    abort: (code, message) => machine.abort(code, message),
    outcome: machine.outcome,
    kickOff: () => machine.start(),
  })
  if (result.kind === 'welcome') return result
  transport.close(
    result.kind === 'failed' ? CloseCode.ProtocolError : CloseCode.Normal,
    closeReason(result),
  )
  return result
}

function closeReason(result: { kind: string; reason?: string; code?: string }): string {
  return (result.reason ?? result.code ?? result.kind).slice(0, 100)
}

async function drive<T>(
  transport: FrameTransport,
  options: HandshakeRunOptions,
  machine: {
    receive(message: TunnelMessage): void
    abort(code: HandshakeFailure, message: string, notifyPeer?: boolean): void
    outcome: Promise<T>
    kickOff(): void
  },
): Promise<T> {
  const clock = options.clock ?? systemClock
  const timeoutMs = options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS

  transport.onFrame((frame) => {
    const decoded = decodeMessage(frame)
    if (decoded.ok) machine.receive(decoded.msg)
    else machine.abort('bad_frame', decoded.message, true)
  })
  transport.onClose(() => machine.abort('closed', 'the link closed during the handshake'))
  const timer = clock.setTimeout(
    () => machine.abort('timeout', `no result after ${timeoutMs} ms`, true),
    timeoutMs,
  )
  machine.kickOff()

  const result = await machine.outcome
  clock.clearTimeout(timer)
  // Whoever builds the mux next takes the link from here; until then, hold frames.
  transport.onFrame(null)
  return result
}
