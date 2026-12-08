// The 1.5.189 release note for the installer's hub/node groundwork (the roles
// column in `install.sh --list` and `--role hub|node|both`): both root
// changelogs have a `## 1.5.189 — 2026-12-08` block exactly once, with the
// previous 1.5.188 release directly below it, a single Improved section with
// two entries, and the same number of entries in both languages. Where 1.5.189
// sits relative to newer releases is not asserted, so the next release note
// does not break this. Modelled on tests/changelog-updates-page.test.ts.

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (file: string) => readFileSync(join(import.meta.dir, '../..', file), 'utf8')
const HEADING = '## 1.5.189 — 2026-12-08'

const releaseHeadings = (md: string) => md.split('\n').filter((l) => l.startsWith('## '))
const release = (md: string) => {
  const start = md.indexOf(`\n${HEADING}\n`)
  if (start === -1) return null
  const next = md.indexOf('\n## ', start + 1)
  return md.slice(start + 1, next === -1 ? undefined : next).trim()
}
const entries = (block: string) => block.split('\n').filter((l) => l.startsWith('- '))

for (const [file, section, mentions] of [
  [
    'CHANGELOG.md',
    '### Improved',
    ['several machines', 'hub', 'nodes', 'install.sh --list', 'role', '--role', 'Nothing changes on an existing install'],
  ],
  [
    'CHANGELOG.ru.md',
    '### Улучшено',
    ['нескольких машинах', 'хабом', 'узлами', 'install.sh --list', 'роли', '--role', 'ничего не меняется'],
  ],
] as const) {
  test(`${file} has ${HEADING} exactly once, with 1.5.188 directly below it`, () => {
    const headings = releaseHeadings(read(file))
    expect(headings.filter((h) => h === HEADING)).toHaveLength(1)
    const at = headings.indexOf(HEADING)
    expect(headings[at + 1]).toBe('## 1.5.188 — 2026-12-07')
  })

  test(`${file}'s ${HEADING} is a single ${section} section with two entries`, () => {
    const block = release(read(file)) ?? ''
    expect(block.split('\n').filter((l) => l.startsWith('### '))).toEqual([section])
    expect(entries(block)).toHaveLength(2)
  })

  test(`${file}'s ${HEADING} says what the brief asks it to`, () => {
    const block = release(read(file)) ?? ''
    for (const phrase of mentions) expect(block).toContain(phrase)
  })
}

test(`${HEADING} has the same number of entries in CHANGELOG.md and CHANGELOG.ru.md`, () => {
  const en = entries(release(read('CHANGELOG.md')) ?? '')
  const ru = entries(release(read('CHANGELOG.ru.md')) ?? '')
  expect(en.length).toBeGreaterThan(0)
  expect(ru.length).toBe(en.length)
})

test('the changelog still parses as a whole, with 1.5.189 directly above 1.5.188', () => {
  // The same merge vite.config.ts and tests/setup.ts run: it throws on a
  // malformed heading, a bullet outside a section, or the two languages
  // disagreeing about versions, dates, kinds or entry counts.
  const releases = (globalThis as { __CHANGELOG__?: { version: string }[] }).__CHANGELOG__ ?? []
  const versions = releases.map((r) => r.version)
  expect(versions).toContain('1.5.189')
  expect(versions.indexOf('1.5.188')).toBe(versions.indexOf('1.5.189') + 1)
})
