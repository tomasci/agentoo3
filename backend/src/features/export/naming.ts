// Names inside the export archive.
//
// Every path segment that starts from something a person typed — a session
// title, an uploaded file's original name, an idea's title — goes through
// `safeSegment` before it is joined into a path. An archive entry named
// `../../.bashrc` or `/etc/cron.d/x` is exactly what a careless extractor
// writes outside the folder it was asked to extract into, so a name here can
// never contain a separator, never be `.` or `..`, and never be empty.
//
// The rest is so the archive extracts the same everywhere, not only on Linux:
// characters Windows refuses in a file name are replaced, its reserved device
// names are prefixed, a trailing dot or space is dropped, and two names that
// differ only by letter case count as the same name (macOS and Windows both
// fold case, and the second file would silently overwrite the first).

import { hasControlChars } from '@/lib/text'

const encoder = new TextEncoder()

/** Enough for a readable name while keeping the whole path well inside what
 * every filesystem allows. Measured in UTF-8 bytes, since that is what the
 * limits are counted in. */
const MAX_SEGMENT_BYTES = 120

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i

function utf8Length(value: string): number {
  return encoder.encode(value).length
}

/** `value` cut to at most `maxBytes` of UTF-8, never through the middle of a
 * character. */
function truncateBytes(value: string, maxBytes: number): string {
  if (utf8Length(value) <= maxBytes) return value
  let out = ''
  let used = 0
  for (const ch of value) {
    const n = utf8Length(ch)
    if (used + n > maxBytes) break
    out += ch
    used += n
  }
  return out
}

/**
 * One path segment that is safe to extract anywhere, keeping as much of the
 * original as that allows — letters in any script, spaces, dots and case all
 * survive. Keeps a file's extension when it has to shorten the name.
 */
export function safeSegment(raw: string, fallback = 'file'): string {
  let name = Array.from(raw.normalize('NFC'))
    // Control characters carry nothing worth keeping.
    .filter((ch) => !hasControlChars(ch))
    .join('')
    // Separators and everything else Windows refuses in a name.
    .replace(/[/\\:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    // Windows drops a trailing dot or space, which would merge two names.
    .replace(/[. ]+$/, '')

  if (name === '' || /^\.+$/.test(name)) name = fallback

  const stemEnd = name.lastIndexOf('.')
  if (WINDOWS_RESERVED.test(stemEnd > 0 ? name.slice(0, stemEnd) : name)) name = `_${name}`

  if (utf8Length(name) > MAX_SEGMENT_BYTES) {
    const dot = name.lastIndexOf('.')
    const ext = dot > 0 ? name.slice(dot) : ''
    // An "extension" that long is not one worth keeping whole.
    const keptExt = utf8Length(ext) <= 20 ? ext : ''
    const head = truncateBytes(
      name.slice(0, name.length - keptExt.length),
      MAX_SEGMENT_BYTES - utf8Length(keptExt),
    )
    name = `${head.replace(/[. ]+$/, '') || fallback}${keptExt}`
  }
  return name
}

/**
 * A short, readable, lower-case slug from a title, in any script:
 * "Fix login (urgent)" -> "fix-login-urgent", "Исправить вход" ->
 * "исправить-вход". Empty when the title has no letters or digits at all.
 */
export function titleSlug(title: string | null | undefined, maxChars = 60): string {
  const slug = (title ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  return Array.from(slug).slice(0, maxChars).join('').replace(/-+$/, '')
}

/** `<slug>-<first 8 of the id>`, or just the id prefix when there is no slug:
 * readable in a file browser, and still pointing at exactly one row. */
export function stemFor(title: string | null | undefined, id: string): string {
  const slug = titleSlug(title)
  const id8 = id.slice(0, 8).toLowerCase()
  return safeSegment(slug ? `${slug}-${id8}` : id8, id8)
}

/** `YYYY-MM-DD` in UTC, the prefix that keeps a folder of sessions in the
 * order they were started. */
export function datePrefix(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10)
}

/** The collision key: the same name however it is cased or normalised. */
function foldKey(name: string): string {
  return name.normalize('NFC').toLowerCase()
}

/**
 * Hands out names that are unique within each folder of the archive. A clash
 * gets " (2)", " (3)", ... before the extension, the way a file manager names
 * a second copy — two uploads called `screenshot.png` in one session are
 * common, since uploads are deduplicated by content, not by name.
 */
export class NameAllocator {
  private readonly taken = new Map<string, Set<string>>()

  /** A name for `wanted` in `dir`, unique (ignoring case) among every name
   * already handed out there. `wanted` must already be a safe segment. */
  claim(dir: string, wanted: string): string {
    let names = this.taken.get(dir)
    if (!names) {
      names = new Set()
      this.taken.set(dir, names)
    }
    const dot = wanted.lastIndexOf('.')
    const stem = dot > 0 ? wanted.slice(0, dot) : wanted
    const ext = dot > 0 ? wanted.slice(dot) : ''

    let candidate = wanted
    for (let n = 2; names.has(foldKey(candidate)); n++) candidate = `${stem} (${n})${ext}`
    names.add(foldKey(candidate))
    return candidate
  }
}
