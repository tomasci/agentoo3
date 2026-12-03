// The 1.5.182 release note for the Telegram integration: both root changelogs
// have a `## 1.5.182 — 2026-12-03` block, with the previous 1.5.181 release
// directly below it, a single New / Новое section with at least one entry
// about Telegram (the Russian text writes "Telegram" in Latin script too), and
// the same number of entries in both languages. Where 1.5.182 sits relative to
// newer releases is not asserted, so the next release note does not break this.

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (file: string) => readFileSync(join(import.meta.dir, '../..', file), 'utf8')
const HEADING = '## 1.5.182 — 2026-12-03'

const releaseHeadings = (md: string) => md.split('\n').filter((l) => l.startsWith('## '))
const release = (md: string) => {
  const start = md.indexOf(`\n${HEADING}\n`)
  if (start === -1) return null
  const next = md.indexOf('\n## ', start + 1)
  return md.slice(start + 1, next === -1 ? undefined : next).trim()
}
const entries = (block: string) => block.split('\n').filter((l) => l.startsWith('- '))

for (const [file, section] of [
  ['CHANGELOG.md', '### New'],
  ['CHANGELOG.ru.md', '### Новое'],
] as const) {
  test(`${file} has ${HEADING}, with 1.5.181 directly below it`, () => {
    const headings = releaseHeadings(read(file))
    const at = headings.indexOf(HEADING)
    expect(at).toBeGreaterThanOrEqual(0)
    expect(headings[at + 1]).toBe('## 1.5.181 — 2026-12-03')
  })

  test(`${file}'s ${HEADING} has one ${section} section with a line about Telegram`, () => {
    const block = release(read(file)) ?? ''
    const sections = block.split('\n').filter((l) => l.startsWith('### '))
    expect(sections).toEqual([section])
    const lines = entries(block)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.some((l) => /telegram/i.test(l))).toBe(true)
  })
}

test(`${HEADING} has the same number of entries in CHANGELOG.md and CHANGELOG.ru.md`, () => {
  const en = entries(release(read('CHANGELOG.md')) ?? '')
  const ru = entries(release(read('CHANGELOG.ru.md')) ?? '')
  expect(en.length).toBeGreaterThan(0)
  expect(ru.length).toBe(en.length)
})
