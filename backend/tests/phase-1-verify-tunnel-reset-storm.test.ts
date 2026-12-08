// A reset storm over real WebSockets on loopback (Bun.serve on 127.0.0.1, an
// ephemeral port, the server and client adapters): 10,000 streams opened and
// reset, by the opener, by the responder, and some finished normally, then a
// check that no stream state is left behind. `streamCount` is the size of the
// mux's own stream map, so it is the direct measure; opening a full 512
// concurrent streams afterwards, and being refused the 513th, is the
// independent one.

import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'
import {
  connectWebSocketTransport,
  MAX_STREAMS,
  ResetCode,
  StreamLimitError,
  type StreamResetError,
  TunnelMux,
  type TunnelStream,
  tunnelWebSocketHandlers,
} from '../src/tunnel'
import { until } from './tunnel-harness'

setDefaultTimeout(120_000)

const hubMuxes: TunnelMux[] = []
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(request, srv) {
    if (srv.upgrade(request)) return undefined
    return new Response('upgrade required', { status: 426 })
  },
  websocket: tunnelWebSocketHandlers((transport) => {
    hubMuxes.push(new TunnelMux(transport, { side: 'hub' }))
  }),
})
afterAll(() => {
  for (const m of hubMuxes) m.close()
  server.stop(true)
})

test('10,000 streams opened and reset leave no stream behind, and the full 512 can be opened again', async () => {
  const transport = await connectWebSocketTransport(`ws://127.0.0.1:${server.port}`)
  const node = new TunnelMux(transport, { side: 'node' })
  await until(() => hubMuxes.length === 1, 'the hub mux')
  const hub = hubMuxes[0] as TunnelMux

  // How the hub treats each stream, by its path: hold it (the node resets it),
  // reset it itself, or answer and end.
  let accepted = 0
  const held: TunnelStream[] = []
  hub.onStream('http', async (stream) => {
    accepted++
    if (stream.request.path === '/hold') {
      held.push(stream)
      return
    }
    const mode = Number(stream.request.path.slice(1)) % 3
    if (mode === 0) return
    if (mode === 1) {
      stream.reset(ResetCode.Internal)
      return
    }
    stream.respond(200, [])
    await stream.end()
  })

  const TOTAL = 10_000
  const outcomes = { resetByNode: 0, resetByHub: 0, finished: 0, other: 0 }
  const inflight = new Set<Promise<void>>()
  for (let i = 0; i < TOTAL; i++) {
    const stream = node.openStream({ kind: 'http', method: 'GET', path: `/${i}`, headers: [] })
    const mode = i % 3
    if (mode === 0) {
      stream.reset(ResetCode.Cancelled)
      outcomes.resetByNode++
      continue
    }
    const done = (async () => {
      try {
        await stream.response
        await stream.end()
        for (const reader = stream.readable.getReader(); !(await reader.read()).done; );
        outcomes.finished++
      } catch (error) {
        if ((error as StreamResetError).resetCode === ResetCode.Internal) outcomes.resetByHub++
        else outcomes.other++
      }
    })()
    inflight.add(done)
    void done.then(() => inflight.delete(done))
    // Never more than the cap at once on the node's side.
    while (node.streamCount >= MAX_STREAMS - 1) {
      // Nothing left to wait for, and the slots are still taken: they leaked.
      if (inflight.size === 0) {
        throw new Error(`${node.streamCount} stream slots taken with nothing in flight after ${i + 1} streams`)
      }
      await Promise.race(inflight)
    }
  }
  await Promise.all(inflight)
  await until(() => hub.streamCount === 0 && node.streamCount === 0, 'both stream maps to empty', 10_000)

  expect(outcomes).toEqual({ resetByNode: 3334, resetByHub: 3333, finished: 3333, other: 0 })
  expect({ hub: hub.streamCount, node: node.streamCount }).toEqual({ hub: 0, node: 0 })
  expect({ hub: hub.pendingCalls, node: node.pendingCalls }).toEqual({ hub: 0, node: 0 })
  expect(hub.isClosed || node.isClosed).toBe(false)
  // The hub saw most of them; a req followed at once by its reset may be torn
  // down before the acceptor runs, which is also no leak.
  expect(accepted).toBeGreaterThan(TOTAL / 2)

  // Independent evidence: the whole cap is available again.
  const full: TunnelStream[] = []
  for (let i = 0; i < MAX_STREAMS; i++) {
    full.push(node.openStream({ kind: 'http', method: 'GET', path: '/hold', headers: [] }))
  }
  expect(() => node.openStream({ kind: 'http', method: 'GET', path: '/hold', headers: [] })).toThrow(StreamLimitError)
  await until(() => hub.streamCount === MAX_STREAMS, 'the hub to hold all 512', 10_000)
  // Every one of them reached the hub's acceptor ('/hold' is neither reset nor answered).
  expect(held.length).toBe(MAX_STREAMS)

  for (const s of full) s.reset()
  await until(() => hub.streamCount === 0 && node.streamCount === 0, 'the 512 to be released', 10_000)
  node.close()
})
