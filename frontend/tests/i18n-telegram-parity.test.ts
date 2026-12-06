// The Telegram page's strings: `nav.telegram` and the whole `telegram.*`
// block. Both locales carry exactly the same keys, every `{{placeholder}}` and
// every `<tag>` lines up per key (several strings are rendered through
// react-i18next's `Trans`, which maps tags to components by name — a renamed
// or missing tag in one locale renders as plain text or drops the link), the
// Russian copy is actually Russian, and the keys the code asks for and the
// keys the bundles hold are the same set. Modelled on
// tests/i18n-settings-parity.test.ts.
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

/** Every key under test, fully qualified. */
const enKeys = () => ['nav.telegram', ...leaves(lookup(en, 'telegram')).map((k) => `telegram.${k}`)]
const ruKeys = () => ['nav.telegram', ...leaves(lookup(ru, 'telegram')).map((k) => `telegram.${k}`)]

/** `{{name}}` placeholders in a string, sorted. */
const placeholders = (value: unknown) =>
  [...String(value).matchAll(/\{\{\s*([\w.]+)\s*(?:,[^}]*)?\}\}/g)].map((m) => m[1]).sort()

/** `<tag>` / `</tag>` / `<tag/>` names in a string, with their counts, sorted. */
const tags = (value: unknown) =>
  [...String(value).matchAll(/<\/?\s*([\w-]+)\s*\/?>/g)].map((m) => m[0].replace(/\s/g, '')).sort()

// The keys handed to `Trans` with `i18nKey="…"` in the feature's components,
// each with the tag names its `components` prop supplies.
const TRANS_KEYS: Record<string, string[]> = {
  'telegram.token.steps.open': ['botfather'],
  'telegram.users.idHint': ['bot'],
  'telegram.howTo.new': ['cmd'],
  'telegram.howTo.sessions': ['cmd'],
  'telegram.howTo.mode': ['cmd'],
  'telegram.howTo.app': ['cmd'],
}

const featureDir = fileURLToPath(new URL('../src/features/telegram', import.meta.url))
const filesUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? filesUnder(path) : [path]
  })
const featureSources = () =>
  filesUnder(featureDir)
    .filter((p) => /\.(ts|tsx)$/.test(p))
    .map((p) => readFileSync(p, 'utf8'))

test('nav.telegram and every telegram.* key is a non-empty string in both locales', () => {
  const missing: string[] = []
  for (const key of new Set([...enKeys(), ...ruKeys()])) {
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

test('the telegram block has exactly the same keys in both locales', () => {
  expect(ruKeys().sort()).toEqual(enKeys().sort())
})

test('every telegram string carries the same {{placeholders}} in both locales', () => {
  const mismatched = enKeys()
    .filter((key) => placeholders(lookup(en, key)).join() !== placeholders(lookup(ru, key)).join())
    .map((key) => `${key}: en=${placeholders(lookup(en, key))} ru=${placeholders(lookup(ru, key))}`)
  expect(mismatched).toEqual([])
})

test('every telegram string carries the same <tags> in both locales', () => {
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
    // The `components` prop of that same element names each tag.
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

// "Telegram" is a product name and is written in Latin in Russian UI copy as
// well, so the strings that are nothing but the name are exempt from the
// Cyrillic check. Every other ru value must be Russian and must not be a copy
// of the English one.
const BRAND_ONLY = new Set(['nav.telegram', 'telegram.heading'])

test('ru values are written in Cyrillic and are not copies of the en ones (brand-only strings aside)', () => {
  const keys = enKeys().filter((key) => !BRAND_ONLY.has(key))
  const latinOnly = keys.filter((key) => !/[Ѐ-ӿ]/.test(String(lookup(ru, key))))
  const copied = keys.filter((key) => lookup(en, key) === lookup(ru, key))
  expect({ latinOnly, copied }).toEqual({ latinOnly: [], copied: [] })
  // And the exemptions really are just the name, in both locales.
  for (const key of BRAND_ONLY) {
    expect([lookup(en, key), lookup(ru, key)]).toEqual(['Telegram', 'Telegram'])
  }
})

test('every telegram.* key is referenced by some file under src/features/telegram', () => {
  const sources = featureSources().join('\n')
  const unreferenced = enKeys()
    .filter((key) => key.startsWith('telegram.'))
    .filter((key) => !sources.includes(`'${key}'`) && !sources.includes(`"${key}"`))
  expect(unreferenced).toEqual([])
})

test('nav.telegram is referenced by the sidebar', () => {
  const sidebar = readFileSync(
    fileURLToPath(new URL('../src/app/sidebar.tsx', import.meta.url)),
    'utf8',
  )
  expect(sidebar).toContain("t('nav.telegram')")
})

test('no telegram.* key the feature references is missing from en.json (or ru.json)', () => {
  const referenced = new Set(
    featureSources().flatMap((src) =>
      [...src.matchAll(/['"`](telegram\.[\w.]+)['"`]/g)].map((m) => m[1] as string),
    ),
  )
  expect(referenced.size).toBeGreaterThan(0)
  const missing = [...referenced].filter(
    (key) => typeof lookup(en, key) !== 'string' || typeof lookup(ru, key) !== 'string',
  )
  expect(missing).toEqual([])
})

// The "Show agent thoughts" switch's label and hint (covered generically above,
// named here so a rename shows up as this case failing rather than as a vague
// key-set diff).
test('telegram.status.showThoughts and showThoughtsHint are present in both locales', () => {
  for (const key of ['telegram.status.showThoughts', 'telegram.status.showThoughtsHint']) {
    for (const bundle of [en, ru]) {
      expect({ key, type: typeof lookup(bundle, key) }).toEqual({ key, type: 'string' })
    }
  }
  expect(lookup(en, 'telegram.status.showThoughts')).toBe('Show agent thoughts')
})

// The bot no longer posts a "Thinking…" preview; the how-to describes the live
// status message instead, with /stop still named.
test('telegram.howTo.stop no longer mentions the "Thinking…" preview, and still names /stop', () => {
  const enStop = String(lookup(en, 'telegram.howTo.stop'))
  const ruStop = String(lookup(ru, 'telegram.howTo.stop'))
  expect(enStop).not.toMatch(/Thinking/i)
  expect(ruStop).not.toMatch(/Думаю/i)
  expect(enStop).toContain('/stop')
  expect(ruStop).toContain('/stop')
})
