// The 1.5.181 release note for the editable project remote: both root
// changelogs open with a `## 1.5.181 — 2026-12-03` block (the newest release
// is first), with a New / Новое section whose entry is about the remote, and
// the previous 1.5.180 release is still directly below it.

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (file: string) => readFileSync(join(import.meta.dir, '../..', file), 'utf8')
const HEADING = '## 1.5.181 — 2026-12-03'

const releaseHeadings = (md: string) => md.split('\n').filter((l) => l.startsWith('## '))
const release = (md: string) => {
  const start = md.indexOf(`\n${HEADING}\n`)
  if (start === -1) return null
  const next = md.indexOf('\n## ', start + 1)
  return md.slice(start + 1, next === -1 ? undefined : next).trim()
}

for (const [file, section, mention] of [
  ['CHANGELOG.md', '### New', /remote/i],
  ['CHANGELOG.ru.md', '### Новое', /remote/i],
] as const) {
  test(`${file} opens with ${HEADING}, then 1.5.180`, () => {
    expect(releaseHeadings(read(file)).slice(0, 2)).toEqual([HEADING, '## 1.5.180 — 2026-12-01'])
  })

  test(`${file}'s ${HEADING} has one ${section} section with a line about the remote`, () => {
    const block = release(read(file)) ?? ''
    const sections = block.split('\n').filter((l) => l.startsWith('### '))
    expect(sections).toEqual([section])
    const entries = block.split('\n').filter((l) => l.startsWith('- '))
    expect(entries.length).toBeGreaterThan(0)
    expect(entries.some((l) => mention.test(l))).toBe(true)
  })
}
