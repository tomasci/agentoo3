// The frame codec and the message schemas: round trips, and a receive path that
// never throws whatever bytes it is given. Also pins the frozen names and
// numbers of protocol version 1, so an accidental change fails here.

import { expect, test } from 'bun:test'
import {
  decodeFrame,
  decodeMessage,
  encodeFrame,
  FRAME_PREFIX_BYTES,
  FrameTooLargeError,
  INITIAL_WINDOW_BYTES,
  MAX_FRAME_BYTES,
  MAX_HEADER_BYTES,
  MAX_PAYLOAD_BYTES,
  MAX_STREAMS,
  messageSchemas,
  PROTOCOL_VERSION,
  parseMessage,
  TunnelError,
  type TunnelMessage,
} from '../src/tunnel'
import { patternBytes } from './tunnel-harness'

const prefixFor = (headerLength: number): Uint8Array => {
  const bytes = new Uint8Array(4)
  new DataView(bytes.buffer).setUint32(0, headerLength, false)
  return bytes
}

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

const text = (s: string) => new TextEncoder().encode(s)

/** A frame whose header is exactly `json`, with the right length prefix. */
const withHeader = (json: string): Uint8Array =>
  concat(prefixFor(text(json).byteLength), text(json))

// --- round trips --------------------------------------------------------------------------

test('a frame round-trips its header and payload', () => {
  const payload = patternBytes(1000)
  const frame = encodeFrame({ t: 'data', sid: 7 }, payload)
  const decoded = decodeFrame(frame)
  expect(decoded.ok).toBe(true)
  if (!decoded.ok) return
  expect(decoded.header).toEqual({ t: 'data', sid: 7 })
  expect(Array.from(decoded.payload)).toEqual(Array.from(payload))
})

test('the length prefix is a big-endian u32 of the header length', () => {
  const frame = encodeFrame({ t: 'ping' })
  const headerBytes = text(JSON.stringify({ t: 'ping' }))
  expect(Array.from(frame.subarray(0, 4))).toEqual([0, 0, 0, headerBytes.byteLength])
  expect(new TextDecoder().decode(frame.subarray(4))).toBe('{"t":"ping"}')
})

test('a frame with no payload decodes to an empty payload', () => {
  const decoded = decodeFrame(encodeFrame({ t: 'end', sid: 3 }))
  expect(decoded.ok && decoded.payload.byteLength).toBe(0)
})

test('a header with multi-byte UTF-8 survives', () => {
  const decoded = decodeMessage(
    encodeFrame({
      t: 'hello',
      protocol: 1,
      nodePublicKey: 'AAAA',
      version: '1.0.0',
      ref: 'abc',
      hostname: 'сервер-日本語-🙂',
    }),
  )
  expect(decoded.ok && decoded.msg.t === 'hello' && decoded.msg.hostname).toBe('сервер-日本語-🙂')
})

test('every message type round-trips through decodeMessage', () => {
  const samples: TunnelMessage[] = [
    { t: 'hello', protocol: 1, nodePublicKey: 'abc', version: 'v', ref: 'r', hostname: 'h' },
    { t: 'challenge', hubId: 'hub-1', hubPublicKey: 'abc', nonce: 'abc' },
    { t: 'auth', signature: 'abc', nodeNonce: 'abc' },
    { t: 'welcome', nodeId: 'n1', hubSignature: 'abc', config: { a: 1 }, versionOk: true },
    { t: 'pending', requestId: 'r1' },
    { t: 'reject', reason: 'revoked' },
    { t: 'rpc', id: 1, method: 'm', params: { x: [1, 2] } },
    { t: 'rpc_result', id: 1, ok: true, result: 'fine' },
    { t: 'rpc_result', id: 2, ok: false, error: { code: 'c', message: 'm' } },
    { t: 'event', type: 'e', data: { a: null } },
    { t: 'ping' },
    { t: 'pong' },
    { t: 'req', sid: 1, method: 'GET', path: '/a?b=c', headers: [['x', 'y']], ws: true },
    {
      t: 'res',
      sid: 1,
      status: 200,
      headers: [
        ['a', 'b'],
        ['a', 'c'],
      ],
    },
    { t: 'data', sid: 1 },
    { t: 'end', sid: 1 },
    { t: 'reset', sid: 1, code: 1 },
    { t: 'window', sid: 1, bytes: 4096 },
    { t: 'ws_msg', sid: 1, binary: false, fin: true },
    { t: 'ws_close', sid: 1, code: 1000, reason: 'bye' },
  ]
  const sampleTypes: string[] = samples.map((s) => s.t)
  expect([...new Set(sampleTypes)].sort()).toEqual(Object.keys(messageSchemas).sort())
  for (const sample of samples) {
    const decoded = decodeMessage(encodeFrame(sample))
    expect(decoded.ok).toBe(true)
    if (decoded.ok) expect(decoded.msg).toEqual(sample)
  }
})

test('a frame viewed at a non-zero offset of a bigger buffer decodes', () => {
  const frame = encodeFrame({ t: 'data', sid: 2 }, patternBytes(50))
  const backing = new Uint8Array(frame.byteLength + 20)
  backing.set(frame, 11)
  const decoded = decodeFrame(backing.subarray(11, 11 + frame.byteLength))
  expect(decoded.ok && decoded.header.sid).toBe(2)
  expect(decoded.ok && decoded.payload.byteLength).toBe(50)
})

// --- encode limits ------------------------------------------------------------------------

test('encoding refuses an oversized payload, an oversized header and an unserialisable one', () => {
  expect(() => encodeFrame({ t: 'data', sid: 1 }, new Uint8Array(MAX_PAYLOAD_BYTES + 1))).toThrow(
    FrameTooLargeError,
  )
  expect(() =>
    encodeFrame({ t: 'rpc', id: 1, method: 'm', params: 'x'.repeat(MAX_HEADER_BYTES) }),
  ).toThrow(FrameTooLargeError)
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  const error = (() => {
    try {
      encodeFrame({ t: 'rpc', id: 1, method: 'm', params: cyclic })
    } catch (e) {
      return e
    }
  })()
  expect(error).toBeInstanceOf(TunnelError)
  expect((error as TunnelError).code).toBe('encode_failed')
  expect(() => encodeFrame({ t: 'rpc', id: 1, method: 'm', params: 10n })).toThrow(TunnelError)
})

test('a payload of exactly the cap is accepted', () => {
  const frame = encodeFrame({ t: 'data', sid: 1 }, new Uint8Array(MAX_PAYLOAD_BYTES))
  expect(frame.byteLength).toBeLessThanOrEqual(MAX_FRAME_BYTES)
  expect(decodeFrame(frame).ok).toBe(true)
})

// --- malformed input never throws -----------------------------------------------------------

test('malformed frames come back as errors, never exceptions', () => {
  const valid = encodeFrame({ t: 'ping' })
  const cases: Array<[string, Uint8Array, string]> = [
    ['empty', new Uint8Array(0), 'short_frame'],
    ['1 byte', new Uint8Array(1), 'short_frame'],
    ['3 bytes', new Uint8Array(3), 'short_frame'],
    ['prefix only, header length 0', prefixFor(0), 'bad_header_length'],
    ['header length 1', concat(prefixFor(1), text('{')), 'bad_header_length'],
    [
      'header length past the end',
      concat(prefixFor(500), text('{"t":"ping"}')),
      'bad_header_length',
    ],
    [
      'header length u32 max',
      concat(prefixFor(0xffffffff), text('{"t":"ping"}')),
      'bad_header_length',
    ],
    [
      'header length over the cap',
      concat(prefixFor(MAX_HEADER_BYTES + 1), new Uint8Array(MAX_HEADER_BYTES + 8)),
      'bad_header_length',
    ],
    ['invalid JSON', withHeader('{"t":'), 'bad_json'],
    ['truncated JSON', withHeader('{"t":"pi'), 'bad_json'],
    [
      'invalid UTF-8',
      concat(prefixFor(9), new Uint8Array([0x7b, 0x22, 0x74, 0x22, 0x3a, 0xff, 0xfe, 0x7d, 0x20])),
      'bad_json',
    ],
    ['JSON array', withHeader('["ping"]'), 'bad_header'],
    ['JSON null', withHeader('null'), 'bad_header'],
    ['JSON string', withHeader('"ping"'), 'bad_header'],
    ['JSON number', withHeader('42'), 'bad_header'],
    ['missing t', withHeader('{"sid": 1}'), 'bad_header'],
    ['t is a number', withHeader('{"t": 1}'), 'bad_header'],
    ['t is empty', withHeader('{"t":""}'), 'bad_header'],
    ['t is null', withHeader('{"t":null}'), 'bad_header'],
    ['whole frame over the cap', new Uint8Array(MAX_FRAME_BYTES + 1), 'frame_too_large'],
  ]
  for (const [name, bytes, code] of cases) {
    const result = (() => {
      try {
        return decodeFrame(bytes)
      } catch (error) {
        return `threw: ${String(error)}`
      }
    })()
    expect(result, name).toMatchObject({ ok: false, code })
  }
  expect(decodeFrame(valid).ok).toBe(true)
})

test('random garbage never throws out of decodeFrame or decodeMessage', () => {
  for (let i = 0; i < 2000; i++) {
    const bytes = patternBytes(i % 300, i + 1)
    expect(() => decodeFrame(bytes)).not.toThrow()
    expect(() => decodeMessage(bytes)).not.toThrow()
  }
  // And garbage that starts like a real frame.
  for (let i = 0; i < 500; i++) {
    const body = patternBytes(40, i + 9)
    const frame = concat(prefixFor(10 + (i % 40)), body)
    expect(() => decodeMessage(frame)).not.toThrow()
  }
})

// --- schemas ------------------------------------------------------------------------------

test('an unknown message type is reported as such, including names on Object.prototype', () => {
  for (const t of ['future_thing', 'constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const result = parseMessage({ t })
    expect(result, t).toMatchObject({ ok: false, reason: 'unknown_type', t })
  }
})

test('unknown extra fields are ignored, so additive changes do not break an older peer', () => {
  const parsed = parseMessage({ t: 'data', sid: 4, brandNew: { nested: true } })
  expect(parsed).toEqual({ ok: true, msg: { t: 'data', sid: 4 } })
  const hello = parseMessage({
    t: 'hello',
    protocol: 1,
    nodePublicKey: 'abc',
    version: 'v',
    ref: 'r',
    hostname: 'h',
    futureField: 1,
  })
  expect(hello.ok).toBe(true)
})

test('an invalid message of a known type says which stream it concerned', () => {
  expect(parseMessage({ t: 'window', sid: 9, bytes: -5 })).toMatchObject({
    ok: false,
    reason: 'invalid',
    sid: 9,
  })
  expect(parseMessage({ t: 'window', sid: 9, bytes: 0 })).toMatchObject({
    ok: false,
    reason: 'invalid',
  })
  expect(parseMessage({ t: 'window', sid: 'nine', bytes: 5 })).toMatchObject({
    ok: false,
    reason: 'invalid',
    sid: undefined,
  })
  expect(parseMessage({ t: 'data', sid: 0 })).toMatchObject({ ok: false })
  expect(parseMessage({ t: 'data', sid: 1.5 })).toMatchObject({ ok: false })
  expect(parseMessage({ t: 'reset', sid: 2 })).toMatchObject({
    ok: false,
    reason: 'invalid',
    sid: 2,
  })
})

test('a failed rpc_result must carry an error', () => {
  expect(parseMessage({ t: 'rpc_result', id: 1, ok: false })).toMatchObject({ ok: false })
  expect(parseMessage({ t: 'rpc_result', id: 1, ok: true })).toMatchObject({ ok: true })
})

test('a request target must be origin-form: a path, with no whitespace or control characters', () => {
  const req = (path: string) =>
    parseMessage({ t: 'req', sid: 1, method: 'GET', path, headers: [] }).ok
  expect(req('/')).toBe(true)
  expect(req('/a/b?c=d&e=%20')).toBe(true)
  expect(req('/a/../b')).toBe(true) // carried through as is; judging it is a later phase
  expect(req('')).toBe(false)
  expect(req('a')).toBe(false)
  expect(req('http://x/')).toBe(false)
  expect(req('/a b')).toBe(false)
  expect(req('/a\nHost: evil')).toBe(false)
  expect(req('/a\u0000b')).toBe(false)
  expect(req('/a\u007fb')).toBe(false)
  expect(req(`/${'a'.repeat(9000)}`)).toBe(false)
})

test('a request method must be an HTTP token', () => {
  const method = (m: string) =>
    parseMessage({ t: 'req', sid: 1, method: m, path: '/', headers: [] }).ok
  expect(method('GET')).toBe(true)
  expect(method('PROPFIND')).toBe(true)
  expect(method('')).toBe(false)
  expect(method('GE T')).toBe(false)
  expect(method('GET\r\n')).toBe(false)
})

test('a res status outside 100-599 is invalid', () => {
  const status = (s: number) => parseMessage({ t: 'res', sid: 1, status: s, headers: [] }).ok
  expect(status(200)).toBe(true)
  expect(status(101)).toBe(true)
  expect(status(99)).toBe(false)
  expect(status(600)).toBe(false)
})

test('the hub id cannot contain the signed-message separator', () => {
  const challenge = (hubId: string) =>
    parseMessage({ t: 'challenge', hubId, hubPublicKey: 'abc', nonce: 'abc' }).ok
  expect(challenge('hub-1.example:8101')).toBe(true)
  expect(challenge('a|nonce:b')).toBe(false)
  expect(challenge('')).toBe(false)
})

// --- frozen v1 names and numbers ------------------------------------------------------------

test('protocol v1 names and constants are frozen', () => {
  expect(PROTOCOL_VERSION).toBe(1)
  expect(Object.keys(messageSchemas).sort()).toEqual(
    [
      'auth',
      'challenge',
      'data',
      'end',
      'event',
      'hello',
      'pending',
      'ping',
      'pong',
      'reject',
      'req',
      'res',
      'reset',
      'rpc',
      'rpc_result',
      'welcome',
      'window',
      'ws_close',
      'ws_msg',
    ].sort(),
  )
  expect(INITIAL_WINDOW_BYTES).toBe(1024 * 1024)
  expect(MAX_PAYLOAD_BYTES).toBe(256 * 1024)
  expect(MAX_STREAMS).toBe(512)
  expect(FRAME_PREFIX_BYTES).toBe(4)
  expect(MAX_FRAME_BYTES).toBe(4 + MAX_HEADER_BYTES + MAX_PAYLOAD_BYTES)
})

// --- the payload cap on receive -----------------------------------------------------------------

test('a payload over 256 KiB is malformed on receive, however small the header', () => {
  const header = withHeader('{"t":"data","sid":2}')
  const frame = (payloadBytes: number) => concat(header, new Uint8Array(payloadBytes))

  const atCap = decodeFrame(frame(MAX_PAYLOAD_BYTES))
  expect(atCap.ok && atCap.payload.byteLength).toBe(MAX_PAYLOAD_BYTES)

  expect(decodeFrame(frame(MAX_PAYLOAD_BYTES + 1))).toMatchObject({
    ok: false,
    code: 'payload_too_large',
  })
  // Room enough under the whole-frame cap for a full header AND a full payload:
  // that is why the payload needs a check of its own.
  expect(frame(MAX_PAYLOAD_BYTES + 1).byteLength).toBeLessThan(MAX_FRAME_BYTES)
  expect(decodeFrame(frame(MAX_PAYLOAD_BYTES + 50_000))).toMatchObject({
    code: 'payload_too_large',
  })
  // The whole-frame cap still comes first and keeps its own name.
  expect(decodeFrame(frame(MAX_FRAME_BYTES))).toMatchObject({ code: 'frame_too_large' })
})

test('the payload cap applies to every message type, including ones that carry no payload', () => {
  for (const json of ['{"t":"ping"}', '{"t":"end","sid":3}', '{"t":"future_type"}']) {
    const frame = concat(withHeader(json), new Uint8Array(MAX_PAYLOAD_BYTES + 1))
    expect(decodeFrame(frame), json).toMatchObject({ ok: false, code: 'payload_too_large' })
    expect(decodeMessage(frame), json).toMatchObject({ ok: false, code: 'payload_too_large' })
  }
})

test('a padded header with a tiny payload still decodes: the header cap is the bound there', () => {
  const padded = withHeader(
    JSON.stringify({ t: 'data', sid: 2, pad: 'x'.repeat(MAX_HEADER_BYTES - 64) }),
  )
  const decoded = decodeFrame(concat(padded, new Uint8Array(1)))
  expect(decoded.ok && decoded.payload.byteLength).toBe(1)
})
