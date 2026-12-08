// The release notes for the update check, in both root changelogs.
//
// 1.5.189 is the server-side check and System → Updates: a
// `## 1.5.189 — 2026-12-08` block, with the previous 1.5.188 release directly
// below it, a New and an Improved section in that order, the same number of
// entries in both languages, an entry naming Updates (ru «Обновления»), and an
// entry saying the check runs on the server and pointing at the README.
//
// 1.5.187 is the first, browser-side check, which already shipped: its
// `## 1.5.187 — 2026-12-07` block is still there exactly once, with 1.5.186
// directly below it, and still points at the README, so released history is
// not rewritten. Where either release sits relative to newer releases is not
// asserted, so the next release note does not break this. Modelled on
// tests/changelog-auto-mode.test.ts.

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (file: string) => readFileSync(join(import.meta.dir, '../..', file), 'utf8')
const HEADING = '## 1.5.189 — 2026-12-08'
const BELOW = '## 1.5.188 — 2026-12-08'
const RELEASED = '## 1.5.187 — 2026-12-07'
const RELEASED_BELOW = '## 1.5.186 — 2026-12-07'

const releaseHeadings = (md: string) => md.split('\n').filter((l) => l.startsWith('## '))
const release = (md: string, heading: string) => {
  const start = md.indexOf(`\n${heading}\n`)
  if (start === -1) return null
  const next = md.indexOf('\n## ', start + 1)
  return md.slice(start + 1, next === -1 ? undefined : next).trim()
}
const entries = (block: string) => block.split('\n').filter((l) => l.startsWith('- '))

for (const [file, sections, updates, server] of [
  ['CHANGELOG.md', ['### New', '### Improved'], /\bUpdates\b/, /\bserver\b/],
  ['CHANGELOG.ru.md', ['### Новое', '### Улучшено'], /Обновления/, /сервер/],
] as const) {
  test(`${file} has ${HEADING} exactly once, with 1.5.188 directly below it`, () => {
    const headings = releaseHeadings(read(file))
    expect(headings.filter((h) => h === HEADING)).toHaveLength(1)
    const at = headings.indexOf(HEADING)
    expect(headings[at + 1]).toBe(BELOW)
  })

  test(`${file}'s ${HEADING} has ${sections.join(' then ')}, naming Updates, the server and the README`, () => {
    const block = release(read(file), HEADING) ?? ''
    expect(block.split('\n').filter((l) => l.startsWith('### '))).toEqual([...sections])
    const lines = entries(block)
    expect(lines.some((l) => updates.test(l))).toBe(true)
    expect(lines.some((l) => server.test(l))).toBe(true)
    expect(lines.some((l) => /\bREADME\b/.test(l))).toBe(true)
  })

  test(`${file} still has the released ${RELEASED} exactly once, with 1.5.186 directly below it`, () => {
    const headings = releaseHeadings(read(file))
    expect(headings.filter((h) => h === RELEASED)).toHaveLength(1)
    const at = headings.indexOf(RELEASED)
    expect(headings[at + 1]).toBe(RELEASED_BELOW)
  })

  test(`${file}'s released ${RELEASED} still points at the README`, () => {
    const lines = entries(release(read(file), RELEASED) ?? '')
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.some((l) => /\bREADME\b/.test(l))).toBe(true)
  })
}

test(`${HEADING} has the same number of entries in CHANGELOG.md and CHANGELOG.ru.md`, () => {
  const en = entries(release(read('CHANGELOG.md'), HEADING) ?? '')
  const ru = entries(release(read('CHANGELOG.ru.md'), HEADING) ?? '')
  expect(en.length).toBeGreaterThan(0)
  expect(ru.length).toBe(en.length)
})
