// A hostile peer against one TunnelMux: frames that break every rule the mux
// enforces, sent from the side that can only be reached after the handshake
// (an authenticated but compromised node attacking the hub). For each: what the
// mux does about it, that nothing throws out of the receive path (it would be
// caught and turned into an `internal error` close, which the log spy sees),
// and that no promise rejection goes unhandled.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  CloseCode,
  FRAME_PREFIX_BYTES,
  type FrameHeader,
  INITIAL_WINDOW_BYTES,
  MAX_FRAME_BYTES,
  MAX_HEADER_BYTES,
  MAX_INFLIGHT_RPC,
  MAX_PAYLOAD_BYTES,
  ResetCode,
  RpcErrorCode,
  type StreamResetError,
  type TunnelStream,
} from '../src/tunnel'
import { muxWithRawPeer, settle } from './tunnel-harness'

let unhandled = 0
const onUnhandled = () => {
  unhandled++
}
beforeAll(() => {
  process.on('unhandledRejection', onUnhandled)
})
afterAll(() => {
  process.off('unhandledRejection', onUnhandled)
  expect(unhandled).toBe(0)
})

/** A hub-side mux, its log, and a raw node peer. Streams the peer opens are kept, unread. */
function hostile() {
  const errors: string[] = []
  const warns: string[] = []
  const setup = muxWithRawPeer('hub', {
    log: { error: (m) => errors.push(m), warn: (m) => warns.push(m) },
  })
  const accepted: TunnelStream[] = []
  setup.mux.onStream('http', (s) => {
    accepted.push(s)
  })
  setup.mux.onStream('ws', (s) => {
    accepted.push(s)
  })
  return { ...setup, errors, warns, accepted }
}

const resetsFor = (peer: { ofType(t: string): Array<{ header: Record<string, unknown> }> }, sid: number) =>
  peer
    .ofType('reset')
    .filter((f) => f.header.sid === sid)
    .map((f) => f.header.code)

/** A frame with a hand-set prefix, for lengths that do not match what follows. */
function rawFrame(headerLengthField: number, headerBytes: Uint8Array, payload = new Uint8Array(0)) {
  const out = new Uint8Array(FRAME_PREFIX_BYTES + headerBytes.byteLength + payload.byteLength)
  new DataView(out.buffer).setUint32(0, headerLengthField, false)
  out.set(headerBytes, FRAME_PREFIX_BYTES)
  out.set(payload, FRAME_PREFIX_BYTES + headerBytes.byteLength)
  return out
}

// ======================================================= ignoring the window ===

describe('a peer that ignores its credit', () => {
  test('exactly one window is accepted, the next byte resets the stream FlowControl, and the rest is dropped unbuffered', async () => {
    const { mux, peer, accepted, errors } = hostile()
    peer.send({ t: 'req', sid: 2, method: 'POST', path: '/', headers: [] })
    await settle()
    const stream = accepted[0] as TunnelStream
    for (let i = 0; i < INITIAL_WINDOW_BYTES / MAX_PAYLOAD_BYTES; i++) {
      peer.send({ t: 'data', sid: 2 }, new Uint8Array(MAX_PAYLOAD_BYTES))
    }
    await settle(4)
    expect(stream.isClosed).toBe(false)
    expect(stream.bufferedInboundBytes).toBe(INITIAL_WINDOW_BYTES)

    peer.send({ t: 'data', sid: 2 }, new Uint8Array(1))
    await settle()
    expect((stream.signal.reason as StreamResetError).resetCode).toBe(ResetCode.FlowControl)
    expect(resetsFor(peer, 2)).toEqual([ResetCode.FlowControl])
    // What was queued is released with the stream.
    expect(stream.bufferedInboundBytes).toBe(0)

    // The peer carries on regardless: 64 MiB more for the dead stream.
    for (let i = 0; i < 256; i++) peer.send({ t: 'data', sid: 2 }, new Uint8Array(MAX_PAYLOAD_BYTES))
    await settle(6)
    expect(mux.isClosed).toBe(false)
    expect(mux.streamCount).toBe(0)
    expect(stream.bufferedInboundBytes).toBe(0)
    // Dropped silently: one reset, not one per frame (no reflection to amplify).
    expect(resetsFor(peer, 2)).toEqual([ResetCode.FlowControl])
    expect(errors).toEqual([])
  })

  test('the same holds for a WebSocket channel, counted in ws_msg frames with fin unset', async () => {
    const { mux, peer, accepted, errors } = hostile()
    peer.send({ t: 'req', sid: 2, method: 'GET', path: '/ws', headers: [], ws: true })
    await settle()
    const stream = accepted[0] as TunnelStream
    stream.respond(101, [])
    // 1024 frames of one byte spend the whole window at the 1 KiB floor.
    for (let i = 0; i < 1024; i++) peer.send({ t: 'ws_msg', sid: 2, binary: true, fin: false }, new Uint8Array(1))
    await settle(4)
    expect(stream.isClosed).toBe(false)
    peer.send({ t: 'ws_msg', sid: 2, binary: true, fin: true }, new Uint8Array(1))
    await settle()
    expect(resetsFor(peer, 2)).toEqual([ResetCode.FlowControl])
    expect(mux.isClosed).toBe(false)
    expect(errors).toEqual([])
  })

  test('window grants beyond 2^31-1 in total do not overflow the sender', async () => {
    const { mux, peer, errors } = hostile()
    const stream = mux.openStream({ kind: 'http', method: 'GET', path: '/', headers: [] })
    for (let i = 0; i < 10; i++) peer.send({ t: 'window', sid: stream.id, bytes: 2 ** 31 - 1 })
    await settle()
    expect(stream.availableCredit).toBe(2 ** 31 - 1)
    expect(errors).toEqual([])
  })
})

// ============================================================== stream ids ===

describe('stream ids the peer must not use', () => {
  test('reusing an id ends the live stream under it and refuses the attempt', async () => {
    const { mux, peer, accepted } = hostile()
    peer.send({ t: 'req', sid: 4, method: 'GET', path: '/', headers: [] })
    await settle()
    peer.send({ t: 'req', sid: 4, method: 'GET', path: '/again', headers: [] })
    await settle()
    expect(accepted).toHaveLength(1)
    expect((accepted[0]?.signal.reason as StreamResetError).resetCode).toBe(ResetCode.ProtocolError)
    expect(resetsFor(peer, 4)).toEqual([ResetCode.ProtocolError])
    expect(mux.streamCount).toBe(0)
    expect(mux.isClosed).toBe(false)
  })

  test('a decreasing id is refused and does not touch the stream above it', async () => {
    const { mux, peer, accepted } = hostile()
    peer.send({ t: 'req', sid: 8, method: 'GET', path: '/', headers: [] })
    peer.send({ t: 'req', sid: 6, method: 'GET', path: '/', headers: [] })
    await settle()
    expect(accepted.map((s) => s.id)).toEqual([8])
    expect(resetsFor(peer, 6)).toEqual([ResetCode.ProtocolError])
    expect(accepted[0]?.isClosed).toBe(false)
    expect(mux.streamCount).toBe(1)
  })

  test("an id of the hub's own parity is refused", async () => {
    const { peer, accepted } = hostile()
    peer.send({ t: 'req', sid: 3, method: 'GET', path: '/', headers: [] })
    await settle()
    expect(accepted).toEqual([])
    expect(resetsFor(peer, 3)).toEqual([ResetCode.ProtocolError])
  })

  test('ids that are not positive safe integers are dropped without opening anything or closing the link', async () => {
    const { mux, peer, accepted, errors } = hostile()
    for (const sid of [0, -2, 2.5, '2', 2 ** 53, Number.MAX_VALUE, null, true]) {
      peer.send({ t: 'req', sid, method: 'GET', path: '/', headers: [] } as unknown as FrameHeader)
    }
    await settle()
    expect(accepted).toEqual([])
    expect(mux.isClosed).toBe(false)
    expect(errors).toEqual([])
    // The link still works: a proper id opens.
    peer.send({ t: 'req', sid: 2, method: 'GET', path: '/', headers: [] })
    await settle()
    expect(accepted.map((s) => s.id)).toEqual([2])
  })
})

// ============================================== frames for streams not open ===

describe('frames about streams that do not exist', () => {
  const ABOUT = (sid: number): Array<[FrameHeader, Uint8Array?]> => [
    [{ t: 'data', sid }, new Uint8Array(100)],
    [{ t: 'ws_msg', sid, binary: true, fin: true }, new Uint8Array(100)],
    [{ t: 'end', sid }],
    [{ t: 'res', sid, status: 200, headers: [] }],
    [{ t: 'window', sid, bytes: 1000 }],
    [{ t: 'reset', sid, code: 1 }],
    [{ t: 'ws_close', sid, code: 1000, reason: '' }],
  ]

  test('never opened: every kind is ignored, nothing is sent back, the link stays up', async () => {
    const { mux, peer, errors } = hostile()
    for (const [h, p] of ABOUT(1000)) peer.send(h, p)
    for (const [h, p] of ABOUT(1001)) peer.send(h, p)
    await settle()
    expect(mux.isClosed).toBe(false)
    expect(mux.streamCount).toBe(0)
    expect(peer.seen).toEqual([])
    expect(errors).toEqual([])
  })

  test('already finished (ended both ways) or reset: every kind is ignored', async () => {
    const { mux, peer, accepted, errors } = hostile()
    peer.send({ t: 'req', sid: 2, method: 'GET', path: '/', headers: [] })
    peer.send({ t: 'req', sid: 4, method: 'GET', path: '/', headers: [] })
    await settle()
    const [done, reset] = accepted as [TunnelStream, TunnelStream]
    done.respond(200, [])
    await done.end()
    peer.send({ t: 'end', sid: 2 })
    reset.reset()
    await settle()
    expect(done.isClosed && reset.isClosed).toBe(true)
    peer.clear()
    for (const [h, p] of [...ABOUT(2), ...ABOUT(4)]) peer.send(h, p)
    await settle()
    expect(peer.seen).toEqual([])
    expect(mux.isClosed).toBe(false)
    expect(mux.streamCount).toBe(0)
    expect(errors).toEqual([])
  })
})

// ======================================================= malformed framing ===

describe('frames that are wrong as frames', () => {
  const header = (o: object) => new TextEncoder().encode(JSON.stringify(o))
  const CASES: Array<[string, () => Uint8Array, number]> = [
    ['a header length beyond the buffer', () => rawFrame(100, header({ t: 'ping' })), CloseCode.ProtocolError],
    ['a header length of 0xFFFFFFFF', () => rawFrame(0xffffffff, header({ t: 'ping' })), CloseCode.ProtocolError],
    ['a header length of 1', () => rawFrame(1, header({ t: 'ping' })), CloseCode.ProtocolError],
    ['three bytes, shorter than the prefix', () => new Uint8Array([0, 0, 0]), CloseCode.ProtocolError],
    ['invalid UTF-8 in the header', () => rawFrame(6, new Uint8Array([0x7b, 0xff, 0xfe, 0x22, 0x7d, 0x20])), CloseCode.ProtocolError],
    ['a UTF-8-encoded surrogate in the header', () => {
      const bad = new Uint8Array([...header({ t: 'event', type: 'x', data: 'AAA' })])
      const at = bad.indexOf(0x41)
      bad.set([0xed, 0xa0, 0x80], at)
      return rawFrame(bad.byteLength, bad)
    }, CloseCode.ProtocolError],
    ['a header that is JSON but not an object', () => rawFrame(2, header([])), CloseCode.ProtocolError],
    ['a header with no type', () => { const h = header({ sid: 2 }); return rawFrame(h.byteLength, h) }, CloseCode.ProtocolError],
    ['a header over 256 KiB', () => {
      const h = header({ t: 'ping', pad: 'x'.repeat(MAX_HEADER_BYTES) })
      return rawFrame(h.byteLength, h)
    }, CloseCode.ProtocolError],
    ['a frame over the frame cap', () => {
      const h = header({ t: 'data', sid: 2 })
      return rawFrame(h.byteLength, h, new Uint8Array(MAX_FRAME_BYTES))
    }, CloseCode.MessageTooBig],
  ]
  for (const [label, make, code] of CASES) {
    test(`${label}: the link closes with ${code}, and nothing throws`, async () => {
      const { mux, peer, errors } = hostile()
      peer.sendRaw(make())
      await settle()
      expect(mux.isClosed).toBe(true)
      const info = await mux.closed
      expect({ code: info.code, local: info.local }).toEqual({ code, local: true })
      expect(errors).toEqual([])
    })
  }

  test('a deeply nested header within the size cap does not crash the receive path', async () => {
    const { mux, peer, errors } = hostile()
    const depth = 100_000
    const text = `{"t":"event","type":"x","data":${'['.repeat(depth)}${']'.repeat(depth)}}`
    const bytes = new TextEncoder().encode(text)
    expect(bytes.byteLength).toBeLessThanOrEqual(MAX_HEADER_BYTES)
    const got: unknown[] = []
    mux.onEvent('x', (d) => got.push(d))
    peer.sendRaw(rawFrame(bytes.byteLength, bytes))
    await settle()
    // Either the event arrives or the link closes as a bad frame; never an internal error.
    expect(errors).toEqual([])
    if (mux.isClosed) expect((await mux.closed).code).toBe(CloseCode.ProtocolError)
    else expect(got).toHaveLength(1)
  })
})

// ======================================================== oversized payload ===

describe('a payload over the 256 KiB per-frame cap', () => {
  // The protocol caps a data/ws_msg payload at MAX_PAYLOAD_BYTES. A frame whose
  // header is small can carry up to MAX_HEADER_BYTES more than that and still
  // be under MAX_FRAME_BYTES; the receiver should refuse it, not take it.
  test('a 256 KiB + 1 byte data payload is refused', async () => {
    const { mux, peer, accepted } = hostile()
    peer.send({ t: 'req', sid: 2, method: 'POST', path: '/', headers: [] })
    await settle()
    const stream = accepted[0] as TunnelStream
    const h = new TextEncoder().encode(JSON.stringify({ t: 'data', sid: 2 }))
    peer.sendRaw(rawFrame(h.byteLength, h, new Uint8Array(MAX_PAYLOAD_BYTES + 1)))
    await settle()
    const refused = mux.isClosed || stream.isClosed
    expect({ refused, buffered: stream.bufferedInboundBytes }).toEqual({ refused: true, buffered: 0 })
  })
})

// ================================================================ rpc flood ===

describe('an RPC flood', () => {
  test(`past ${MAX_INFLIGHT_RPC} in flight every call is answered busy at once, and the handler runs ${MAX_INFLIGHT_RPC} times`, async () => {
    const { mux, peer, errors } = hostile()
    let started = 0
    const release: Array<() => void> = []
    mux.handle('slow', () => {
      started++
      return new Promise<string>((resolve) => release.push(() => resolve('done')))
    })
    const TOTAL = 5_000
    for (let id = 0; id < TOTAL; id++) peer.send({ t: 'rpc', id, method: 'slow' })
    await settle(6)
    expect(started).toBe(MAX_INFLIGHT_RPC)
    const results = peer.ofType('rpc_result').map((f) => f.header)
    expect(results).toHaveLength(TOTAL - MAX_INFLIGHT_RPC)
    expect(results.every((r) => r.ok === false && (r.error as { code: string }).code === RpcErrorCode.Busy)).toBe(true)
    expect(mux.isClosed).toBe(false)

    // Releasing them answers each once and frees the slots for new calls.
    for (const r of release.splice(0)) r()
    await settle()
    expect(peer.ofType('rpc_result').filter((f) => f.header.ok === true)).toHaveLength(MAX_INFLIGHT_RPC)
    peer.send({ t: 'rpc', id: TOTAL, method: 'slow' })
    await settle()
    expect(started).toBe(MAX_INFLIGHT_RPC + 1)
    expect(errors).toEqual([])
  })

  test('a flood of malformed and unknown calls is answered, one result each, and the link stays up', async () => {
    const { mux, peer, errors } = hostile()
    for (let id = 0; id < 2_000; id++) {
      peer.send(
        (id % 2 === 0
          ? { t: 'rpc', id, method: '' }
          : { t: 'rpc', id, method: `nope-${id}` }) as FrameHeader,
      )
    }
    await settle(6)
    const results = peer.ofType('rpc_result').map((f) => (f.header.error as { code: string }).code)
    expect(results).toHaveLength(2_000)
    expect(new Set(results)).toEqual(new Set([RpcErrorCode.BadRequest, RpcErrorCode.UnknownMethod]))
    expect(mux.isClosed).toBe(false)
    expect(errors).toEqual([])
  })
})

