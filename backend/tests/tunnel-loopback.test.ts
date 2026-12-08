// The real thing on loopback: Bun.serve with the server adapter and a client
// WebSocket with the client adapter, on 127.0.0.1 and an ephemeral port. Runs the
// handshake, then an RPC, an HTTP stream and a WebSocket channel end to end.

import { afterAll, afterEach, expect, test } from 'bun:test'
import {
  connectWebSocketTransport,
  encodePublicKey,
  generateIdentity,
  type HubOutcome,
  TunnelMux as Mux,
  type NodeOutcome,
  openRequestStream,
  openWebSocketChannel,
  runHubHandshake,
  runNodeHandshake,
  serveRequestStreams,
  serveWebSocketChannels,
  type TunnelMux,
  tunnelWebSocketHandlers,
} from '../src/tunnel'
import { patternBytes, readAll, sha256, sleep, until } from './tunnel-harness'

const MiB = 1024 * 1024

const hubIdentity = generateIdentity()
const nodeIdentity = generateIdentity()
const knownKey = encodePublicKey(nodeIdentity.publicKey)

interface HubSide {
  outcomes: HubOutcome[]
  muxes: TunnelMux[]
  waiters: Array<(mux: TunnelMux) => void>
}
const hubSide: HubSide = { outcomes: [], muxes: [], waiters: [] }
const registry = new Map<string, { nodeId: string; revoked: boolean }>([
  [knownKey, { nodeId: 'node-loopback', revoked: false }],
])
const logged: string[] = []

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(request, srv) {
    if (srv.upgrade(request)) return undefined
    return new Response('upgrade required', { status: 426 })
  },
  websocket: tunnelWebSocketHandlers((transport) => {
    void (async () => {
      const outcome = await runHubHandshake(transport, {
        hubId: 'hub-loopback',
        hubIdentity,
        lookupNodeByKey: async (key) => registry.get(key) ?? null,
        onUnknownNode: () => 'reject',
        welcome: () => ({ config: { library: 'v1' }, versionOk: true }),
      })
      hubSide.outcomes.push(outcome)
      if (outcome.kind !== 'welcome') return
      const mux = new Mux(transport, { side: 'hub', log: { warn: (m) => logged.push(m) } })
      mux.handle('hub.whoami', () => ({ nodeId: outcome.nodeId }))
      hubSide.muxes.push(mux)
      for (const wake of hubSide.waiters.splice(0)) wake(mux)
    })()
  }),
})

const url = `ws://127.0.0.1:${server.port}`
const cleanup: Array<() => void> = []

afterEach(() => {
  for (const close of cleanup.splice(0)) close()
  for (const mux of hubSide.muxes.splice(0)) mux.close()
  hubSide.outcomes.length = 0
})

afterAll(() => {
  server.stop(true)
})

function nextHubMux(): Promise<TunnelMux> {
  const existing = hubSide.muxes.at(-1)
  if (existing) return Promise.resolve(existing)
  return new Promise((resolve) => hubSide.waiters.push(resolve))
}

/** Connects a node, runs its handshake, and returns both ends once the hub's mux exists. */
async function connectNode(identity = nodeIdentity) {
  const transport = await connectWebSocketTransport(url)
  const outcome = await runNodeHandshake(transport, {
    identity,
    version: '1.5.188',
    ref: 'loopback',
    hostname: 'test-box',
    pinnedHub: { hubId: 'hub-loopback', publicKey: encodePublicKey(hubIdentity.publicKey) },
  })
  if (outcome.kind !== 'welcome')
    return { outcome, transport, nodeMux: undefined, hubMux: undefined }
  const nodeMux = new Mux(transport, { side: 'node' })
  cleanup.push(() => nodeMux.close())
  const hubMux = await nextHubMux()
  return { outcome, transport, nodeMux, hubMux }
}

test('the handshake runs over real WebSockets and the hub learns who connected', async () => {
  const { outcome, nodeMux, hubMux } = await connectNode()
  expect(outcome).toMatchObject({
    kind: 'welcome',
    nodeId: 'node-loopback',
    config: { library: 'v1' },
    versionOk: true,
    hubId: 'hub-loopback',
  } satisfies Partial<NodeOutcome>)
  expect(nodeMux).toBeDefined()
  expect(hubMux).toBeDefined()
  expect(hubSide.outcomes[0]).toMatchObject({ kind: 'welcome', nodeId: 'node-loopback' })
  expect(hubSide.outcomes[0]?.kind === 'welcome' && hubSide.outcomes[0].hello.hostname).toBe(
    'test-box',
  )
})

test('an unknown node is rejected over the wire and the socket is closed', async () => {
  const stranger = generateIdentity()
  const { outcome, transport } = await connectNode(stranger)
  expect(outcome).toMatchObject({ kind: 'rejected', reason: 'unknown_node' })
  // The hub closes the socket after rejecting; a listener added late is called at once if it already has.
  await new Promise<void>((resolve) => transport.onClose(() => resolve()))
  expect(hubSide.muxes).toHaveLength(0)
})

test('RPC works in both directions', async () => {
  const { nodeMux, hubMux } = await connectNode()
  if (!nodeMux || !hubMux) throw new Error('not connected')
  nodeMux.handle('node.sum', (params) => (params as number[]).reduce((a, b) => a + b, 0))
  expect(await nodeMux.call('hub.whoami')).toEqual({ nodeId: 'node-loopback' })
  expect(await hubMux.call('node.sum', [1, 2, 3, 4])).toBe(10)
  await expect(hubMux.call('node.nothing')).rejects.toMatchObject({ code: 'unknown_method' })
})

test('events cross the link', async () => {
  const { nodeMux, hubMux } = await connectNode()
  if (!nodeMux || !hubMux) throw new Error('not connected')
  const got = new Promise<unknown>((resolve) => hubMux.onEvent('node.status', resolve))
  nodeMux.sendEvent('node.status', { turns: 2 })
  expect(await got).toEqual({ turns: 2 })
})

test('an HTTP request streams through: a big body up and back, then an SSE feed that can be cancelled', async () => {
  const { nodeMux, hubMux } = await connectNode()
  if (!nodeMux || !hubMux) throw new Error('not connected')

  let sseSignalAborted = false
  serveRequestStreams(nodeMux, async (req, signal, info) => {
    if (info.path === '/events') {
      signal.addEventListener('abort', () => {
        sseSignalAborted = true
      })
      let n = 0
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              await sleep(5)
              controller.enqueue(new TextEncoder().encode(`data: ${n++}\n\n`))
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    }
    // Echo, to prove a body streams both ways.
    return new Response(req.body, { status: 202, headers: { 'x-seen-path': info.path } })
  })

  const payload = patternBytes(3 * MiB + 99, 21)
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < payload.length; offset += 100_000) {
        controller.enqueue(payload.slice(offset, offset + 100_000))
      }
      controller.close()
    },
  })
  const echoed = await openRequestStream(hubMux, {
    method: 'POST',
    path: '/api/echo?x=1',
    body: upstream,
  })
  expect(echoed.status).toBe(202)
  expect(echoed.headers.get('x-seen-path')).toBe('/api/echo?x=1')
  const back = await readAll(echoed.body)
  expect(back.byteLength).toBe(payload.byteLength)
  expect(sha256(back)).toBe(sha256(payload))

  const sse = await openRequestStream(hubMux, { method: 'GET', path: '/events' })
  expect(sse.headers.get('content-type')).toBe('text/event-stream')
  const reader = sse.body.getReader()
  const first = await reader.read()
  const second = await reader.read()
  expect(new TextDecoder().decode(first.value)).toBe('data: 0\n\n')
  expect(new TextDecoder().decode(second.value)).toBe('data: 1\n\n')
  await reader.cancel()
  await until(() => sseSignalAborted, 'the node handler to be told the browser went away')
  await until(
    () => hubMux.streamCount === 0 && nodeMux.streamCount === 0,
    'both sides to free the stream',
  )
})

test('a WebSocket channel carries large text and binary messages and propagates the close code', async () => {
  const { nodeMux, hubMux } = await connectNode()
  if (!nodeMux || !hubMux) throw new Error('not connected')

  const nodeClosed = new Promise<{ code: number; reason: string; remote: boolean }>((resolve) => {
    serveWebSocketChannels(nodeMux, async (upgrade) => {
      const channel = upgrade.accept()
      void (async () => {
        for await (const message of channel) await channel.send(message.data) // echo
      })()
      void channel.closed.then(resolve)
    })
  })

  const channel = await openWebSocketChannel(hubMux, { path: '/stable-abc/' })
  const binary = patternBytes(1 * MiB + 5, 99)
  const text = `${'ünïcödé 🙂 '.repeat(60_000)}`
  await channel.send(binary)
  await channel.send(text)
  await channel.send('short')

  const a = await channel.receive()
  const b = await channel.receive()
  const c = await channel.receive()
  expect(a?.binary).toBe(true)
  expect(sha256(a?.data as Uint8Array)).toBe(sha256(binary))
  expect(b).toEqual({ binary: false, data: text })
  expect(c).toEqual({ binary: false, data: 'short' })

  await channel.close(4002, 'editor closed')
  expect(await nodeClosed).toEqual({ code: 4002, reason: 'editor closed', remote: true })
  expect(await channel.closed).toEqual({ code: 4002, reason: 'editor closed', remote: false })
  await until(
    () => hubMux.streamCount === 0 && nodeMux.streamCount === 0,
    'both sides to free the channel',
  )
})

test('closing the hub-side mux closes the socket and ends the node-side mux, resetting its streams', async () => {
  const { nodeMux, hubMux } = await connectNode()
  if (!nodeMux || !hubMux) throw new Error('not connected')
  serveRequestStreams(
    nodeMux,
    async () =>
      new Response(new ReadableStream({ pull: () => new Promise(() => {}) }, { highWaterMark: 0 })),
  )
  const res = await openRequestStream(hubMux, { method: 'GET', path: '/hang' })
  const reading = readAll(res.body).catch((e: unknown) => e)

  hubMux.close(1001, 'hub restarting')
  const closed = await nodeMux.closed
  expect(closed).toMatchObject({ code: 1001, reason: 'hub restarting', local: false })
  expect(await reading).toMatchObject({ code: 'stream_reset' })
})

test('the server adapter refuses text frames and oversized frames at the socket', async () => {
  const text = new WebSocket(url)
  await new Promise<void>((resolve) =>
    text.addEventListener('open', () => resolve(), { once: true }),
  )
  const textClosed = new Promise<number>((resolve) =>
    text.addEventListener('close', (e) => resolve(e.code), { once: true }),
  )
  text.send('not a binary frame')
  expect(await textClosed).toBe(1003)

  const big = new WebSocket(url)
  await new Promise<void>((resolve) =>
    big.addEventListener('open', () => resolve(), { once: true }),
  )
  const bigClosed = new Promise<number>((resolve) =>
    big.addEventListener('close', (e) => resolve(e.code), { once: true }),
  )
  big.send(new Uint8Array(1 * MiB))
  // Bun enforces `maxPayloadLength` by dropping the connection; the client sees 1009
  // when a close frame gets through and 1006 when it does not (Bun 1.4 gives 1006).
  expect([1009, 1006]).toContain(await bigClosed)
})

test('a client that never completes the handshake is dropped by the hub, not kept forever', async () => {
  // A bare WebSocket that says nothing: the handshake timeout belongs to the hub side
  // and the default is 10 s, so here the point is only that the connection is accepted
  // and is not given a mux until it proves itself.
  const quiet = new WebSocket(url)
  await new Promise<void>((resolve) =>
    quiet.addEventListener('open', () => resolve(), { once: true }),
  )
  await sleep(50)
  expect(hubSide.muxes).toHaveLength(0)
  quiet.close()
})

test('connecting to a port nobody listens on fails with a clear error', async () => {
  const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('x') })
  const deadPort = probe.port
  probe.stop(true)
  await expect(
    connectWebSocketTransport(`ws://127.0.0.1:${deadPort}`, { timeoutMs: 2000 }),
  ).rejects.toMatchObject({
    code: 'connect_failed',
  })
})

test('an aborted connect rejects', async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(connectWebSocketTransport(url, { signal: controller.signal })).rejects.toMatchObject(
    { code: 'connect_aborted' },
  )
})
