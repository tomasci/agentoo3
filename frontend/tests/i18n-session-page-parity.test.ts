// The keys the session-page change added (stop failure, the details popover,
// the transcript's empty-state description, the "Used in this session" panel and
// what the composer and the transcript say about a message sent into a running
// turn) exist in both locale files, and the Russian copy is actually Russian.
//
// A missing `ru` key does not fail loudly — i18next falls back to English —
// see tests/i18n-transcript-parity.test.ts. That file already pins every key
// transcript.tsx references; this one covers the ones session-page.tsx,
// composer.tsx and used-panel.tsx reference (and the uploads hook, which words
// an upload's failure), scoped to exactly the keys this change introduced or
// re-worded plus a source check that the components really use them.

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
  'sessions.stopFailed',
  'sessions.details',
  'sessions.detailsFields.worktree',
  'sessions.detailsFields.cost',
  'sessions.transcript.empty',
  'sessions.transcript.emptyDescription',
  'sessions.stop',
  // What a message sent while a turn runs says about itself (transcript.tsx), and
  // where the composer says it would go (session-page.tsx).
  'sessions.steering.sending',
  'sessions.steering.delivered',
  'sessions.steering.unread',
  'sessions.steering.noteInto',
  'sessions.steering.noteAfter',
  'sessions.steering.noteAuto',
  'sessions.steering.noteUnknown',
  'sessions.steering.waitingForAttaches',
  // The "Used in this session" panel (used-panel.tsx) and the toast an upload's
  // failure raises (hooks/use-session-files.ts).
  'sessions.usedPanel.title',
  'sessions.usedPanel.collapse',
  'sessions.usedPanel.groupTasks',
  'sessions.usedPanel.groupImages',
  'sessions.usedPanel.groupFiles',
  'sessions.usedPanel.statusUploading',
  'sessions.usedPanel.statusFailed',
  'sessions.usedPanel.cancelTask',
  'sessions.usedPanel.dismiss',
  'sessions.usedPanel.remove',
  'sessions.usedPanel.removeFailed',
  'sessions.usedPanel.unavailable',
  'sessions.usedPanel.failedToast',
] as const

/** Plural keys: the base is what the source asks for, each language holds the
 * forms it needs (English one/other; Russian one/few/many, as the existing
 * `sessions.pendingPrompts` does). */
const PLURAL_KEYS = ['sessions.usedPanel.toggleLabel'] as const
const FORMS = { en: ['one', 'other'], ru: ['one', 'few', 'many'] } as const

/** Identical en/ru copy on purpose: "worktree" is a git term, kept as-is. */
const INTENTIONAL_LOANWORDS = new Set(['sessions.detailsFields.worktree'])

test('every new key is a non-empty string in en.json and ru.json', () => {
  const problems: string[] = []
  for (const key of NEW_KEYS) {
    for (const [locale, bundle] of [
      ['en', en],
      ['ru', ru],
    ] as const) {
      const value = lookup(bundle, key)
      if (typeof value !== 'string' || value.trim() === '') problems.push(`${locale}:${key}`)
    }
  }
  expect(problems).toEqual([])
})

test('ru values are not copies of the en ones, except the intentional loanword', () => {
  const copied = NEW_KEYS.filter(
    (key) => !INTENTIONAL_LOANWORDS.has(key) && lookup(en, key) === lookup(ru, key),
  )
  expect(copied).toEqual([])
})

test('ru values that are not loanwords are written in Cyrillic', () => {
  const latinOnly = NEW_KEYS.filter(
    (key) => !INTENTIONAL_LOANWORDS.has(key) && !/[Ѐ-ӿ]/.test(String(lookup(ru, key))),
  )
  expect(latinOnly).toEqual([])
})

test('the worktree loanword is the one deliberate exception, and it is "Worktree"', () => {
  expect(lookup(ru, 'sessions.detailsFields.worktree')).toBe('Worktree')
})

test('session-page.tsx, composer.tsx, transcript.tsx, used-panel.tsx and the uploads hook reference every new key', async () => {
  const src = (p: string) => Bun.file(new URL(`../src/features/sessions/components/${p}`, import.meta.url)).text()
  const all = (
    await Promise.all(
      [
        'session-page.tsx',
        'composer.tsx',
        'transcript.tsx',
        'used-panel.tsx',
        '../hooks/use-session-files.ts',
      ].map(src),
    )
  ).join('\n')
  const unreferenced = [...NEW_KEYS, ...PLURAL_KEYS].filter((key) => !all.includes(`'${key}'`))
  expect(unreferenced).toEqual([])
})

test('the plural keys have the forms each language needs, with the {{count}} they are asked for', () => {
  const problems: string[] = []
  for (const key of PLURAL_KEYS) {
    for (const [locale, bundle] of [
      ['en', en],
      ['ru', ru],
    ] as const) {
      for (const form of FORMS[locale]) {
        const value = lookup(bundle, `${key}_${form}`)
        if (typeof value !== 'string' || !/[^\s]/.test(value)) problems.push(`${locale}:${key}_${form}`)
        else if (!value.includes('{{count}}')) problems.push(`${locale}:${key}_${form} has no {{count}}`)
      }
    }
    // And the Russian forms are Russian.
    for (const form of FORMS.ru) {
      if (!/[Ѐ-ӿ]/.test(String(lookup(ru, `${key}_${form}`)))) problems.push(`ru:${key}_${form} is not Cyrillic`)
    }
  }
  expect(problems).toEqual([])
})

test('every {{placeholder}} in a new key is the same in both locales', () => {
  const holes = (value: unknown) => [...String(value).matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]).sort().join()
  const mismatched = NEW_KEYS.filter((key) => holes(lookup(en, key)) !== holes(lookup(ru, key)))
  expect(mismatched).toEqual([])
})

test('the wording the steering change replaced is gone from both locales', () => {
  for (const key of [
    'sessions.willQueueRunning',
    'sessions.willQueueQueued',
    'sessions.attachments.blockingSend_one',
    'sessions.attachments.usage',
    'sessions.attachments.usageLoadFailed',
    'sessions.attachments.remove',
    'jira.picker.waiting',
    'jira.chip.cancel',
    'jira.chip.remove',
  ]) {
    expect({ key, en: lookup(en, key) }).toEqual({ key, en: undefined })
    expect({ key, ru: lookup(ru, key) }).toEqual({ key, ru: undefined })
  }
})

test('detailsFields holds exactly cost, created and worktree in both locales', () => {
  expect(Object.keys(lookup(en, 'sessions.detailsFields') as object).sort()).toEqual([
    'cost',
    'created',
    'worktree',
  ])
  expect(Object.keys(lookup(ru, 'sessions.detailsFields') as object).sort()).toEqual([
    'cost',
    'created',
    'worktree',
  ])
})
