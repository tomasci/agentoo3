// The tunnel handshake against a peer that lies: every way to tamper with a
// signature, a duplicate auth racing the registry lookup, a node claiming
// another node's identity, a hub that is not the pinned one, and messages that
// arrive in the wrong state or from the wrong side. Complements
// tunnel-handshake.test.ts, which covers the protocol's happy and documented
// failure paths.

import { describe, expect, test } from 'bun:test'
import {
  createMemoryTransportPair,
  encodeFrame,
  encodePublicKey,
  fingerprint,
  generateIdentity,
  type HubHandshakeOptions,
  hubAuthMessage,
  hubHandshake,
  type NodeHandshakeOptions,
  newNonce,
  nodeAuthMessage,
  nodeHandshake,
  runNodeHandshake,
  signMessage,
  type TunnelMessage,
} from '../src/tunnel'
import { FakeClock, settle } from './tunnel-harness'

const hubIdentity = generateIdentity()
const nodeIdentity = generateIdentity()
const victimIdentity = generateIdentity()
const nodeKey = encodePublicKey(nodeIdentity.publicKey)
const victimKey = encodePublicKey(victimIdentity.publicKey)

interface Seen {
  lookups: string[]
  unknown: string[]
  sent: TunnelMessage[]
}

function hub(over: Partial<HubHandshakeOptions> = {}, lookup?: (key: string) => Promise<unknown>) {
  const seen: Seen = { lookups: [], unknown: [], sent: [] }
  const registry = new Map([
    [nodeKey, { nodeId: 'node-attacker', revoked: false }],
    [victimKey, { nodeId: 'node-victim', revoked: false }],
  ])
  const machine = hubHandshake(
    {
      hubId: 'hub-1',
      hubIdentity,
      lookupNodeByKey: async (key) => {
        seen.lookups.push(key)
        if (lookup) await lookup(key)
        return registry.get(key) ?? null
      },
      onUnknownNode: (_hello, info) => {
        seen.unknown.push(info.fingerprint)
        return 'pending'
      },
      ...over,
    },
    (m) => seen.sent.push(m),
  )
  return { machine, seen }
}

const hello = (over: Partial<Record<string, unknown>> = {}) =>
  ({
    t: 'hello',
    protocol: 1,
    nodePublicKey: nodeKey,
    nodeFingerprint: fingerprint(nodeIdentity.publicKey),
    version: 'v',
    ref: 'r',
    hostname: 'h',
    ...over,
  }) as TunnelMessage

const challengeOf = (seen: Seen) => seen.sent.find((m) => m.t === 'challenge') as Extract<TunnelMessage, { t: 'challenge' }>

/** A correct auth for the challenge the hub sent, signed by `identity` over `fp`. */
function authFor(seen: Seen, identity = nodeIdentity, fp = fingerprint(nodeIdentity.publicKey)) {
  const c = challengeOf(seen)
  return {
    t: 'auth',
    signature: signMessage(identity.privateKey, nodeAuthMessage({ hubId: c.hubId, hubNonce: c.nonce, nodeFingerprint: fp })),
    nodeNonce: newNonce(),
  } as Extract<TunnelMessage, { t: 'auth' }>
}

// ========================================================== tampered auth ===

describe('a tampered node signature', () => {
  test('one bit flipped anywhere in the 64 signature bytes fails, and the registry is never asked', async () => {
    for (let byte = 0; byte < 64; byte++) {
      const { machine, seen } = hub()
      await machine.receive(hello())
      const auth = authFor(seen)
      const raw = Buffer.from(auth.signature, 'base64url')
      raw[byte] = (raw[byte] as number) ^ (1 << (byte % 8))
      await machine.receive({ ...auth, signature: raw.toString('base64url') })
      const outcome = await machine.outcome
      expect({ byte, kind: outcome.kind, code: (outcome as { code?: string }).code }).toEqual({
        byte,
        kind: 'failed',
        code: 'bad_signature',
      })
      expect(seen.lookups).toEqual([])
      expect(seen.sent.map((m) => m.t)).toEqual(['challenge', 'reject'])
    }
  })

  test.each([
    ['truncated to 63 bytes', (s: string) => Buffer.from(s, 'base64url').subarray(0, 63).toString('base64url')],
    ['extended to 65 bytes', (s: string) => Buffer.concat([Buffer.from(s, 'base64url'), Buffer.from([0])]).toString('base64url')],
    ['a non-canonical spelling of the same bytes', (s: string) => `${s.slice(0, -1)}${String.fromCharCode(s.charCodeAt(s.length - 1) + 1)}`],
    ['standard base64 instead of base64url', (s: string) => Buffer.from(s, 'base64url').toString('base64')],
    ['all zeroes', () => Buffer.alloc(64).toString('base64url')],
    ['the signature of the hello-time challenge of another session', () => ''],
  ])('%s fails without a lookup', async (_label, mutate) => {
    const { machine, seen } = hub()
    await machine.receive(hello())
    const auth = authFor(seen)
    let signature = mutate(auth.signature)
    if (signature === '') {
      // A different hub nonce: what a replay from an earlier session carries.
      signature = signMessage(
        nodeIdentity.privateKey,
        nodeAuthMessage({ hubId: 'hub-1', hubNonce: newNonce(), nodeFingerprint: fingerprint(nodeIdentity.publicKey) }),
      )
    }
    await machine.receive({ ...auth, signature })
    const outcome = await machine.outcome
    expect(outcome.kind).toBe('failed')
    expect(seen.lookups).toEqual([])
    expect(seen.sent.some((m) => m.t === 'welcome')).toBe(false)
  })
})

// ==================================================== a duplicate auth race ===

test('a second auth arriving while the first is being looked up fails the handshake, and no welcome follows the lookup', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const { machine, seen } = hub({}, () => gate)
  await machine.receive(hello())
  const auth = authFor(seen)
  const first = machine.receive(auth)
  await settle()
  expect(machine.state).toBe('deciding')
  await machine.receive(auth)
  release()
  await first
  const outcome = await machine.outcome
  expect(outcome).toMatchObject({ kind: 'failed', code: 'unexpected_message' })
  expect(seen.sent.map((m) => m.t)).toEqual(['challenge', 'reject'])
})

// ================================================ claiming another identity ===

describe("a node claiming another node's identity", () => {
  test.each([
    ["its own key, the victim's fingerprint in hello", () => hello({ nodeFingerprint: fingerprint(victimIdentity.publicKey) }), undefined, 'fingerprint_mismatch'],
    ["the victim's key and fingerprint, signed with its own key", () => hello({ nodePublicKey: victimKey, nodeFingerprint: fingerprint(victimIdentity.publicKey) }), 'own-over-victim', 'bad_signature'],
    ["its own key, signing over the victim's fingerprint", () => hello(), 'own-key-victim-fp', 'bad_signature'],
    ["the victim's key with no fingerprint claimed, signed with its own key", () => hello({ nodePublicKey: victimKey, nodeFingerprint: undefined }), 'own-over-victim', 'bad_signature'],
  ] as const)('%s: fails as %s, and the registry never sees the victim', async (_label, makeHello, signing, code) => {
    const { machine, seen } = hub()
    await machine.receive(makeHello())
    if (signing) {
      const fp = fingerprint(victimIdentity.publicKey)
      await machine.receive(authFor(seen, nodeIdentity, fp))
    }
    const outcome = await machine.outcome
    expect(outcome).toMatchObject({ kind: 'failed', code })
    expect(seen.lookups).toEqual([])
    expect(seen.unknown).toEqual([])
    expect(JSON.stringify(seen.sent)).not.toContain('node-victim')
  })
})

// ============================================================ pinned hubs ===

describe('a node pinned to its hub', () => {
  const pinned: NodeHandshakeOptions = {
    identity: nodeIdentity,
    version: 'v',
    ref: 'r',
    hostname: 'h',
    pinnedHub: { hubId: 'hub-1', publicKey: encodePublicKey(hubIdentity.publicKey) },
  }

  function nodeWith(options = pinned) {
    const sent: TunnelMessage[] = []
    const machine = nodeHandshake(options, (m) => sent.push(m))
    machine.start()
    return { machine, sent }
  }

  test('an impostor that replays the real hub id and key in its challenge cannot produce the welcome', async () => {
    const { machine, sent } = nodeWith()
    machine.receive({ t: 'challenge', hubId: 'hub-1', hubPublicKey: encodePublicKey(hubIdentity.publicKey), nonce: newNonce() })
    expect(sent.map((m) => m.t)).toEqual(['hello', 'auth'])
    const impostor = generateIdentity()
    const nodeNonce = (sent[1] as Extract<TunnelMessage, { t: 'auth' }>).nodeNonce
    machine.receive({
      t: 'welcome',
      nodeId: 'node-attacker',
      hubSignature: signMessage(impostor.privateKey, hubAuthMessage({ nodeFingerprint: fingerprint(nodeIdentity.publicKey), nodeNonce, hubId: 'hub-1' })),
      config: {},
      versionOk: true,
    })
    expect(await machine.outcome).toMatchObject({ kind: 'failed', code: 'bad_hub_signature' })
  })

  test('a different key under the right id, or the right key under another id, never gets an auth', async () => {
    for (const challenge of [
      { hubId: 'hub-1', hubPublicKey: encodePublicKey(generateIdentity().publicKey) },
      { hubId: 'hub-2', hubPublicKey: encodePublicKey(hubIdentity.publicKey) },
    ]) {
      const { machine, sent } = nodeWith()
      machine.receive({ t: 'challenge', ...challenge, nonce: newNonce() })
      expect(await machine.outcome).toMatchObject({ kind: 'failed', code: 'hub_mismatch' })
      expect(sent.map((m) => m.t)).toEqual(['hello'])
    }
  })
})

// ======================================== wrong state or wrong direction ===

describe('messages in the wrong state or from the wrong side', () => {
  const welcome = { t: 'welcome', nodeId: 'n', hubSignature: 'A'.repeat(86), config: {}, versionOk: true } as TunnelMessage
  const challenge = () => ({ t: 'challenge', hubId: 'hub-1', hubPublicKey: encodePublicKey(hubIdentity.publicKey), nonce: newNonce() }) as TunnelMessage

  test.each([
    ['welcome', welcome],
    ['challenge', challenge()],
    ['pending', { t: 'pending', requestId: 'x' } as TunnelMessage],
    ['ping', { t: 'ping' } as TunnelMessage],
    ['rpc', { t: 'rpc', id: 1, method: 'x' } as TunnelMessage],
  ])('the hub, before hello, refuses %s', async (_t, message) => {
    const { machine, seen } = hub()
    await machine.receive(message)
    expect(await machine.outcome).toMatchObject({ kind: 'failed', code: 'unexpected_message' })
    expect(seen.lookups).toEqual([])
  })

  test('the hub, after hello, refuses a second hello, a welcome and a challenge in place of auth', async () => {
    for (const message of [hello(), welcome, challenge()]) {
      const { machine, seen } = hub()
      await machine.receive(hello())
      await machine.receive(message)
      expect(await machine.outcome).toMatchObject({ kind: 'failed', code: 'unexpected_message' })
      expect(seen.lookups).toEqual([])
    }
  })

  test('the node refuses welcome and pending before its challenge, and a second challenge after it', async () => {
    for (const before of [welcome, { t: 'pending', requestId: 'x' } as TunnelMessage, hello(), { t: 'auth', signature: 'A'.repeat(86), nodeNonce: newNonce() } as TunnelMessage]) {
      const machine = nodeHandshake({ identity: nodeIdentity, version: 'v', ref: 'r', hostname: 'h' }, () => {})
      machine.start()
      machine.receive(before)
      expect(await machine.outcome).toMatchObject({ kind: 'failed', code: 'unexpected_message' })
    }
    const sent: TunnelMessage[] = []
    const machine = nodeHandshake({ identity: nodeIdentity, version: 'v', ref: 'r', hostname: 'h' }, (m) => sent.push(m))
    machine.start()
    machine.receive(challenge())
    machine.receive(challenge())
    expect(await machine.outcome).toMatchObject({ kind: 'failed', code: 'unexpected_message' })
    expect(sent.filter((m) => m.t === 'auth')).toHaveLength(1)
  })

  test('over a transport: a welcome the hub sends before the node has even said hello fails the node', async () => {
    const [nodeEnd, hubEnd] = createMemoryTransportPair()
    hubEnd.send(encodeFrame(welcome as never))
    await settle()
    const clock = new FakeClock()
    const outcome = await runNodeHandshake(nodeEnd, {
      identity: nodeIdentity,
      version: 'v',
      ref: 'r',
      hostname: 'h',
      clock,
    })
    expect(outcome).toMatchObject({ kind: 'failed', code: 'unexpected_message' })
  })
})
