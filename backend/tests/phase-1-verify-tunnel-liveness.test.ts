// Liveness against the documented rule, protocol.ts: DEAD_AFTER_MS, "No inbound
// frame for this long and the link is dead", with a ping sent every
// PING_INTERVAL_MS whatever else is happening.
//
// What counts as inbound activity, read from mux.ts and pinned here: any frame
// the transport hands the mux after it attached, of any type, valid or not.
// `receive` stamps the time before decoding. So a peer's own pings, an unknown
// message type and a malformed stream message all keep the link alive; a pong
// is not required, and this side never checks that its own pings are answered.
//
// The consequence, tested below as documented behaviour rather than as a bug:
// a peer that sends nothing but pings, and never answers ours, is alive for as
// long as it keeps pinging. Heartbeat liveness here means "the link carries
// frames", not "the peer's mux is responsive".

import { expect, test } from 'bun:test'
import { CloseCode, DEAD_AFTER_MS, PING_INTERVAL_MS } from '../src/tunnel'
import { muxWithRawPeer, settle } from './tunnel-harness'

const HOUR = 60 * 60 * 1000

/** Sends `each()` at the start of every `stepMs` step, for `totalMs` of fake time. */
async function run(clock: { advance(ms: number): void }, totalMs: number, stepMs: number, each: () => void) {
  for (let t = 0; t < totalMs; t += stepMs) {
    each()
    await settle(1)
    clock.advance(stepMs)
    await settle(1)
  }
}

test('a peer that only pings, and never answers ours, stays alive for an hour (the documented rule)', async () => {
  const { mux, peer, clock } = muxWithRawPeer('hub', { heartbeat: {} })
  await run(clock, HOUR, DEAD_AFTER_MS - 1, () => peer.send({ t: 'ping' }))
  expect(mux.isClosed).toBe(false)
  // It answered none of ours, and we sent one every 15 s throughout.
  expect(peer.ofType('ping').length).toBeGreaterThanOrEqual(Math.floor(HOUR / PING_INTERVAL_MS) - 1)
  // What it sent was answered: one pong per ping.
  expect(peer.ofType('pong').length).toBe(Math.ceil(HOUR / (DEAD_AFTER_MS - 1)))
})

test.each([
  ['an unknown message type', { t: 'from-the-future' }],
  ['an invalid message about no stream', { t: 'data', sid: -1 }],
  ['an rpc_result for a call nobody made', { t: 'rpc_result', id: 999, ok: true }],
])('%s also counts as inbound activity', async (_label, header) => {
  const { mux, peer, clock } = muxWithRawPeer('hub', { heartbeat: {} })
  await run(clock, 10 * DEAD_AFTER_MS, DEAD_AFTER_MS - 1, () => peer.send(header as never))
  expect(mux.isClosed).toBe(false)
})

test('once the pinging stops, the link is dead exactly DEAD_AFTER_MS after the last frame', async () => {
  const { mux, peer, clock } = muxWithRawPeer('hub', { heartbeat: {} })
  await run(clock, 5 * DEAD_AFTER_MS, 10_000, () => peer.send({ t: 'ping' }))
  // The last frame went out at the start of the last 10 s step.
  clock.advance(DEAD_AFTER_MS - 10_000 - 1)
  await settle()
  expect(mux.isClosed).toBe(false)
  clock.advance(1)
  await settle()
  expect(mux.isClosed).toBe(true)
  expect((await mux.closed).code).toBe(CloseCode.HeartbeatTimeout)
})

test('outbound traffic alone does not keep a link alive', async () => {
  const { mux, peer, clock } = muxWithRawPeer('hub', { heartbeat: {} })
  // This side sends events and calls constantly; the peer stays silent.
  for (let t = 0; t < DEAD_AFTER_MS; t += 1_000) {
    mux.sendEvent('tick', t)
    void mux.call('x', undefined, { timeoutMs: Infinity }).catch(() => {})
    clock.advance(1_000)
    await settle(1)
  }
  expect(peer.ofType('event').length).toBeGreaterThan(40)
  expect(mux.isClosed).toBe(true)
  expect((await mux.closed).code).toBe(CloseCode.HeartbeatTimeout)
})
