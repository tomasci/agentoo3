// The transport layer on its own: the frame inbox (hold, replace, close), the
// in-memory pair, and the Bun server adapter against a fake socket.

import { expect, test } from 'bun:test'
import {
  CloseCode,
  createMemoryTransportPair,
  FrameInbox,
  MAX_FRAME_BYTES,
  ServerWebSocketTransport,
} from '../src/tunnel'
import { settle } from './tunnel-harness'

const frame = (...bytes: number[]) => new Uint8Array(bytes)

// --- the inbox ----------------------------------------------------------------------------

test('frames that arrive with no receiver are held and delivered, in order, when one is set', () => {
  const inbox = new FrameInbox(() => {})
  inbox.push(frame(1))
  inbox.push(frame(2))
  const got: number[] = []
  inbox.setHandler((f) => got.push(f[0] ?? -1))
  inbox.push(frame(3))
  expect(got).toEqual([1, 2, 3])
})

test('setting the handler to null holds frames again, and the next handler gets them', () => {
  const inbox = new FrameInbox(() => {})
  const first: number[] = []
  inbox.setHandler((f) => first.push(f[0] ?? -1))
  inbox.push(frame(1))
  inbox.setHandler(null)
  inbox.push(frame(2))
  inbox.push(frame(3))
  expect(first).toEqual([1])
  const second: number[] = []
  inbox.setHandler((f) => second.push(f[0] ?? -1))
  expect(second).toEqual([2, 3])
})

test('a handler that replaces itself while draining sends the rest to its successor', () => {
  const inbox = new FrameInbox(() => {})
  inbox.push(frame(1))
  inbox.push(frame(2))
  inbox.push(frame(3))
  const first: number[] = []
  const second: number[] = []
  inbox.setHandler((f) => {
    first.push(f[0] ?? -1)
    inbox.setHandler((g) => second.push(g[0] ?? -1))
  })
  expect(first).toEqual([1])
  expect(second).toEqual([2, 3])
})

test('a throwing handler does not stop later frames or escape to the socket', () => {
  const errors: string[] = []
  const inbox = new FrameInbox(() => {}, { error: (m) => errors.push(m) })
  const got: number[] = []
  inbox.setHandler((f) => {
    if (f[0] === 1) throw new Error('handler bug')
    got.push(f[0] ?? -1)
  })
  expect(() => inbox.push(frame(1))).not.toThrow()
  inbox.push(frame(2))
  expect(got).toEqual([2])
  expect(errors).toEqual(['tunnel frame handler threw'])
})

test('holding too much with no receiver reports overflow and drops what was held', () => {
  let overflowed = 0
  const inbox = new FrameInbox(() => {
    overflowed++
  })
  const big = new Uint8Array(MAX_FRAME_BYTES)
  for (let i = 0; i < 4; i++) inbox.push(big)
  expect(overflowed).toBe(0)
  inbox.push(big)
  expect(overflowed).toBe(1)
  const got: number[] = []
  inbox.setHandler((f) => got.push(f.byteLength))
  expect(got).toEqual([])
})

test('close listeners fire once, several are allowed, and a late one is called at once', () => {
  const inbox = new FrameInbox(() => {})
  const heard: string[] = []
  inbox.addCloseHandler((code) => heard.push(`a${code}`))
  inbox.addCloseHandler((code) => heard.push(`b${code}`))
  inbox.addCloseHandler(() => {
    throw new Error('listener bug')
  })
  inbox.fireClose(1001, 'x')
  inbox.fireClose(1002, 'ignored')
  expect(heard).toEqual(['a1001', 'b1001'])
  inbox.addCloseHandler((code, reason) => heard.push(`late${code}${reason}`))
  expect(heard.at(-1)).toBe('late1001x')
  expect(inbox.closed).toBe(true)
})

// --- the in-memory pair ---------------------------------------------------------------------

test('the memory pair delivers frames in order, as copies, on a later turn', async () => {
  const [a, b] = createMemoryTransportPair()
  const got: Uint8Array[] = []
  b.onFrame((f) => got.push(f))
  const original = frame(1, 2, 3)
  a.send(original)
  a.send(frame(4))
  expect(got).toEqual([]) // never re-entrant
  await settle()
  expect(got.map((f) => Array.from(f))).toEqual([[1, 2, 3], [4]])
  original[0] = 99
  expect(got[0]?.[0]).toBe(1)
})

test('closing one end closes both, in order after the frames already sent', async () => {
  const [a, b] = createMemoryTransportPair()
  const events: string[] = []
  b.onFrame(() => events.push('frame'))
  b.onClose((code, reason) => events.push(`b-close ${code} ${reason}`))
  a.onClose((code, reason) => events.push(`a-close ${code} ${reason}`))
  a.send(frame(1))
  a.close(4001, 'done')
  a.send(frame(2)) // after close: dropped
  await settle()
  expect(events).toEqual(['frame', 'a-close 4001 done', 'b-close 4001 done'])
  b.send(frame(3)) // the peer's side is closed too
  await settle()
})

test('delivery can be held back and released', async () => {
  const [a, b] = createMemoryTransportPair()
  const got: number[] = []
  b.onFrame((f) => got.push(f[0] ?? -1))
  a.pauseDelivery()
  a.send(frame(1))
  await settle()
  expect(got).toEqual([])
  a.resumeDelivery()
  await settle()
  expect(got).toEqual([1])
})

// --- the Bun server adapter ---------------------------------------------------------------------

function fakeSocket(sendStatus = 1) {
  const state = {
    sent: [] as Uint8Array[],
    closed: [] as Array<[number | undefined, string | undefined]>,
    buffered: 0,
  }
  return {
    state,
    socket: {
      sendBinary(data: Uint8Array) {
        state.sent.push(data)
        return sendStatus
      },
      close(code?: number, reason?: string) {
        state.closed.push([code, reason])
      },
      getBufferedAmount: () => state.buffered,
    },
  }
}

test("the server adapter sends binary, reports the socket's queue, and closes with a code", () => {
  const { socket, state } = fakeSocket()
  const transport = new ServerWebSocketTransport(socket)
  transport.send(frame(1, 2))
  state.buffered = 777
  expect(transport.bufferedAmount).toBe(777)
  transport.close(4000, 'bye')
  expect(state.sent.map((f) => Array.from(f))).toEqual([[1, 2]])
  expect(state.closed).toEqual([[4000, 'bye']])
})

test('a send Bun reports as dropped closes the link instead of leaving a hole in the stream', () => {
  const { socket, state } = fakeSocket(0)
  const warnings: string[] = []
  const transport = new ServerWebSocketTransport(socket, { warn: (m) => warnings.push(m) })
  transport.send(frame(1))
  expect(state.closed).toEqual([[CloseCode.InternalError, 'send dropped']])
  expect(warnings.length).toBe(1)
})

test('backpressure (-1) is not a failure', () => {
  const { socket, state } = fakeSocket(-1)
  new ServerWebSocketTransport(socket).send(frame(1))
  expect(state.closed).toEqual([])
})

test('the server adapter never throws out of send, close or bufferedAmount', () => {
  const throwing = {
    sendBinary: () => {
      throw new Error('socket gone')
    },
    close: () => {
      throw new Error('socket gone')
    },
    getBufferedAmount: () => {
      throw new Error('socket gone')
    },
  }
  const transport = new ServerWebSocketTransport(throwing)
  expect(() => transport.send(frame(1))).not.toThrow()
  expect(() => transport.close()).not.toThrow()
  expect(transport.bufferedAmount).toBe(0)
})

test('the server adapter copies what it receives, refuses text, and reports the close', () => {
  const { socket, state } = fakeSocket()
  const transport = new ServerWebSocketTransport(socket)
  const got: Uint8Array[] = []
  transport.onFrame((f) => got.push(f))
  const incoming = Buffer.from([5, 6, 7])
  transport.receive(incoming)
  incoming[0] = 0 // Bun may reuse that buffer
  expect(Array.from(got[0] ?? [])).toEqual([5, 6, 7])

  transport.receive('text is not part of the protocol')
  expect(state.closed).toEqual([[1003, 'binary frames only']])

  let closedWith = ''
  transport.onClose((code, reason) => {
    closedWith = `${code} ${reason}`
  })
  transport.handleClose(1006, 'gone')
  expect(closedWith).toBe('1006 gone')
})
