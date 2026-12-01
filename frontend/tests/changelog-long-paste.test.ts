// The 1.5.180 release notes for the long-paste attachment and the composer
// fade fix: both root changelogs carry a `## 1.5.180 — 2026-12-01` block
// (found by its heading, not by position, so a newer release above it does
// not break this — see tests/i18n-rename-session-parity.test.ts), whose
// first section is Improved / Улучшено naming both bounds, followed by Fixed /
// Исправлено. version.json is on 1.5 (its build is bumped by the pre-commit
// hook, so it is not pinned here).

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (file: string) => readFileSync(join(import.meta.dir, '../..', file), 'utf8')
const HEADING = '## 1.5.180 — 2026-12-01'

const release = (md: string) => {
  const start = md.indexOf(`\n${HEADING}\n`)
  if (start === -1) return null
  const next = md.indexOf('\n## ', start + 1)
  return md.slice(start + 1, next === -1 ? undefined : next).trim()
}

for (const [file, improved, fixed, bounds] of [
  ['CHANGELOG.md', '### Improved', '### Fixed', /4,000[\s\S]*80/],
  ['CHANGELOG.ru.md', '### Улучшено', '### Исправлено', /4000[\s\S]*80/],
] as const) {
  test(`${file} has ${HEADING}: ${improved} (naming both bounds) then ${fixed}`, () => {
    const block = release(read(file))
    expect(block).not.toBeNull()
    const sections = (block ?? '').split('\n').filter((l) => l.startsWith('### '))
    expect(sections).toEqual([improved, fixed])
    expect(block).toMatch(bounds)
  })
}

test('version.json is on 1.5', () => {
  const v = JSON.parse(read('version.json')) as { major: number; minor: number; build: number }
  expect([v.major, v.minor]).toEqual([1, 5])
  expect(Number.isInteger(v.build)).toBe(true)
})
