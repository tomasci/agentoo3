// Ed25519 identities and the strings that get signed with them.
//
// Keys are `node:crypto` KeyObjects. On the wire a public key is its raw 32
// bytes in base64url, and a signature is its 64 bytes in base64url. The
// fingerprint of a key is base64url(sha256(raw public key)): short, stable, and
// computed from the key itself, so nobody can claim one they do not hold.
//
// Everything here that reads untrusted input (a key off the wire, a signature)
// either throws `IdentityError` (key imports, documented per function) or
// answers `false` (`verifyMessage`); nothing returns a half-valid value.

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from 'node:crypto'
import { IdentityError } from './errors'
import { ED25519_KEY_BYTES, ED25519_SIGNATURE_BYTES, HUB_ID_PATTERN, NONCE_BYTES } from './protocol'

export interface Identity {
  privateKey: KeyObject
  publicKey: KeyObject
}

/** Prefixes of the fixed-size DER wrappers around a raw Ed25519 key (RFC 8410). */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

const BASE64URL = /^[A-Za-z0-9_-]*$/

// --- base64url --------------------------------------------------------------------------

export function encodeBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url')
}

/**
 * Strict base64url: only the alphabet, and only the canonical spelling of the
 * bytes, so one value has one string. `Buffer.from` alone ignores stray
 * characters, which would let two different wire strings name the same key.
 * Returns null for anything else, or for the wrong length when one is given.
 */
export function decodeBase64Url(text: string, expectedLength?: number): Uint8Array | null {
  if (!BASE64URL.test(text)) return null
  const bytes = new Uint8Array(Buffer.from(text, 'base64url'))
  if (encodeBase64Url(bytes) !== text) return null
  if (expectedLength !== undefined && bytes.byteLength !== expectedLength) return null
  return bytes
}

// --- keys -------------------------------------------------------------------------------

function requireEd25519(key: KeyObject): KeyObject {
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new IdentityError(`expected an Ed25519 key, got ${key.asymmetricKeyType ?? key.type}`)
  }
  return key
}

export function generateIdentity(): Identity {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return { publicKey, privateKey }
}

/** The 32 raw bytes of a public key. */
export function exportPublicKeyRaw(key: KeyObject): Uint8Array {
  const der = requireEd25519(key).export({ format: 'der', type: 'spki' })
  return new Uint8Array(der.subarray(SPKI_PREFIX.length))
}

/** Throws `IdentityError` unless `raw` is exactly 32 bytes. */
export function importPublicKeyRaw(raw: Uint8Array): KeyObject {
  if (raw.byteLength !== ED25519_KEY_BYTES) {
    throw new IdentityError(`a raw Ed25519 public key is ${ED25519_KEY_BYTES} bytes`)
  }
  try {
    return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
  } catch (cause) {
    throw new IdentityError(`not a usable Ed25519 public key: ${String(cause)}`)
  }
}

/** The 32-byte seed of a private key. Treat it as the secret it is. */
export function exportPrivateKeyRaw(key: KeyObject): Uint8Array {
  const der = requireEd25519(key).export({ format: 'der', type: 'pkcs8' })
  return new Uint8Array(der.subarray(PKCS8_PREFIX.length))
}

/** Rebuilds an identity from a 32-byte seed. Throws `IdentityError` otherwise. */
export function importPrivateKeyRaw(seed: Uint8Array): Identity {
  if (seed.byteLength !== ED25519_KEY_BYTES) {
    throw new IdentityError(`a raw Ed25519 private key is ${ED25519_KEY_BYTES} bytes`)
  }
  try {
    const privateKey = createPrivateKey({
      key: Buffer.concat([PKCS8_PREFIX, seed]),
      format: 'der',
      type: 'pkcs8',
    })
    return { privateKey, publicKey: createPublicKey(privateKey) }
  } catch (cause) {
    throw new IdentityError(`not a usable Ed25519 private key: ${String(cause)}`)
  }
}

export function exportPublicKeyPem(key: KeyObject): string {
  return String(requireEd25519(key).export({ format: 'pem', type: 'spki' }))
}

export function exportPrivateKeyPem(key: KeyObject): string {
  return String(requireEd25519(key).export({ format: 'pem', type: 'pkcs8' }))
}

export function exportPublicKeyDer(key: KeyObject): Uint8Array {
  return new Uint8Array(requireEd25519(key).export({ format: 'der', type: 'spki' }))
}

export function exportPrivateKeyDer(key: KeyObject): Uint8Array {
  return new Uint8Array(requireEd25519(key).export({ format: 'der', type: 'pkcs8' }))
}

/** Throws `IdentityError` for anything that is not a PEM/DER Ed25519 public key. */
export function importPublicKey(input: string | Uint8Array): KeyObject {
  try {
    const key =
      typeof input === 'string'
        ? createPublicKey({ key: input, format: 'pem' })
        : createPublicKey({ key: Buffer.from(input), format: 'der', type: 'spki' })
    return requireEd25519(key)
  } catch (cause) {
    if (cause instanceof IdentityError) throw cause
    throw new IdentityError(`not a usable public key: ${String(cause)}`)
  }
}

/** Throws `IdentityError` for anything that is not a PEM/DER Ed25519 private key. */
export function importPrivateKey(input: string | Uint8Array): Identity {
  try {
    const privateKey =
      typeof input === 'string'
        ? createPrivateKey({ key: input, format: 'pem' })
        : createPrivateKey({ key: Buffer.from(input), format: 'der', type: 'pkcs8' })
    requireEd25519(privateKey)
    return { privateKey, publicKey: createPublicKey(privateKey) }
  } catch (cause) {
    if (cause instanceof IdentityError) throw cause
    throw new IdentityError(`not a usable private key: ${String(cause)}`)
  }
}

/** A public key as it travels in `hello` and `challenge`: raw bytes, base64url. */
export function encodePublicKey(key: KeyObject): string {
  return encodeBase64Url(exportPublicKeyRaw(key))
}

/** The inverse of `encodePublicKey`; null for anything that is not a canonical key. */
export function decodePublicKey(text: string): KeyObject | null {
  const raw = decodeBase64Url(text, ED25519_KEY_BYTES)
  if (!raw) return null
  try {
    return importPublicKeyRaw(raw)
  } catch {
    return null
  }
}

/** base64url(sha256(raw public key)). Takes the key or its raw bytes. */
export function fingerprint(key: KeyObject | Uint8Array): string {
  const raw = key instanceof Uint8Array ? key : exportPublicKeyRaw(key)
  return createHash('sha256').update(raw).digest('base64url')
}

// --- signing ----------------------------------------------------------------------------

/** Signs a string (UTF-8) and returns the signature as base64url. */
export function signMessage(privateKey: KeyObject, message: string): string {
  return sign(null, Buffer.from(message, 'utf8'), requireEd25519(privateKey)).toString('base64url')
}

/** True only for a well-formed signature that verifies. Never throws. */
export function verifyMessage(publicKey: KeyObject, message: string, signature: string): boolean {
  const bytes = decodeBase64Url(signature, ED25519_SIGNATURE_BYTES)
  if (!bytes) return false
  try {
    return verify(null, Buffer.from(message, 'utf8'), publicKey, bytes)
  } catch {
    return false
  }
}

/** 32 random bytes, base64url. */
export function newNonce(): string {
  return randomBytes(NONCE_BYTES).toString('base64url')
}

export function isNonce(text: string): boolean {
  return decodeBase64Url(text, NONCE_BYTES) !== null
}

// --- the signed strings -----------------------------------------------------------------

const DOMAIN = 'agentoo-tunnel-v1'

/** Every part is spliced between `|` separators, so none may be able to hold one. */
function assertPart(name: string, value: string, pattern: RegExp): void {
  if (!pattern.test(value)) throw new IdentityError(`${name} is not a valid signed-message part`)
}

const TOKEN = /^[A-Za-z0-9_-]{1,128}$/

/** What the node signs to prove its key to this hub, for this challenge. */
export function nodeAuthMessage(parts: {
  hubId: string
  hubNonce: string
  nodeFingerprint: string
}): string {
  assertPart('hubId', parts.hubId, HUB_ID_PATTERN)
  assertPart('hubNonce', parts.hubNonce, TOKEN)
  assertPart('nodeFingerprint', parts.nodeFingerprint, TOKEN)
  return `${DOMAIN}|hub:${parts.hubId}|nonce:${parts.hubNonce}|node:${parts.nodeFingerprint}`
}

/** What the hub signs to prove its key to this node, for the node's nonce. */
export function hubAuthMessage(parts: {
  nodeFingerprint: string
  nodeNonce: string
  hubId: string
}): string {
  assertPart('nodeFingerprint', parts.nodeFingerprint, TOKEN)
  assertPart('nodeNonce', parts.nodeNonce, TOKEN)
  assertPart('hubId', parts.hubId, HUB_ID_PATTERN)
  return `${DOMAIN}|node:${parts.nodeFingerprint}|nonce:${parts.nodeNonce}|hub:${parts.hubId}`
}

// --- pairing ----------------------------------------------------------------------------

/**
 * `sha256(code ‖ raw public key)`, base64url: what a node sends to show it holds
 * the pairing code without sending the code. Bound to the key, so a hash
 * captured off the wire cannot be used to pair a different key.
 */
export function pairingCodeHash(code: string, rawPublicKey: Uint8Array): string {
  return createHash('sha256')
    .update(Buffer.from(code, 'utf8'))
    .update(rawPublicKey)
    .digest('base64url')
}

/** Constant-time check of a presented hash against a code and the key it came with. */
export function pairingCodeMatches(
  presentedHash: string,
  code: string,
  rawPublicKey: Uint8Array,
): boolean {
  const expected = Buffer.from(pairingCodeHash(code, rawPublicKey))
  const presented = Buffer.from(presentedHash)
  return presented.byteLength === expected.byteLength && timingSafeEqual(presented, expected)
}
