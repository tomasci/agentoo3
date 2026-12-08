// The merge's two releases in both changelogs: this branch's 1.5.190 directly
// above main's 1.5.189, in English and Russian alike, each with the same number
// of entries in both languages. Read with the same parser vite.config.ts and
// tests/setup.ts use, so a heading the parser would not see is a failure here.

import { readFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import { expect, test } from 'bun:test'
import {
  type ParsedRelease,
  parseChangelogMarkdown,
} from '../src/features/whats-new/model/changelog-markdown'

const read = (name: string) => readFileSync(fileURLToPath(new URL(`../../${name}`, import.meta.url)), 'utf8')
const en = parseChangelogMarkdown(read('CHANGELOG.md'), 'en', 'CHANGELOG.md')
const ru = parseChangelogMarkdown(read('CHANGELOG.ru.md'), 'ru', 'CHANGELOG.ru.md')

test.each([
  ['CHANGELOG.md', en],
  ['CHANGELOG.ru.md', ru],
])('%s: 1.5.190 is the newest release and 1.5.189 is right below it', (_name, log) => {
  const versions = (log as ParsedRelease[]).map((r) => r.version)
  expect(versions.slice(0, 3)).toEqual(['1.5.190', '1.5.189', '1.5.188'])
})

test('the two languages carry the same releases, with the same number of entries in each', () => {
  const shape = (log: ParsedRelease[]) =>
    log
      .slice(0, 2)
      .map((r) => [r.version, r.date, r.changes.map((c) => [c.kind, c.lines.length])])
  expect(shape(ru)).toEqual(shape(en))
})
