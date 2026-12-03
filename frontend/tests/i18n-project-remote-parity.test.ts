// The strings the editable Remote fact and the widened Authentication card in
// project-overview.tsx added under `projects`: every one is a non-empty string
// in both en.json and ru.json, the prose ones are actually Russian in ru and
// not copies of the English, and the component references every key.
// Modelled on tests/i18n-git-identity-parity.test.ts.
//
// A missing `ru` key does not fail loudly — i18next falls back to English —
// which is why this is checked here rather than left to the component test.

import { expect, test } from 'bun:test'
import en from '../src/shared/i18n/locales/en.json'
import ru from '../src/shared/i18n/locales/ru.json'

const lookup = (root: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>(
    (node, part) =>
      node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined,
    root,
  )

const NEW_KEYS = [
  'projects.keyAppliesHint',
  'projects.remotePlaceholder',
  'projects.remoteHint',
  'projects.remoteRetryHint',
  'projects.remotePendingHint',
  'projects.remoteSaved',
  'projects.remoteChangeFailed',
] as const

test('every new key is a non-empty string in en.json and ru.json', () => {
  const missing: string[] = []
  for (const key of NEW_KEYS) {
    for (const [locale, bundle] of [
      ['en', en],
      ['ru', ru],
    ] as const) {
      const value = lookup(bundle, key)
      if (typeof value !== 'string' || value.trim() === '') missing.push(`${locale}:${key}`)
    }
  }
  expect(missing).toEqual([])
})

test('ru prose is written in Cyrillic and is not a copy of the en string', () => {
  // The placeholder is an example address, the same in every language.
  const prose = NEW_KEYS.filter((key) => key !== 'projects.remotePlaceholder')
  const copied = prose.filter((key) => lookup(en, key) === lookup(ru, key))
  const latinOnly = prose.filter((key) => !/[Ѐ-ӿ]/.test(String(lookup(ru, key))))
  expect({ copied, latinOnly }).toEqual({ copied: [], latinOnly: [] })
})

test('the placeholder looks like a git remote in both locales', () => {
  for (const bundle of [en, ru]) {
    expect(String(lookup(bundle, 'projects.remotePlaceholder'))).toMatch(/^(git@|ssh:\/\/|https:\/\/)/)
  }
})

test('project-overview.tsx references every new key', async () => {
  const source = await Bun.file(
    new URL('../src/features/projects/components/project-overview.tsx', import.meta.url),
  ).text()
  const unreferenced = NEW_KEYS.filter((key) => !source.includes(`'${key}'`))
  expect(unreferenced).toEqual([])
})
