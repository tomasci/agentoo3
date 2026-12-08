// Ed25519 under Bun, key import/export, fingerprints, the signed strings and the
// pairing-code hash.

import { expect, test } from 'bun:test'
import {
  createHash,
  generateKeyPairSync,
  sign as nodeSign,
  verify as nodeVerify,
} from 'node:crypto'
import {
  decodeBase64Url,
  decodePublicKey,
  encodeBase64Url,
  encodePublicKey,
  exportPrivateKeyDer,
  exportPrivateKeyPem,
  exportPrivateKeyRaw,
  exportPublicKeyDer,
  exportPublicKeyPem,
  exportPublicKeyRaw,
  fingerprint,
  generateIdentity,
  hubAuthMessage,
  IdentityError,
  importPrivateKey,
  importPrivateKeyRaw,
  importPublicKey,
  importPublicKeyRaw,
  isNonce,
  newNonce,
  nodeAuthMessage,
  pairingCodeHash,
  pairingCodeMatches,
  signMessage,
  verifyMessage,
} from '../src/tunnel'

const hex = (text: string) => new Uint8Array(Buffer.from(text, 'hex'))
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')

// --- Bun 1.4 and Ed25519 ----------------------------------------------------------------

test('Bun 1.4 supports Ed25519 sign and verify through node:crypto', () => {
  expect(Bun.version.startsWith('1.')).toBe(true)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const message = Buffer.from('agentoo')
  const signature = nodeSign(null, message, privateKey)
  expect(signature.byteLength).toBe(64)
  expect(nodeVerify(null, message, publicKey, signature)).toBe(true)
  expect(nodeVerify(null, Buffer.from('agentoO'), publicKey, signature)).toBe(false)
  const flipped = Buffer.from(signature)
  flipped[10] = (flipped[10] ?? 0) ^ 1
  expect(nodeVerify(null, message, publicKey, flipped)).toBe(false)
})

test('signatures match the RFC 8032 test vectors', () => {
  const one = importPrivateKeyRaw(
    hex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'),
  )
  expect(toHex(exportPublicKeyRaw(one.publicKey))).toBe(
    'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
  )
  expect(toHex(decodeBase64Url(signMessage(one.privateKey, ''), 64) ?? new Uint8Array())).toBe(
    'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
  )
  const two = importPrivateKeyRaw(
    hex('4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb'),
  )
  expect(toHex(decodeBase64Url(signMessage(two.privateKey, 'r'), 64) ?? new Uint8Array())).toBe(
    '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00',
  )
})

// --- sign and verify --------------------------------------------------------------------

test('a signature verifies for its message and key only', () => {
  const a = generateIdentity()
  const b = generateIdentity()
  const signature = signMessage(a.privateKey, 'hello')
  expect(verifyMessage(a.publicKey, 'hello', signature)).toBe(true)
  expect(verifyMessage(a.publicKey, 'hellp', signature)).toBe(false)
  expect(verifyMessage(b.publicKey, 'hello', signature)).toBe(false)
})

test('verifyMessage answers false, never throws, for malformed signatures', () => {
  const { publicKey, privateKey } = generateIdentity()
  const good = signMessage(privateKey, 'm')
  for (const bad of [
    '',
    'not base64url!',
    'AAAA',
    good.slice(1),
    `${good}A`,
    `${good}==`,
    good.replace(/.$/, '!'),
  ]) {
    expect(verifyMessage(publicKey, 'm', bad), bad).toBe(false)
  }
  // Flipping any single bit of the signature breaks it.
  const bytes = decodeBase64Url(good, 64)
  if (!bytes) throw new Error('signature did not decode')
  for (let bit = 0; bit < 64 * 8; bit += 37) {
    const copy = bytes.slice()
    copy[bit >> 3] = (copy[bit >> 3] ?? 0) ^ (1 << (bit & 7))
    expect(verifyMessage(publicKey, 'm', encodeBase64Url(copy))).toBe(false)
  }
})

// --- import and export ------------------------------------------------------------------

test('raw keys are 32 bytes and round-trip', () => {
  const identity = generateIdentity()
  const rawPublic = exportPublicKeyRaw(identity.publicKey)
  const seed = exportPrivateKeyRaw(identity.privateKey)
  expect(rawPublic.byteLength).toBe(32)
  expect(seed.byteLength).toBe(32)

  const restored = importPrivateKeyRaw(seed)
  expect(toHex(exportPublicKeyRaw(restored.publicKey))).toBe(toHex(rawPublic))
  expect(
    verifyMessage(importPublicKeyRaw(rawPublic), 'x', signMessage(restored.privateKey, 'x')),
  ).toBe(true)
})

test('PEM and DER keys round-trip', () => {
  const identity = generateIdentity()
  const privatePem = exportPrivateKeyPem(identity.privateKey)
  const publicPem = exportPublicKeyPem(identity.publicKey)
  expect(privatePem).toContain('BEGIN PRIVATE KEY')
  expect(publicPem).toContain('BEGIN PUBLIC KEY')

  for (const restored of [
    importPrivateKey(privatePem),
    importPrivateKey(exportPrivateKeyDer(identity.privateKey)),
  ]) {
    expect(toHex(exportPublicKeyRaw(restored.publicKey))).toBe(
      toHex(exportPublicKeyRaw(identity.publicKey)),
    )
    expect(verifyMessage(identity.publicKey, 'm', signMessage(restored.privateKey, 'm'))).toBe(true)
  }
  for (const key of [
    importPublicKey(publicPem),
    importPublicKey(exportPublicKeyDer(identity.publicKey)),
  ]) {
    expect(toHex(exportPublicKeyRaw(key))).toBe(toHex(exportPublicKeyRaw(identity.publicKey)))
  }
})

test('imports reject anything that is not a usable Ed25519 key', () => {
  expect(() => importPublicKeyRaw(new Uint8Array(31))).toThrow(IdentityError)
  expect(() => importPublicKeyRaw(new Uint8Array(33))).toThrow(IdentityError)
  expect(() => importPrivateKeyRaw(new Uint8Array(16))).toThrow(IdentityError)
  expect(() =>
    importPublicKey('-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----'),
  ).toThrow(IdentityError)
  expect(() => importPrivateKey('not a key')).toThrow(IdentityError)
  expect(() => importPublicKey(new Uint8Array([1, 2, 3]))).toThrow(IdentityError)

  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const rsaPublicPem = String(rsa.publicKey.export({ type: 'spki', format: 'pem' }))
  const rsaPrivatePem = String(rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  expect(() => importPublicKey(rsaPublicPem)).toThrow(/Ed25519/)
  expect(() => importPrivateKey(rsaPrivatePem)).toThrow(/Ed25519/)
  expect(() => exportPublicKeyRaw(rsa.publicKey)).toThrow(IdentityError)
  expect(() => signMessage(rsa.privateKey, 'x')).toThrow(IdentityError)
})

test('a public key on the wire is canonical base64url of the raw bytes', () => {
  const { publicKey } = generateIdentity()
  const text = encodePublicKey(publicKey)
  expect(text).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(toHex(exportPublicKeyRaw(decodePublicKey(text) ?? publicKey))).toBe(
    toHex(exportPublicKeyRaw(publicKey)),
  )
  expect(decodePublicKey(`${text}=`)).toBeNull()
  expect(decodePublicKey(text.slice(1))).toBeNull()
  expect(decodePublicKey(`${text}A`)).toBeNull()
  expect(decodePublicKey('')).toBeNull()
  // The last character carries two padding bits. Flipping one gives a spelling
  // that decodes to the same 32 bytes, and it must still be refused: a key has
  // exactly one text form, or a registry keyed by it could hold it twice.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const flipped = alphabet[alphabet.indexOf(text.slice(-1)) ^ 1]
  const alias = `${text.slice(0, -1)}${flipped}`
  expect(Buffer.from(alias, 'base64url').equals(Buffer.from(text, 'base64url'))).toBe(true)
  expect(decodePublicKey(alias)).toBeNull()
})

test('base64url decoding is strict: one value, one spelling', () => {
  expect(decodeBase64Url('AQID')).toEqual(new Uint8Array([1, 2, 3]))
  expect(decodeBase64Url('AQID', 3)).toEqual(new Uint8Array([1, 2, 3]))
  expect(decodeBase64Url('AQID', 4)).toBeNull()
  expect(decodeBase64Url('AQID=')).toBeNull() // padding
  expect(decodeBase64Url('AQ+/')).toBeNull() // the other alphabet
  expect(decodeBase64Url('AQ ID')).toBeNull()
  expect(decodeBase64Url('AR')).toBeNull() // non-canonical trailing bits: 'AQ' is the spelling of [1]
  expect(decodeBase64Url('')).toEqual(new Uint8Array(0))
})

// --- fingerprint ------------------------------------------------------------------------

test('the fingerprint is base64url(sha256(raw public key))', () => {
  const { publicKey } = generateIdentity()
  const expected = createHash('sha256').update(exportPublicKeyRaw(publicKey)).digest('base64url')
  expect(fingerprint(publicKey)).toBe(expected)
  expect(fingerprint(exportPublicKeyRaw(publicKey))).toBe(expected)
  expect(fingerprint(publicKey)).toMatch(/^[A-Za-z0-9_-]{43}$/)
})

test('the fingerprint of a known key is stable', () => {
  const key = importPublicKeyRaw(
    hex('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'),
  )
  expect(fingerprint(key)).toBe('If4x36FUomFia_hUBG_SJxt77UtqvkWqWId-9H-XIbk')
})

test('different keys have different fingerprints', () => {
  expect(fingerprint(generateIdentity().publicKey)).not.toBe(
    fingerprint(generateIdentity().publicKey),
  )
})

// --- nonces -----------------------------------------------------------------------------

test('a nonce is 32 random bytes in base64url, fresh each time', () => {
  const seen = new Set<string>()
  for (let i = 0; i < 200; i++) {
    const nonce = newNonce()
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(decodeBase64Url(nonce)?.byteLength).toBe(32)
    expect(isNonce(nonce)).toBe(true)
    seen.add(nonce)
  }
  expect(seen.size).toBe(200)
  expect(isNonce('short')).toBe(false)
  expect(isNonce('')).toBe(false)
})

// --- signed messages --------------------------------------------------------------------

test('the signed strings are domain-separated and exactly as specified', () => {
  expect(nodeAuthMessage({ hubId: 'hub-1', hubNonce: 'HN', nodeFingerprint: 'FP' })).toBe(
    'agentoo-tunnel-v1|hub:hub-1|nonce:HN|node:FP',
  )
  expect(hubAuthMessage({ nodeFingerprint: 'FP', nodeNonce: 'NN', hubId: 'hub-1' })).toBe(
    'agentoo-tunnel-v1|node:FP|nonce:NN|hub:hub-1',
  )
})

test('what a node signs cannot pass as what a hub signs, even with the same values', () => {
  const { publicKey, privateKey } = generateIdentity()
  const nodeSigned = signMessage(
    privateKey,
    nodeAuthMessage({ hubId: 'h', hubNonce: 'X', nodeFingerprint: 'X' }),
  )
  expect(
    verifyMessage(
      publicKey,
      hubAuthMessage({ nodeFingerprint: 'X', nodeNonce: 'X', hubId: 'h' }),
      nodeSigned,
    ),
  ).toBe(false)
})

test('a part that could smuggle the separator is refused when the message is built', () => {
  expect(() => nodeAuthMessage({ hubId: 'a|b', hubNonce: 'n', nodeFingerprint: 'f' })).toThrow(
    IdentityError,
  )
  expect(() => nodeAuthMessage({ hubId: 'h', hubNonce: 'n|node:x', nodeFingerprint: 'f' })).toThrow(
    IdentityError,
  )
  expect(() => hubAuthMessage({ nodeFingerprint: 'f|x', nodeNonce: 'n', hubId: 'h' })).toThrow(
    IdentityError,
  )
  expect(() => hubAuthMessage({ nodeFingerprint: 'f', nodeNonce: '', hubId: 'h' })).toThrow(
    IdentityError,
  )
})

// --- pairing code hash ------------------------------------------------------------------

test('the pairing hash is sha256(code || raw public key), base64url', () => {
  const { publicKey } = generateIdentity()
  const raw = exportPublicKeyRaw(publicKey)
  const expected = createHash('sha256').update('K3M9-QX7P').update(raw).digest('base64url')
  expect(pairingCodeHash('K3M9-QX7P', raw)).toBe(expected)
})

test('the pairing hash of a known code and key is stable', () => {
  const raw = hex('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a')
  expect(pairingCodeHash('ABCD1234', raw)).toBe('wjhibNYfnZmWwxgMq9poI-FHR8e9Al2srm51izmKQUo')
})

test('the pairing hash is bound to the key and to the code', () => {
  const rawA = exportPublicKeyRaw(generateIdentity().publicKey)
  const rawB = exportPublicKeyRaw(generateIdentity().publicKey)
  expect(pairingCodeHash('CODE', rawA)).not.toBe(pairingCodeHash('CODE', rawB))
  expect(pairingCodeHash('CODE', rawA)).not.toBe(pairingCodeHash('CODF', rawA))
  expect(pairingCodeMatches(pairingCodeHash('CODE', rawA), 'CODE', rawA)).toBe(true)
  expect(pairingCodeMatches(pairingCodeHash('CODE', rawA), 'CODF', rawA)).toBe(false)
  expect(pairingCodeMatches(pairingCodeHash('CODE', rawA), 'CODE', rawB)).toBe(false)
  expect(pairingCodeMatches('short', 'CODE', rawA)).toBe(false)
  expect(pairingCodeMatches('', 'CODE', rawA)).toBe(false)
})
