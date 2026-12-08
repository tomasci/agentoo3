// Liveness: a ping every 15 s, a dead link after 45 s of silence. Time is a
// fake clock, so none of this waits.

import { expect, test } from 'bun:test'
import {
  CloseCode,
  createMemoryTransportPair,
  DEAD_AFTER_MS,
  PING_INTERVAL_MS,
  ResetCode,
  type StreamResetError,
  TunnelClosedError,
  TunnelMux,
} from '../src/tunnel'
import { FakeClock, muxPair, muxWithRawPeer, RawPeer, settle } from './tunnel-harness'

test('the constants are 15 s and 45 s', () => {
  expect(PING_INTERVAL_MS).toBe(15_000)
  expect(DEAD_AFTER_MS).toBe(45_000)
})

test('a ping goes out every 15 s, and not before', async () => {
  const { peer, clock } = muxWithRawPeer('hub', { heartbeat: {} })
  clock.advance(14_999)
  await settle()
  expect(peer.ofType('ping').length).toBe(0)
  clock.advance(1)
  await settle()
  expect(peer.ofType('ping').length).toBe(1)
  clock.advance(15_000)
  await settle()
  expect(peer.ofType('ping').length).toBe(2)
})

test('the link is closed after 45 s without an inbound frame, with the heartbeat close code', async () => {
  const { mux, peer, muxTransport, clock } = muxWithRawPeer('hub', { heartbeat: {} })
  const stream = mux.openStream({ kind: 'http', method: 'GET', path: '/', headers: [] })
  const call = mux.call('x', undefined, { timeoutMs: 120_000 }).catch((e: unknown) => e)
  await settle()

  clock.advance(44_999)
  await settle()
  expect(mux.isClosed).toBe(false)
  expect(muxTransport.closed).toBe(false)

  clock.advance(1)
  await settle()
  expect(mux.isClosed).toBe(true)
  expect(await mux.closed).toEqual({
    code: CloseCode.HeartbeatTimeout,
    reason: 'heartbeat timeout',
    local: true,
  })
  expect(muxTransport.closed).toBe(true)
  expect(peer.transport.closed).toBe(true)
  // Everything on the dead link went with it.
  expect((stream.signal.reason as StreamResetError).resetCode).toBe(ResetCode.TransportClosed)
  expect(await call).toBeInstanceOf(TunnelClosedError)
  expect(clock.pendingTimers).toBe(0)
})

test('any inbound frame resets the 45 s deadline', async () => {
  const { mux, peer, clock } = muxWithRawPeer('hub', { heartbeat: {} })
  clock.advance(40_000)
  await settle()
  peer.send({ t: 'pong' })
  await settle()

  clock.advance(44_999)
  await settle()
  expect(mux.isClosed).toBe(false)
  clock.advance(1)
  await settle()
  expect(mux.isClosed).toBe(true)
  // 40 s of silence, then a frame, then 45 s more: dead at exactly 85 s, not at the next ping tick.
})

test('a peer that answers pings keeps the link alive indefinitely', async () => {
  const [a, b] = createMemoryTransportPair()
  const clock = new FakeClock()
  const hub = new TunnelMux(a, { side: 'hub', clock })
  const node = new TunnelMux(b, { side: 'node', clock })
  for (let i = 0; i < 600; i++) {
    clock.advance(1000) // ten minutes
    await settle(1)
  }
  expect(hub.isClosed).toBe(false)
  expect(node.isClosed).toBe(false)
})

test('an inbound ping is answered with a pong', async () => {
  const { peer } = muxWithRawPeer('node', { heartbeat: false })
  peer.send({ t: 'ping' })
  await settle()
  expect(peer.ofType('pong').length).toBe(1)
})

test('a link whose peer stops answering is declared dead', async () => {
  const { hub, clock, nodeTransport } = muxPair({
    hub: { heartbeat: {} },
    node: { heartbeat: false },
  })
  // The node mux would answer a ping, so silence has to be made: hold back everything it sends.
  nodeTransport.pauseDelivery()
  clock.advance(45_000)
  await settle()
  expect(hub.isClosed).toBe(true)
  expect((await hub.closed).code).toBe(CloseCode.HeartbeatTimeout)
})

test('timers are cleaned up when the link closes', async () => {
  const { mux, clock } = muxWithRawPeer('hub', { heartbeat: {} })
  expect(clock.pendingTimers).toBe(2)
  mux.close()
  expect(clock.pendingTimers).toBe(0)
})

test('heartbeat intervals can be changed', async () => {
  const { mux, peer, clock } = muxWithRawPeer('hub', {
    heartbeat: { pingIntervalMs: 1000, deadAfterMs: 3500 },
  })
  clock.advance(1000)
  await settle()
  expect(peer.ofType('ping').length).toBe(1)
  clock.advance(2500)
  await settle()
  expect(mux.isClosed).toBe(true)
  void RawPeer
})

test('heartbeat timers do not keep the process alive', () => {
  const { clock } = muxWithRawPeer('hub', { heartbeat: {} })
  expect(clock.keepAlive).toEqual([false, false])
})
