// The 1.5.190 release note for one-click updates (Update now on System →
// Updates): both root changelogs have a `## 1.5.190 — 2026-12-08` block exactly
// once, with the 1.5.189 release (the server-side check and the page it put the
// check on) directly below it, a New and an Improved section in that order, and
// the same number of entries under each in both languages. It also carries the
// installer's hub/node groundwork and the frontmatter fix, the last two
// Improved entries, which tests/changelog-roles-groundwork.test.ts pins. Where
// 1.5.190 sits relative to newer releases is not asserted, so the next release
// note does not break this. Modelled on tests/changelog-update-check.test.ts.

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (file: string) => readFileSync(join(import.meta.dir, '../..', file), 'utf8')
const HEADING = '## 1.5.190 — 2026-12-08'
const BELOW = '## 1.5.189 — 2026-12-08'

const releaseHeadings = (md: string) => md.split('\n').filter((l) => l.startsWith('## '))
const release = (md: string) => {
  const start = md.indexOf(`\n${HEADING}\n`)
  if (start === -1) return null
  const next = md.indexOf('\n## ', start + 1)
  return md.slice(start + 1, next === -1 ? undefined : next).trim()
}
const entries = (block: string) => block.split('\n').filter((l) => l.startsWith('- '))
/** The bullets under each `### …` heading, in file order. */
const bySection = (block: string) => {
  const sections: Record<string, string[]> = {}
  let current = ''
  for (const line of block.split('\n')) {
    if (line.startsWith('### ')) {
      current = line.slice(4)
      sections[current] = []
    } else if (line.startsWith('- ') && current) sections[current]?.push(line)
  }
  return sections
}

for (const [file, sections, mentions] of [
  ['CHANGELOG.md', ['New', 'Improved'], ['System → Updates', 'NODE_DRAIN=0', '/usr/local/bin/agentoo']],
  [
    'CHANGELOG.ru.md',
    ['Новое', 'Улучшено'],
    ['«Система → Обновления»', 'NODE_DRAIN=0', '/usr/local/bin/agentoo'],
  ],
] as const) {
  test(`${file} has ${HEADING} exactly once, with 1.5.189 directly below it`, () => {
    const headings = releaseHeadings(read(file))
    expect(headings.filter((h) => h === HEADING)).toHaveLength(1)
    const at = headings.indexOf(HEADING)
    expect(headings[at + 1]).toBe(BELOW)
  })

  test(`${file}'s ${HEADING} has ${sections.join(' then ')}, each with entries`, () => {
    const block = release(read(file)) ?? ''
    expect(block.split('\n').filter((l) => l.startsWith('### '))).toEqual(
      sections.map((s) => `### ${s}`),
    )
    const found = bySection(block)
    for (const section of sections) expect(found[section]?.length ?? 0).toBeGreaterThan(0)
    // One New entry (Update now); five Improved ones: three for installing and
    // updating, then the groundwork and the frontmatter fix.
    expect(found[sections[0]]).toHaveLength(1)
    expect(found[sections[1]]).toHaveLength(5)
  })

  test(`${file}'s ${HEADING} says what the brief asks it to`, () => {
    const block = release(read(file)) ?? ''
    for (const phrase of mentions) expect(block).toContain(phrase)
    expect(block).toContain('30')
  })
}

test(`${HEADING} has the same number of entries, section by section, in CHANGELOG.md and CHANGELOG.ru.md`, () => {
  const en = release(read('CHANGELOG.md')) ?? ''
  const ru = release(read('CHANGELOG.ru.md')) ?? ''
  expect(entries(en).length).toBeGreaterThan(0)
  expect(entries(ru).length).toBe(entries(en).length)
  const enSections = Object.values(bySection(en)).map((lines) => lines.length)
  const ruSections = Object.values(bySection(ru)).map((lines) => lines.length)
  expect(ruSections).toEqual(enSections)
})

test('the changelog still parses as a whole, and still lists 1.5.190 directly above 1.5.189', () => {
  // The same merge vite.config.ts and tests/setup.ts run: it throws on a
  // malformed heading, a bullet outside a section, or the two languages
  // disagreeing about versions, dates, kinds or entry counts. Whether 1.5.190
  // is the newest release is not asserted, as the header says.
  const releases = (globalThis as { __CHANGELOG__?: { version: string }[] }).__CHANGELOG__
  const versions = releases?.map((r) => r.version) ?? []
  expect(versions).toContain('1.5.190')
  expect(versions.indexOf('1.5.189')).toBe(versions.indexOf('1.5.190') + 1)
})
