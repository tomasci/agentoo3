// WebSocket channels over streams: open and refuse, whole-message framing with
// `fin`, flow control, and close codes.

import { expect, test } from 'bun:test'
import {
  decodeFrame,
  FrameTooLargeError,
  INITIAL_WINDOW_BYTES,
  MAX_HEADER_BYTES,
  MAX_PAYLOAD_BYTES,
  MAX_WS_MESSAGE_BYTES,
  normalizeWsCloseCode,
  openWebSocketChannel,
  ResetCode,
  serveWebSocketChannels,
  type TunnelMux,
  truncateUtf8,
  WINDOW_UPDATE_MIN_BYTES,
  type WsChannel,
  WsOpenError,
  type WsUpgradeHandler,
} from '../src/tunnel'
import { muxPair, muxWithRawPeer, patternBytes, settle } from './tunnel-harness'

const KiB = 1024

/** A node that accepts every channel and hands it to the test. */
function acceptingPair(options: { maxMessageBytes?: number } = {}) {
  const pair = muxPair()
  const channels: WsChannel[] = []
  const upgrades: Array<{ path: string; headers: Headers }> = []
  serveWebSocketChannels(
    pair.node,
    (upgrade) => {
      upgrades.push({ path: upgrade.path, headers: upgrade.headers })
      channels.push(upgrade.accept())
    },
    options,
  )
  return { ...pair, channels, upgrades }
}

async function open(hub: TunnelMux, path = '/ws') {
  return openWebSocketChannel(hub, { path })
}

function wsFrames(transport: { onSend: ((frame: Uint8Array) => void) | null }) {
  const frames: Array<{ binary: boolean; fin: boolean; length: number }> = []
  transport.onSend = (frame) => {
    const decoded = decodeFrame(frame)
    if (decoded.ok && decoded.header.t === 'ws_msg') {
      frames.push({
        binary: decoded.header.binary as boolean,
        fin: decoded.header.fin as boolean,
        length: decoded.payload.byteLength,
      })
    }
  }
  return frames
}

// --- open ---------------------------------------------------------------------------------------

test('a channel opens with 101 and carries text and binary both ways', async () => {
  const { hub, channels, upgrades } = acceptingPair()
  const hubSide = await openWebSocketChannel(hub, {
    path: '/stable/?folder=/work',
    headers: { 'sec-websocket-protocol': 'vscode' },
  })
  await settle()
  const nodeSide = channels[0]
  if (!nodeSide) throw new Error('not accepted')
  expect(upgrades[0]?.path).toBe('/stable/?folder=/work')
  expect(upgrades[0]?.headers.get('sec-websocket-protocol')).toBe('vscode')

  await hubSide.send('hello from the hub')
  await nodeSide.send(new Uint8Array([1, 2, 3, 250]))
  await nodeSide.send('héllo 🙂 from the node')
  await hubSide.send(new Uint8Array([9, 8, 7]))

  expect(await nodeSide.receive()).toEqual({ binary: false, data: 'hello from the hub' })
  expect(await nodeSide.receive()).toEqual({ binary: true, data: new Uint8Array([9, 8, 7]) })
  expect(await hubSide.receive()).toEqual({ binary: true, data: new Uint8Array([1, 2, 3, 250]) })
  expect(await hubSide.receive()).toEqual({ binary: false, data: 'héllo 🙂 from the node' })
})

test('empty messages are real messages', async () => {
  const { hub, channels } = acceptingPair()
  const hubSide = await open(hub)
  await settle()
  await hubSide.send('')
  await hubSide.send(new Uint8Array(0))
  const nodeSide = channels[0]
  expect(await nodeSide?.receive()).toEqual({ binary: false, data: '' })
  expect(await nodeSide?.receive()).toEqual({ binary: true, data: new Uint8Array(0) })
})

test('the channel is an async iterable of messages', async () => {
  const { hub, channels } = acceptingPair()
  const hubSide = await open(hub)
  await settle()
  const nodeSide = channels[0]
  if (!nodeSide) throw new Error('not accepted')
  for (const word of ['a', 'b', 'c']) await hubSide.send(word)
  void hubSide.close(1000, 'done')
  const got: string[] = []
  for await (const message of nodeSide) got.push(String(message.data))
  expect(got).toEqual(['a', 'b', 'c'])
})

// --- failure statuses ---------------------------------------------------------------------------

test('a refused channel fails the open with the status', async () => {
  const pair = muxPair()
  serveWebSocketChannels(pair.node, (upgrade) => upgrade.refuse(403))
  const error = await open(pair.hub).catch((e: unknown) => e)
  expect(error).toBeInstanceOf(WsOpenError)
  expect((error as WsOpenError).status).toBe(403)
  await settle()
  expect(pair.hub.streamCount).toBe(0)
  expect(pair.node.streamCount).toBe(0)
})

test('a handler that throws before deciding answers 500; one that returns undecided answers 502', async () => {
  const thrower = muxPair()
  serveWebSocketChannels(
    thrower.node,
    () => {
      throw new Error('upstream refused')
    },
    { log: { error: () => {} } },
  )
  expect(await open(thrower.hub).catch((e: unknown) => e)).toMatchObject({ status: 500 })

  const forgetful = muxPair()
  serveWebSocketChannels(forgetful.node, () => {}, { log: { warn: () => {} } })
  expect(await open(forgetful.hub).catch((e: unknown) => e)).toMatchObject({ status: 502 })
})

test('a handler may take its time deciding', async () => {
  const pair = muxPair()
  serveWebSocketChannels(pair.node, async (upgrade) => {
    await settle(5) // connecting upstream
    upgrade.accept()
  })
  const channel = await open(pair.hub)
  expect(channel).toBeDefined()
})

test('a handler that throws after accepting has the channel reset', async () => {
  const pair = muxPair()
  serveWebSocketChannels(
    pair.node,
    (upgrade) => {
      upgrade.accept()
      throw new Error('late failure')
    },
    { log: { error: () => {} } },
  )
  const channel = await open(pair.hub)
  expect(await channel.closed).toMatchObject({ code: 1006 })
  expect(channel.signal.aborted).toBe(true)
})

test('deciding twice, or after returning, is an error', async () => {
  const pair = muxPair()
  const errors: unknown[] = []
  let late: (() => unknown) | undefined
  serveWebSocketChannels(pair.node, (upgrade) => {
    upgrade.accept()
    try {
      upgrade.accept()
    } catch (e) {
      errors.push(e)
    }
    try {
      upgrade.refuse(403)
    } catch (e) {
      errors.push(e)
    }
    late = () => upgrade.refuse(404)
  })
  await open(pair.hub)
  expect(errors).toHaveLength(2)
  expect(String(errors[0])).toContain('already answered')
  expect(() => late?.()).toThrow(/already answered|already returned/)
})

test('a refusal needs a failure status', async () => {
  const pair = muxPair()
  let threw: unknown
  serveWebSocketChannels(pair.node, (upgrade) => {
    try {
      upgrade.refuse(101)
    } catch (e) {
      threw = e
    }
    upgrade.refuse(400)
  })
  await expect(open(pair.hub)).rejects.toMatchObject({ status: 400 })
  expect(threw).toBeInstanceOf(RangeError)
})

test('with nobody serving channels the open is refused', async () => {
  const { hub } = muxPair()
  const error = await open(hub).catch((e: unknown) => e)
  expect(error).toMatchObject({ resetCode: ResetCode.Refused })
})

test('aborting the signal while opening resets the channel', async () => {
  const pair = muxPair()
  serveWebSocketChannels(pair.node, async (upgrade) => {
    await new Promise(() => {})
    upgrade.accept()
  })
  const controller = new AbortController()
  const pending = openWebSocketChannel(pair.hub, { path: '/ws', signal: controller.signal }).catch(
    (e: unknown) => e,
  )
  await settle()
  controller.abort()
  expect(await pending).toMatchObject({ code: 'stream_reset' })
  await settle()
  expect(pair.node.streamCount).toBe(0)
})

// --- messages over 256 KiB ----------------------------------------------------------------------

test('a large message is split into frames with fin on the last, and reassembled whole', async () => {
  const { hub, hubTransport, channels } = acceptingPair()
  const frames = wsFrames(hubTransport)
  const hubSide = await open(hub)
  await settle()
  const nodeSide = channels[0]
  if (!nodeSide) throw new Error('not accepted')

  const size = 3 * 256 * KiB + 1234
  const message = patternBytes(size, 77)
  await hubSide.send(message)
  const received = await nodeSide.receive()

  expect(frames.map((f) => f.length)).toEqual([256 * KiB, 256 * KiB, 256 * KiB, 1234])
  expect(frames.map((f) => f.fin)).toEqual([false, false, false, true])
  expect(frames.every((f) => f.binary)).toBe(true)
  expect(Math.max(...frames.map((f) => f.length))).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES)
  expect(received?.binary).toBe(true)
  expect(Buffer.from(received?.data as Uint8Array).equals(Buffer.from(message))).toBe(true)
})

test('a text message split in the middle of a multi-byte character is reassembled intact', async () => {
  const { hub, hubTransport, channels } = acceptingPair()
  const frames = wsFrames(hubTransport)
  const hubSide = await open(hub)
  await settle()
  // 256 KiB is even; start with one ASCII byte so every 3-byte character straddles a cut somewhere.
  const text = `a${'日本語🙂'.repeat(40_000)}`
  await hubSide.send(text)
  const received = await channels[0]?.receive()
  expect(frames.length).toBeGreaterThan(1)
  expect(frames.at(-1)?.fin).toBe(true)
  expect(frames.slice(0, -1).every((f) => !f.fin)).toBe(true)
  expect(frames.every((f) => !f.binary)).toBe(true)
  expect(received).toEqual({ binary: false, data: text })
})

test('two concurrent large sends arrive whole and in call order, never interleaved', async () => {
  const { hub, channels } = acceptingPair()
  const hubSide = await open(hub)
  await settle()
  const first = patternBytes(700 * KiB, 1)
  const second = patternBytes(500 * KiB, 2)
  void hubSide.send(first)
  void hubSide.send(second)
  const nodeSide = channels[0]
  const a = await nodeSide?.receive()
  const b = await nodeSide?.receive()
  expect(Buffer.from(a?.data as Uint8Array).equals(Buffer.from(first))).toBe(true)
  expect(Buffer.from(b?.data as Uint8Array).equals(Buffer.from(second))).toBe(true)
})

// --- flow control ---------------------------------------------------------------------------------

test('a sender stops at the window when the reader does not read, and goes on as it reads', async () => {
  const { hub, channels } = acceptingPair()
  const hubSide = await open(hub)
  await settle()
  const nodeSide = channels[0]
  if (!nodeSide) throw new Error('not accepted')

  let sent = 0
  const sending = (async () => {
    for (let i = 0; i < 8; i++) {
      await hubSide.send(patternBytes(256 * KiB, i))
      sent++
    }
  })()
  await settle(6)
  // The window is 1 MiB: four 256 KiB messages fit, the fifth waits for credit.
  expect(sent).toBe(INITIAL_WINDOW_BYTES / (256 * KiB))

  // Reading frees credit and the rest go through.
  for (let i = 0; i < 8; i++) {
    const message = await nodeSide.receive()
    expect((message?.data as Uint8Array | undefined)?.byteLength).toBe(256 * KiB)
  }
  await sending
  expect(sent).toBe(8)
})

test('a message over the size limit closes the channel with 1009', async () => {
  const { hub, channels } = acceptingPair({ maxMessageBytes: 300 * KiB })
  const hubSide = await open(hub)
  await settle()
  const nodeSide = channels[0]
  if (!nodeSide) throw new Error('not accepted')
  void hubSide.send(patternBytes(600 * KiB)).catch(() => {})
  expect(await nodeSide.receive()).toBeNull()
  expect(await hubSide.closed).toMatchObject({ code: 1009, remote: true })
})

test('invalid UTF-8 in a text message closes the channel with 1007', async () => {
  const { mux, peer } = muxWithRawPeer('node')
  let channel: WsChannel | undefined
  serveWebSocketChannels(mux, (upgrade) => {
    channel = upgrade.accept()
  })
  peer.send({ t: 'req', sid: 1, method: 'GET', path: '/ws', headers: [], ws: true })
  await settle()
  peer.send({ t: 'ws_msg', sid: 1, binary: false, fin: true }, new Uint8Array([0x68, 0xff, 0xfe]))
  expect(await channel?.receive()).toBeNull()
  await settle()
  expect(peer.ofType('ws_close').map((f) => f.header.code)).toEqual([1007])
})

test('a message that switches between text and binary part-way is a protocol error', async () => {
  const { mux, peer } = muxWithRawPeer('node')
  let channel: WsChannel | undefined
  serveWebSocketChannels(mux, (upgrade) => {
    channel = upgrade.accept()
  })
  peer.send({ t: 'req', sid: 1, method: 'GET', path: '/ws', headers: [], ws: true })
  await settle()
  peer.send({ t: 'ws_msg', sid: 1, binary: true, fin: false }, new Uint8Array(10))
  peer.send({ t: 'ws_msg', sid: 1, binary: false, fin: true }, new Uint8Array(10))
  expect(await channel?.receive()).toBeNull()
  expect(peer.ofType('reset').map((f) => f.header.code)).toEqual([ResetCode.ProtocolError])
})

test('a data frame on a WebSocket stream is a protocol error', async () => {
  const { mux, peer } = muxWithRawPeer('node')
  let channel: WsChannel | undefined
  serveWebSocketChannels(mux, (upgrade) => {
    channel = upgrade.accept()
  })
  peer.send({ t: 'req', sid: 1, method: 'GET', path: '/ws', headers: [], ws: true })
  await settle()
  peer.send({ t: 'data', sid: 1 }, new Uint8Array(10))
  await settle()
  expect(channel?.signal.aborted).toBe(true)
})

// --- closing -----------------------------------------------------------------------------------------

test('close codes and reasons propagate, and messages sent before the close are still delivered', async () => {
  const { hub, node, channels } = acceptingPair()
  const hubSide = await open(hub)
  await settle()
  const nodeSide = channels[0]
  if (!nodeSide) throw new Error('not accepted')

  await hubSide.send('last words')
  await hubSide.close(4001, 'going away for good')
  await settle()

  expect(await hubSide.closed).toEqual({ code: 4001, reason: 'going away for good', remote: false })
  expect(await nodeSide.closed).toEqual({ code: 4001, reason: 'going away for good', remote: true })
  expect(await nodeSide.receive()).toEqual({ binary: false, data: 'last words' })
  expect(await nodeSide.receive()).toBeNull()
  expect(hubSide.signal.aborted).toBe(false) // a normal close is not an abort
  expect(hub.streamCount).toBe(0)
  expect(node.streamCount).toBe(0)

  // Sending on a closed channel is an error.
  await expect(hubSide.send('too late')).rejects.toThrow()
})

test('the node can close too, with the default code', async () => {
  const { hub, channels } = acceptingPair()
  const hubSide = await open(hub)
  await settle()
  await channels[0]?.close()
  expect(await hubSide.closed).toEqual({ code: 1000, reason: '', remote: true })
  expect(await hubSide.receive()).toBeNull()
})

test('a close reason is cut to 123 bytes without splitting a character', async () => {
  const { hub, channels } = acceptingPair()
  const hubSide = await open(hub)
  await settle()
  await hubSide.close(1000, '日'.repeat(100)) // 300 bytes
  const info = await channels[0]?.closed
  expect(new TextEncoder().encode(info?.reason ?? '').byteLength).toBe(123)
  expect(info?.reason).toBe('日'.repeat(41))
})

test('a close with an impossible code is refused locally', async () => {
  const { hub } = acceptingPair()
  const hubSide = await open(hub)
  await expect(hubSide.close(70_000)).rejects.toBeInstanceOf(RangeError)
  await expect(hubSide.close(1.5)).rejects.toBeInstanceOf(RangeError)
})

test('close is ordered after the messages already requested', async () => {
  const { hub, channels } = acceptingPair()
  const hubSide = await open(hub)
  await settle()
  void hubSide.send('one')
  void hubSide.send(patternBytes(600 * KiB))
  void hubSide.close(1000, 'bye')
  const nodeSide = channels[0]
  expect((await nodeSide?.receive())?.data).toBe('one')
  expect(((await nodeSide?.receive())?.data as Uint8Array | undefined)?.byteLength).toBe(600 * KiB)
  expect(await nodeSide?.receive()).toBeNull()
})

test('terminate abandons the channel: the peer sees an abnormal close and the signal aborts', async () => {
  const { hub, node, channels } = acceptingPair()
  const hubSide = await open(hub)
  await settle()
  const nodeSide = channels[0]
  if (!nodeSide) throw new Error('not accepted')
  hubSide.terminate()
  await settle()
  expect(await nodeSide.closed).toMatchObject({ code: 1006, remote: true })
  expect(nodeSide.signal.aborted).toBe(true)
  expect(await nodeSide.receive()).toBeNull()
  expect(hub.streamCount).toBe(0)
  expect(node.streamCount).toBe(0)
})

test('the link dying closes every channel abnormally and wakes the readers', async () => {
  const { hub, hubTransport, channels } = acceptingPair()
  const hubSide = await open(hub)
  await settle()
  const nodeSide = channels[0]
  const reading = hubSide.receive()
  hubTransport.close(1006, 'lost')
  expect(await reading).toBeNull()
  expect(await hubSide.closed).toMatchObject({ code: 1006 })
  expect(await nodeSide?.closed).toMatchObject({ code: 1006 })
})

test('receive is for one reader at a time', async () => {
  const { hub } = acceptingPair()
  const hubSide = await open(hub)
  const first = hubSide.receive()
  await expect(hubSide.receive()).rejects.toThrow(/already waiting/)
  hubSide.terminate()
  expect(await first).toBeNull()
})

// --- helpers ----------------------------------------------------------------------------------------------

test('normalizeWsCloseCode maps codes that cannot be sent to ones that can', () => {
  for (const ok of [
    1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014, 3000, 4000, 4999,
  ]) {
    expect(normalizeWsCloseCode(ok), String(ok)).toBe(ok)
  }
  expect(normalizeWsCloseCode(1005)).toBe(1000)
  for (const bad of [0, 999, 1004, 1006, 1015, 1016, 2999, 5000, 65_535]) {
    expect(normalizeWsCloseCode(bad), String(bad)).toBe(1011)
  }
})

test('truncateUtf8 never splits a character', () => {
  expect(truncateUtf8('hello', 10)).toBe('hello')
  expect(truncateUtf8('hello', 3)).toBe('hel')
  expect(truncateUtf8('日本語', 7)).toBe('日本')
  expect(truncateUtf8('🙂🙂', 5)).toBe('🙂')
  expect(truncateUtf8('🙂', 3)).toBe('')
  expect(truncateUtf8('', 5)).toBe('')
})

test('an upgrade handler type is a plain function', () => {
  const handler: WsUpgradeHandler = (upgrade) => {
    upgrade.refuse(404)
  }
  expect(typeof handler).toBe('function')
})

// --- the reassembly bound --------------------------------------------------------------------------

/** A node-side mux with a WebSocket server, driven by a raw hub peer. */
function rawChannel(options: { maxMessageBytes?: number } = {}) {
  const { mux, peer } = muxWithRawPeer('node')
  const channels: WsChannel[] = []
  serveWebSocketChannels(
    mux,
    (upgrade) => {
      channels.push(upgrade.accept())
    },
    options,
  )
  peer.send({ t: 'req', sid: 1, method: 'GET', path: '/ws', headers: [], ws: true })
  return { mux, peer, channels }
}

/** Sends one-byte fragments the way an honest sender would: only as credit allows. */
async function sendTinyFragments(
  peer: ReturnType<typeof muxWithRawPeer>['peer'],
  count: number,
  fin: boolean,
) {
  const granted = () =>
    peer.ofType('window').reduce((sum, f) => sum + (f.header.bytes as number), 0)
  let spent = 0
  for (let i = 0; i < count; i++) {
    while (INITIAL_WINDOW_BYTES + granted() - spent < 1024) await settle(1)
    peer.send(
      { t: 'ws_msg', sid: 1, binary: true, fin: fin && i === count - 1 },
      new Uint8Array([i & 0xff]),
    )
    spent += 1024
  }
}

test('the message limit is 64 MiB and is part of the frozen protocol constants', () => {
  expect(MAX_WS_MESSAGE_BYTES).toBe(64 * 1024 * 1024)
})

test('a message of thousands of tiny fragments reassembles exactly, as one compact buffer', async () => {
  const { peer, channels } = rawChannel()
  await settle()
  const channel = channels[0]
  if (!channel) throw new Error('not accepted')
  const reading = channel.receive()

  const FRAGMENTS = 5000 // far more than a window's 1024 one-byte frames: credit cycles several times
  await sendTinyFragments(peer, FRAGMENTS, true)
  const message = await reading

  expect(message?.binary).toBe(true)
  const data = message?.data as Uint8Array
  expect(data.byteLength).toBe(FRAGMENTS)
  for (let i = 0; i < FRAGMENTS; i += 997) expect(data[i]).toBe(i & 0xff)
  expect(data.buffer.byteLength).toBe(FRAGMENTS) // exactly sized: it pins nothing else
  expect(peer.ofType('reset')).toEqual([])
  // Credit really did cycle, which is the point: it bounds nothing here.
  expect(peer.ofType('window').length).toBeGreaterThan(5)
})

test('fragments in padded frames are copied out: the reassembled message pins no frame', async () => {
  const { peer, channels } = rawChannel()
  await settle()
  const channel = channels[0]
  if (!channel) throw new Error('not accepted')
  const reading = channel.receive()
  const padded = (fin: boolean) =>
    ({
      t: 'ws_msg',
      sid: 1,
      binary: true,
      fin,
      pad: 'x'.repeat(MAX_HEADER_BYTES - 64),
    }) as never
  for (let i = 0; i < 20; i++) peer.send(padded(i === 19), new Uint8Array([i, i]))
  const data = (await reading)?.data as Uint8Array
  expect(data.byteLength).toBe(40)
  expect(data.buffer.byteLength).toBe(40)

  // The single-fragment case too.
  const single = channel.receive()
  peer.send(padded(true), new Uint8Array([1, 2, 3]))
  expect(((await single)?.data as Uint8Array | undefined)?.buffer.byteLength).toBe(3)
})

test('a message at the limit is delivered; one byte over resets the channel with MessageTooBig', async () => {
  const limit = 300 * KiB
  const { peer, channels } = rawChannel({ maxMessageBytes: limit })
  await settle()
  const channel = channels[0]
  if (!channel) throw new Error('not accepted')

  const atLimit = channel.receive()
  peer.send({ t: 'ws_msg', sid: 1, binary: true, fin: false }, new Uint8Array(256 * KiB))
  peer.send({ t: 'ws_msg', sid: 1, binary: true, fin: true }, new Uint8Array(limit - 256 * KiB))
  expect(((await atLimit)?.data as Uint8Array | undefined)?.byteLength).toBe(limit)
  expect(peer.ofType('reset')).toEqual([])

  const overLimit = channel.receive()
  peer.send({ t: 'ws_msg', sid: 1, binary: true, fin: false }, new Uint8Array(256 * KiB))
  peer.send({ t: 'ws_msg', sid: 1, binary: true, fin: true }, new Uint8Array(limit - 256 * KiB + 1))
  expect(await overLimit).toBeNull()
  await settle()
  expect(peer.ofType('reset').map((f) => f.header)).toEqual([
    { t: 'reset', sid: 1, code: ResetCode.MessageTooBig },
  ])
  expect(await channel.closed).toEqual({ code: 1009, reason: 'message too big', remote: false })
  expect(channel.signal.aborted).toBe(true)
})

test('tiny fragments cannot be used to go past the limit either', async () => {
  const { peer, channels } = rawChannel({ maxMessageBytes: 2000 })
  await settle()
  const channel = channels[0]
  if (!channel) throw new Error('not accepted')
  const reading = channel.receive()
  await sendTinyFragments(peer, 2001, false)
  expect(await reading).toBeNull()
  expect(peer.ofType('reset').map((f) => f.header.code)).toEqual([ResetCode.MessageTooBig])
})

test('the other end sees the same abnormal close, with the same code', async () => {
  const { hub, channels } = acceptingPair({ maxMessageBytes: 300 * KiB })
  const hubSide = await open(hub)
  await settle()
  void hubSide.send(patternBytes(600 * KiB)).catch(() => {})
  await channels[0]?.receive()
  expect(await hubSide.closed).toEqual({ code: 1009, reason: 'message too big', remote: true })
})

test('send refuses a message over the protocol limit before sending a frame', async () => {
  const { hub, hubTransport, channels } = acceptingPair()
  const frames = wsFrames(hubTransport)
  const hubSide = await open(hub)
  await settle()
  const tooBig = new Uint8Array(MAX_WS_MESSAGE_BYTES + 1)
  await expect(hubSide.send(tooBig)).rejects.toBeInstanceOf(FrameTooLargeError)
  await expect(hubSide.send('x'.repeat(MAX_WS_MESSAGE_BYTES + 1))).rejects.toBeInstanceOf(
    FrameTooLargeError,
  )
  expect(frames).toEqual([])
  // The channel is still good.
  await hubSide.send('still fine')
  expect((await channels[0]?.receive())?.data).toBe('still fine')
})

test('window grants for tiny fragments follow the credit floor, so the sender is never stranded', async () => {
  const { peer, channels } = rawChannel()
  await settle()
  const channel = channels[0]
  if (!channel) throw new Error('not accepted')
  const reading = channel.receive()
  await sendTinyFragments(peer, 1024, false)
  await settle(3)
  // Everything consumed is granted back in batches of at least the update size.
  const grants = peer.ofType('window').map((f) => f.header.bytes as number)
  expect(grants.length).toBeGreaterThan(0)
  expect(grants.every((g) => g >= WINDOW_UPDATE_MIN_BYTES)).toBe(true)
  channel.terminate()
  await reading
})
