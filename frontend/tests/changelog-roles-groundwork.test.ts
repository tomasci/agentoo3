// The 1.5.189 release note carries two pieces of work besides one-click
// updates: the installer's hub/node groundwork (the roles column in
// `install.sh --list` and `--role hub|node|both`) and the fix that a skill or
// prompt with broken frontmatter stays skipped on every read. Both root
// changelogs have a `## 1.5.189 — 2026-12-08` block exactly once, with the
// 1.5.188 release directly below it, and those two entries are the last two of
// its Improved section, in that order, in both languages. The updates entries
// before them are pinned by tests/changelog-updates-page.test.ts. Where 1.5.189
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
/** The bullets under one `### …` heading of a release block, in file order. */
const section = (block: string, heading: string) => {
  const bullets: string[] = []
  let inside = false
  for (const line of block.split('\n')) {
    if (line.startsWith('### ')) inside = line === heading
    else if (inside && line.startsWith('- ')) bullets.push(line)
  }
  return bullets
}

const FILES = [
  {
    file: 'CHANGELOG.md',
    improved: '### Improved',
    groundwork: [
      'several machines',
      'hub',
      'nodes',
      'install.sh --list',
      'role',
      '--role',
      'Nothing changes on an existing install',
    ],
    frontmatter: ['broken frontmatter', 'every time it is read', 'idea-to-prompt', 'session learning', 'orchestration method'],
  },
  {
    file: 'CHANGELOG.ru.md',
    improved: '### Улучшено',
    groundwork: ['нескольких машинах', 'хабом', 'узлами', 'install.sh --list', 'роли', '--role', 'ничего не меняется'],
    frontmatter: ['повреждённым frontmatter', 'при каждом чтении', 'идея → промпт', 'обучение по сессиям', 'метод оркестрации'],
  },
] as const

for (const { file, improved, groundwork, frontmatter } of FILES) {
  test(`${file} has ${HEADING} exactly once, with 1.5.188 directly below it`, () => {
    const headings = releaseHeadings(read(file))
    expect(headings.filter((h) => h === HEADING)).toHaveLength(1)
    const at = headings.indexOf(HEADING)
    expect(headings[at + 1]).toBe('## 1.5.188 — 2026-12-08')
  })

  test(`${file}'s ${HEADING} ends its ${improved} section with the groundwork entry, then the frontmatter fix`, () => {
    const bullets = section(release(read(file)) ?? '', improved)
    expect(bullets.length).toBeGreaterThanOrEqual(2)
    const [roles, skipped] = bullets.slice(-2)
    for (const phrase of groundwork) expect(roles).toContain(phrase)
    for (const phrase of frontmatter) expect(skipped).toContain(phrase)
  })
}

test(`${HEADING} has the same number of Improved entries in CHANGELOG.md and CHANGELOG.ru.md`, () => {
  const [en, ru] = FILES.map(({ file, improved }) => section(release(read(file)) ?? '', improved))
  expect(en?.length).toBeGreaterThan(0)
  expect(ru?.length).toBe(en?.length)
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
