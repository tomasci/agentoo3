// The Auto / Code / Talk switch's i18n: `sessions.turnMode.*` exists in both
// locales with the same set of keys, the Russian is actually Russian, and the
// files that render them really reference each key — same approach as
// tests/i18n-composer-mode-parity.test.ts. The same block also holds the
// transcript's badges and tooltips for each mode and the "Run as Code" button.
// The stored value for Talk is still `qa`, so its keys are too: only the
// words changed.

import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import en from '../src/shared/i18n/locales/en.json'
import ru from '../src/shared/i18n/locales/ru.json'

const lookup = (root: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>(
    (node, part) =>
      node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined,
    root,
  )

// What the composer's switch references (each item's label and tooltip).
const SWITCH_KEYS = [
  'sessions.turnMode.label',
  'sessions.turnMode.auto',
  'sessions.turnMode.code',
  'sessions.turnMode.qa',
  'sessions.turnMode.autoTooltip',
  'sessions.turnMode.codeTooltip',
  'sessions.turnMode.qaTooltip',
] as const

// What the transcript's prompt rows reference. The by-hand Talk badge reuses
// `sessions.turnMode.qa` from the list above.
const TRANSCRIPT_KEYS = [
  'sessions.turnMode.autoPending',
  'sessions.turnMode.autoPendingTooltip',
  'sessions.turnMode.codeAuto',
  'sessions.turnMode.qaAuto',
  'sessions.turnMode.autoChoseCode',
  'sessions.turnMode.autoChoseTalk',
  'sessions.turnMode.autoFailed',
  'sessions.turnMode.noReason',
  'sessions.turnMode.runAsCode',
  'sessions.turnMode.runAsCodeTooltip',
] as const

const NEW_KEYS = [...SWITCH_KEYS, ...TRANSCRIPT_KEYS] as const

const source = (file: string) =>
  readFileSync(join(import.meta.dir, '../src/features/sessions/components', file), 'utf8')
const COMPOSER = source('composer.tsx')
const TRANSCRIPT = source('transcript.tsx')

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

test('en.json and ru.json hold exactly the same keys under sessions.turnMode', () => {
  expect(Object.keys(ru.sessions.turnMode).sort()).toEqual(Object.keys(en.sessions.turnMode).sort())
  expect(Object.keys(en.sessions.turnMode).sort()).toEqual(
    NEW_KEYS.map((key) => key.split('.')[2] ?? '').sort(),
  )
})

test('no ru value is a copy of the en one', () => {
  expect(NEW_KEYS.filter((key) => lookup(en, key) === lookup(ru, key))).toEqual([])
})

test('every ru value is written in Cyrillic', () => {
  expect(NEW_KEYS.filter((key) => !/[Ѐ-ӿ]/.test(String(lookup(ru, key))))).toEqual([])
})

test('the visible labels are the ones the switch is specified with', () => {
  expect(en.sessions.turnMode.auto).toBe('Auto')
  expect(en.sessions.turnMode.code).toBe('Code')
  expect(en.sessions.turnMode.qa).toBe('Talk')
  expect(en.sessions.turnMode.label).toBe('Agent mode')
  expect(ru.sessions.turnMode.auto).toBe('Авто')
  expect(ru.sessions.turnMode.code).toBe('Код')
  expect(ru.sessions.turnMode.qa).toBe('Разговор')
  expect(ru.sessions.turnMode.label).toBe('Режим агента')
})

test('the three modes have different labels and different tooltips, in both locales', () => {
  for (const bundle of [en, ru]) {
    const { auto, code, qa, autoTooltip, codeTooltip, qaTooltip } = bundle.sessions.turnMode
    expect(new Set([auto, code, qa]).size).toBe(3)
    expect(new Set([autoTooltip, codeTooltip, qaTooltip]).size).toBe(3)
  }
})

test('nothing user-visible still calls Talk "Q&A" or "Вопрос"', () => {
  for (const [bundle, stale] of [
    [en, /Q&A|\/qa\b/],
    [ru, /Вопрос|\/qa\b/],
  ] as const) {
    const text = JSON.stringify([bundle.sessions.turnMode, bundle.telegram.users, bundle.telegram.howTo])
    expect(text).not.toMatch(stale)
  }
})

test('the reason is interpolated into the three tooltips that explain a decision', () => {
  for (const bundle of [en, ru]) {
    const { autoChoseCode, autoChoseTalk, autoFailed } = bundle.sessions.turnMode
    for (const text of [autoChoseCode, autoChoseTalk, autoFailed]) expect(text).toContain('{{reason}}')
  }
})

test('composer.tsx references each switch key, and transcript.tsx each badge, tooltip and button key', () => {
  expect(SWITCH_KEYS.filter((key) => !COMPOSER.includes(`'${key}'`))).toEqual([])
  expect(TRANSCRIPT_KEYS.filter((key) => !TRANSCRIPT.includes(`'${key}'`))).toEqual([])
  expect(TRANSCRIPT.includes("'sessions.turnMode.qa'")).toBe(true)
})
