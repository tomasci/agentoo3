// The "update available" notice's own `updates` namespace: every key is a
// non-empty, really-translated string in both locales, the key sets match,
// interpolation placeholders line up, and every key is actually referenced
// from the feature's own source. Modelled on tests/i18n-whats-new-parity.test.ts.

import { expect, test } from 'bun:test'
import en from '../src/shared/i18n/locales/en.json'
import ru from '../src/shared/i18n/locales/ru.json'

const lookup = (root: unknown, path: string): unknown =>
  path
    .split('.')
    .reduce<unknown>(
      (node, part) =>
        node !== null && typeof node === 'object'
          ? (node as Record<string, unknown>)[part]
          : undefined,
      root,
    )

const leaves = (node: unknown, prefix = ''): string[] =>
  node !== null && typeof node === 'object'
    ? Object.entries(node as Record<string, unknown>).flatMap(([k, v]) =>
        leaves(v, prefix ? `${prefix}.${k}` : k),
      )
    : [prefix]

const NEW_KEYS = [
  'updates.availableTitle',
  'updates.availableDescription',
  'updates.open',
  'updates.drawerTitle',
  'updates.drawerDescription',
  'updates.readmeLabel',
  'updates.close',
] as const

/** `{{name}}` placeholders in a string, sorted. */
const placeholders = (value: unknown) =>
  [...String(value).matchAll(/\{\{\s*([\w.]+)\s*(?:,[^}]*)?\}\}/g)].map((m) => m[1]).sort()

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

test('the whole updates namespace has exactly the same keys in both locales, and no others', () => {
  const expected = NEW_KEYS.map((k) => k.slice('updates.'.length)).sort()
  expect(leaves(lookup(en, 'updates')).sort()).toEqual(expected)
  expect(leaves(lookup(ru, 'updates')).sort()).toEqual(expected)
})

test('every updates string carries the same interpolation placeholders in both locales', () => {
  const mismatched = leaves(lookup(en, 'updates'))
    .map((k) => `updates.${k}`)
    .filter((key) => placeholders(lookup(en, key)).join() !== placeholders(lookup(ru, key)).join())
  expect(mismatched).toEqual([])
})

test('the description interpolates {{current}} and {{version}} in both locales', () => {
  expect(placeholders(lookup(en, 'updates.availableDescription'))).toEqual(['current', 'version'])
  expect(placeholders(lookup(ru, 'updates.availableDescription'))).toEqual(['current', 'version'])
})

test('the action button reads "How to update" in English', () => {
  expect(lookup(en, 'updates.open')).toBe('How to update')
  expect(lookup(en, 'updates.availableTitle')).toBe('Update available')
})

test('ru values are not copies of the en ones, and are written in Cyrillic', () => {
  const copied = NEW_KEYS.filter((key) => lookup(en, key) === lookup(ru, key))
  const latinOnly = NEW_KEYS.filter((key) => !/[Ѐ-ӿ]/.test(String(lookup(ru, key))))
  expect({ copied, latinOnly }).toEqual({ copied: [], latinOnly: [] })
})

test('the feature references every new key', async () => {
  const base = new URL('../src/features/updates/', import.meta.url).pathname
  const files: string[] = []
  for await (const rel of new Bun.Glob('**/*.{ts,tsx}').scan({ cwd: base }))
    files.push(`${base}${rel}`)
  expect(files.length).toBeGreaterThan(0)

  const sources = await Promise.all(files.map((f) => Bun.file(f).text()))
  const combined = sources.join('\n')

  const unreferenced = NEW_KEYS.filter((key) => !combined.includes(`'${key}'`))
  expect(unreferenced).toEqual([])
})
