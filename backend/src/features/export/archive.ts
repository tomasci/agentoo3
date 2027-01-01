// Tar entries as async chunk sequences, and the gzip stream that carries
// them out. An export is one long async generator of byte chunks (service.ts)
// that the HTTP response pulls from, so nothing is produced faster than the
// client downloads it and no more than one entry's body is ever held at once.

import { END_OF_ARCHIVE, entryHeader, entryPadding, type TarEntryMeta } from './tar'

const encoder = new TextEncoder()

/** The size header blocks and small files are batched up to before they go
 * out: a 512-byte header is one chunk on its own, and a chunk per header
 * would make gzip and the socket do far more calls than bytes warrant. */
const COALESCE_BYTES = 64 * 1024

/** The largest run of zeros written in one chunk when a body comes up short. */
const ZERO_CHUNK = new Uint8Array(64 * 1024)

export type EntryOptions = Pick<TarEntryMeta, 'mtime' | 'mode'>

export function* bytesEntry(
  path: string,
  data: Uint8Array,
  options: EntryOptions = {},
): Generator<Uint8Array> {
  yield entryHeader({ path, size: data.length, ...options })
  yield data
  yield entryPadding(data.length)
}

/** Pretty-printed, the way GET /sessions/{id}/export writes a transcript, so a
 * file from the archive reads the same as one downloaded on its own. */
export function jsonEntry(
  path: string,
  value: unknown,
  options: EntryOptions = {},
): Generator<Uint8Array> {
  return bytesEntry(path, encoder.encode(`${JSON.stringify(value, null, 2)}\n`), options)
}

export interface StreamEntryResult {
  /** How many of the declared bytes actually came from the source. */
  written: number
  /** Why the body came up short or was cut, if it did. */
  problem?: string
}

/**
 * A file whose body is streamed from `source`, declared as `size` bytes.
 *
 * The header goes out before the body, so the body has to be exactly that
 * size whatever the source does — anything else shifts every later header out
 * of alignment and corrupts the rest of the archive. A source that ends early
 * or fails part way (the file was removed, a read error) is padded out with
 * zeros; one that runs long is cut. Either is reported back rather than
 * thrown, so the caller can record it and carry on with the next entry.
 */
export async function* streamEntry(
  path: string,
  size: number,
  source: ReadableStream<Uint8Array>,
  options: EntryOptions = {},
): AsyncGenerator<Uint8Array, StreamEntryResult> {
  yield entryHeader({ path, size, ...options })

  let written = 0
  let problem: string | undefined
  let overran = false
  const reader = source.getReader()
  try {
    while (written < size) {
      const { value, done } = await reader.read()
      if (done) break
      const take = Math.min(value.length, size - written)
      if (take < value.length) overran = true
      if (take === 0) continue
      yield take === value.length ? value : value.subarray(0, take)
      written += take
    }
    // Anything still in the source, in the chunk just cut or after it, is
    // more than the header promised.
    if (written === size && !overran) overran = !(await reader.read()).done
    if (overran) problem = `the file grew past the ${size} bytes it had when the export read it`
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error)
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }

  if (written < size) {
    problem ??= `the file ended after ${written} of ${size} bytes`
    let missing = size - written
    while (missing > 0) {
      const n = Math.min(missing, ZERO_CHUNK.length)
      yield ZERO_CHUNK.subarray(0, n)
      missing -= n
    }
  }
  yield entryPadding(size)
  return { written, problem }
}

export function endOfArchive(): Uint8Array {
  return END_OF_ARCHIVE
}

/**
 * Re-chunk `source` so small pieces (headers, padding, small JSON) travel in
 * batches of about COALESCE_BYTES, while a large piece (a chunk of an asset)
 * goes through as it is rather than being copied.
 */
export async function* coalesce(
  source: AsyncIterable<Uint8Array>,
  target = COALESCE_BYTES,
): AsyncGenerator<Uint8Array> {
  let parts: Uint8Array[] = []
  let buffered = 0
  const flush = (): Uint8Array => {
    const out = new Uint8Array(buffered)
    let offset = 0
    for (const part of parts) {
      out.set(part, offset)
      offset += part.length
    }
    parts = []
    buffered = 0
    return out
  }

  for await (const chunk of source) {
    if (chunk.length === 0) continue
    if (chunk.length >= target) {
      if (buffered > 0) yield flush()
      yield chunk
      continue
    }
    // Copied, not kept: a caller may reuse the buffer it handed over (the
    // zero padding above does), and this one is held until the next flush.
    parts.push(chunk.slice())
    buffered += chunk.length
    if (buffered >= target) yield flush()
  }
  if (buffered > 0) yield flush()
}

/**
 * The gzip byte stream for an archive's chunks, pulled on demand: a slow
 * download slows the export down rather than letting it pile up in memory.
 *
 * A failure inside `chunks` errors the stream. Do not count on that reaching
 * the client: Bun ends the chunked response normally when its body stream
 * errors, so the browser reports a complete download of a .tar.gz that is cut
 * off (gzip and tar do flag it, as an unexpected end of file). That is why
 * exportArchive catches what it can and always finishes the archive itself.
 * Cancelling (the client went away) stops the generator, which runs its
 * `finally` blocks and closes whatever file it had open.
 */
export function gzipStream(chunks: AsyncGenerator<Uint8Array>): ReadableStream<Uint8Array> {
  const batched = coalesce(chunks)
  const raw = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { value, done } = await batched.next()
        if (done) controller.close()
        else controller.enqueue(value)
      },
      async cancel() {
        await batched.return(undefined)
      },
    },
    { highWaterMark: 0 },
  )
  // The DOM typings give CompressionStream a WritableStream<BufferSource>,
  // which TypeScript will not accept where a WritableStream<Uint8Array> is
  // asked for, though every Uint8Array is a BufferSource. The cast states
  // what the stream actually does with the bytes given to it.
  const gzip = new CompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>
  return raw.pipeThrough(gzip)
}
