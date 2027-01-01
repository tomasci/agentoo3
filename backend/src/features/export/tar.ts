// A streaming tar writer: just enough of POSIX.1-2001 (ustar + pax extended
// headers) for the data export, and nothing it does not need — no links, no
// directories (every extractor creates parents on its own), no ownership.
//
// Why not Bun.Archive: it builds the whole archive in memory (`blob()`/
// `bytes()`), and an export can carry gigabytes of session assets. Why not
// spawning `tar`: it wants every file staged on disk first, which would mean
// writing a second copy of the whole export before sending a byte of it.
// Neither ZIP: past 4 GiB or 65,535 entries it needs ZIP64, which is more
// format than this whole file, and an export with assets reaches both.
//
// Everything here is pure: it turns entry metadata into header bytes. Reading
// the content and keeping each entry's body exactly the size its header
// promised is archive.ts's job.

const BLOCK = 512
const encoder = new TextEncoder()

/** The largest size ustar's 11 octal digits hold (8 GiB - 1); above it the
 * size goes into a pax record instead. */
const USTAR_MAX_SIZE = 0o77777777777

export interface TarEntryMeta {
  /** '/'-separated, relative, already safe (see naming.ts) — this module
   * encodes a path, it does not judge one. */
  path: string
  size: number
  mtime?: Date
  /** Permission bits; 0o644 unless said otherwise. */
  mode?: number
}

/** 1024 zero bytes: two empty blocks end a tar archive. */
export const END_OF_ARCHIVE = new Uint8Array(BLOCK * 2)

/** Zero bytes from the end of a `size`-byte body to the next block boundary. */
export function entryPadding(size: number): Uint8Array {
  const rest = size % BLOCK
  return new Uint8Array(rest === 0 ? 0 : BLOCK - rest)
}

function isPlainAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code > 0x7e) return false
  }
  return true
}

function writeAscii(block: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = encoder.encode(value)
  block.set(bytes.subarray(0, length), offset)
}

/** Zero-padded octal in `length - 1` digits plus a NUL, the ustar number shape. */
function writeOctal(block: Uint8Array, offset: number, length: number, value: number): void {
  writeAscii(block, offset, length, `${value.toString(8).padStart(length - 1, '0')}\0`)
}

function ustarHeader(fields: {
  name: string
  prefix: string
  size: number
  mtime: number
  mode: number
  type: '0' | 'x'
}): Uint8Array {
  const block = new Uint8Array(BLOCK)
  writeAscii(block, 0, 100, fields.name)
  writeOctal(block, 100, 8, fields.mode)
  writeOctal(block, 108, 8, 0) // uid
  writeOctal(block, 116, 8, 0) // gid
  writeOctal(block, 124, 12, fields.size)
  writeOctal(block, 136, 12, fields.mtime)
  // The checksum is computed with its own field read as eight spaces.
  block.fill(0x20, 148, 156)
  writeAscii(block, 156, 1, fields.type)
  writeAscii(block, 257, 6, 'ustar\0')
  writeAscii(block, 263, 2, '00')
  writeAscii(block, 345, 155, fields.prefix)

  let sum = 0
  for (const byte of block) sum += byte
  writeAscii(block, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `)
  return block
}

/**
 * Split `path` into ustar's prefix (155) and name (100) at a '/', or
 * undefined when it cannot be done — the path is not plain ASCII, or no
 * separator leaves both halves short enough.
 */
function splitUstarPath(path: string): { prefix: string; name: string } | undefined {
  if (!isPlainAscii(path)) return undefined
  if (path.length <= 100) return { prefix: '', name: path }
  if (path.length > 256) return undefined
  for (let i = path.length - 1; i > 0; i--) {
    if (path[i] !== '/') continue
    const prefix = path.slice(0, i)
    const name = path.slice(i + 1)
    if (prefix.length <= 155 && name.length > 0 && name.length <= 100) return { prefix, name }
    if (prefix.length <= 155) return undefined
  }
  return undefined
}

/**
 * One pax record, `"<len> <key>=<value>\n"`, where `<len>` counts the whole
 * record including its own digits — so adding a digit to it can push it up
 * by one more, hence the loop.
 */
export function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`
  const bodyBytes = encoder.encode(body).length
  let length = bodyBytes + String(bodyBytes).length
  while (length !== bodyBytes + String(length).length) length = bodyBytes + String(length).length
  return `${length}${body}`
}

/** What an old, pax-unaware reader shows for a path this entry could not fit:
 * printable ASCII, cut to the ustar name field. Readers that know pax (every
 * current GNU tar, bsdtar, 7-Zip, Windows' tar) use the pax path instead. */
function fallbackName(path: string): string {
  return path.replace(/[^\x20-\x7e]/g, '_').slice(-100)
}

/**
 * The header block(s) for one regular file: a single ustar block when the
 * path and size fit, or a pax extended header (its own header plus records)
 * followed by the ustar block when they do not — a long path, a non-ASCII
 * one (file names uploaded in any language), or a body over 8 GiB.
 */
export function entryHeader(meta: TarEntryMeta): Uint8Array {
  if (!Number.isSafeInteger(meta.size) || meta.size < 0) {
    throw new Error(`Invalid tar entry size ${meta.size} for ${meta.path}`)
  }
  const mtime = Math.max(0, Math.floor((meta.mtime?.getTime() ?? Date.now()) / 1000))
  const mode = meta.mode ?? 0o644

  const split = splitUstarPath(meta.path)
  const records: string[] = []
  if (!split) records.push(paxRecord('path', meta.path))
  if (meta.size > USTAR_MAX_SIZE) records.push(paxRecord('size', String(meta.size)))

  const header = ustarHeader({
    name: split?.name ?? fallbackName(meta.path),
    prefix: split?.prefix ?? '',
    size: meta.size > USTAR_MAX_SIZE ? 0 : meta.size,
    mtime,
    mode,
    type: '0',
  })
  if (records.length === 0) return header

  const paxData = encoder.encode(records.join(''))
  const paxHeader = ustarHeader({
    name: `PaxHeader/${fallbackName(meta.path)}`.slice(0, 100),
    prefix: '',
    size: paxData.length,
    mtime,
    mode: 0o644,
    type: 'x',
  })
  const padding = entryPadding(paxData.length)
  const out = new Uint8Array(BLOCK + paxData.length + padding.length + BLOCK)
  out.set(paxHeader, 0)
  out.set(paxData, BLOCK)
  out.set(header, BLOCK + paxData.length + padding.length)
  return out
}
