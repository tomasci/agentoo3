// The `export` namespace ("Export all data" on the Configuration page): every
// key is a non-empty string in both locales, the key sets match, placeholders
// line up, the Russian copy is Russian, and src/features/export references
// every key. Modelled on tests/i18n-usage-parity.test.ts, including its rule
// for the pluralised counts: English has `_one`/`_other`, Russian
// `_one`/`_few`/`_many`, so those are compared by base name.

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

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/

const leaves = (node: unknown, prefix = ''): string[] =>
  node !== null && typeof node === 'object'
    ? Object.entries(node as Record<string, unknown>).flatMap(([k, v]) =>
        leaves(v, prefix ? `${prefix}.${k}` : k),
      )
    : [prefix]

const LOCALES = [
  ['en', en],
  ['ru', ru],
] as const

const PLURAL_CATEGORIES = { en: ['_one', '_other'], ru: ['_one', '_few', '_many'] } as const

/** Every literal key, plural variants included, per locale. */
const keysOf = (bundle: unknown) => leaves(lookup(bundle, 'export')).map((k) => `export.${k}`)

/** Base names: a plural variant counts once, as the key the code passes to t(). */
const baseNames = (bundle: unknown) =>
  [...new Set(keysOf(bundle).map((k) => k.replace(PLURAL_SUFFIX, '')))].sort()

const placeholders = (value: unknown) =>
  [...String(value).matchAll(/\{\{\s*([\w.]+)\s*(?:,[^}]*)?\}\}/g)].map((m) => m[1]).sort()

test('both locales carry the same keys, by base name, and every value is a non-empty string', () => {
  expect(baseNames(ru)).toEqual(baseNames(en))
  expect(baseNames(en).length).toBeGreaterThan(20)
  for (const [locale, bundle] of LOCALES) {
    const empty = keysOf(bundle).filter((key) => {
      const value = lookup(bundle, key)
      return typeof value !== 'string' || value.trim() === ''
    })
    expect({ locale, empty }).toEqual({ locale, empty: [] })
  }
})

test('every pluralised count has each category its language needs, all with {{count}}', () => {
  const plurals = [
    ...new Set(
      keysOf(en)
        .filter((k) => PLURAL_SUFFIX.test(k))
        .map((k) => k.replace(PLURAL_SUFFIX, '')),
    ),
  ]
  expect(plurals.sort()).toEqual([
    'export.counts.assets',
    'export.counts.automations',
    'export.counts.envFiles',
    'export.counts.ideas',
    'export.counts.sessions',
  ])
  for (const [locale, bundle] of LOCALES) {
    for (const base of plurals) {
      for (const suffix of PLURAL_CATEGORIES[locale]) {
        const value = lookup(bundle, base + suffix)
        expect({ key: `${locale}:${base}${suffix}`, ok: typeof value === 'string' }).toEqual({
          key: `${locale}:${base}${suffix}`,
          ok: true,
        })
        expect(placeholders(value)).toContain('count')
      }
    }
  }
})

test('placeholders line up between the locales', () => {
  const mismatched: string[] = []
  for (const base of baseNames(en)) {
    const enValue = lookup(en, base) ?? lookup(en, `${base}_other`)
    const ruValue = lookup(ru, base) ?? lookup(ru, `${base}_many`)
    if (placeholders(enValue).join() !== placeholders(ruValue).join()) mismatched.push(base)
  }
  expect(mismatched).toEqual([])
})

test('ru values are not copies of the en ones, and are written in Cyrillic', () => {
  const copied: string[] = []
  const latinOnly: string[] = []
  for (const key of keysOf(ru)) {
    const value = String(lookup(ru, key))
    if (value === lookup(en, key)) copied.push(key)
    // A value made only of placeholders and punctuation has nothing to translate.
    const words = value.replace(/\{\{[^}]*\}\}/g, '').replace(/[^\p{L}]/gu, '')
    if (words !== '' && !/[Ѐ-ӿ]/.test(value)) latinOnly.push(key)
  }
  expect({ copied: copied.filter((k) => k !== 'export.projectDetail'), latinOnly }).toEqual({
    copied: [],
    latinOnly: [],
  })
})

test('src/features/export references every export.* key as a string literal', async () => {
  const base = new URL('../src/features/export/', import.meta.url).pathname
  const files: string[] = []
  for await (const rel of new Bun.Glob('**/*.{ts,tsx}').scan({ cwd: base }))
    files.push(`${base}${rel}`)
  expect(files.length).toBeGreaterThan(0)

  const combined = (await Promise.all(files.map((f) => Bun.file(f).text()))).join('\n')
  const unreferenced = baseNames(en).filter((key) => !combined.includes(`'${key}'`))
  expect(unreferenced).toEqual([])
})
