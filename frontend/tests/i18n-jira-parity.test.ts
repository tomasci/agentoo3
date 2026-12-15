// The Jira integration's strings: `nav.jira`, the whole `jira.*` block and the
// four `sessions.attachments.*` keys the composer's `+` menu added. Both
// locales carry the same keys (plural forms aside — Russian has `few` and
// `many` where English has `other` only, so those are compared by their base
// key and each locale is checked for the forms its own language needs), every
// `{{placeholder}}` and every `<tag>` lines up per key (the add form's lead is
// rendered through react-i18next's `Trans`, which maps tags to components by
// name), the Russian copy is actually Russian, and the keys the code asks for
// and the keys the bundles hold are the same set. Modelled on
// tests/i18n-telegram-parity.test.ts.
//
// A missing `ru` key does not fail loudly — i18next falls back to English —
// see tests/i18n-transcript-parity.test.ts.

import { expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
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

const EXTRA = [
  'nav.jira',
  'sessions.attachments.attachMenu',
  'sessions.attachments.attachMenuTooltip',
  'sessions.attachments.menuFile',
  'sessions.attachments.menuJira',
]
const keysOf = (bundle: unknown) => [
  ...EXTRA,
  ...leaves(lookup(bundle, 'jira')).map((k) => `jira.${k}`),
]
const enKeys = () => keysOf(en)
const ruKeys = () => keysOf(ru)

const PLURAL = /_(zero|one|two|few|many|other)$/
const baseKey = (key: string) => key.replace(PLURAL, '')
const pluralForms = (keys: string[], base: string) =>
  keys
    .filter((k) => PLURAL.test(k) && baseKey(k) === base)
    .map((k) => k.slice(base.length + 1))
    .sort()

/** `{{name}}` placeholders in a string, sorted. */
const placeholders = (value: unknown) =>
  [...String(value).matchAll(/\{\{\s*([\w.]+)\s*(?:,[^}]*)?\}\}/g)].map((m) => m[1]).sort()

/** `<tag>` / `</tag>` / `<tag/>` names in a string, sorted. */
const tags = (value: unknown) =>
  [...String(value).matchAll(/<\/?\s*([\w-]+)\s*\/?>/g)].map((m) => m[0].replace(/\s/g, '')).sort()

// The keys handed to `Trans` with `i18nKey="…"`, with the tag names their
// `components` prop supplies.
const TRANS_KEYS: Record<string, string[]> = {
  'jira.add.lead': ['tokens'],
}

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const filesUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? filesUnder(path) : [path]
  })
const source = (path: string) => readFileSync(path, 'utf8')
const featureSources = () =>
  filesUnder(here('../src/features/jira'))
    .filter((p) => /\.(ts|tsx)$/.test(p))
    .map(source)
// The composer and the uploads hook also ask for Jira strings (`jira.chip.*`,
// the `+` menu's labels) — they live in the sessions feature, which calls them.
const sessionSources = () =>
  [
    '../src/features/sessions/components/composer.tsx',
    '../src/features/sessions/hooks/use-session-files.ts',
  ].map((p) => source(here(p)))

test('every Jira key is a non-empty string in both locales', () => {
  // Each locale is checked for its own keys: a plural form one language has and
  // the other does not (`_few`, `_many`) is not "missing" from the other.
  const missing: string[] = []
  for (const [locale, bundle, keys] of [
    ['en', en, enKeys()],
    ['ru', ru, ruKeys()],
  ] as const) {
    for (const key of keys) {
      const value = lookup(bundle, key)
      if (typeof value !== 'string' || value.trim() === '') missing.push(`${locale}:${key}`)
    }
  }
  expect(missing).toEqual([])
})

test('both locales have the same Jira keys, apart from the plural forms each language needs', () => {
  const bases = (keys: string[]) => [...new Set(keys.map(baseKey))].sort()
  expect(bases(ruKeys())).toEqual(bases(enKeys()))
})

test('plural keys carry the forms each language needs: one/other in English, one/few/many/other in Russian', () => {
  const plurals = [...new Set(enKeys().filter((k) => PLURAL.test(k)).map(baseKey))]
  expect(plurals.length).toBeGreaterThan(0)
  for (const base of plurals) {
    expect({ base, forms: pluralForms(enKeys(), base) }).toEqual({ base, forms: ['one', 'other'] })
    expect({ base, forms: pluralForms(ruKeys(), base) }).toEqual({
      base,
      forms: ['few', 'many', 'one', 'other'],
    })
  }
})

test('every Jira string carries the same {{placeholders}} in both locales', () => {
  const mismatched = enKeys()
    .filter((key) => placeholders(lookup(en, key)).join() !== placeholders(lookup(ru, key)).join())
    .map((key) => `${key}: en=${placeholders(lookup(en, key))} ru=${placeholders(lookup(ru, key))}`)
  // Plural forms only exist per language, so a Russian-only form has no English
  // twin to compare with; those are compared against the English `other` below.
  expect(mismatched.filter((line) => !PLURAL.test(line.split(':')[0] ?? ''))).toEqual([])
})

test('every Russian plural form carries the placeholders of its English `other`', () => {
  const bad = ruKeys()
    .filter((key) => PLURAL.test(key))
    .filter(
      (key) =>
        placeholders(lookup(ru, key)).join() !==
        placeholders(lookup(en, `${baseKey(key)}_other`)).join(),
    )
  expect(bad).toEqual([])
})

test('every Jira string carries the same <tags> in both locales', () => {
  const mismatched = enKeys()
    .filter((key) => tags(lookup(en, key)).join() !== tags(lookup(ru, key)).join())
    .map((key) => `${key}: en=${tags(lookup(en, key))} ru=${tags(lookup(ru, key))}`)
  expect(mismatched).toEqual([])
})

test('the Trans keys use exactly the tags their components supply, opened and closed, in both locales', () => {
  for (const [key, names] of Object.entries(TRANS_KEYS)) {
    for (const bundle of [en, ru]) {
      const value = String(lookup(bundle, key))
      const used = [...new Set([...value.matchAll(/<\/?([\w-]+)>/g)].map((m) => m[1]))].sort()
      expect({ key, used }).toEqual({ key, used: [...names].sort() })
      for (const name of names) {
        const opens = value.split(`<${name}>`).length - 1
        const closes = value.split(`</${name}>`).length - 1
        expect({ key, name, balanced: opens > 0 && opens === closes }).toEqual({
          key,
          name,
          balanced: true,
        })
      }
    }
  }
})

test('each Trans key really is passed to Trans with i18nKey="…" and the matching component names', () => {
  const sources = featureSources().join('\n')
  for (const [key, names] of Object.entries(TRANS_KEYS)) {
    const at = sources.indexOf(`i18nKey="${key}"`)
    expect({ key, found: at >= 0 }).toEqual({ key, found: true })
    const element = sources.slice(at, sources.indexOf('/>', at + 1) + 200)
    for (const name of names) {
      expect({ key, name, supplied: new RegExp(`\\b${name}\\s*:`).test(element) }).toEqual({
        key,
        name,
        supplied: true,
      })
    }
  }
})

// "Jira" is a product name, written in Latin in Russian UI copy as well, so the
// strings that are nothing but the name are exempt from the Cyrillic check.
// Every other ru value must be Russian and must not be a copy of the English one.
const BRAND_ONLY = new Set(['nav.jira', 'jira.heading', 'jira.project.heading'])

test('ru values are written in Cyrillic and are not copies of the en ones (brand-only strings aside)', () => {
  const keys = enKeys().filter((key) => !BRAND_ONLY.has(key))
  // Russian plural forms have no English key of their own; check them too.
  const all = [...new Set([...keys, ...ruKeys().filter((k) => !BRAND_ONLY.has(k))])]
  const latinOnly = all.filter((key) => !/[Ѐ-ӿ]/.test(String(lookup(ru, key))))
  const copied = keys.filter((key) => lookup(en, key) === lookup(ru, key))
  expect({ latinOnly, copied }).toEqual({ latinOnly: [], copied: [] })
  for (const key of BRAND_ONLY) {
    expect([lookup(en, key), lookup(ru, key)]).toEqual(['Jira', 'Jira'])
  }
})

test('every Jira key is referenced by some file of the Jira feature or the composer', () => {
  const sources = [...featureSources(), ...sessionSources()].join('\n')
  const unreferenced = [...new Set(enKeys().map(baseKey))]
    // The sidebar's own, checked on its own below.
    .filter((key) => key !== 'nav.jira')
    .filter((key) => !sources.includes(`'${key}'`) && !sources.includes(`"${key}"`))
  expect(unreferenced).toEqual([])
})

test('nav.jira is referenced by the sidebar', () => {
  expect(source(here('../src/app/sidebar.tsx'))).toContain("t('nav.jira')")
})

test('no Jira key the code references is missing from en.json (or ru.json)', () => {
  const referenced = new Set(
    [...featureSources(), ...sessionSources()].flatMap((src) =>
      [...src.matchAll(/['"`](jira\.[\w.]+)['"`]/g)].map((m) => m[1] as string),
    ),
  )
  expect(referenced.size).toBeGreaterThan(0)
  const missing = [...referenced]
    // `jira.` followed by something that is a property chain in code, not a key
    // (e.g. an import path fragment) has no business here, but a real key
    // always resolves to a string or to a plural group.
    .filter((key) => {
      const asString = typeof lookup(en, key) === 'string' && typeof lookup(ru, key) === 'string'
      const asPlural =
        typeof lookup(en, `${key}_other`) === 'string' &&
        typeof lookup(ru, `${key}_other`) === 'string'
      return !asString && !asPlural
    })
  expect(missing).toEqual([])
})
