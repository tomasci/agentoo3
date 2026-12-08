// HTTP over streams on an in-memory pair: bodies in both directions with
// bounded buffering, SSE-style incremental responses, cancellation, headers.

import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  decodeFrame,
  INITIAL_WINDOW_BYTES,
  MAX_PAYLOAD_BYTES,
  MAX_STREAMS,
  openRequestStream,
  type RequestHandler,
  ResetCode,
  StreamLimitError,
  StreamResetError,
  sanitizeHeaderPairs,
  serveRequestStreams,
  TunnelError,
  toResponse,
} from '../src/tunnel'
import {
  generatedBody,
  muxPair,
  muxWithRawPeer,
  patternBytes,
  readAll,
  settle,
  sha256,
} from './tunnel-harness'

const MiB = 1024 * 1024
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const bytes = (s: string) => new TextEncoder().encode(s)

function httpPair(handler: RequestHandler) {
  const pair = muxPair()
  serveRequestStreams(pair.node, handler)
  return pair
}

/** Total data-frame payload put on a transport so far, counted as it is sent. */
function countDataSent(
  transport: { onSend: ((frame: Uint8Array) => void) | null },
  onChange: () => void,
) {
  const state = { sent: 0 }
  transport.onSend = (frame) => {
    const decoded = decodeFrame(frame)
    if (decoded.ok && decoded.header.t === 'data') {
      state.sent += decoded.payload.byteLength
      onChange()
    }
  }
  return state
}

// --- the basics --------------------------------------------------------------------------------

test('a GET is replayed on the node and its response comes back', async () => {
  const { hub } = httpPair(async (req, _signal, info) => {
    return new Response(
      JSON.stringify({ method: req.method, path: info.path, x: req.headers.get('x-trace') }),
      {
        status: 201,
        headers: { 'content-type': 'application/json', 'x-reply': 'yes' },
      },
    )
  })
  const res = await openRequestStream(hub, {
    method: 'GET',
    path: '/api/things?limit=5',
    headers: { 'X-Trace': 'abc' },
  })
  expect(res.status).toBe(201)
  expect(res.headers.get('content-type')).toBe('application/json')
  expect(res.headers.get('x-reply')).toBe('yes')
  expect(JSON.parse(text(await readAll(res.body)))).toEqual({
    method: 'GET',
    path: '/api/things?limit=5',
    x: 'abc',
  })
  await settle()
  expect(hub.streamCount).toBe(0)
})

test('a POST body streams to the node and a bigger body streams back, byte for byte', async () => {
  const payload = patternBytes(3 * MiB + 777, 5)
  const { hub, node } = httpPair(async (req) => new Response(req.body, { status: 200 }))
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < payload.length; offset += 50_000) {
        controller.enqueue(payload.slice(offset, offset + 50_000))
      }
      controller.close()
    },
  })
  const res = await openRequestStream(hub, { method: 'POST', path: '/echo', body })
  const echoed = await readAll(res.body)
  expect(echoed.byteLength).toBe(payload.byteLength)
  expect(sha256(echoed)).toBe(sha256(payload))
  await settle()
  expect(hub.streamCount).toBe(0)
  expect(node.streamCount).toBe(0)
})

test('the path is carried through exactly, even where a URL would normalise it', async () => {
  let seen: { url: string; path: string } | undefined
  const { hub } = httpPair(async (req, _s, info) => {
    seen = { url: req.url, path: info.path }
    return new Response('ok')
  })
  const res = await openRequestStream(hub, { method: 'GET', path: '/a/../b/%2e%2e/c?x=1&y=%2F' })
  await readAll(res.body)
  expect(seen?.path).toBe('/a/../b/%2e%2e/c?x=1&y=%2F')
  expect(seen?.url).not.toContain('..') // the Request is normalised; info.path is the original
})

test('an empty-bodied status becomes a Response without a body', async () => {
  const { hub } = httpPair(async () => new Response(null, { status: 204 }))
  const relayed = await openRequestStream(hub, { method: 'DELETE', path: '/thing/1' })
  const response = toResponse(relayed)
  expect(response.status).toBe(204)
  expect(response.body).toBeNull()
})

test('toResponse passes a normal body through', async () => {
  const { hub } = httpPair(
    async () => new Response('hello', { status: 200, headers: { 'x-a': 'b' } }),
  )
  const response = toResponse(await openRequestStream(hub, { method: 'GET', path: '/' }))
  expect(await response.text()).toBe('hello')
  expect(response.headers.get('x-a')).toBe('b')
})

// --- headers -----------------------------------------------------------------------------------

test('header names are lower-cased and hop-by-hop headers are stripped in both directions', async () => {
  let seen: Headers | undefined
  const { hub, hubTransport, nodeTransport } = httpPair(async (req) => {
    seen = req.headers
    return new Response('x', {
      headers: [
        ['X-Reply', 'kept'],
        ['Connection', 'close, X-Named'],
        ['X-Named', 'goes with connection'],
        ['Keep-Alive', 'timeout=5'],
        ['Upgrade', 'websocket'],
        ['Proxy-Authenticate', 'Basic'],
        ['Set-Cookie', 'a=1; Path=/'],
        ['Set-Cookie', 'b=2; Path=/'],
      ],
    })
  })
  const wire: string[] = []
  hubTransport.onSend = (f) => wire.push(Buffer.from(f).toString('utf8'))
  const nodeWire: string[] = []
  nodeTransport.onSend = (f) => nodeWire.push(Buffer.from(f).toString('utf8'))

  const res = await openRequestStream(hub, {
    method: 'GET',
    path: '/',
    headers: [
      ['X-Custom', 'A'],
      ['Cookie', 'session=1'],
      ['Connection', 'keep-alive, X-Secret'],
      ['X-Secret', 'listed in connection'],
      ['Keep-Alive', 'timeout=5'],
      ['Transfer-Encoding', 'chunked'],
      ['Upgrade', 'h2c'],
      ['TE', 'trailers'],
      ['Trailer', 'X-Sum'],
      ['Proxy-Authorization', 'Basic abc'],
      ['Proxy-Connection', 'keep-alive'],
    ],
  })
  await readAll(res.body)

  expect([...(seen ?? [])].map(([k]) => k).sort()).toEqual(['cookie', 'x-custom'])
  expect(seen?.get('x-custom')).toBe('A')
  const reqFrame = wire.find((w) => w.includes('"t":"req"')) ?? ''
  expect(reqFrame).toContain('"x-custom"')
  expect(reqFrame).not.toContain('X-Custom')
  for (const forbidden of [
    'connection',
    'keep-alive',
    'transfer-encoding',
    'upgrade',
    '"te"',
    'trailer',
    'proxy-',
    'x-secret',
  ]) {
    expect(reqFrame.toLowerCase(), forbidden).not.toContain(forbidden)
  }

  expect([...res.headers].map(([k]) => k).sort()).toEqual(['set-cookie', 'set-cookie', 'x-reply'])
  expect(res.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/'])
  const resFrame = nodeWire.find((w) => w.includes('"t":"res"')) ?? ''
  expect(resFrame.toLowerCase()).not.toContain('x-named')
})

test('a hostile peer that sends hop-by-hop headers or odd casing is cleaned on arrival', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const pending = openRequestStream(mux, { method: 'GET', path: '/' })
  await settle()
  const sid = peer.ofType('req')[0]?.header.sid as number
  peer.send({
    t: 'res',
    sid,
    status: 200,
    headers: [
      ['Content-Type', 'text/plain'],
      ['Transfer-Encoding', 'chunked'],
      ['CONNECTION', 'close'],
      ['Proxy-Authenticate', 'x'],
      ['bad header name', 'v'],
      ['set-cookie', 'a=1'],
      ['set-cookie', 'b=2'],
    ],
  })
  peer.send({ t: 'end', sid })
  const res = await pending
  expect([...res.headers].map(([k]) => k).sort()).toEqual([
    'content-type',
    'set-cookie',
    'set-cookie',
  ])
})

test('sanitizeHeaderPairs keeps order and duplicates', () => {
  expect(
    sanitizeHeaderPairs([
      ['B', '1'],
      ['a', '2'],
      ['b', '3'],
      ['Connection', 'x-listed'],
      ['X-Listed', 'gone'],
    ]),
  ).toEqual([
    ['b', '1'],
    ['a', '2'],
    ['b', '3'],
  ])
})

// --- bounded buffering ---------------------------------------------------------------------------

test('a large upload to a slow reader is never more than one window (plus a frame) in flight', async () => {
  const total = 12 * MiB
  const upload = generatedBody(total, 64 * 1024, 11)
  let consumed = 0
  let maxOutstanding = 0
  const hash = createHash('sha256')

  const { hub, hubTransport } = httpPair(async (req) => {
    const reader = (req.body as ReadableStream<Uint8Array>).getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      consumed += value.byteLength
      hash.update(value)
      await settle(1) // a slow consumer
    }
    return new Response('received')
  })
  const sent = countDataSent(hubTransport, () => {
    maxOutstanding = Math.max(maxOutstanding, sent.sent - consumed)
  })

  const res = await openRequestStream(hub, { method: 'POST', path: '/up', body: upload.stream })
  expect(text(await readAll(res.body))).toBe('received')

  expect(consumed).toBe(total)
  expect(sent.sent).toBe(total)
  expect(hash.digest('hex')).toBe(sha256(upload.source))
  expect(maxOutstanding).toBeLessThanOrEqual(INITIAL_WINDOW_BYTES + MAX_PAYLOAD_BYTES)
  // And it really did fill the window, so the bound was tested rather than idle.
  expect(maxOutstanding).toBeGreaterThan(INITIAL_WINDOW_BYTES / 2)
})

test('a large download to a slow reader is never more than one window in flight', async () => {
  const total = 12 * MiB
  const download = generatedBody(total, 100 * 1024, 13)
  let consumed = 0
  let maxOutstanding = 0
  const hash = createHash('sha256')

  const { hub, nodeTransport } = httpPair(async () => new Response(download.stream))
  const sent = countDataSent(nodeTransport, () => {
    maxOutstanding = Math.max(maxOutstanding, sent.sent - consumed)
  })

  const res = await openRequestStream(hub, { method: 'GET', path: '/down' })
  const reader = res.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    consumed += value.byteLength
    hash.update(value)
    await settle(1)
  }
  expect(consumed).toBe(total)
  expect(hash.digest('hex')).toBe(sha256(download.source))
  expect(maxOutstanding).toBeLessThanOrEqual(INITIAL_WINDOW_BYTES + MAX_PAYLOAD_BYTES)
  expect(maxOutstanding).toBeGreaterThan(INITIAL_WINDOW_BYTES / 2)
  // The source was pulled only as fast as the reader took it: it never ran ahead of the window.
  expect(download.state.pulled - consumed).toBeLessThanOrEqual(
    INITIAL_WINDOW_BYTES + 2 * MAX_PAYLOAD_BYTES + 100 * 1024,
  )
})

test('a reader that stops reading stops the producer within a window', async () => {
  const download = generatedBody(64 * MiB, 64 * 1024, 17)
  const { hub } = httpPair(async () => new Response(download.stream))
  const res = await openRequestStream(hub, { method: 'GET', path: '/endless' })
  const reader = res.body.getReader()
  await reader.read() // take one chunk, then stall
  await settle(10)
  // The node pulled enough to fill the window, the transport and the stream's own queue, then stopped.
  expect(download.state.pulled).toBeLessThan(4 * MiB)
  await reader.cancel()
})

// --- incremental responses ------------------------------------------------------------------------

test('an SSE-like response streams incrementally: events arrive before the response ends', async () => {
  const releases: Array<() => void> = []
  const events = ['data: one\n\n', 'data: two\n\n', 'data: three\n\n']
  let produced = 0
  const { hub } = httpPair(async () => {
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (produced >= events.length) {
            controller.close()
            return
          }
          await new Promise<void>((resolve) => releases.push(resolve))
          controller.enqueue(bytes(events[produced++] ?? ''))
        },
      },
      { highWaterMark: 0 },
    )
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  })

  // Headers arrive before any event exists.
  const res = await openRequestStream(hub, { method: 'GET', path: '/events' })
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toBe('text/event-stream')
  expect(produced).toBe(0)

  const reader = res.body.getReader()
  const received: string[] = []
  for (let i = 0; i < events.length; i++) {
    const pending = reader.read()
    await settle()
    const release = releases[i]
    if (!release) throw new Error(`the node never asked for event ${i}`)
    release()
    const { value, done } = await pending
    expect(done).toBe(false)
    received.push(text(value ?? new Uint8Array()))
    // The response is still open: the next event has not been produced.
    expect(produced).toBe(i + 1)
  }
  expect(received).toEqual(events)
  expect((await reader.read()).done).toBe(true)
})

// --- cancellation -----------------------------------------------------------------------------------

test('cancelling the hub-side body aborts the node handler and frees both sides', async () => {
  const observed = { signalAborted: false, sourceCancelled: false, reqSignalAborted: false }
  const { hub, node } = httpPair(async (req, signal) => {
    signal.addEventListener('abort', () => {
      observed.signalAborted = true
    })
    req.signal.addEventListener('abort', () => {
      observed.reqSignalAborted = true
    })
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            controller.enqueue(bytes('tick\n'))
          },
          cancel() {
            observed.sourceCancelled = true
          },
        },
        { highWaterMark: 0 },
      ),
    )
  })
  const res = await openRequestStream(hub, { method: 'GET', path: '/sse' })
  const reader = res.body.getReader()
  expect(text((await reader.read()).value ?? new Uint8Array())).toBe('tick\n')
  expect(observed.signalAborted).toBe(false)

  await reader.cancel('browser closed the tab')
  await settle()

  expect(observed.signalAborted).toBe(true)
  expect(observed.reqSignalAborted).toBe(true)
  expect(observed.sourceCancelled).toBe(true) // whatever fed the response stops too
  expect(hub.streamCount).toBe(0)
  expect(node.streamCount).toBe(0)
})

test('aborting the signal passed to openRequestStream aborts the node handler', async () => {
  let nodeSignal: AbortSignal | undefined
  const { hub, node } = httpPair(async (_req, signal) => {
    nodeSignal = signal
    await new Promise(() => {}) // a handler that never answers
    return new Response('unreachable')
  })
  const controller = new AbortController()
  const pending = openRequestStream(hub, {
    method: 'GET',
    path: '/slow',
    signal: controller.signal,
  }).catch((e: unknown) => e)
  await settle()
  expect(nodeSignal?.aborted).toBe(false)
  controller.abort()
  const error = await pending
  expect(error).toBeInstanceOf(StreamResetError)
  await settle()
  expect(nodeSignal?.aborted).toBe(true)
  expect(hub.streamCount).toBe(0)
  expect(node.streamCount).toBe(0)
})

test('an already-aborted signal opens nothing', async () => {
  const { hub, nodeTransport } = httpPair(async () => new Response('x'))
  let frames = 0
  nodeTransport.onFrame(() => {
    frames++
  })
  const controller = new AbortController()
  controller.abort()
  await expect(
    openRequestStream(hub, { method: 'GET', path: '/', signal: controller.signal }),
  ).rejects.toMatchObject({
    code: 'request_aborted',
  })
  expect(hub.streamCount).toBe(0)
  await settle()
  expect(frames).toBe(0)
})

test('the node resetting mid-body errors the hub-side body', async () => {
  const { hub } = httpPair(async () => {
    let n = 0
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (n++ < 2) controller.enqueue(bytes('part'))
            else controller.error(new Error('upstream died'))
          },
        },
        { highWaterMark: 0 },
      ),
    )
  })
  const res = await openRequestStream(hub, { method: 'GET', path: '/' })
  const failure = await readAll(res.body).catch((e: unknown) => e)
  expect(failure).toBeInstanceOf(StreamResetError)
  expect((failure as StreamResetError).resetCode).toBe(ResetCode.Internal)
})

test('an answer that finishes before the upload does cancels the upload and still delivers the answer', async () => {
  const upload = generatedBody(64 * MiB, 64 * 1024, 3)
  const { hub, node } = httpPair(async () => new Response('too large', { status: 413 }))
  const res = await openRequestStream(hub, { method: 'POST', path: '/upload', body: upload.stream })
  expect(res.status).toBe(413)
  expect(text(await readAll(res.body))).toBe('too large')
  await settle()
  expect(upload.state.cancelled).toBe(true)
  expect(upload.state.pulled).toBeLessThan(8 * MiB)
  expect(hub.streamCount).toBe(0)
  expect(node.streamCount).toBe(0)
})

test('a handler that ignores a request body does not stall or leak the exchange', async () => {
  const upload = generatedBody(32 * MiB, 64 * 1024, 4)
  const { hub, node } = httpPair(async (req) => {
    await req.body?.cancel() // not interested in it
    return new Response('fine without it')
  })
  const res = await openRequestStream(hub, { method: 'POST', path: '/ignore', body: upload.stream })
  expect(text(await readAll(res.body))).toBe('fine without it')
  await settle()
  expect(hub.streamCount).toBe(0)
  expect(node.streamCount).toBe(0)
})

// --- failures ---------------------------------------------------------------------------------------

test('a handler that throws answers 500 with nothing of the error in it', async () => {
  const warnings: string[] = []
  const pair = muxPair({
    node: { log: { error: (m, meta) => warnings.push(`${m} ${JSON.stringify(meta)}`) } },
  })
  serveRequestStreams(
    pair.node,
    async () => {
      throw new Error('secret internal detail')
    },
    { log: { error: (m, meta) => warnings.push(`${m} ${JSON.stringify(meta)}`) } },
  )
  const res = await openRequestStream(pair.hub, { method: 'GET', path: '/' })
  expect(res.status).toBe(500)
  expect((await readAll(res.body)).byteLength).toBe(0)
  expect(warnings.join('\n')).toContain('secret internal detail')
})

test('a handler that returns something that is not a Response answers 500', async () => {
  const { hub } = httpPair((async () => 'nope') as unknown as RequestHandler)
  const res = await openRequestStream(hub, { method: 'GET', path: '/' })
  expect(res.status).toBe(500)
})

test("a method the node's Request would silently turn into GET is refused, not run as a read", async () => {
  let ran = false
  const { hub } = httpPair(async () => {
    ran = true
    return new Response('x')
  })
  const res = await openRequestStream(hub, { method: 'X-PURGE', path: '/cache' })
  expect(res.status).toBe(400)
  expect(ran).toBe(false)
  // Ordinary methods, in any case, still go through.
  for (const method of ['get', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const ok = await openRequestStream(hub, { method, path: '/ok' })
    expect(ok.status, method).toBe(200)
    await readAll(ok.body)
  }
})

test('with no handler registered the open fails with a Refused reset', async () => {
  const { hub } = muxPair()
  const error = await openRequestStream(hub, { method: 'GET', path: '/' }).catch((e: unknown) => e)
  expect(error).toBeInstanceOf(StreamResetError)
  expect((error as StreamResetError).resetCode).toBe(ResetCode.Refused)
})

test('the link closing mid-response errors the body and rejects a pending open', async () => {
  const { hub, nodeTransport } = httpPair(async () => {
    return new Response(
      new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }, { highWaterMark: 0 }),
    )
  })
  const res = await openRequestStream(hub, { method: 'GET', path: '/hang' })
  const reading = readAll(res.body).catch((e: unknown) => e)
  await settle()
  nodeTransport.close(1006, 'lost')
  const failure = await reading
  expect(failure).toBeInstanceOf(StreamResetError)
  expect((failure as StreamResetError).resetCode).toBe(ResetCode.TransportClosed)

  await expect(openRequestStream(hub, { method: 'GET', path: '/again' })).rejects.toBeInstanceOf(
    TunnelError,
  )
})

test('a response head that is informational is not a response', async () => {
  const { mux, peer } = muxWithRawPeer('hub')
  const pending = openRequestStream(mux, { method: 'GET', path: '/' }).catch((e: unknown) => e)
  await settle()
  const sid = peer.ofType('req')[0]?.header.sid as number
  peer.send({ t: 'res', sid, status: 100, headers: [] })
  expect(await pending).toMatchObject({ code: 'bad_response' })
})

// --- the stream cap through the HTTP layer -------------------------------------------------------------

test('512 concurrent requests are carried; the 513th fails with a clear error until one ends', async () => {
  const gates: Array<() => void> = []
  const { hub, node } = httpPair(async () => {
    await new Promise<void>((resolve) => gates.push(resolve))
    return new Response('done')
  })
  const pending = Array.from({ length: MAX_STREAMS }, (_, i) =>
    openRequestStream(hub, { method: 'GET', path: `/r/${i}` }),
  )
  await settle(6)
  expect(gates.length).toBe(MAX_STREAMS)
  expect(hub.streamCount).toBe(MAX_STREAMS)
  expect(node.streamCount).toBe(MAX_STREAMS)

  const refused = await openRequestStream(hub, { method: 'GET', path: '/extra' }).catch(
    (e: unknown) => e,
  )
  expect(refused).toBeInstanceOf(StreamLimitError)
  expect((refused as Error).message).toMatch(/too many concurrent streams/)

  gates[0]?.()
  const first = await pending[0]
  if (!first) throw new Error('no first response')
  expect(text(await readAll(first.body))).toBe('done')
  await settle()
  expect(hub.streamCount).toBe(MAX_STREAMS - 1)

  const retry = openRequestStream(hub, { method: 'GET', path: '/retry' })
  await settle(3)
  gates.at(-1)?.()
  for (const g of gates) g()
  expect((await retry).status).toBe(200)
  for (const p of pending.slice(1)) text(await readAll((await p).body))
  await settle()
  expect(hub.streamCount).toBe(0)
  expect(node.streamCount).toBe(0)
})
