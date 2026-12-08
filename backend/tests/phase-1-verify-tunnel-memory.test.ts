// What a receiving mux holds for a slow consumer, against what the design says
// it holds: stream.ts, "the hub never holds more than a window per stream
// however slow a browser is", and protocol.ts's MIN_FRAME_CREDIT_BYTES, "what
// is buffered stays bounded in entries as well as in bytes".
//
// Two measures. Payload bytes queued, as the stream itself counts them
// (`bufferedInboundBytes`). And bytes actually kept alive: a queued payload is
// a view into the frame it arrived in (decodeFrame's own note), so the whole
// frame buffer, header included, stays allocated while it waits. The second is
// read from process.memoryUsage().arrayBuffers after a full GC, and the queue
// itself is not inspected.

import { describe, expect, test } from 'bun:test'
import {
  encodeFrame,
  type FrameHandler,
  type FrameHeader,
  type FrameTransport,
  INITIAL_WINDOW_BYTES,
  MAX_HEADER_BYTES,
  MAX_PAYLOAD_BYTES,
  MAX_STREAMS,
  ResetCode,
  serveWebSocketChannels,
  type StreamResetError,
  TunnelMux,
  type TunnelStream,
  type WsChannel,
} from '../src/tunnel'
import { FakeClock, muxWithRawPeer, settle } from './tunnel-harness'

const KiB = 1024
const MiB = 1024 * KiB

/**
 * Frames go straight into the mux's receive path, synchronously and without
 * the copy MemoryTransport makes, so one frame object can be delivered many
 * times. That keeps a 512 MiB logical queue at ~128 MiB of real memory.
 */
class DirectTransport implements FrameTransport {
  bufferedAmount = 0
  readonly sent: Uint8Array[] = []
  private handler: FrameHandler | null = null
  send(frame: Uint8Array): void {
    this.sent.push(frame)
  }
  close(): void {}
  onFrame(cb: FrameHandler | null): void {
    this.handler = cb
  }
  onClose(): void {}
  deliver(frame: Uint8Array): void {
    this.handler?.(frame)
  }
}

function arrayBufferBytes(): number {
  Bun.gc(true)
  return process.memoryUsage().arrayBuffers
}

describe('a slow consumer across every stream a link may carry', () => {
  test(`${MAX_STREAMS} streams, nothing read: each holds exactly one window, and not a byte more`, async () => {
    const transport = new DirectTransport()
    const mux = new TunnelMux(transport, { side: 'hub', clock: new FakeClock(), heartbeat: false })
    const streams: TunnelStream[] = []
    mux.onStream('http', (s) => {
      streams.push(s)
    })
    await settle(1)

    const sids = Array.from({ length: MAX_STREAMS }, (_, i) => 2 * (i + 1))
    for (const sid of sids) {
      transport.deliver(encodeFrame({ t: 'req', sid, method: 'POST', path: '/', headers: [] }))
    }
    expect(streams).toHaveLength(MAX_STREAMS)

    let peak = 0
    for (const sid of sids) {
      const frame = encodeFrame({ t: 'data', sid }, new Uint8Array(MAX_PAYLOAD_BYTES))
      for (let i = 0; i < INITIAL_WINDOW_BYTES / MAX_PAYLOAD_BYTES; i++) transport.deliver(frame)
      peak = Math.max(peak, streams.reduce((sum, s) => sum + s.bufferedInboundBytes, 0))
    }

    // The number the design implies, and what was measured.
    expect(peak).toBe(MAX_STREAMS * INITIAL_WINDOW_BYTES)
    expect(peak).toBe(512 * MiB)
    expect(streams.every((s) => s.bufferedInboundBytes === INITIAL_WINDOW_BYTES && !s.isClosed)).toBe(true)

    // One byte more on any stream is refused, and that stream's queue is freed.
    transport.deliver(encodeFrame({ t: 'data', sid: 2 }, new Uint8Array(1)))
    expect((streams[0]?.signal.reason as StreamResetError).resetCode).toBe(ResetCode.FlowControl)
    expect(streams.reduce((sum, s) => sum + s.bufferedInboundBytes, 0)).toBe(peak - INITIAL_WINDOW_BYTES)
    mux.close()
  })
})

describe('what the queue keeps alive, not only what it counts', () => {
  // A data frame may carry fields its type does not define (additive changes
  // are allowed, protocol.ts), so a header can be padded up to MAX_HEADER_BYTES
  // around a one-byte payload. The frame costs 1 KiB of credit.
  const padded = (sid: number) =>
    ({ t: 'data', sid, pad: 'x'.repeat(MAX_HEADER_BYTES - 64) }) as unknown as FrameHeader

  test('an HTTP stream that is not read keeps no more than one window (plus a frame) of memory', async () => {
    const { mux, peer } = muxWithRawPeer('hub')
    const streams: TunnelStream[] = []
    mux.onStream('http', (s) => {
      streams.push(s)
    })
    peer.send({ t: 'req', sid: 2, method: 'POST', path: '/', headers: [] })
    await settle()

    const FRAMES = 64
    const before = arrayBufferBytes()
    for (let i = 0; i < FRAMES; i++) peer.send(padded(2), new Uint8Array(1))
    await settle(4)
    const retained = arrayBufferBytes() - before
    const stream = streams[0] as TunnelStream

    expect(stream.isClosed).toBe(false)
    // What the stream counts, and what the frames cost in credit.
    expect(stream.bufferedInboundBytes).toBe(FRAMES)
    // Retained, measured: about FRAMES x 256 KiB. At the window's 1024-frame
    // ceiling that is 256 MiB for one stream, 128 GiB across 512.
    console.log(
      `[memory] ${FRAMES} one-byte frames with padded headers: queued ${stream.bufferedInboundBytes} B, ` +
        `credit spent ${FRAMES} KiB, memory retained ${(retained / MiB).toFixed(1)} MiB`,
    )
    expect(retained).toBeLessThanOrEqual(INITIAL_WINDOW_BYTES + MAX_HEADER_BYTES + MAX_PAYLOAD_BYTES)
    mux.close()
  })

  test('a WebSocket message being reassembled is bounded by more than the 16 MiB payload cap alone', async () => {
    const { mux, peer } = muxWithRawPeer('hub')
    const channels: WsChannel[] = []
    serveWebSocketChannels(mux, (upgrade) => {
      channels.push(upgrade.accept())
    })
    peer.send({ t: 'req', sid: 2, method: 'GET', path: '/ws', headers: [], ws: true })
    await settle()
    const channel = channels[0] as WsChannel
    // The reader is waiting for a message: every fragment is taken (and its
    // credit granted back) as it arrives, while the message is held open.
    const pending = channel.receive()

    // More fragments than a whole window's worth of frames, and the window
    // never closes: credit is not what bounds reassembly.
    // The peer keeps to its credit, as an honest sender would: it waits for
    // `window` grants rather than overrunning the window.
    const FRAGMENTS = 3 * 1024
    const grantedSoFar = () => peer.ofType('window').reduce((sum, f) => sum + (f.header.bytes as number), 0)
    let spent = 0
    for (let i = 0; i < FRAGMENTS; i++) {
      while (INITIAL_WINDOW_BYTES + grantedSoFar() - spent < KiB) await settle(1)
      peer.send({ t: 'ws_msg', sid: 2, binary: true, fin: false }, new Uint8Array(1))
      spent += KiB
    }
    await settle(6)
    expect(peer.ofType('reset')).toEqual([])
    const granted = peer.ofType('window').reduce((sum, f) => sum + (f.header.bytes as number), 0)
    expect(granted).toBeGreaterThan(INITIAL_WINDOW_BYTES)

    // And each held fragment keeps its whole frame: 64 padded ones.
    const before = arrayBufferBytes()
    for (let i = 0; i < 64; i++) {
      peer.send({ ...(padded(2) as object), t: 'ws_msg', binary: true, fin: false } as unknown as FrameHeader, new Uint8Array(1))
    }
    await settle(6)
    const retained = arrayBufferBytes() - before
    console.log(
      `[memory] ws reassembly: ${FRAGMENTS + 64} fragments held, payload ${FRAGMENTS + 64} B, ` +
        `credit granted back ${(granted / MiB).toFixed(1)} MiB, 64 padded fragments retain ${(retained / MiB).toFixed(1)} MiB`,
    )
    expect(retained).toBeLessThanOrEqual(INITIAL_WINDOW_BYTES + MAX_HEADER_BYTES + MAX_PAYLOAD_BYTES)
    mux.close()
    await pending.catch(() => null)
  })
})
