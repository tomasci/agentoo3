// The release notes for work blocks, in both root changelogs: a
// `## 1.5.195 — 2026-12-09` block with 1.5.194 directly below it, a New and an
// Improved section in that order, the same number of entries in both
// languages, and the entries naming the block and its steps. Where the release
// sits relative to newer ones is not asserted, so the next release note does
// not break this. Modelled on tests/changelog-update-check.test.ts.

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (file: string) => readFileSync(join(import.meta.dir, '../..', file), 'utf8')
const HEADING = '## 1.5.195 — 2026-12-09'
const BELOW = '## 1.5.194 — 2026-12-09'

const releaseHeadings = (md: string) => md.split('\n').filter((l) => l.startsWith('## '))
const release = (md: string, heading: string) => {
  const start = md.indexOf(`\n${heading}\n`)
  if (start === -1) return null
  const next = md.indexOf('\n## ', start + 1)
  return md.slice(start + 1, next === -1 ? undefined : next).trim()
}
const entries = (block: string) => block.split('\n').filter((l) => l.startsWith('- '))

for (const [file, sections, block, step] of [
  ['CHANGELOG.md', ['### New', '### Improved'], /work block/, /step/],
  ['CHANGELOG.ru.md', ['### Новое', '### Улучшено'], /рабочий блок/, /шаг/],
] as const) {
  test(`${file} has ${HEADING} exactly once, with 1.5.194 directly below it`, () => {
    const headings = releaseHeadings(read(file))
    expect(headings.filter((h) => h === HEADING)).toHaveLength(1)
    expect(headings[headings.indexOf(HEADING) + 1]).toBe(BELOW)
  })

  test(`${file}'s ${HEADING} has its sections in order, and names the block and its steps`, () => {
    const text = release(read(file), HEADING)
    if (!text) throw new Error(`${HEADING} missing from ${file}`)
    const found = text.split('\n').filter((l) => l.startsWith('### '))
    expect(found).toEqual([...sections])
    expect(text).toMatch(block)
    expect(text).toMatch(step)
  })
}

test('both languages list the same number of entries for this release', () => {
  const en = release(read('CHANGELOG.md'), HEADING) ?? ''
  const ru = release(read('CHANGELOG.ru.md'), HEADING) ?? ''
  expect(entries(en).length).toBeGreaterThan(0)
  expect(entries(ru).length).toBe(entries(en).length)
})
