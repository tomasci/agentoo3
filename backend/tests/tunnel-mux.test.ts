// The mux: credit windows, frame splitting, stream limits, cancellation, what
// happens when the transport dies, and the transport's own high-water mark.

import { expect, test } from 'bun:test'
import {
  CloseCode,
  HIGH_WATER_MARK_BYTES,
  INITIAL_WINDOW_BYTES,
  MAX_HEADER_BYTES,
  MAX_PAYLOAD_BYTES,
  MAX_STREAMS,
  MIN_FRAME_CREDIT_BYTES,
  ResetCode,
  StreamLimitError,
  StreamResetError,
  TunnelClosedError,
  type TunnelStream,
  WINDOW_UPDATE_MIN_BYTES,
} from '../src/tunnel'
import { muxPair, muxWithRawPeer, patternBytes, readAll, settle, sleep } from './tunnel-harness'

const MiB = 1024 * 1024
const KiB = 1024

/** Opens a stream on `mux` toward a raw peer and returns it with its id. */
function openHttp(mux: ReturnType<typeof muxWithRawPeer>['mux'], path = '/x'): TunnelStream {
  return mux.openStream({ kind: 'http', method: 'GET', path, headers: [] })
}

// --- credit window --------------------------------------------------------------------------

test('a sender stops at the 1 MiB window and resumes as `window` frames arrive', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const stream = openHttp(mux)
  await settle()
  peer.send({ t: 'res', sid: stream.id, status: 200, headers: [] })

  let finished = false
  const writing = stream.write(patternBytes(3 * MiB)).then(() => {
    finished = true
  })
  await settle()

  expect(peer.payloadBytes('data')).toBe(INITIAL_WINDOW_BYTES)
  expect(finished).toBe(false)
  expect(stream.availableCredit).toBe(0)

  peer.send({ t: 'window', sid: stream.id, bytes: 512 * KiB })
  await settle()
  expect(peer.payloadBytes('data')).toBe(INITIAL_WINDOW_BYTES + 512 * KiB)
  expect(finished).toBe(false)

  peer.send({ t: 'window', sid: stream.id, bytes: 512 * KiB })
  await settle()
  expect(peer.payloadBytes('data')).toBe(2 * MiB)

  peer.send({ t: 'window', sid: stream.id, bytes: 2 * MiB })
  await writing
  expect(finished).toBe(true)
  expect(peer.payloadBytes('data')).toBe(3 * MiB)
})

test('a write never has more unacknowledged bytes outstanding than its credit, frame by frame', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const stream = openHttp(mux)
  await settle()
  peer.send({ t: 'res', sid: stream.id, status: 200, headers: [] })
  const writing = stream.write(patternBytes(5 * MiB))
  let granted = 0
  for (let round = 0; round < 100 && peer.payloadBytes('data') < 5 * MiB; round++) {
    await settle()
    const sent = peer.payloadBytes('data')
    // Outstanding = sent - acknowledged, and acknowledged is exactly what was granted.
    expect(sent - granted).toBeLessThanOrEqual(INITIAL_WINDOW_BYTES)
    peer.send({ t: 'window', sid: stream.id, bytes: 100 * KiB })
    granted += 100 * KiB
  }
  await writing
  expect(peer.payloadBytes('data')).toBe(5 * MiB)
})

test('payload is split into frames of at most 256 KiB and reassembles exactly', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const stream = openHttp(mux)
  await settle()
  const body = patternBytes(600 * KiB, 42)
  await stream.write(body)
  await settle()

  const sizes = peer.ofType('data').map((f) => f.payload.byteLength)
  expect(sizes).toEqual([256 * KiB, 256 * KiB, 88 * KiB])
  expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES)
  const joined = new Uint8Array(600 * KiB)
  let offset = 0
  for (const frame of peer.ofType('data')) {
    joined.set(frame.payload, offset)
    offset += frame.payload.byteLength
  }
  expect(Buffer.from(joined).equals(Buffer.from(body))).toBe(true)
})

test('the receiver grants credit only after its consumer has taken the bytes', async () => {
  const { hub, node } = muxPair()
  const accepted: TunnelStream[] = []
  node.onStream('http', (s) => {
    accepted.push(s)
  })

  const stream = hub.openStream({ kind: 'http', method: 'POST', path: '/up', headers: [] })
  await settle()
  const remote = accepted[0]
  expect(remote).toBeDefined()
  if (!remote) return
  remote.respond(200, [])
  await settle()

  let done = false
  const writing = stream.write(patternBytes(3 * MiB)).then(() => {
    done = true
  })
  await settle()

  // Nobody is reading on the node: the 1 MiB sits in its queue, and no credit has come back.
  expect(remote.bufferedInboundBytes).toBe(INITIAL_WINDOW_BYTES)
  expect(stream.availableCredit).toBe(0)
  expect(done).toBe(false)

  // One read of one frame hands 256 KiB back.
  const reader = remote.readable.getReader()
  const first = await reader.read()
  expect(first.value?.byteLength).toBe(MAX_PAYLOAD_BYTES)
  await settle()
  expect(stream.availableCredit).toBe(0) // the freed credit was spent at once by the pending write
  expect(remote.bufferedInboundBytes).toBe(INITIAL_WINDOW_BYTES) // queue refilled to its bound, no further

  // Keep reading and the write completes.
  const drained = (async () => {
    for (;;) {
      const { done: end } = await reader.read()
      if (end) return
    }
  })()
  await settle()
  await writing
  await stream.end()
  await drained
  expect(done).toBe(true)
})

test('window grants are batched, not sent per small read', async () => {
  const { mux, peer } = muxWithRawPeer('node')
  const accepted: TunnelStream[] = []
  mux.onStream('http', (s) => {
    accepted.push(s)
  })
  peer.send({ t: 'req', sid: 1, method: 'POST', path: '/', headers: [] })
  await settle()
  const stream = accepted[0]
  if (!stream) throw new Error('no stream')
  const reader = stream.readable.getReader()

  // Each 100-byte frame is charged the 1 KiB floor. 100 reads owe 100 KiB: under one batch.
  for (let i = 0; i < 100; i++) {
    peer.send({ t: 'data', sid: 1 }, patternBytes(100, i))
    await reader.read()
  }
  await settle()
  expect(100 * MIN_FRAME_CREDIT_BYTES).toBeLessThan(WINDOW_UPDATE_MIN_BYTES)
  expect(peer.ofType('window')).toEqual([])

  // The 128th read reaches the batch size and grants everything owed in one frame.
  for (let i = 100; i < 128; i++) {
    peer.send({ t: 'data', sid: 1 }, patternBytes(100, i))
    await reader.read()
  }
  await settle()
  expect(peer.ofType('window').map((f) => f.header)).toEqual([
    { t: 'window', sid: 1, bytes: WINDOW_UPDATE_MIN_BYTES },
  ])
})

test('a frame costs at least 1 KiB of credit: a sender of tiny frames stops after 1024 of them', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const stream = openHttp(mux)
  await settle()
  peer.send({ t: 'res', sid: stream.id, status: 200, headers: [] })
  for (let i = 0; i < 1100; i++) void stream.write(new Uint8Array([i & 0xff]))
  await settle(4)

  expect(MIN_FRAME_CREDIT_BYTES * 1024).toBe(INITIAL_WINDOW_BYTES)
  expect(peer.ofType('data').length).toBe(1024)
  expect(stream.availableCredit).toBe(0)

  // Credit comes back in the same units: 1 KiB frees one more tiny frame.
  peer.send({ t: 'window', sid: stream.id, bytes: MIN_FRAME_CREDIT_BYTES })
  await settle()
  expect(peer.ofType('data').length).toBe(1025)
  // Less than the floor frees none.
  peer.send({ t: 'window', sid: stream.id, bytes: MIN_FRAME_CREDIT_BYTES - 1 })
  await settle()
  expect(peer.ofType('data').length).toBe(1025)
  peer.send({ t: 'window', sid: stream.id, bytes: 1 })
  await settle()
  expect(peer.ofType('data').length).toBe(1026)
})

test('a receiver never queues more than 1024 frames for a stream, whatever their size', async () => {
  const { mux, peer } = muxWithRawPeer('node')
  const accepted: TunnelStream[] = []
  mux.onStream('http', (s) => {
    accepted.push(s)
  })
  peer.send({ t: 'req', sid: 1, method: 'POST', path: '/', headers: [] })
  await settle()
  const stream = accepted[0]
  if (!stream) throw new Error('no stream')

  for (let i = 0; i < 1024; i++) peer.send({ t: 'data', sid: 1 }, new Uint8Array(1))
  await settle(4)
  expect(stream.isClosed).toBe(false)
  expect(stream.bufferedInboundBytes).toBe(1024)

  peer.send({ t: 'data', sid: 1 }, new Uint8Array(1))
  await settle()
  expect(stream.isClosed).toBe(true)
  expect((stream.signal.reason as StreamResetError).resetCode).toBe(ResetCode.FlowControl)
})

test('reading tiny frames grants back exactly what they cost', async () => {
  const { mux, peer } = muxWithRawPeer('node')
  const accepted: TunnelStream[] = []
  mux.onStream('http', (s) => {
    accepted.push(s)
  })
  peer.send({ t: 'req', sid: 1, method: 'POST', path: '/', headers: [] })
  await settle()
  const reader = accepted[0]?.readable.getReader()
  if (!reader) throw new Error('no stream')
  for (let i = 0; i < 1024; i++) peer.send({ t: 'data', sid: 1 }, new Uint8Array(1))
  await settle(4)
  for (let i = 0; i < 1024; i++) await reader.read()
  await settle()
  const granted = peer.ofType('window').reduce((sum, f) => sum + (f.header.bytes as number), 0)
  expect(granted).toBe(INITIAL_WINDOW_BYTES)
})

test('a peer that sends past its credit has the stream reset with a flow-control code', async () => {
  const { mux, peer } = muxWithRawPeer('node')
  const accepted: TunnelStream[] = []
  mux.onStream('http', (s) => {
    accepted.push(s)
  })
  peer.send({ t: 'req', sid: 1, method: 'POST', path: '/x', headers: [] })
  await settle()
  const stream = accepted[0]
  if (!stream) throw new Error('no stream')

  // Four full frames use the whole window; the fifth byte is over it.
  for (let i = 0; i < 4; i++) peer.send({ t: 'data', sid: 1 }, new Uint8Array(MAX_PAYLOAD_BYTES))
  await settle()
  expect(stream.isClosed).toBe(false)
  peer.send({ t: 'data', sid: 1 }, new Uint8Array(1))
  await settle()

  expect(stream.isClosed).toBe(true)
  expect(stream.signal.aborted).toBe(true)
  expect((stream.signal.reason as StreamResetError).resetCode).toBe(ResetCode.FlowControl)
  expect(peer.ofType('reset')).toEqual([
    expect.objectContaining({ header: { t: 'reset', sid: 1, code: ResetCode.FlowControl } }),
  ])
})

test('a response body before the response, and data after end, are protocol errors', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const early = openHttp(mux)
  await settle()
  peer.send({ t: 'data', sid: early.id }, new Uint8Array(10))
  await settle()
  expect((early.signal.reason as StreamResetError).resetCode).toBe(ResetCode.ProtocolError)

  const late = openHttp(mux)
  await settle()
  peer.send({ t: 'res', sid: late.id, status: 200, headers: [] })
  peer.send({ t: 'end', sid: late.id })
  peer.send({ t: 'data', sid: late.id }, new Uint8Array(10))
  await settle()
  expect((late.signal.reason as StreamResetError).resetCode).toBe(ResetCode.ProtocolError)
})

// --- stream limit and ids --------------------------------------------------------------------

test('the hub opens odd stream ids and the node even ones', async () => {
  const { hub, node } = muxPair()
  const seen: number[] = []
  node.onStream('http', (s) => {
    seen.push(s.id)
  })
  hub.onStream('http', (s) => {
    seen.push(s.id)
  })
  const ids = [
    hub.openStream({ kind: 'http', method: 'GET', path: '/', headers: [] }).id,
    hub.openStream({ kind: 'http', method: 'GET', path: '/', headers: [] }).id,
    node.openStream({ kind: 'http', method: 'GET', path: '/', headers: [] }).id,
    node.openStream({ kind: 'http', method: 'GET', path: '/', headers: [] }).id,
    hub.openStream({ kind: 'http', method: 'GET', path: '/', headers: [] }).id,
  ]
  expect(ids).toEqual([1, 3, 2, 4, 5])
  await settle()
  expect(seen.sort()).toEqual([1, 2, 3, 4, 5])
})

test('at most 512 streams are open at once; the 513th fails with a clear error', async () => {
  expect(MAX_STREAMS).toBe(512)
  const { mux, peer } = muxWithRawPeer('hub')
  const opened: TunnelStream[] = []
  for (let i = 0; i < MAX_STREAMS; i++) opened.push(openHttp(mux))
  expect(mux.streamCount).toBe(MAX_STREAMS)

  expect(() => openHttp(mux)).toThrow(StreamLimitError)
  expect(() => openHttp(mux)).toThrow(/too many concurrent streams/)
  await settle()
  expect(peer.ofType('req').length).toBe(MAX_STREAMS) // the refused open sent nothing

  // A freed slot is usable again.
  opened[0]?.reset()
  expect(mux.streamCount).toBe(MAX_STREAMS - 1)
  expect(() => openHttp(mux)).not.toThrow()
})

test('a peer that opens a 513th stream is answered with a StreamLimit reset', async () => {
  const { mux, peer } = muxWithRawPeer('node')
  const accepted: TunnelStream[] = []
  mux.onStream('http', (s) => {
    accepted.push(s)
  })
  for (let i = 0; i < MAX_STREAMS + 1; i++) {
    peer.send({ t: 'req', sid: 1 + 2 * i, method: 'GET', path: '/', headers: [] })
  }
  await settle(6)
  expect(accepted.length).toBe(MAX_STREAMS)
  expect(peer.ofType('reset')).toEqual([
    expect.objectContaining({
      header: { t: 'reset', sid: 1 + 2 * MAX_STREAMS, code: ResetCode.StreamLimit },
    }),
  ])
})

test('the opener sees the StreamLimit reset as a failed open', async () => {
  const { hub, node } = muxPair({ node: { maxStreams: 2 } })
  node.onStream('http', () => {})
  const a = hub.openStream({ kind: 'http', method: 'GET', path: '/', headers: [] })
  const b = hub.openStream({ kind: 'http', method: 'GET', path: '/', headers: [] })
  const c = hub.openStream({ kind: 'http', method: 'GET', path: '/', headers: [] })
  await settle()
  expect(a.isClosed || b.isClosed).toBe(false)
  const error = await c.response.catch((e: unknown) => e)
  expect(error).toBeInstanceOf(StreamResetError)
  expect((error as StreamResetError).resetCode).toBe(ResetCode.StreamLimit)
  expect(c.signal.aborted).toBe(true)
})

test('a stream id the peer already used is refused and ends the live stream under it', async () => {
  const { mux, peer } = muxWithRawPeer('node')
  const accepted: TunnelStream[] = []
  mux.onStream('http', (s) => {
    accepted.push(s)
  })
  peer.send({ t: 'req', sid: 3, method: 'GET', path: '/', headers: [] })
  await settle()
  peer.send({ t: 'req', sid: 3, method: 'GET', path: '/again', headers: [] })
  peer.send({ t: 'req', sid: 1, method: 'GET', path: '/older', headers: [] })
  peer.send({ t: 'req', sid: 4, method: 'GET', path: '/wrong-parity', headers: [] })
  await settle()
  expect(accepted.length).toBe(1)
  expect(accepted[0]?.signal.aborted).toBe(true)
  const resets = peer.ofType('reset').map((f) => [f.header.sid, f.header.code])
  expect(resets).toContainEqual([3, ResetCode.ProtocolError])
  expect(resets).toContainEqual([1, ResetCode.ProtocolError])
  expect(resets).toContainEqual([4, ResetCode.ProtocolError])
})

test('a stream the peer opens with nobody serving it is refused', async () => {
  const { mux, peer } = muxWithRawPeer('node')
  peer.send({ t: 'req', sid: 1, method: 'GET', path: '/', headers: [] })
  peer.send({ t: 'req', sid: 3, method: 'GET', path: '/ws', headers: [], ws: true })
  await settle()
  expect(peer.ofType('reset').map((f) => f.header.code)).toEqual([
    ResetCode.Refused,
    ResetCode.Refused,
  ])
  expect(mux.streamCount).toBe(0)
})

test('an acceptor that throws or rejects resets its stream', async () => {
  const { mux, peer } = muxWithRawPeer('node')
  let n = 0
  mux.onStream('http', () => {
    n++
    if (n === 1) throw new Error('sync failure')
    return Promise.reject(new Error('async failure'))
  })
  peer.send({ t: 'req', sid: 1, method: 'GET', path: '/', headers: [] })
  peer.send({ t: 'req', sid: 3, method: 'GET', path: '/', headers: [] })
  await settle()
  expect(peer.ofType('reset').map((f) => f.header.code)).toEqual([
    ResetCode.Internal,
    ResetCode.Internal,
  ])
  expect(mux.streamCount).toBe(0)
})

// --- cancellation ---------------------------------------------------------------------------

test("a reset from the opener aborts the other side's signal and frees both slots", async () => {
  const { hub, node } = muxPair()
  const accepted: TunnelStream[] = []
  node.onStream('http', (s) => {
    accepted.push(s)
  })
  const local = hub.openStream({ kind: 'http', method: 'GET', path: '/', headers: [] })
  await settle()
  const remote = accepted[0]
  if (!remote) throw new Error('no stream')
  expect(remote.signal.aborted).toBe(false)

  local.reset(ResetCode.Cancelled)
  await settle()

  expect(local.signal.aborted).toBe(true)
  expect((local.signal.reason as StreamResetError).remote).toBe(false)
  expect(remote.signal.aborted).toBe(true)
  const reason = remote.signal.reason as StreamResetError
  expect(reason).toBeInstanceOf(StreamResetError)
  expect(reason.remote).toBe(true)
  expect(reason.resetCode).toBe(ResetCode.Cancelled)
  expect(hub.streamCount).toBe(0)
  expect(node.streamCount).toBe(0)
})

test('a reset from the responder aborts the opener, including a pending response', async () => {
  const { hub, node } = muxPair()
  node.onStream('http', (s) => {
    s.reset(77)
  })
  const local = hub.openStream({ kind: 'http', method: 'GET', path: '/', headers: [] })
  const error = await local.response.catch((e: unknown) => e)
  expect(error).toBeInstanceOf(StreamResetError)
  expect((error as StreamResetError).resetCode).toBe(77)
  expect((error as StreamResetError).remote).toBe(true)
  expect(local.signal.aborted).toBe(true)
  expect(hub.streamCount).toBe(0)
})

test('a reset frees the credit: blocked writers fail, queued data is dropped, no stuck state remains', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const stream = openHttp(mux)
  await settle()
  peer.send({ t: 'res', sid: stream.id, status: 200, headers: [] })
  const writing = stream.write(patternBytes(2 * MiB)).catch((e: unknown) => e)
  await settle()
  expect(peer.payloadBytes('data')).toBe(INITIAL_WINDOW_BYTES) // blocked on credit

  peer.send({ t: 'reset', sid: stream.id, code: ResetCode.Cancelled })
  const error = await writing
  expect(error).toBeInstanceOf(StreamResetError)
  expect(mux.streamCount).toBe(0)

  // Writing to a dead stream fails at once and sends nothing.
  const before = peer.seen.length
  expect(await stream.write(new Uint8Array(10)).catch((e: unknown) => e)).toBeInstanceOf(
    StreamResetError,
  )
  await settle()
  expect(peer.seen.length).toBe(before)
  // A late frame for the freed stream is ignored, not an error.
  peer.send({ t: 'window', sid: stream.id, bytes: 10 })
  peer.send({ t: 'data', sid: stream.id }, new Uint8Array(5))
  await settle()
  expect(mux.isClosed).toBe(false)
})

test('cancelling the readable of an opened stream resets it', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const stream = openHttp(mux)
  peer.send({ t: 'res', sid: stream.id, status: 200, headers: [] })
  await settle()
  await stream.readable.cancel('browser went away')
  await settle()
  expect(stream.signal.aborted).toBe(true)
  expect(peer.ofType('reset').map((f) => f.header.code)).toEqual([ResetCode.Cancelled])
})

test('a reset that arrives after the peer finished does not take back what it sent', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const stream = openHttp(mux)
  await settle()
  peer.send({ t: 'res', sid: stream.id, status: 200, headers: [] })
  peer.send({ t: 'data', sid: stream.id }, new TextEncoder().encode('complete response'))
  peer.send({ t: 'end', sid: stream.id })
  peer.send({ t: 'reset', sid: stream.id, code: ResetCode.Cancelled })
  await settle()
  expect(stream.signal.aborted).toBe(true) // the local producer (an upload) is cancelled
  expect(new TextDecoder().decode(await readAll(stream.readable))).toBe('complete response')
})

test('streams end normally when both sides have ended, without aborting the signal', async () => {
  const { hub, node } = muxPair()
  const accepted: TunnelStream[] = []
  node.onStream('http', (s) => {
    accepted.push(s)
  })
  const local = hub.openStream({ kind: 'http', method: 'POST', path: '/', headers: [] })
  await settle()
  const remote = accepted[0]
  if (!remote) throw new Error('no stream')
  remote.respond(200, [])
  await local.write(new TextEncoder().encode('ping'))
  await local.end()
  await remote.write(new TextEncoder().encode('pong'))
  await remote.end()
  expect(new TextDecoder().decode(await readAll(remote.readable))).toBe('ping')
  expect(new TextDecoder().decode(await readAll(local.readable))).toBe('pong')
  await settle()
  expect(local.signal.aborted).toBe(false)
  expect(remote.signal.aborted).toBe(false)
  expect(hub.streamCount).toBe(0)
  expect(node.streamCount).toBe(0)
})

// --- the transport dies ----------------------------------------------------------------------

test('when the transport closes every stream is reset and every pending call rejects', async () => {
  const { hub, node, hubTransport } = muxPair()
  node.onStream('http', () => {})
  node.handle('never', () => new Promise(() => {}))
  const streams = [0, 1, 2].map(() =>
    hub.openStream({ kind: 'http', method: 'GET', path: '/', headers: [] }),
  )
  const calls = [hub.call('never'), hub.call('never', { a: 1 })].map((p) =>
    p.catch((e: unknown) => e),
  )
  await settle()
  expect(hub.streamCount).toBe(3)
  expect(hub.pendingCalls).toBe(2)

  hubTransport.close(1006, 'link lost')
  await settle()

  for (const stream of streams) {
    expect(stream.signal.aborted).toBe(true)
    const reason = stream.signal.reason as StreamResetError
    expect(reason.resetCode).toBe(ResetCode.TransportClosed)
  }
  for (const result of await Promise.all(calls)) expect(result).toBeInstanceOf(TunnelClosedError)
  expect(hub.streamCount).toBe(0)
  expect(hub.pendingCalls).toBe(0)
  expect(hub.isClosed).toBe(true)
  expect(await hub.closed).toMatchObject({ code: 1006, reason: 'link lost' })
  expect(node.isClosed).toBe(true)

  // And nothing more can be started on a closed link.
  expect(() => hub.openStream({ kind: 'http', method: 'GET', path: '/', headers: [] })).toThrow(
    TunnelClosedError,
  )
  await expect(hub.call('anything')).rejects.toBeInstanceOf(TunnelClosedError)
  expect(hub.sendEvent('x')).toBe(false)
})

test('a transport that is already closed when the mux is built closes the mux', async () => {
  const { muxTransport, peerTransport } = muxWithRawPeer('hub')
  peerTransport.close(1001, 'gone')
  await settle()
  expect(muxTransport.closed).toBe(true)
  const { TunnelMux } = await import('../src/tunnel')
  const late = new TunnelMux(muxTransport, { side: 'hub', heartbeat: false })
  expect(late.isClosed).toBe(true)
  expect(await late.closed).toMatchObject({ code: 1001 })
})

test('closing the mux locally closes the transport and tells listeners it was local', async () => {
  const { hub, node } = muxPair()
  const heard: unknown[] = []
  hub.onClose((info) => heard.push(info))
  hub.close(CloseCode.Normal, 'done')
  await settle()
  expect(heard).toEqual([{ code: 1000, reason: 'done', local: true }])
  expect(node.isClosed).toBe(true)
  expect(await node.closed).toMatchObject({ local: false, code: 1000 })
  // A listener added after the fact is called at once.
  let late = false
  hub.onClose(() => {
    late = true
  })
  expect(late).toBe(true)
})

// --- the receive path never throws ------------------------------------------------------------

test('a malformed frame closes the link with a protocol error', async () => {
  const { mux, peer, muxTransport } = muxWithRawPeer('hub')
  void muxTransport
  peer.sendRaw(new Uint8Array([0, 0, 0, 200, 1, 2, 3]))
  await settle()
  expect(mux.isClosed).toBe(true)
  expect(await mux.closed).toMatchObject({ code: CloseCode.ProtocolError, local: true })
})

test('an oversized frame closes the link with message-too-big', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  peer.sendRaw(new Uint8Array(2 * MiB))
  await settle()
  expect(await mux.closed).toMatchObject({ code: CloseCode.MessageTooBig })
})

test('an unknown message type is ignored', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const header = JSON.stringify({ t: 'from_the_future', x: 1 })
  const bytes = new TextEncoder().encode(header)
  const frame = new Uint8Array(4 + bytes.length)
  new DataView(frame.buffer).setUint32(0, bytes.length)
  frame.set(bytes, 4)
  peer.sendRaw(frame)
  await settle()
  expect(mux.isClosed).toBe(false)
})

test('an invalid message about a live stream resets just that stream', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const a = openHttp(mux)
  const b = openHttp(mux)
  await settle()
  peer.send({ t: 'window', sid: a.id, bytes: -1 } as never)
  await settle()
  expect(a.signal.aborted).toBe(true)
  expect(b.signal.aborted).toBe(false)
  expect(mux.isClosed).toBe(false)
})

test('a handshake message after the handshake closes the link', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  peer.send({ t: 'reject', reason: 'late' })
  await settle()
  expect(await mux.closed).toMatchObject({ code: CloseCode.ProtocolError })
})

test('a throwing event listener does not break the receive path', async () => {
  const { hub, node } = muxPair()
  const got: unknown[] = []
  node.onEvent('thing', () => {
    throw new Error('listener bug')
  })
  node.onEvent('thing', (data) => got.push(data))
  node.onEvent('*', (data, type) => got.push([type, data]))
  expect(hub.sendEvent('thing', { n: 1 })).toBe(true)
  await settle()
  expect(got).toEqual([{ n: 1 }, ['thing', { n: 1 }]])
  expect(node.isClosed).toBe(false)
})

test('an event unsubscribes', async () => {
  const { hub, node } = muxPair()
  const got: unknown[] = []
  const off = node.onEvent('t', (d) => got.push(d))
  hub.sendEvent('t', 1)
  await settle()
  off()
  hub.sendEvent('t', 2)
  await settle()
  expect(got).toEqual([1])
})

// --- transport back-pressure ------------------------------------------------------------------

test('a send waits while the transport is above the high-water mark, and resumes when it drains', async () => {
  const { mux, peer, muxTransport, clock } = muxWithRawPeer('hub')
  const stream = openHttp(mux)
  await settle()
  peer.send({ t: 'res', sid: stream.id, status: 200, headers: [] })
  muxTransport.bufferedAmount = HIGH_WATER_MARK_BYTES + 1

  let done = false
  const writing = stream.write(patternBytes(300 * KiB)).then(() => {
    done = true
  })
  await settle()
  expect(peer.ofType('data').length).toBe(0)

  // Still congested: polling finds it so, and nothing goes out.
  clock.advance(10)
  await settle()
  clock.advance(10)
  await settle()
  expect(peer.ofType('data').length).toBe(0)
  expect(done).toBe(false)

  // At the mark exactly is not above it.
  muxTransport.bufferedAmount = HIGH_WATER_MARK_BYTES
  clock.advance(10)
  await settle()
  await writing
  expect(peer.payloadBytes('data')).toBe(300 * KiB)
  expect(peer.ofType('data').map((f) => f.payload.byteLength)).toEqual([256 * KiB, 44 * KiB])
})

test('writers woken together each see what the one before queued', async () => {
  // The transport reports a queue that grows by what is sent into it, as a real
  // socket's does. Four writers wait on a congested link; when it clears, only as
  // many may go as fit under the mark, not all four at once.
  const { mux, peer, muxTransport, clock } = muxWithRawPeer('hub')
  const streams = [0, 1, 2, 3].map(() => openHttp(mux))
  await settle()
  for (const s of streams) peer.send({ t: 'res', sid: s.id, status: 200, headers: [] })
  let queued = HIGH_WATER_MARK_BYTES + 1
  Object.defineProperty(muxTransport, 'bufferedAmount', { get: () => queued, configurable: true })
  const realSend = muxTransport.send.bind(muxTransport)
  muxTransport.send = (frame: Uint8Array) => {
    queued += frame.byteLength
    realSend(frame)
  }

  for (const s of streams) void s.write(patternBytes(MAX_PAYLOAD_BYTES))
  await settle()
  expect(peer.ofType('data').length).toBe(0)

  queued = 0
  clock.advance(10)
  await settle()
  // 1 MiB mark / 256 KiB frames: at most five frames fit before the check trips; four writers want one each.
  const sentNow = peer.ofType('data').length
  expect(sentNow).toBeGreaterThan(0)
  expect(sentNow * MAX_PAYLOAD_BYTES).toBeLessThanOrEqual(
    HIGH_WATER_MARK_BYTES + MAX_PAYLOAD_BYTES + 1024,
  )
})

test('a reset while waiting on the transport ends the write', async () => {
  const { mux, peer, muxTransport, clock } = muxWithRawPeer('hub')
  const stream = openHttp(mux)
  await settle()
  peer.send({ t: 'res', sid: stream.id, status: 200, headers: [] })
  muxTransport.bufferedAmount = 10 * MiB
  const writing = stream.write(patternBytes(1000)).catch((e: unknown) => e)
  await settle()
  stream.reset()
  clock.advance(10)
  expect(await writing).toBeInstanceOf(StreamResetError)
  expect(clock.pendingTimers).toBe(0)
})

test('a closed link releases writers waiting on the transport', async () => {
  const { mux, peer, muxTransport, clock } = muxWithRawPeer('hub')
  const stream = openHttp(mux)
  await settle()
  peer.send({ t: 'res', sid: stream.id, status: 200, headers: [] })
  muxTransport.bufferedAmount = 10 * MiB
  const writing = stream.write(patternBytes(1000)).catch((e: unknown) => e)
  await settle()
  mux.close()
  expect(await writing).toBeInstanceOf(StreamResetError)
  expect(clock.pendingTimers).toBe(0)
})

// --- misc ------------------------------------------------------------------------------------

test('writes on one stream are ordered and `end` waits for them', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const stream = openHttp(mux)
  await settle()
  void stream.write(new TextEncoder().encode('one'))
  void stream.write(new TextEncoder().encode('two'))
  void stream.end()
  await settle()
  const kinds = peer.seen.filter((f) => f.header.t !== 'req').map((f) => f.header.t)
  expect(kinds).toEqual(['data', 'data', 'end'])
  expect(peer.ofType('data').map((f) => new TextDecoder().decode(f.payload))).toEqual([
    'one',
    'two',
  ])
  await sleep(0)
  // After `end`, writing is an error rather than a silent drop.
  await expect(stream.write(new Uint8Array(1))).rejects.toThrow(/closed for writing/)
})

test('one server per kind of stream: a second registration is an error until the first is removed', async () => {
  const { hub } = muxPair()
  const off = hub.onStream('http', () => {})
  expect(() => hub.onStream('http', () => {})).toThrow(/already have a server/)
  hub.onStream('ws', () => {}) // another kind is fine
  off()
  expect(() => hub.onStream('http', () => {})).not.toThrow()
})

test('a reset error names the code in words', () => {
  expect(new StreamResetError(ResetCode.StreamLimit, true).message).toBe(
    'stream reset: StreamLimit (3)',
  )
  expect(new StreamResetError(ResetCode.Cancelled, false).message).toContain('Cancelled')
  expect(new StreamResetError(4242, true).message).toBe('stream reset: code 4242 (4242)')
})

// --- what a queued payload keeps alive -------------------------------------------------------

test('an oversized payload under a small header closes the link with message-too-big', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const accepted: TunnelStream[] = []
  mux.onStream('http', (s) => {
    accepted.push(s)
  })
  peer.send({ t: 'req', sid: 2, method: 'POST', path: '/', headers: [] })
  await settle()
  peer.send({ t: 'data', sid: 2 }, new Uint8Array(MAX_PAYLOAD_BYTES))
  await settle()
  expect(mux.isClosed).toBe(false)
  expect(accepted[0]?.bufferedInboundBytes).toBe(MAX_PAYLOAD_BYTES)

  // Built by hand: encodeFrame itself refuses to make this frame.
  const header = new TextEncoder().encode('{"t":"data","sid":2}')
  const frame = new Uint8Array(4 + header.length + MAX_PAYLOAD_BYTES + 1)
  new DataView(frame.buffer).setUint32(0, header.length)
  frame.set(header, 4)
  peer.sendRaw(frame)
  await settle()
  expect(await mux.closed).toMatchObject({ code: CloseCode.MessageTooBig, local: true })
})

test('a queued payload is its own buffer: it does not keep the padded frame it came in alive', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const accepted: TunnelStream[] = []
  mux.onStream('http', (s) => {
    accepted.push(s)
  })
  peer.send({ t: 'req', sid: 2, method: 'POST', path: '/', headers: [] })
  await settle()
  const stream = accepted[0]
  if (!stream) throw new Error('no stream')

  // A header padded with a field this version strips, around a three-byte payload.
  const padded = { t: 'data', sid: 2, pad: 'x'.repeat(MAX_HEADER_BYTES - 64) } as never
  for (let i = 0; i < 8; i++) peer.send(padded, new Uint8Array([i, i, i]))
  await settle()
  expect(stream.isClosed).toBe(false)
  expect(stream.bufferedInboundBytes).toBe(24)

  const reader = stream.readable.getReader()
  for (let i = 0; i < 8; i++) {
    const { value } = await reader.read()
    expect(Array.from(value ?? [])).toEqual([i, i, i])
    // A view into the frame would report a backing buffer of ~256 KiB.
    expect(value?.buffer.byteLength).toBe(3)
  }
})
