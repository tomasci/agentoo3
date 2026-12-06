// The 1.5.184 release note for the Telegram live status message, the "Show
// agent thoughts" switch and the end of empty thinking rows: both root
// changelogs have a `## 1.5.184 — 2026-12-06` block, with the previous 1.5.183
// release directly below it, a single Improved / Улучшено section, the same
// number of entries in both languages, and an entry that names Telegram
// (written in Latin in both). Where 1.5.184 sits relative to newer releases is
// not asserted, so the next release note does not break this.

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (file: string) => readFileSync(join(import.meta.dir, '../..', file), 'utf8')
const HEADING = '## 1.5.184 — 2026-12-06'

const releaseHeadings = (md: string) => md.split('\n').filter((l) => l.startsWith('## '))
const release = (md: string) => {
  const start = md.indexOf(`\n${HEADING}\n`)
  if (start === -1) return null
  const next = md.indexOf('\n## ', start + 1)
  return md.slice(start + 1, next === -1 ? undefined : next).trim()
}
const entries = (block: string) => block.split('\n').filter((l) => l.startsWith('- '))

for (const [file, section] of [
  ['CHANGELOG.md', '### Improved'],
  ['CHANGELOG.ru.md', '### Улучшено'],
] as const) {
  test(`${file} has ${HEADING}, with 1.5.183 directly below it`, () => {
    const headings = releaseHeadings(read(file))
    const at = headings.indexOf(HEADING)
    expect(at).toBeGreaterThanOrEqual(0)
    expect(headings[at + 1]).toBe('## 1.5.183 — 2026-12-03')
  })

  test(`${file}'s ${HEADING} has one ${section} section with an entry about Telegram`, () => {
    const block = release(read(file)) ?? ''
    const sections = block.split('\n').filter((l) => l.startsWith('### '))
    expect(sections).toEqual([section])
    const lines = entries(block)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.some((l) => /\bTelegram\b/.test(l))).toBe(true)
  })
}

test(`${HEADING} has the same number of entries in CHANGELOG.md and CHANGELOG.ru.md`, () => {
  const en = entries(release(read('CHANGELOG.md')) ?? '')
  const ru = entries(release(read('CHANGELOG.ru.md')) ?? '')
  expect(en.length).toBeGreaterThan(0)
  expect(ru.length).toBe(en.length)
})
