// The Updates feature's own `updates` namespace (and `nav.updates`): every key
// the feature's source asks for exists as a non-empty, really-translated string
// in both locales; the two locales hold the same keys, with the plural forms
// each language needs; interpolation placeholders line up; and no key sits
// unused. Modelled on tests/i18n-usage-parity.test.ts.
//
// The list of keys is not written out here: it is read off the feature's own
// source, where every key is a string literal (a template-built key would be
// invisible to this test — which is why one is itself a failure below). A
// missing `ru` key does not fail loudly at runtime, i18next falls back to
// English, which is why this exists.
//
// Plural keys are checked by their base name, with the CLDR suffix stripped:
// English has `_one`/`_other` and Russian `_one`/`_few`/`_many`/`_other`, so a
// literal comparison of the two key sets would be wrong by construction.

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
const PLURAL_SUFFIXES = ['_zero', '_one', '_two', '_few', '_many', '_other']

/** Every leaf under `node`, dotted, exactly as it is written in the file. */
const rawLeaves = (node: unknown, prefix = ''): string[] =>
  node !== null && typeof node === 'object'
    ? Object.entries(node as Record<string, unknown>).flatMap(([k, v]) =>
        rawLeaves(v, prefix ? `${prefix}.${k}` : k),
      )
    : [prefix]

/** The same, with a trailing plural category stripped and duplicates folded. */
const baseLeaves = (node: unknown) => [
  ...new Set(rawLeaves(node).map((leaf) => leaf.replace(PLURAL_SUFFIX, ''))),
]

/** Whether `key` is a string in `bundle`, directly or through a plural variant. */
const variants = (bundle: unknown, key: string): string[] => {
  const direct = lookup(bundle, key)
  if (typeof direct === 'string') return [direct]
  return PLURAL_SUFFIXES.map((suffix) => lookup(bundle, key + suffix)).filter(
    (v): v is string => typeof v === 'string',
  )
}

/** `{{name}}` placeholders in a string, sorted and de-duplicated. */
const placeholders = (values: string[]) =>
  [
    ...new Set(
      values.flatMap((v) =>
        [...v.matchAll(/\{\{\s*([\w.]+)\s*(?:,[^}]*)?\}\}/g)].map((m) => m[1] as string),
      ),
    ),
  ].sort()

async function featureSource() {
  const base = new URL('../src/features/updates/', import.meta.url).pathname
  const files: string[] = []
  for await (const rel of new Bun.Glob('**/*.{ts,tsx}').scan({ cwd: base }))
    files.push(`${base}${rel}`)
  expect(files.length).toBeGreaterThan(0)
  return (await Promise.all(files.map((f) => Bun.file(f).text()))).join('\n')
}

/** Every `'updates.…'` string literal in the feature's source. */
const referencedKeys = (source: string) => [
  ...new Set([...source.matchAll(/'(updates\.[A-Za-z0-9_.]+)'/g)].map((m) => m[1] as string)),
]

const PAGE_KEYS_ANCHOR = [
  'updates.heading',
  'updates.toastAction',
  'updates.check.button',
  'updates.confirm.turns',
  'updates.progress.waiting',
  'updates.result.pastMigration',
]

test('the feature asks for a real set of keys, including the ones the brief names', async () => {
  const keys = referencedKeys(await featureSource())
  expect(keys.length).toBeGreaterThan(60)
  for (const anchor of PAGE_KEYS_ANCHOR) expect(keys).toContain(anchor)
})

test('every key the feature references is a non-empty string in en.json and ru.json', async () => {
  const missing: string[] = []
  for (const key of referencedKeys(await featureSource())) {
    for (const [locale, bundle] of [
      ['en', en],
      ['ru', ru],
    ] as const) {
      const found = variants(bundle, key)
      if (found.length === 0 || found.some((v) => v.trim() === '')) missing.push(`${locale}:${key}`)
    }
  }
  expect(missing).toEqual([])
})

test('every key in the updates namespace is used by the feature: nothing dead, nothing misspelt', async () => {
  const referenced = new Set(referencedKeys(await featureSource()))
  const dead = baseLeaves(lookup(en, 'updates'))
    .map((k) => `updates.${k}`)
    .filter((key) => !referenced.has(key))
  expect(dead).toEqual([])
})

test('no key is assembled at runtime, which this test (and a search for the key) could not see', async () => {
  const source = await featureSource()
  expect(source).not.toMatch(/`updates\./)
  expect(source).not.toMatch(/t\(\s*[`'"]updates\.[^`'"]*[`'"]\s*\+/)
})

test('the whole updates namespace has exactly the same keys in both locales, and no others', () => {
  expect(baseLeaves(lookup(ru, 'updates')).sort()).toEqual(baseLeaves(lookup(en, 'updates')).sort())
})

test('nav.updates exists in both locales', () => {
  expect(lookup(en, 'nav.updates')).toBe('Updates')
  expect(lookup(ru, 'nav.updates')).toBe('Обновления')
})

test('every plural key has the forms its language needs, each carrying {{count}}', () => {
  const bases = new Set(
    rawLeaves(lookup(en, 'updates'))
      .filter((leaf) => PLURAL_SUFFIX.test(leaf))
      .map((leaf) => `updates.${leaf.replace(PLURAL_SUFFIX, '')}`),
  )
  // The brief's three counts: commits behind, running turns, running turns waited for.
  expect([...bases].sort()).toEqual(
    ['updates.check.available', 'updates.confirm.turns', 'updates.progress.waiting'].sort(),
  )
  for (const base of bases) {
    for (const suffix of ['_one', '_other']) {
      expect(typeof lookup(en, base + suffix)).toBe('string')
    }
    for (const suffix of ['_one', '_few', '_many', '_other']) {
      expect(typeof lookup(ru, base + suffix)).toBe('string')
    }
    for (const [bundle, forms] of [
      [en, ['_one', '_other']],
      [ru, ['_one', '_few', '_many', '_other']],
    ] as const) {
      for (const suffix of forms) {
        expect(placeholders([String(lookup(bundle, base + suffix))])).toContain('count')
      }
    }
  }
})

test('every updates string carries the same interpolation placeholders in both locales', () => {
  const mismatched = baseLeaves(lookup(en, 'updates'))
    .map((k) => `updates.${k}`)
    .filter(
      (key) =>
        placeholders(variants(en, key)).join() !== placeholders(variants(ru, key)).join(),
    )
  expect(mismatched).toEqual([])
})

test('the toast description interpolates {{current}} and {{version}} in both locales', () => {
  expect(placeholders(variants(en, 'updates.availableDescription'))).toEqual(['current', 'version'])
  expect(placeholders(variants(ru, 'updates.availableDescription'))).toEqual(['current', 'version'])
})

test('the toast action and title read as the brief says in English', () => {
  expect(lookup(en, 'updates.toastAction')).toBe('View update')
  expect(lookup(en, 'updates.availableTitle')).toBe('Update available')
})

test('the wording the brief quotes is there, verbatim', () => {
  expect(lookup(en, 'updates.check.upToDate')).toBe("You're up to date (v{{version}})")
  expect(lookup(en, 'updates.check.available_other')).toBe(
    'v{{version}} is available — {{count}} commits behind',
  )
  expect(lookup(en, 'updates.check.installIncomplete')).toBe(
    'The last update did not finish installing',
  )
  expect(lookup(en, 'updates.check.timedOut')).toBe('Check did not finish')
  expect(lookup(en, 'updates.staleTrigger')).toBe(
    "The updater isn't picking requests up — is agentoo-update.path enabled?",
  )
  expect(lookup(en, 'updates.progress.waiting_other')).toBe('Waiting for {{count}} running turns')
  expect(lookup(en, 'updates.progress.migrating')).toBe('Updating the database')
  expect(lookup(en, 'updates.progress.restarting')).toBe('Restarting…')
  expect(lookup(en, 'updates.progress.stale')).toBe('The updater stopped reporting progress')
  expect(lookup(en, 'updates.result.succeeded')).toBe('Updated v{{from}} → v{{to}}')
  expect(lookup(en, 'updates.result.rolledBack')).toBe(
    'The update failed before changing the database; your previous version is still running.',
  )
  expect(String(lookup(en, 'updates.confirm.turns_other'))).toContain(
    'They finish first, for up to 30 minutes; new messages wait and run after the update.',
  )
})

test('a command the reader copies is never inside a translated string', () => {
  // Commands are shown from lib/commands.ts, in code blocks, identical in both
  // languages; a translation that carried one would drift from the other.
  const offending = rawLeaves(lookup(ru, 'updates'))
    .map((leaf) => [leaf, String(lookup(ru, `updates.${leaf}`))] as const)
    .filter(([, value]) => /install\.sh|git -C|systemctl/.test(value))
  expect(offending).toEqual([])
})

test('ru values are not copies of the en ones, and are written in Cyrillic', () => {
  const copied: string[] = []
  const latinOnly: string[] = []
  for (const leaf of rawLeaves(lookup(ru, 'updates'))) {
    const key = `updates.${leaf}`
    const ruValue = String(lookup(ru, key))
    // `_few`/`_many` have no English twin; their `_other` is the nearest.
    const enValue = lookup(en, key) ?? lookup(en, key.replace(PLURAL_SUFFIX, '_other'))
    if (ruValue === enValue) copied.push(key)
    if (!/[Ѐ-ӿ]/.test(ruValue)) latinOnly.push(key)
  }
  expect({ copied, latinOnly }).toEqual({ copied: [], latinOnly: [] })
})
