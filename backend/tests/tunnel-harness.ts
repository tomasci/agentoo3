// Shared helpers for the tunnel tests: a clock that moves only when told, a raw
// peer that speaks frames without a mux, and a few byte utilities. Not a test
// file itself.

import { createHash } from 'node:crypto'
import {
  type Clock,
  createMemoryTransportPair,
  decodeFrame,
  encodeFrame,
  type FrameHeader,
  type MemoryTransport,
  type MuxOptions,
  TunnelMux,
} from '../src/tunnel'

/** Time and timers that only move when a test says so. */
export class FakeClock implements Clock {
  private current = 1_000_000
  private nextId = 1
  private timers = new Map<number, { due: number; fn: () => void }>()
  /** Every delay ever scheduled, in order, for tests that check a schedule. */
  readonly scheduled: number[] = []
  /** Whether each of those timers asked to keep the process alive. */
  readonly keepAlive: boolean[] = []

  now(): number {
    return this.current
  }

  setTimeout(fn: () => void, ms: number, options?: { keepAlive?: boolean }): unknown {
    const id = this.nextId++
    this.scheduled.push(ms)
    this.keepAlive.push(options?.keepAlive === true)
    this.timers.set(id, { due: this.current + ms, fn })
    return id
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number)
  }

  get pendingTimers(): number {
    return this.timers.size
  }

  /** Moves time forward, firing each timer that falls due at the moment it is due. */
  advance(ms: number): void {
    const target = this.current + ms
    for (;;) {
      let nextId: number | undefined
      let nextDue = Number.POSITIVE_INFINITY
      for (const [id, timer] of this.timers) {
        if (timer.due <= target && timer.due < nextDue) {
          nextDue = timer.due
          nextId = id
        }
      }
      if (nextId === undefined) break
      const timer = this.timers.get(nextId)
      this.timers.delete(nextId)
      this.current = Math.max(this.current, nextDue)
      timer?.fn()
    }
    this.current = target
  }
}

/** Lets every queued microtask and the I/O callbacks behind them run. */
export async function settle(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

export interface SeenFrame {
  header: { t: string } & Record<string, unknown>
  payload: Uint8Array
}

/** Speaks frames straight onto a transport, and records what arrives. */
export class RawPeer {
  readonly seen: SeenFrame[] = []

  constructor(readonly transport: MemoryTransport) {
    transport.onFrame((frame) => {
      const decoded = decodeFrame(frame)
      if (decoded.ok) this.seen.push({ header: decoded.header, payload: decoded.payload.slice() })
    })
  }

  send(header: FrameHeader, payload?: Uint8Array): void {
    this.transport.send(encodeFrame(header, payload))
  }

  /** Sends bytes that are not necessarily a valid frame. */
  sendRaw(bytes: Uint8Array): void {
    this.transport.send(bytes)
  }

  ofType(t: string): SeenFrame[] {
    return this.seen.filter((frame) => frame.header.t === t)
  }

  payloadBytes(t = 'data', sid?: number): number {
    return this.ofType(t)
      .filter((frame) => sid === undefined || frame.header.sid === sid)
      .reduce((sum, frame) => sum + frame.payload.byteLength, 0)
  }

  clear(): void {
    this.seen.length = 0
  }
}

/** Two muxes joined by an in-memory link, on a shared fake clock. */
export function muxPair(options: { hub?: Partial<MuxOptions>; node?: Partial<MuxOptions> } = {}) {
  const [hubTransport, nodeTransport] = createMemoryTransportPair()
  const clock = new FakeClock()
  const hub = new TunnelMux(hubTransport, {
    side: 'hub',
    clock,
    heartbeat: false,
    ...options.hub,
  })
  const node = new TunnelMux(nodeTransport, {
    side: 'node',
    clock,
    heartbeat: false,
    ...options.node,
  })
  return { hub, node, hubTransport, nodeTransport, clock }
}

/** A mux on one end of a link whose other end is a `RawPeer`. */
export function muxWithRawPeer(side: 'hub' | 'node' = 'hub', options: Partial<MuxOptions> = {}) {
  const [muxTransport, peerTransport] = createMemoryTransportPair()
  const clock = new FakeClock()
  const mux = new TunnelMux(muxTransport, { side, clock, heartbeat: false, ...options })
  const peer = new RawPeer(peerTransport)
  return { mux, peer, muxTransport, peerTransport, clock }
}

export function patternBytes(length: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(length)
  let x = seed >>> 0 || 1
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    bytes[i] = x >>> 24
  }
  return bytes
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  const reader = stream.getReader()
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/** A body stream that yields `total` bytes in chunks of `chunkSize`, counting what was pulled. */
export function generatedBody(total: number, chunkSize: number, seed = 7) {
  const source = patternBytes(total, seed)
  let offset = 0
  const state = { pulled: 0, cancelled: false }
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (offset >= total) {
          controller.close()
          return
        }
        const chunk = source.subarray(offset, Math.min(total, offset + chunkSize))
        offset += chunk.byteLength
        state.pulled += chunk.byteLength
        controller.enqueue(chunk.slice())
      },
      cancel() {
        state.cancelled = true
      },
    },
    { highWaterMark: 0 },
  )
  return { stream, source, state }
}

/** Waits for something real (a socket) to become true, failing loudly instead of racing a fixed sleep. */
export async function until(
  condition: () => boolean,
  what: string,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
