// The `updates` namespace (and `nav.updates`): the one System → Updates page,
// which is the server's check (`updates.page.*`, `updates.open`, the README
// drawer) plus Update now and the run it starts (everything else). Every key
// the feature's source asks for exists as a non-empty, really-translated string
// in both locales; the two locales hold the same keys, with the plural forms
// each language needs; interpolation placeholders line up; no key sits unused;
// and nothing is left over from the removed browser-side check and toast
// (`availableTitle`/`availableDescription`/`toastAction`) or from the
// updater-driven check this page used to have (`updates.check.*`). Modelled on
// tests/i18n-usage-parity.test.ts and tests/i18n-whats-new-parity.test.ts.
//
// The list of keys is not written out here: it is read off the feature's own
// source, where every key is a string literal (a template-built key would be
// invisible to this test — which is why one is itself a failure below). A
// missing `ru` key does not fail loudly at runtime, i18next falls back to
// English, which is why this exists. The check page's and the drawer's keys are
// also pinned by name, so deleting one of them from both locales *and* the code
// is a failure rather than a quiet shrink.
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

/** The README drawer's keys. */
const DRAWER_KEYS = [
  'updates.open',
  'updates.drawerTitle',
  'updates.drawerDescription',
  'updates.readmeLabel',
  'updates.close',
]

/** The server-side check's page. */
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
]

/** Update now and the run it starts: a handful the brief names, as anchors. */
const RUN_KEYS_ANCHOR = [
  'updates.updateNow',
  'updates.confirm.turns',
  'updates.progress.waiting',
  'updates.result.pastMigration',
  'updates.unsupported.title',
]

const PINNED = [...DRAWER_KEYS, ...PAGE_KEYS, ...RUN_KEYS_ANCHOR]

const LOCALES = [
  ['en', en],
  ['ru', ru],
] as const

test('the feature asks for a real set of keys, including the page, the drawer and the run', async () => {
  const keys = referencedKeys(await featureSource())
  expect(keys.length).toBeGreaterThan(50)
  for (const pinned of PINNED) expect(keys).toContain(pinned)
})

test('every key the feature references is a non-empty string in en.json and ru.json', async () => {
  const missing: string[] = []
  for (const key of referencedKeys(await featureSource())) {
    for (const [locale, bundle] of LOCALES) {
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

test('nothing is left of the removed browser-side toast or the updater-driven check', () => {
  for (const [, bundle] of LOCALES) {
    for (const gone of [
      'updates.availableTitle',
      'updates.availableDescription',
      'updates.toastAction',
      'updates.check',
      'updates.facts',
      'updates.byHand',
    ]) {
      expect(lookup(bundle, gone)).toBeUndefined()
    }
  }
})

test('nav.updates exists in both locales, and the System sidebar reads it', async () => {
  expect(lookup(en, 'nav.updates')).toBe('Updates')
  expect(lookup(ru, 'nav.updates')).toBe('Обновления')
  const sidebar = await Bun.file(new URL('../src/app/sidebar.tsx', import.meta.url).pathname).text()
  expect(sidebar).toContain("'nav.updates'")
})

test('every plural key has the forms its language needs, each carrying {{count}}', () => {
  const bases = new Set(
    rawLeaves(lookup(en, 'updates'))
      .filter((leaf) => PLURAL_SUFFIX.test(leaf))
      .map((leaf) => `updates.${leaf.replace(PLURAL_SUFFIX, '')}`),
  )
  // The run's two counts: running turns in the confirmation, and waited for.
  expect([...bases].sort()).toEqual(['updates.confirm.turns', 'updates.progress.waiting'].sort())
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
      (key) => placeholders(variants(en, key)).join() !== placeholders(variants(ru, key)).join(),
    )
  expect(mismatched).toEqual([])
})

test('on the check page only resultFailed interpolates, and it interpolates {{error}} in both locales', () => {
  for (const [, bundle] of LOCALES) {
    const withPlaceholders = [...PAGE_KEYS, ...DRAWER_KEYS].filter(
      (key) => placeholders(variants(bundle, key)).length > 0,
    )
    expect(withPlaceholders).toEqual(['updates.page.resultFailed'])
    expect(placeholders(variants(bundle, 'updates.page.resultFailed'))).toEqual(['error'])
  }
})

test('the wording the check page quotes reads as written, in English', () => {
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
})

test('the wording the run quotes reads as written, in English', () => {
  expect(lookup(en, 'updates.updateNow')).toBe('Update now')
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
