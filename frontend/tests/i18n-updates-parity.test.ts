// The `updates` namespace now that the update check runs on the server: the
// README drawer's keys plus the System → Updates page's `updates.page.*`, and
// nothing left over from the removed browser-side toast
// (`availableTitle`/`availableDescription`). Every key is a non-empty,
// really-translated string in both locales, the key sets are exactly the spec's,
// interpolation placeholders line up, and every key is referenced from
// src/features/updates. `nav.updates` (the sidebar item) is checked here too.
// Modelled on tests/i18n-whats-new-parity.test.ts.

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

const DRAWER_KEYS = [
  'updates.open',
  'updates.drawerTitle',
  'updates.drawerDescription',
  'updates.readmeLabel',
  'updates.close',
] as const

const PAGE_KEYS = [
  'updates.page.heading',
  'updates.page.lead',
  'updates.page.summaryHeading',
  'updates.page.current',
  'updates.page.latest',
  'updates.page.latestUnknown',
  'updates.page.status',
  'updates.page.available',
  'updates.page.upToDate',
  'updates.page.unknown',
  'updates.page.lastChecked',
  'updates.page.never',
  'updates.page.lastResult',
  'updates.page.resultOk',
  'updates.page.resultFailed',
  'updates.page.checkNow',
  'updates.page.checking',
  'updates.page.checkFailed',
  'updates.page.loadFailed',
] as const

const UPDATES_KEYS = [...DRAWER_KEYS, ...PAGE_KEYS]
/** Every key this file checks for presence and translation. */
const ALL_KEYS = [...UPDATES_KEYS, 'nav.updates'] as const

const LOCALES = [
  ['en', en],
  ['ru', ru],
] as const

/** `{{name}}` placeholders in a string, sorted. */
const placeholders = (value: unknown) =>
  [...String(value).matchAll(/\{\{\s*([\w.]+)\s*(?:,[^}]*)?\}\}/g)].map((m) => m[1]).sort()

test('every key is a non-empty string in en.json and ru.json', () => {
  const missing: string[] = []
  for (const key of ALL_KEYS) {
    for (const [locale, bundle] of LOCALES) {
      const value = lookup(bundle, key)
      if (typeof value !== 'string' || value.trim() === '') missing.push(`${locale}:${key}`)
    }
  }
  expect(missing).toEqual([])
})

test('the updates namespace has exactly the spec keys in both locales, and no others', () => {
  const expected = UPDATES_KEYS.map((k) => k.slice('updates.'.length)).sort()
  for (const [, bundle] of LOCALES) {
    expect(leaves(lookup(bundle, 'updates')).sort()).toEqual(expected)
  }
})

test('the removed toast keys are gone from both locales', () => {
  for (const [, bundle] of LOCALES) {
    expect(lookup(bundle, 'updates.availableTitle')).toBeUndefined()
    expect(lookup(bundle, 'updates.availableDescription')).toBeUndefined()
  }
})

test('every updates string carries the same interpolation placeholders in both locales', () => {
  const mismatched = ALL_KEYS.filter(
    (key) => placeholders(lookup(en, key)).join() !== placeholders(lookup(ru, key)).join(),
  )
  expect(mismatched).toEqual([])
})

test('only resultFailed interpolates, and it interpolates {{error}} in both locales', () => {
  for (const [, bundle] of LOCALES) {
    const withPlaceholders = ALL_KEYS.filter((key) => placeholders(lookup(bundle, key)).length > 0)
    expect(withPlaceholders).toEqual(['updates.page.resultFailed'])
    expect(placeholders(lookup(bundle, 'updates.page.resultFailed'))).toEqual(['error'])
  }
})

test('the English strings the spec quotes read as written', () => {
  expect(lookup(en, 'updates.open')).toBe('How to update')
  expect(lookup(en, 'updates.page.latestUnknown')).toBe('Not known yet')
  expect(lookup(en, 'updates.page.available')).toBe('Update available')
  expect(lookup(en, 'updates.page.upToDate')).toBe('Up to date')
  expect(lookup(en, 'updates.page.unknown')).toBe('Unknown')
  expect(lookup(en, 'updates.page.never')).toBe('Never')
  expect(lookup(en, 'updates.page.resultOk')).toBe('Succeeded')
  expect(lookup(en, 'updates.page.resultFailed')).toBe('Failed: {{error}}')
  expect(lookup(en, 'updates.page.checkNow')).toBe('Check now')
  expect(lookup(en, 'updates.page.checking')).toBe('Checking…')
  expect(lookup(en, 'updates.page.checkFailed')).toBe('Could not run the check')
  expect(lookup(en, 'nav.updates')).toBe('Updates')
})

test('ru values are not copies of the en ones, and are written in Cyrillic', () => {
  const copied = ALL_KEYS.filter((key) => lookup(en, key) === lookup(ru, key))
  const latinOnly = ALL_KEYS.filter((key) => !/[Ѐ-ӿ]/.test(String(lookup(ru, key))))
  expect({ copied, latinOnly }).toEqual({ copied: [], latinOnly: [] })
})

test('src/features/updates references every updates.* key as a string literal', async () => {
  const base = new URL('../src/features/updates/', import.meta.url).pathname
  const files: string[] = []
  for await (const rel of new Bun.Glob('**/*.{ts,tsx}').scan({ cwd: base }))
    files.push(`${base}${rel}`)
  expect(files.length).toBeGreaterThan(0)

  const combined = (await Promise.all(files.map((f) => Bun.file(f).text()))).join('\n')
  const unreferenced = UPDATES_KEYS.filter((key) => !combined.includes(`'${key}'`))
  expect(unreferenced).toEqual([])
})

test('the System sidebar reads nav.updates', async () => {
  const sidebar = await Bun.file(new URL('../src/app/sidebar.tsx', import.meta.url).pathname).text()
  expect(sidebar).toContain("'nav.updates'")
})
