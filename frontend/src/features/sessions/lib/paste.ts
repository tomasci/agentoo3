// A paste longer than either bound becomes a `.txt` attachment instead of
// text in the box. The bounds are the most a paste can carry and still insert
// as text. The backend refuses a message over 100,000 characters, so a
// pasted terminal log used to be the one thing a reader could type into the
// composer and then not send; as a file it rides the same upload pipeline a
// screenshot does and the agent reads it from disk. A paste sitting exactly
// on a bound still lands as text.
export const PASTE_INLINE_MAX_CHARS = 4000
export const PASTE_INLINE_MAX_LINES = 80

// `\r\n` first so a Windows line ending counts once, not twice.
const LINE_BREAK = /\r\n|\r|\n/g

/** Lines the way a reader counts them: every `\r\n`, `\r` or `\n` starts one
 * more, so a trailing line break counts as a (blank) last line, as it does in
 * the editor itself. */
function countLines(text: string): number {
  return (text.match(LINE_BREAK)?.length ?? 0) + 1
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0')

/** `pasted-YYYY-MM-DD-HHmmss.txt`, in the reader's local time — the clock they
 * saw when they pasted, not UTC. */
function pastedFilename(now: Date): string {
  const date = `${pad(now.getFullYear(), 4)}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `pasted-${date}-${time}.txt`
}

/**
 * The file to attach for a paste of `text`, or `null` to leave the paste alone
 * (it is short enough to insert as text). `text` is the file's content
 * verbatim, line endings included. `now` only names the file; it is a
 * parameter so the name is deterministic in tests.
 *
 * Length is `String#length` (UTF-16 code units), the same unit the backend's
 * message cap counts in.
 */
export function pastedTextAttachment(text: string, now: Date = new Date()): File | null {
  if (text.length <= PASTE_INLINE_MAX_CHARS && countLines(text) <= PASTE_INLINE_MAX_LINES) {
    return null
  }
  return new File([text], pastedFilename(now), { type: 'text/plain' })
}
