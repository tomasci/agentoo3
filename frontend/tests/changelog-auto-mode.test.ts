// The 1.5.186 release note for Auto mode (a small model picks Code or Talk per
// message, in the web composer and in Telegram) and for Q&A being renamed Talk:
// both root changelogs have a `## 1.5.186 — 2026-12-07` block, with the
// previous 1.5.185 release directly below it, a New and an Improved section in
// that order, the same number of entries in both languages, an entry naming
// Auto, and an entry naming Telegram (written in Latin in both). Where 1.5.186
// sits relative to newer releases is not asserted, so the next release note
// does not break this. Modelled on tests/changelog-telegram-autolink.test.ts.

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (file: string) => readFileSync(join(import.meta.dir, '../..', file), 'utf8')
const HEADING = '## 1.5.186 — 2026-12-07'

const releaseHeadings = (md: string) => md.split('\n').filter((l) => l.startsWith('## '))
const release = (md: string) => {
  const start = md.indexOf(`\n${HEADING}\n`)
  if (start === -1) return null
  const next = md.indexOf('\n## ', start + 1)
  return md.slice(start + 1, next === -1 ? undefined : next).trim()
}
const entries = (block: string) => block.split('\n').filter((l) => l.startsWith('- '))

for (const [file, sections, auto, talk] of [
  ['CHANGELOG.md', ['### New', '### Improved'], /\bAuto\b/, /\bTalk\b/],
  ['CHANGELOG.ru.md', ['### Новое', '### Улучшено'], /Авто/, /Разговор/],
] as const) {
  test(`${file} has ${HEADING} exactly once, with 1.5.185 directly below it`, () => {
    const headings = releaseHeadings(read(file))
    expect(headings.filter((h) => h === HEADING)).toHaveLength(1)
    const at = headings.indexOf(HEADING)
    expect(headings[at + 1]).toBe('## 1.5.185 — 2026-12-06')
  })

  test(`${file}'s ${HEADING} has ${sections.join(' then ')}, naming Auto, Talk and Telegram`, () => {
    const block = release(read(file)) ?? ''
    expect(block.split('\n').filter((l) => l.startsWith('### '))).toEqual([...sections])
    const lines = entries(block)
    expect(lines.some((l) => auto.test(l))).toBe(true)
    expect(lines.some((l) => talk.test(l))).toBe(true)
    expect(lines.some((l) => /\bTelegram\b/.test(l))).toBe(true)
  })
}

test(`${HEADING} has the same number of entries in CHANGELOG.md and CHANGELOG.ru.md`, () => {
  const en = entries(release(read('CHANGELOG.md')) ?? '')
  const ru = entries(release(read('CHANGELOG.ru.md')) ?? '')
  expect(en.length).toBeGreaterThan(0)
  expect(ru.length).toBe(en.length)
})
