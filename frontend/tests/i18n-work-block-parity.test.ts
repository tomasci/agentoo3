// Every key the work block asks for, in both locale files — the same check
// tests/i18n-transcript-parity.test.ts makes for transcript.tsx, for the same
// reason: a missing `ru` key falls back to English silently.
//
// Plus two things a key-presence check cannot see: a Russian plural needs its
// `few` and `many` forms as well (English only has `one`/`other`, so a block
// copied from `en` passes presence and still reads "5 шага"), and a
// placeholder dropped in translation renders a label with a hole in it.

import { expect, test } from 'bun:test'
import en from '../src/shared/i18n/locales/en.json'
import ru from '../src/shared/i18n/locales/ru.json'

const SOURCE = new URL('../src/features/sessions/components/work-block.tsx', import.meta.url)
const source = await Bun.file(SOURCE).text()

const referenced = [
  ...new Set([...source.matchAll(/\bt\(\s*'([^']+)'/g)].map((m) => m[1] as string)),
].sort()

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/

function bagFor(root: unknown, path: string): [Record<string, unknown> | undefined, string] {
  const parts = path.split('.')
  const last = parts.pop() as string
  let node: unknown = root
  for (const part of parts) {
    if (node === null || typeof node !== 'object') return [undefined, last]
    node = (node as Record<string, unknown>)[part]
  }
  return [node && typeof node === 'object' ? (node as Record<string, unknown>) : undefined, last]
}

/** Every string a key resolves to: itself, or each of its plural forms. */
function forms(root: unknown, path: string): Record<string, string> {
  const [bag, last] = bagFor(root, path)
  if (!bag) return {}
  const direct = bag[last]
  if (typeof direct === 'string') return { [last]: direct }
  return Object.fromEntries(
    Object.entries(bag).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && entry[0].replace(PLURAL_SUFFIX, '') === last && entry[0] !== last,
    ),
  )
}

const placeholders = (value: string) => [...value.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()

test('work-block.tsx names the keys it renders, all as literals', () => {
  expect(referenced).toContain('sessions.work.workedFor')
  expect(referenced).toContain('sessions.work.step.read')
  expect(referenced.length).toBeGreaterThan(30)
  // No template-literal keys, which the extraction above could not see.
  expect(source).not.toMatch(/\bt\(\s*`/)
})

test('every key work-block.tsx uses exists in en.json and in ru.json', () => {
  const missing: string[] = []
  for (const key of referenced) {
    if (Object.keys(forms(en, key)).length === 0) missing.push(`en: ${key}`)
    if (Object.keys(forms(ru, key)).length === 0) missing.push(`ru: ${key}`)
  }
  expect(missing).toEqual([])
})

test('every plural the English side has carries all three Russian forms', () => {
  const short: string[] = []
  for (const key of referenced) {
    const english = Object.keys(forms(en, key))
    if (!english.some((k) => k.endsWith('_other'))) continue
    const russian = Object.keys(forms(ru, key)).map((k) => k.slice(k.lastIndexOf('_') + 1))
    for (const need of ['one', 'few', 'many']) {
      if (!russian.includes(need)) short.push(`${key}_${need}`)
    }
  }
  expect(short).toEqual([])
})

test('no translation drops or invents a placeholder', () => {
  const drift: string[] = []
  for (const key of referenced) {
    const english = Object.values(forms(en, key))
    const expected = english[0] ? placeholders(english[0]) : []
    for (const [form, value] of Object.entries(forms(ru, key))) {
      // `{{count}}` may legitimately be absent from a Russian `one` form
      // ("одна строка"); every other placeholder has to survive.
      const got = placeholders(value).filter((p) => p !== 'count')
      const want = expected.filter((p) => p !== 'count')
      if (JSON.stringify(got) !== JSON.stringify(want)) drift.push(`${key} (${form})`)
    }
  }
  expect(drift).toEqual([])
})
