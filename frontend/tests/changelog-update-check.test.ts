// The 1.5.188 release note for the server-side update check (the bell's
// update row with its "How to update" README drawer, and System → Updates):
// both root changelogs have a `## 1.5.188 — 2026-12-08` block, with the
// previous 1.5.186 release directly below it, a single New section, the same
// number of entries in both languages, and at least one entry pointing at the
// README. 1.5.187 was never released, so there is no heading for it. Where
// 1.5.188 sits relative to newer releases is not asserted, so the next
// release note does not break this. Modelled on tests/changelog-auto-mode.test.ts.

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (file: string) => readFileSync(join(import.meta.dir, '../..', file), 'utf8')
const HEADING = '## 1.5.188 — 2026-12-08'
const PREVIOUS = '## 1.5.186 — 2026-12-07'

const releaseHeadings = (md: string) => md.split('\n').filter((l) => l.startsWith('## '))
const release = (md: string) => {
  const start = md.indexOf(`\n${HEADING}\n`)
  if (start === -1) return null
  const next = md.indexOf('\n## ', start + 1)
  return md.slice(start + 1, next === -1 ? undefined : next).trim()
}
const entries = (block: string) => block.split('\n').filter((l) => l.startsWith('- '))

for (const [file, sections] of [
  ['CHANGELOG.md', ['### New']],
  ['CHANGELOG.ru.md', ['### Новое']],
] as const) {
  test(`${file} has ${HEADING} exactly once, with ${PREVIOUS} directly below it`, () => {
    const headings = releaseHeadings(read(file))
    expect(headings.filter((h) => h === HEADING)).toHaveLength(1)
    const at = headings.indexOf(HEADING)
    expect(headings[at + 1]).toBe(PREVIOUS)
  })

  test(`${file} has no 1.5.187 heading`, () => {
    expect(releaseHeadings(read(file)).filter((h) => h.startsWith('## 1.5.187'))).toEqual([])
  })

  test(`${file}'s ${HEADING} has only ${sections.join(', ')}, with an entry pointing at the README`, () => {
    const block = release(read(file)) ?? ''
    expect(block.split('\n').filter((l) => l.startsWith('### '))).toEqual([...sections])
    const lines = entries(block)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.some((l) => /\bREADME\b/.test(l))).toBe(true)
  })
}

test(`${HEADING} has the same number of entries in CHANGELOG.md and CHANGELOG.ru.md`, () => {
  const en = entries(release(read('CHANGELOG.md')) ?? '')
  const ru = entries(release(read('CHANGELOG.ru.md')) ?? '')
  expect(en.length).toBeGreaterThan(0)
  expect(ru.length).toBe(en.length)
})
