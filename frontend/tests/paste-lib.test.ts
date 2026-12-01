// `features/sessions/lib/paste.ts` on its own — the policy that decides
// whether a no-files paste becomes a `.txt` attachment:
//
//   a paste is claimed when it is more than 4,000 characters OR more than 80
//   lines, where `\r\n`, a lone `\r` and a lone `\n` are each one line break
//   (so N lines carry N-1 breaks); at or below both bounds it is left alone;
//   the file is `text/plain`, named `pasted-YYYY-MM-DD-HHmmss.txt` in local
//   time, zero-padded, and its content is the pasted text byte for byte.
//
// Every date here is either built with the local-time `Date` constructor (so
// the expected name holds in any time zone) or pinned to an explicit `TZ`
// that is restored afterwards.

import { expect, test } from 'bun:test'
import {
  PASTE_INLINE_MAX_CHARS,
  PASTE_INLINE_MAX_LINES,
  pastedTextAttachment,
} from '../src/features/sessions/lib/paste'

/** `n` lines of short text joined by `sep` — `n - 1` line breaks, no trailing one. */
const lines = (n: number, sep = '\n') => Array.from({ length: n }, (_, i) => `l${i}`).join(sep)

// A fixed local time, every field single-digit so padding is exercised.
const FIXED = new Date(2026, 0, 5, 3, 4, 9)

// --- bounds ----------------------------------------------------------------------

test('the bounds are the spec values: 4,000 characters and 80 lines', () => {
  expect(PASTE_INLINE_MAX_CHARS).toBe(4000)
  expect(PASTE_INLINE_MAX_LINES).toBe(80)
})

test('exactly 4,000 characters on one line is left alone', () => {
  expect(pastedTextAttachment('a'.repeat(4000), FIXED)).toBeNull()
})

test('4,001 characters on one line becomes a file', () => {
  expect(pastedTextAttachment('a'.repeat(4001), FIXED)).toBeInstanceOf(File)
})

test('empty text and short text are left alone', () => {
  expect(pastedTextAttachment('', FIXED)).toBeNull()
  expect(pastedTextAttachment('hello', FIXED)).toBeNull()
})

test('exactly 80 lines (79 \\n breaks) is left alone', () => {
  const text = lines(80)
  expect(text.split('\n')).toHaveLength(80)
  expect(pastedTextAttachment(text, FIXED)).toBeNull()
})

test('81 lines (80 \\n breaks) becomes a file even though it is short in characters', () => {
  const text = lines(81)
  expect(text.length).toBeLessThan(4000)
  expect(pastedTextAttachment(text, FIXED)).toBeInstanceOf(File)
})

test('CRLF counts once per break: 80 CRLF lines are left alone, 81 become a file', () => {
  // Counting \r and \n separately would make 80 lines look like 159.
  expect(pastedTextAttachment(lines(80, '\r\n'), FIXED)).toBeNull()
  expect(pastedTextAttachment(lines(81, '\r\n'), FIXED)).toBeInstanceOf(File)
})

test('a lone \\r is a line break: 80 CR lines are left alone, 81 become a file', () => {
  expect(pastedTextAttachment(lines(80, '\r'), FIXED)).toBeNull()
  expect(pastedTextAttachment(lines(81, '\r'), FIXED)).toBeInstanceOf(File)
})

test('mixed endings add up: 40 \\n + 39 \\r\\n is 80 lines (alone), one more \\r is 81 (file)', () => {
  const base = `${lines(41, '\n')}\r\n${lines(39, '\r\n')}`
  // 40 \n + 1 \r\n + 38 \r\n = 79 breaks = 80 lines.
  expect(pastedTextAttachment(base, FIXED)).toBeNull()
  expect(pastedTextAttachment(`${base}\rlast`, FIXED)).toBeInstanceOf(File)
})

test('\\n\\r is two breaks, not one CRLF', () => {
  // 40 "\n\r" pairs = 80 breaks = 81 lines.
  const text = Array.from({ length: 41 }, (_, i) => `l${i}`).join('\n\r')
  expect(pastedTextAttachment(text, FIXED)).toBeInstanceOf(File)
})

test('either bound alone is enough: long-but-few-lines and many-but-short both claim', () => {
  expect(pastedTextAttachment(`${'x'.repeat(4001)}\nend`, FIXED)).not.toBeNull()
  expect(pastedTextAttachment('\n'.repeat(80), FIXED)).not.toBeNull()
})

// --- the file ------------------------------------------------------------------------

test('the file is text/plain and named pasted-YYYY-MM-DD-HHmmss.txt, zero-padded', () => {
  const file = pastedTextAttachment('a'.repeat(4001), FIXED)
  expect(file?.type).toBe('text/plain')
  expect(file?.name).toBe('pasted-2026-01-05-030409.txt')
})

test('two-digit fields are not over-padded', () => {
  const file = pastedTextAttachment(lines(81), new Date(2026, 11, 31, 23, 59, 58))
  expect(file?.name).toBe('pasted-2026-12-31-235958.txt')
})

test('the name uses local time, not UTC', () => {
  const prevTz = process.env.TZ
  try {
    // 2026-12-31 23:30:05 UTC is 2027-01-01 05:15:05 in Kathmandu (UTC+05:45).
    process.env.TZ = 'Asia/Kathmandu'
    const instant = new Date(Date.UTC(2026, 11, 31, 23, 30, 5))
    expect(pastedTextAttachment(lines(81), instant)?.name).toBe('pasted-2027-01-01-051505.txt')
  } finally {
    if (prevTz === undefined) delete process.env.TZ
    else process.env.TZ = prevTz
  }
})

test('content is the pasted text verbatim: CRLF, lone CR, tabs, unicode, trailing newline', async () => {
  const text = `${'é—🙂\t'.repeat(1200)}\r\nsecond\rthird\n  trailing  \n`
  expect(text.length).toBeGreaterThan(4000)
  const file = pastedTextAttachment(text, FIXED)
  if (!file) throw new Error('expected a file')
  expect((await file.text()) === text).toBe(true)
  expect(file.size).toBe(new TextEncoder().encode(text).length)
})

test('without a date argument the name still has the pasted-…txt shape', () => {
  expect(pastedTextAttachment(lines(81))?.name).toMatch(/^pasted-\d{4}-\d{2}-\d{2}-\d{6}\.txt$/)
})
