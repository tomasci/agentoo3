// HTTP over streams. The hub relays a browser request to a node with
// `openRequestStream`; the node replays it against its own API with
// `serveRequestStreams` and streams the answer back. Bodies run both ways
// through the streams' credit windows, so a slow reader on either end slows the
// writer on the other instead of piling up in memory.
//
// Headers cross the wire as ordered `[name, value]` pairs, not a map, because
// HTTP has headers that repeat (`set-cookie`) and a map would merge them.
// Names are lower-cased and the hop-by-hop headers are dropped — on the way out
// and again on the way in, because the peer is not trusted to have done it.

import type { TunnelLog } from './clock'
import { TunnelError } from './errors'
import type { TunnelMux } from './mux'
import { type HeaderPairs, ResetCode } from './protocol'
import type { TunnelStream } from './stream'

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
])

/** Statuses whose responses carry no body; `new Response` refuses one with a body. */
const NULL_BODY_STATUS = new Set([204, 205, 304])

/** The origin a `Request` is built against on the node. It never resolves
 * (`.invalid` is reserved); a handler works from `info.path`, not from this. */
const REQUEST_BASE = 'http://tunnel.invalid'

/** What a caller may pass as headers: a `Headers`, a record, or a list of pairs. */
export type HeadersLike = Bun.HeadersInit

const encoder = new TextEncoder()

/**
 * Lower-cases header names and removes the hop-by-hop ones: `connection`,
 * `keep-alive`, `transfer-encoding`, `upgrade`, `te`, `trailer`, anything
 * `proxy-*`, and every header the `connection` header itself names. Repeats are
 * kept, in order.
 */
export function sanitizeHeaderPairs(pairs: Iterable<readonly [string, string]>): HeaderPairs {
  const lowered: HeaderPairs = []
  const named = new Set<string>()
  for (const [rawName, value] of pairs) {
    const name = rawName.toLowerCase()
    lowered.push([name, value])
    if (name === 'connection') {
      for (const token of value.split(',')) {
        const listed = token.trim().toLowerCase()
        if (listed) named.add(listed)
      }
    }
  }
  return lowered.filter(
    ([name]) => !HOP_BY_HOP.has(name) && !name.startsWith('proxy-') && !named.has(name),
  )
}

/** Any `HeadersInit` as sanitised pairs. Throws `TypeError` for an invalid header, as `Headers` does. */
export function toHeaderPairs(init: HeadersLike | undefined): HeaderPairs {
  return sanitizeHeaderPairs(new Headers(init))
}

/** Pairs from the peer as `Headers`. A header `Headers` refuses is dropped. */
export function pairsToHeaders(pairs: HeaderPairs): Headers {
  const headers = new Headers()
  for (const [name, value] of sanitizeHeaderPairs(pairs)) {
    try {
      headers.append(name, value)
    } catch {
      // Not a legal header name or value; nothing downstream could use it.
    }
  }
  return headers
}

function toBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk)
  if (ArrayBuffer.isView(chunk))
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  if (typeof chunk === 'string') return encoder.encode(chunk)
  throw new TypeError('a body chunk must be bytes')
}

/**
 * Copies a body into a stream and ends it. If the source fails the whole
 * exchange is reset (there is no way to say "this body was cut short" any other
 * way); if the stream dies first the source is cancelled, so whatever feeds it
 * — an upstream fetch, a file — stops too.
 */
async function pumpBody(source: ReadableStream<Uint8Array>, stream: TunnelStream): Promise<void> {
  const reader = source.getReader()
  const onAbort = (): void => {
    reader.cancel(stream.signal.reason).catch(() => {})
  }
  stream.signal.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      await stream.write(toBytes(value))
    }
    await stream.end()
  } catch {
    if (!stream.signal.aborted) stream.reset(ResetCode.Internal)
  } finally {
    stream.signal.removeEventListener('abort', onAbort)
  }
}

// --- the hub side -----------------------------------------------------------------------

export interface OpenRequestInit {
  method: string
  /** Carried to the node as given. Whether it is allowed is not decided here. */
  path: string
  headers?: HeadersLike
  /** Streamed to the node under flow control. Omit for a request with no body. */
  body?: ReadableStream<Uint8Array> | null
  /** Aborting resets the stream: the node handler's own `signal` aborts. */
  signal?: AbortSignal
}

export interface RequestStreamResponse {
  status: number
  headers: Headers
  /** The response body. Cancelling it resets the stream. Empty and already
   * closed for a status that has no body. */
  body: ReadableStream<Uint8Array>
}

/**
 * Relays one request to the peer and resolves once its response headers
 * arrive; the body keeps streaming after that. Rejects with `StreamLimitError`
 * at the stream cap, `StreamResetError` if the peer (or a dead link) resets it
 * first, `TunnelClosedError` on a closed link.
 */
export async function openRequestStream(
  mux: TunnelMux,
  init: OpenRequestInit,
): Promise<RequestStreamResponse> {
  const { signal } = init
  if (signal?.aborted)
    throw new TunnelError('request_aborted', 'the request was aborted before it was sent')

  const stream = mux.openStream({
    kind: 'http',
    method: init.method,
    path: init.path,
    headers: toHeaderPairs(init.headers),
  })

  if (signal) {
    const onAbort = (): void => stream.reset(ResetCode.Cancelled)
    signal.addEventListener('abort', onAbort, { once: true })
    void stream.closed.then(() => signal.removeEventListener('abort', onAbort))
  }

  if (init.body) void pumpBody(init.body, stream)
  else stream.end().catch(() => {})

  const response = await stream.response
  if (response.status < 200) {
    stream.reset(ResetCode.ProtocolError)
    throw new TunnelError(
      'bad_response',
      `an informational status (${response.status}) is not a response`,
    )
  }
  return {
    status: response.status,
    headers: pairsToHeaders(response.headers),
    body: stream.readable,
  }
}

/** The relayed response as a `Response`, handling the statuses that must have no body. */
export function toResponse(relayed: RequestStreamResponse): Response {
  if (NULL_BODY_STATUS.has(relayed.status)) {
    relayed.body.cancel().catch(() => {})
    return new Response(null, { status: relayed.status, headers: relayed.headers })
  }
  return new Response(relayed.body, { status: relayed.status, headers: relayed.headers })
}

// --- the node side ----------------------------------------------------------------------

/**
 * `req.url` is the request target resolved against a placeholder origin, which
 * normalises it (`/a/../b` becomes `/b`); `info.path` is the target exactly as
 * the peer sent it, for a handler that has to judge it before it is normalised.
 */
export type RequestHandler = (
  req: Request,
  signal: AbortSignal,
  info: { path: string },
) => Promise<Response>

/**
 * Serves the HTTP streams the peer opens: each becomes a `Request` handed to
 * `handler`, and the `Response` it returns streams back. `signal` aborts when
 * the peer resets the stream (a browser went away) or the link dies; pass it to
 * whatever the handler calls so that work stops too. Returns the unregister.
 */
export function serveRequestStreams(
  mux: TunnelMux,
  handler: RequestHandler,
  options: { log?: TunnelLog } = {},
): () => void {
  const log = options.log ?? {}
  return mux.onStream('http', (stream) => serveOne(stream, handler, log))
}

async function serveOne(
  stream: TunnelStream,
  handler: RequestHandler,
  log: TunnelLog,
): Promise<void> {
  const { method, path, headers } = stream.request

  let request: Request
  try {
    request = new Request(`${REQUEST_BASE}${path}`, {
      method,
      headers: pairsToHeaders(headers),
      body: method === 'GET' || method === 'HEAD' ? undefined : stream.readable,
      signal: stream.signal,
      duplex: 'half',
    })
  } catch (error) {
    log.warn?.('tunnel request could not be built', { error: String(error) })
    await answerEmpty(stream, 400)
    return
  }
  // Bun's `Request` turns a method it does not know into GET instead of failing.
  // Run through, that would replay someone's PURGE as a plain read, so a method
  // that did not survive construction is refused.
  if (request.method.toUpperCase() !== method.toUpperCase()) {
    log.warn?.('tunnel request method is not supported', { method })
    request.body?.cancel().catch(() => {})
    await answerEmpty(stream, 400)
    return
  }

  let response: Response
  try {
    const result: unknown = await handler(request, stream.signal, { path })
    if (!(result instanceof Response)) throw new TypeError('the handler did not return a Response')
    response = result
  } catch (error) {
    // A handler that failed because the stream was cancelled has nobody to tell.
    if (stream.signal.aborted) return
    log.error?.('tunnel request handler failed', { error: String(error) })
    await answerEmpty(stream, 500)
    return
  }

  if (stream.signal.aborted) {
    response.body?.cancel().catch(() => {})
    return
  }

  try {
    stream.respond(response.status, toHeaderPairs(response.headers))
    if (response.body) await pumpBody(response.body, stream)
    else await stream.end()
  } catch (error) {
    if (!stream.signal.aborted) {
      log.warn?.('tunnel response failed', { error: String(error) })
      stream.reset(ResetCode.Internal)
    }
    return
  }
  endExchange(stream)
}

async function answerEmpty(stream: TunnelStream, status: number): Promise<void> {
  try {
    stream.respond(status, [])
    await stream.end()
  } catch {
    // The stream died while answering; there is nobody left to answer to.
    return
  }
  endExchange(stream)
}

/** The answer is complete. A peer still uploading a body nobody wants is told to
 * stop; without this its sender would sit on exhausted credit until the link died. */
function endExchange(stream: TunnelStream): void {
  if (!stream.isClosed && !stream.remoteEnded) stream.reset(ResetCode.Cancelled)
}
