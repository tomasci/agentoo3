// The handshake: both state machines driven message by message (so a test can
// tamper with a message in flight), and the runners over a real transport pair.

import { expect, test } from 'bun:test'
import {
  CloseCode,
  createMemoryTransportPair,
  decodeMessage,
  encodeFrame,
  encodePublicKey,
  exportPublicKeyRaw,
  fingerprint,
  generateIdentity,
  type HelloMsg,
  type HubHandshakeOptions,
  hubHandshake,
  IdentityError,
  type NodeHandshakeOptions,
  newNonce,
  nodeAuthMessage,
  nodeHandshake,
  pairingCodeHash,
  runHubHandshake,
  runNodeHandshake,
  signMessage,
  type TunnelMessage,
  TunnelMux,
} from '../src/tunnel'
import { FakeClock, settle } from './tunnel-harness'

const hubIdentity = generateIdentity()
const nodeIdentity = generateIdentity()
const nodeKey = encodePublicKey(nodeIdentity.publicKey)

type Registry = Map<string, { nodeId: string; revoked: boolean }>

function registryWith(...entries: Array<[string, { nodeId: string; revoked: boolean }]>): Registry {
  return new Map(entries)
}

interface Spies {
  lookups: string[]
  unknown: Array<{ hello: HelloMsg; fingerprint: string; requestId: string }>
}

function hubOptions(
  registry: Registry,
  spies: Spies,
  over: Partial<HubHandshakeOptions> = {},
): HubHandshakeOptions {
  return {
    hubId: 'hub-1',
    hubIdentity,
    lookupNodeByKey: async (key) => {
      spies.lookups.push(key)
      return registry.get(key) ?? null
    },
    onUnknownNode: (hello, info) => {
      spies.unknown.push({ hello, ...info })
      return 'pending'
    },
    newRequestId: () => 'req-fixed',
    ...over,
  }
}

function nodeOptions(over: Partial<NodeHandshakeOptions> = {}): NodeHandshakeOptions {
  return { identity: nodeIdentity, version: '1.5.188', ref: 'abc123', hostname: 'vps-2', ...over }
}

const newSpies = (): Spies => ({ lookups: [], unknown: [] })
const knownNode = () => registryWith([nodeKey, { nodeId: 'node-1', revoked: false }])

type Tamper = {
  toHub?: (message: TunnelMessage) => TunnelMessage | undefined
  toNode?: (message: TunnelMessage) => TunnelMessage | undefined
}

/** Wires a hub machine to a node machine, passing each message across. */
function session(
  hubOpts: HubHandshakeOptions,
  nodeOpts: NodeHandshakeOptions,
  tamper: Tamper = {},
) {
  const toHub: TunnelMessage[] = []
  const toNode: TunnelMessage[] = []
  const transcript = { toHub: [] as TunnelMessage[], toNode: [] as TunnelMessage[] }
  const hub = hubHandshake(hubOpts, (m) => {
    transcript.toNode.push(m)
    toNode.push(m)
  })
  const node = nodeHandshake(nodeOpts, (m) => {
    transcript.toHub.push(m)
    toHub.push(m)
  })
  const pump = async (): Promise<void> => {
    node.start()
    for (let round = 0; round < 8; round++) {
      while (toHub.length) {
        const message = toHub.shift()
        const delivered = message && (tamper.toHub ? tamper.toHub(message) : message)
        if (delivered) await hub.receive(delivered)
      }
      while (toNode.length) {
        const message = toNode.shift()
        const delivered = message && (tamper.toNode ? tamper.toNode(message) : message)
        if (delivered) node.receive(delivered)
      }
    }
  }
  return { hub, node, pump, transcript }
}

/** Runs the whole exchange and returns both outcomes. */
async function converse(
  hubOpts: HubHandshakeOptions,
  nodeOpts: NodeHandshakeOptions,
  tamper?: Tamper,
) {
  const s = session(hubOpts, nodeOpts, tamper)
  await s.pump()
  // If one side is still waiting (the other gave up), end it so its outcome settles.
  s.hub.abort('closed', 'peer gone')
  s.node.abort('closed', 'peer gone')
  return { hub: await s.hub.outcome, node: await s.node.outcome, transcript: s.transcript }
}

const flip = (text: string): string =>
  `${text.slice(0, 5)}${text[5] === 'A' ? 'B' : 'A'}${text.slice(6)}`

// --- a known node ---------------------------------------------------------------------------

test('a known node is welcomed, and each side learns what it should', async () => {
  const spies = newSpies()
  const { hub, node } = await converse(
    hubOptions(knownNode(), spies, {
      welcome: (n) => ({ config: { greeting: `hi ${n.nodeId}` }, versionOk: false }),
    }),
    nodeOptions(),
  )
  expect(hub).toMatchObject({
    kind: 'welcome',
    nodeId: 'node-1',
    fingerprint: fingerprint(nodeIdentity.publicKey),
  })
  expect(hub.kind === 'welcome' && hub.hello).toMatchObject({
    protocol: 1,
    version: '1.5.188',
    ref: 'abc123',
    hostname: 'vps-2',
    nodePublicKey: nodeKey,
  })
  expect(node).toEqual({
    kind: 'welcome',
    nodeId: 'node-1',
    config: { greeting: 'hi node-1' },
    versionOk: false,
    hubId: 'hub-1',
    hubPublicKey: encodePublicKey(hubIdentity.publicKey),
    hubFingerprint: fingerprint(hubIdentity.publicKey),
  })
  expect(spies.lookups).toEqual([nodeKey])
  expect(spies.unknown).toEqual([])
})

test('the default welcome has an empty config and a version that is ok', async () => {
  const { node } = await converse(hubOptions(knownNode(), newSpies()), nodeOptions())
  expect(node).toMatchObject({ kind: 'welcome', config: {}, versionOk: true })
})

test('the messages are the documented ones, in order', async () => {
  const { transcript } = await converse(hubOptions(knownNode(), newSpies()), nodeOptions())
  expect(transcript.toHub.map((m) => m.t)).toEqual(['hello', 'auth'])
  expect(transcript.toNode.map((m) => m.t)).toEqual(['challenge', 'welcome'])
  const challenge = transcript.toNode[0]
  expect(challenge).toMatchObject({
    t: 'challenge',
    hubId: 'hub-1',
    hubPublicKey: encodePublicKey(hubIdentity.publicKey),
  })
  const auth = transcript.toHub[1]
  expect(auth?.t === 'auth' && auth.nodeNonce).toMatch(/^[A-Za-z0-9_-]{43}$/)
})

test('the node signs the exact string the protocol specifies', async () => {
  const { transcript } = await converse(hubOptions(knownNode(), newSpies()), nodeOptions())
  const challenge = transcript.toNode[0]
  const auth = transcript.toHub[1]
  if (challenge?.t !== 'challenge' || auth?.t !== 'auth') throw new Error('unexpected transcript')
  const message = `agentoo-tunnel-v1|hub:hub-1|nonce:${challenge.nonce}|node:${fingerprint(nodeIdentity.publicKey)}`
  const { verifyMessage } = await import('../src/tunnel')
  expect(verifyMessage(nodeIdentity.publicKey, message, auth.signature)).toBe(true)
  const welcome = transcript.toNode[1]
  if (welcome?.t !== 'welcome') throw new Error('no welcome')
  const hubMessage = `agentoo-tunnel-v1|node:${fingerprint(nodeIdentity.publicKey)}|nonce:${auth.nodeNonce}|hub:hub-1`
  expect(verifyMessage(hubIdentity.publicKey, hubMessage, welcome.hubSignature)).toBe(true)
})

// --- unknown, revoked, unavailable ---------------------------------------------------------

test('an unknown node is passed to onUnknownNode and gets pending', async () => {
  const spies = newSpies()
  const code = pairingCodeHash('K3M9-QX7P', exportPublicKeyRaw(nodeIdentity.publicKey))
  const { hub, node } = await converse(
    hubOptions(registryWith(), spies),
    nodeOptions({ pairingCodeHash: code }),
  )
  expect(node).toMatchObject({
    kind: 'pending',
    requestId: 'req-fixed',
    hubId: 'hub-1',
    hubVerified: false,
  })
  expect(hub).toMatchObject({ kind: 'pending', requestId: 'req-fixed' })
  expect(spies.unknown).toHaveLength(1)
  expect(spies.unknown[0]).toMatchObject({
    fingerprint: fingerprint(nodeIdentity.publicKey),
    requestId: 'req-fixed',
    hello: { hostname: 'vps-2', pairingCodeHash: code },
  })
})

test('an unknown node the callback rejects gets reject', async () => {
  const spies = newSpies()
  const { hub, node } = await converse(
    hubOptions(registryWith(), spies, { onUnknownNode: async (): Promise<'reject'> => 'reject' }),
    nodeOptions(),
  )
  expect(node).toEqual({ kind: 'rejected', reason: 'unknown_node', hubVerified: false })
  expect(hub).toMatchObject({ kind: 'rejected', reason: 'unknown_node' })
})

test('a revoked node is rejected without being welcomed', async () => {
  const spies = newSpies()
  const registry = registryWith([nodeKey, { nodeId: 'node-1', revoked: true }])
  const { hub, node } = await converse(hubOptions(registry, spies), nodeOptions())
  expect(node).toEqual({ kind: 'rejected', reason: 'revoked', hubVerified: false })
  expect(hub).toMatchObject({ kind: 'rejected', reason: 'revoked' })
  expect(spies.unknown).toEqual([])
})

test('a registry that throws is reported as unavailable, without its error text', async () => {
  const { hub, node, transcript } = await converse(
    hubOptions(registryWith(), newSpies(), {
      lookupNodeByKey: async () => {
        throw new Error('connection to postgres at 10.0.0.5 refused')
      },
    }),
    nodeOptions(),
  )
  expect(hub).toMatchObject({ kind: 'failed', code: 'internal_error' })
  expect(node).toEqual({ kind: 'rejected', reason: 'unavailable', hubVerified: false })
  expect(JSON.stringify(transcript)).not.toContain('postgres')
})

test('onUnknownNode throwing is treated the same way', async () => {
  const { hub, node } = await converse(
    hubOptions(registryWith(), newSpies(), {
      onUnknownNode: () => {
        throw new Error('pairing store down')
      },
    }),
    nodeOptions(),
  )
  expect(hub).toMatchObject({ kind: 'failed', code: 'internal_error' })
  expect(node).toMatchObject({ kind: 'rejected', reason: 'unavailable' })
})

test('the hub looks a node up only after its key has proved itself', async () => {
  const spies = newSpies()
  const { hub } = await converse(hubOptions(registryWith(), spies), nodeOptions(), {
    toHub: (m) => (m.t === 'auth' ? { ...m, signature: flip(m.signature) } : m),
  })
  expect(hub).toMatchObject({ kind: 'failed', code: 'bad_signature' })
  expect(spies.lookups).toEqual([])
  expect(spies.unknown).toEqual([])
})

// --- the attacks ----------------------------------------------------------------------------

test('a tampered node signature is rejected', async () => {
  const spies = newSpies()
  const { hub, node } = await converse(hubOptions(knownNode(), spies), nodeOptions(), {
    toHub: (m) => (m.t === 'auth' ? { ...m, signature: flip(m.signature) } : m),
  })
  expect(hub).toMatchObject({ kind: 'failed', code: 'bad_signature' })
  expect(node).toMatchObject({ kind: 'rejected', reason: 'bad_signature' })
})

test("a node claiming someone else's key fails: it cannot sign for it", async () => {
  const victim = generateIdentity()
  const { hub } = await converse(hubOptions(knownNode(), newSpies()), nodeOptions(), {
    // The attacker swaps the victim's public key into hello and keeps its own signature.
    toHub: (m) =>
      m.t === 'hello'
        ? { ...m, nodePublicKey: encodePublicKey(victim.publicKey), nodeFingerprint: undefined }
        : m,
  })
  expect(hub).toMatchObject({ kind: 'failed', code: 'bad_signature' })
})

test("a claimed fingerprint that is not the key's fingerprint is rejected", async () => {
  const other = fingerprint(generateIdentity().publicKey)
  const spies = newSpies()
  const { hub, node } = await converse(hubOptions(knownNode(), spies), nodeOptions(), {
    toHub: (m) => (m.t === 'hello' ? { ...m, nodeFingerprint: other } : m),
  })
  expect(hub).toMatchObject({ kind: 'failed', code: 'fingerprint_mismatch' })
  expect(node).toMatchObject({ kind: 'rejected', reason: 'fingerprint_mismatch' })
  expect(spies.lookups).toEqual([])
})

test("a signature over a different fingerprint than the key's is rejected", async () => {
  // A node that signs "node:<someone else's fingerprint>" proves nothing about its own key.
  const other = fingerprint(generateIdentity().publicKey)
  const spies = newSpies()
  const s = session(hubOptions(knownNode(), spies), nodeOptions(), {
    toHub: (m) => {
      if (m.t !== 'auth') return m
      const challenge = s.transcript.toNode[0]
      if (challenge?.t !== 'challenge') return m
      const forged = signMessage(
        nodeIdentity.privateKey,
        nodeAuthMessage({ hubId: 'hub-1', hubNonce: challenge.nonce, nodeFingerprint: other }),
      )
      return { ...m, signature: forged }
    },
  })
  await s.pump()
  expect(await s.hub.outcome).toMatchObject({ kind: 'failed', code: 'bad_signature' })
})

test('a node key that is not a canonical 32-byte Ed25519 key is refused', async () => {
  for (const bad of ['AAAA', `${nodeKey}A`, `${nodeKey}=`, nodeKey.slice(1)]) {
    const { hub } = await converse(hubOptions(knownNode(), newSpies()), nodeOptions(), {
      toHub: (m) =>
        m.t === 'hello' ? { ...m, nodePublicKey: bad, nodeFingerprint: undefined } : m,
    })
    expect(hub, bad).toMatchObject({ kind: 'failed', code: 'bad_hello' })
  }
})

test('a replayed nonce fails: an auth captured from one session is worthless in the next', async () => {
  const spies = newSpies()
  const first = await converse(hubOptions(knownNode(), spies), nodeOptions())
  expect(first.hub.kind).toBe('welcome')
  const recordedHello = first.transcript.toHub[0]
  const recordedAuth = first.transcript.toHub[1]
  if (recordedHello?.t !== 'hello' || recordedAuth?.t !== 'auth') throw new Error('no transcript')

  // A fresh hub connection gets a fresh nonce; replay hello then the old auth.
  const sent: TunnelMessage[] = []
  const hub = hubHandshake(hubOptions(knownNode(), spies), (m) => sent.push(m))
  await hub.receive(recordedHello)
  const challenge = sent[0]
  expect(challenge?.t).toBe('challenge')
  const firstChallenge = first.transcript.toNode[0]
  expect(
    challenge?.t === 'challenge' &&
      firstChallenge?.t === 'challenge' &&
      challenge.nonce !== firstChallenge.nonce,
  ).toBe(true)
  await hub.receive(recordedAuth)
  expect(await hub.outcome).toMatchObject({ kind: 'failed', code: 'bad_signature' })
  expect(sent[1]).toMatchObject({ t: 'reject', reason: 'bad_signature' })
})

test("a replayed welcome fails on the node: it is bound to that session's node nonce", async () => {
  const first = await converse(hubOptions(knownNode(), newSpies()), nodeOptions())
  const recordedWelcome = first.transcript.toNode[1]
  if (recordedWelcome?.t !== 'welcome') throw new Error('no welcome')

  const node = nodeHandshake(nodeOptions(), () => {})
  node.start()
  const challenge = first.transcript.toNode[0]
  if (challenge?.t !== 'challenge') throw new Error('no challenge')
  node.receive(challenge) // even the same challenge: the node's own nonce is new
  node.receive(recordedWelcome)
  expect(await node.outcome).toMatchObject({ kind: 'failed', code: 'bad_hub_signature' })
})

test('an auth made for another hub id does not pass this hub', async () => {
  // The node is talking to hub-B (its signature covers hub-B), the attacker relays it to hub-1.
  const toHubB: TunnelMessage[] = []
  const nodeForB = nodeHandshake(nodeOptions(), (m) => toHubB.push(m))
  nodeForB.start()
  nodeForB.receive({
    t: 'challenge',
    hubId: 'hub-B',
    hubPublicKey: encodePublicKey(generateIdentity().publicKey),
    nonce: newNonce(),
  })
  const hello = toHubB[0]
  const auth = toHubB[1]
  if (hello?.t !== 'hello' || auth?.t !== 'auth') throw new Error('no messages')

  const hub = hubHandshake(hubOptions(knownNode(), newSpies()), () => {})
  await hub.receive(hello)
  await hub.receive(auth)
  expect(await hub.outcome).toMatchObject({ kind: 'failed', code: 'bad_signature' })
})

test('a node pinned to a hub rejects a different hub key', async () => {
  const { node } = await converse(
    hubOptions(knownNode(), newSpies()),
    nodeOptions({ pinnedHub: { publicKey: encodePublicKey(generateIdentity().publicKey) } }),
  )
  expect(node).toMatchObject({ kind: 'failed', code: 'hub_mismatch' })
})

test('a node pinned to a hub id rejects a different hub id', async () => {
  const { node } = await converse(
    hubOptions(knownNode(), newSpies()),
    nodeOptions({ pinnedHub: { hubId: 'some-other-hub' } }),
  )
  expect(node).toMatchObject({ kind: 'failed', code: 'hub_mismatch' })
})

test('a node pinned to the right hub is welcomed', async () => {
  const { node } = await converse(
    hubOptions(knownNode(), newSpies()),
    nodeOptions({
      pinnedHub: { hubId: 'hub-1', publicKey: encodePublicKey(hubIdentity.publicKey) },
    }),
  )
  expect(node.kind).toBe('welcome')
})

test("a welcome signed by a key other than the challenge's is rejected", async () => {
  const impostor = generateIdentity()
  const { node } = await converse(hubOptions(knownNode(), newSpies()), nodeOptions(), {
    toNode: (m) => {
      if (m.t !== 'welcome') return m
      return {
        ...m,
        // Correct message, wrong signer.
        hubSignature: signMessage(impostor.privateKey, 'whatever'),
      }
    },
  })
  expect(node).toMatchObject({ kind: 'failed', code: 'bad_hub_signature' })
})

test('without a pin an impostor hub that holds its own key is accepted: the pin is what protects a paired node', async () => {
  const impostor = generateIdentity()
  const spiesForImpostor = newSpies()
  // The impostor runs a full hub of its own, so it can sign a valid welcome with its own key.
  const { node } = await converse(
    hubOptions(knownNode(), spiesForImpostor, { hubIdentity: impostor }),
    nodeOptions(),
  )
  expect(node.kind).toBe('welcome')
  expect(node.kind === 'welcome' && node.hubPublicKey).toBe(encodePublicKey(impostor.publicKey))
  // The caller can store that key as the pin; from then on the real hub is required.
  const pinned = await converse(
    hubOptions(knownNode(), newSpies(), { hubIdentity: impostor }),
    nodeOptions({ pinnedHub: { publicKey: encodePublicKey(hubIdentity.publicKey) } }),
  )
  expect(pinned.node).toMatchObject({ kind: 'failed', code: 'hub_mismatch' })
})

// --- protocol hygiene -------------------------------------------------------------------------

test('a protocol version the hub does not speak is refused with a reason', async () => {
  const { hub, node } = await converse(hubOptions(knownNode(), newSpies()), nodeOptions(), {
    toHub: (m) => (m.t === 'hello' ? { ...m, protocol: 2 } : m),
  })
  expect(hub).toMatchObject({ kind: 'failed', code: 'unsupported_protocol' })
  expect(node).toMatchObject({ kind: 'rejected', reason: 'unsupported_protocol' })
})

test('messages out of order fail the handshake', async () => {
  const hub = hubHandshake(hubOptions(knownNode(), newSpies()), () => {})
  await hub.receive({ t: 'auth', signature: 'x', nodeNonce: newNonce() })
  expect(await hub.outcome).toMatchObject({ kind: 'failed', code: 'unexpected_message' })

  const hub2 = hubHandshake(hubOptions(knownNode(), newSpies()), () => {})
  const hello = {
    t: 'hello',
    protocol: 1,
    nodePublicKey: nodeKey,
    version: 'v',
    ref: 'r',
    hostname: 'h',
  } as const
  await hub2.receive(hello)
  await hub2.receive(hello)
  expect(await hub2.outcome).toMatchObject({ kind: 'failed', code: 'unexpected_message' })

  const node = nodeHandshake(nodeOptions(), () => {})
  node.start()
  node.receive({ t: 'welcome', nodeId: 'n', hubSignature: 'x', config: {}, versionOk: true })
  expect(await node.outcome).toMatchObject({ kind: 'failed', code: 'unexpected_message' })
})

test('a nonce that is not 32 bytes is refused on both sides', async () => {
  const { node } = await converse(hubOptions(knownNode(), newSpies()), nodeOptions(), {
    toNode: (m) => (m.t === 'challenge' ? { ...m, nonce: 'AAAA' } : m),
  })
  expect(node).toMatchObject({ kind: 'failed', code: 'bad_challenge' })
  const { hub } = await converse(hubOptions(knownNode(), newSpies()), nodeOptions(), {
    toHub: (m) => (m.t === 'auth' ? { ...m, nodeNonce: 'AAAA' } : m),
  })
  expect(hub).toMatchObject({ kind: 'failed', code: 'bad_hello' })
})

test('the machines expose their state', async () => {
  const s = session(hubOptions(knownNode(), newSpies()), nodeOptions())
  expect([s.hub.state, s.node.state]).toEqual(['await_hello', 'idle'])
  await s.pump()
  expect([s.hub.state, s.node.state]).toEqual(['done', 'done'])
})

test('nothing after the outcome changes it', async () => {
  const s = session(hubOptions(knownNode(), newSpies()), nodeOptions())
  await s.pump()
  const before = await s.hub.outcome
  await s.hub.receive({ t: 'reject', reason: 'late' })
  s.hub.abort('timeout', 'late')
  expect(await s.hub.outcome).toBe(before)
})

// --- the runners over a transport -------------------------------------------------------------

async function runPair(
  registry: Registry,
  over: {
    hub?: Partial<HubHandshakeOptions>
    node?: Partial<NodeHandshakeOptions>
    clock?: FakeClock
  } = {},
) {
  const [hubTransport, nodeTransport] = createMemoryTransportPair()
  const spies = newSpies()
  const hubRun = runHubHandshake(hubTransport, {
    ...hubOptions(registry, spies, over.hub),
    clock: over.clock,
  })
  const nodeRun = runNodeHandshake(nodeTransport, { ...nodeOptions(over.node), clock: over.clock })
  const [hub, node] = await Promise.all([hubRun, nodeRun])
  return { hub, node, hubTransport, nodeTransport, spies }
}

test('over a transport: welcome leaves the link open, and a mux can take it over', async () => {
  const { hub, node, hubTransport, nodeTransport } = await runPair(knownNode())
  expect(hub.kind).toBe('welcome')
  expect(node.kind).toBe('welcome')
  expect(hubTransport.closed).toBe(false)

  const hubMux = new TunnelMux(hubTransport, { side: 'hub', heartbeat: false })
  const nodeMux = new TunnelMux(nodeTransport, { side: 'node', heartbeat: false })
  hubMux.handle('who', () => 'hub')
  nodeMux.handle('who', () => 'node')
  expect(await nodeMux.call('who')).toBe('hub')
  expect(await hubMux.call('who')).toBe('node')
})

test('a frame sent right after welcome is held for the mux, not lost in the gap', async () => {
  const { hubTransport, nodeTransport } = await runPair(knownNode())
  // The node builds its mux at once and calls; the hub takes its time.
  const nodeMux = new TunnelMux(nodeTransport, { side: 'node', heartbeat: false })
  const answer = nodeMux.call('late.bound')
  await settle(4)
  const hubMux = new TunnelMux(hubTransport, { side: 'hub', heartbeat: false })
  hubMux.handle('late.bound', () => 'got it')
  expect(await answer).toBe('got it')
})

test('over a transport: pending and reject close the link on both ends', async () => {
  const pending = await runPair(registryWith())
  expect(pending.hub.kind).toBe('pending')
  expect(pending.node.kind).toBe('pending')
  await settle()
  expect(pending.hubTransport.closed).toBe(true)
  expect(pending.nodeTransport.closed).toBe(true)

  const rejected = await runPair(registryWith(), { hub: { onUnknownNode: () => 'reject' } })
  expect(rejected.node).toMatchObject({ kind: 'rejected', reason: 'unknown_node' })
  await settle()
  expect(rejected.hubTransport.closed).toBe(true)
})

test('over a transport: a silent peer times the hub handshake out and the link is closed', async () => {
  const [hubTransport, nodeTransport] = createMemoryTransportPair()
  const clock = new FakeClock()
  let closedWith: number | undefined
  nodeTransport.onClose((code) => {
    closedWith = code
  })
  const run = runHubHandshake(hubTransport, { ...hubOptions(knownNode(), newSpies()), clock })
  await settle()
  clock.advance(9_999)
  await settle()
  expect(hubTransport.closed).toBe(false)
  clock.advance(1)
  const outcome = await run
  expect(outcome).toMatchObject({ kind: 'failed', code: 'timeout' })
  await settle()
  expect(closedWith).toBe(CloseCode.PolicyViolation)
  expect(clock.pendingTimers).toBe(0)
})

test('over a transport: a hub that never answers times the node handshake out', async () => {
  const [, nodeTransport] = createMemoryTransportPair()
  const clock = new FakeClock()
  const run = runNodeHandshake(nodeTransport, { ...nodeOptions(), clock, timeoutMs: 3000 })
  await settle()
  clock.advance(3000)
  expect(await run).toMatchObject({ kind: 'failed', code: 'timeout' })
  expect(nodeTransport.closed).toBe(true)
})

test('over a transport: a garbage frame fails the handshake and closes the link', async () => {
  const [hubTransport, nodeTransport] = createMemoryTransportPair()
  const run = runHubHandshake(hubTransport, hubOptions(knownNode(), newSpies()))
  nodeTransport.send(new Uint8Array([0xff, 0xff, 0xff, 0xff, 1, 2, 3]))
  expect(await run).toMatchObject({ kind: 'failed', code: 'bad_frame' })
  await settle()
  expect(nodeTransport.closed).toBe(true)
})

test('over a transport: a message of an unknown type during the handshake fails it', async () => {
  const [hubTransport, nodeTransport] = createMemoryTransportPair()
  const run = runHubHandshake(hubTransport, hubOptions(knownNode(), newSpies()))
  nodeTransport.send(encodeFrame({ t: 'ping' }))
  expect(await run).toMatchObject({ kind: 'failed', code: 'unexpected_message' })
})

test('over a transport: the link dropping mid-handshake ends it', async () => {
  const [hubTransport, nodeTransport] = createMemoryTransportPair()
  const run = runNodeHandshake(nodeTransport, nodeOptions())
  await settle()
  hubTransport.close(1001, 'going away')
  expect(await run).toMatchObject({ kind: 'failed', code: 'closed' })
})

test('over a transport: a hub callback that never returns is bounded by the timeout', async () => {
  const [hubTransport, nodeTransport] = createMemoryTransportPair()
  const clock = new FakeClock()
  const hubRun = runHubHandshake(hubTransport, {
    ...hubOptions(registryWith(), newSpies(), { lookupNodeByKey: () => new Promise(() => {}) }),
    clock,
  })
  const nodeRun = runNodeHandshake(nodeTransport, { ...nodeOptions(), clock, timeoutMs: 20_000 })
  await settle()
  clock.advance(10_000)
  expect(await hubRun).toMatchObject({ kind: 'failed', code: 'timeout' })
  expect(await nodeRun).toMatchObject({ kind: 'rejected', reason: 'timeout' })
})

test('the wire carries nothing secret: no private key bytes, no pairing code', async () => {
  const [hubTransport, nodeTransport] = createMemoryTransportPair()
  const wire: Uint8Array[] = []
  hubTransport.onSend = (f) => wire.push(f)
  nodeTransport.onSend = (f) => wire.push(f)
  const { exportPrivateKeyRaw } = await import('../src/tunnel')
  const code = 'K3M9-QX7P'
  const hash = pairingCodeHash(code, exportPublicKeyRaw(nodeIdentity.publicKey))
  await Promise.all([
    runHubHandshake(hubTransport, hubOptions(registryWith(), newSpies())),
    runNodeHandshake(nodeTransport, nodeOptions({ pairingCodeHash: hash })),
  ])
  const text = wire.map((f) => Buffer.from(f).toString('latin1')).join('\n')
  expect(text).not.toContain(code)
  expect(text).not.toContain(
    Buffer.from(exportPrivateKeyRaw(nodeIdentity.privateKey)).toString('base64url'),
  )
  expect(text).toContain(hash)
  for (const frame of wire) {
    const decoded = decodeMessage(frame)
    expect(decoded.ok).toBe(true)
  }
})

test('a hub id that could not be signed for is refused when the hub handshake is built', () => {
  for (const hubId of ['a|b', '', 'has space', 'x'.repeat(129), 'nl\n']) {
    expect(
      () => hubHandshake(hubOptions(knownNode(), newSpies(), { hubId }), () => {}),
      hubId,
    ).toThrow(IdentityError)
  }
  expect(() =>
    hubHandshake(hubOptions(knownNode(), newSpies(), { hubId: 'hub.example:8101' }), () => {}),
  ).not.toThrow()
})
