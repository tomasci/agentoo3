// The two pure pieces of the Telegram Mini App integration:
//
// - `routeForStartParam` (shared/telegram/start-param.ts): the `startapp`
//   parameter of a `t.me/<bot>?startapp=…` link is anyone-editable text, so
//   exactly two shapes are accepted — `s_<uuid>` and `p_<uuid>` — and
//   everything else, including the retired `s_<project>_<session>` form, maps
//   to `null`. Every accepted parameter must also fit Telegram's 64-character
//   cap, or the bot could not have generated it in the first place.
// - `cssColorToHex` (shared/telegram/css-color.ts): Telegram's colour setters
//   take `#rrggbb` only, and this app's theme tokens are `oklch()`, so the
//   conversion is checked against known reference values rather than against
//   its own output.

import { expect, test } from 'bun:test'
import { cssColorToHex } from '../src/shared/telegram/css-color'
import { routeForStartParam } from '../src/shared/telegram/start-param'

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e'
const PROJECT = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

// --- routeForStartParam -----------------------------------------------------

test('s_<uuid> names a session', () => {
  expect(routeForStartParam(`s_${SESSION}`)).toEqual({ kind: 'session', sessionId: SESSION })
})

test('p_<uuid> names a project', () => {
  expect(routeForStartParam(`p_${PROJECT}`)).toEqual({ kind: 'project', projectId: PROJECT })
})

test('upper-case UUIDs are accepted and lower-cased', () => {
  expect(routeForStartParam(`s_${SESSION.toUpperCase()}`)).toEqual({
    kind: 'session',
    sessionId: SESSION,
  })
  expect(routeForStartParam(`p_${PROJECT.toUpperCase()}`)).toEqual({
    kind: 'project',
    projectId: PROJECT,
  })
})

const REJECTED: [label: string, param: string][] = [
  ['the old s_<project>_<session> form', `s_${PROJECT}_${SESSION}`],
  ['an empty string', ''],
  ['garbage', 'hello'],
  ['a prefix with nothing after it', 's_'],
  ['a non-uuid id', 's_not-a-uuid'],
  ['a uuid missing a digit', `s_${SESSION.slice(0, -1)}`],
  ['a uuid with one digit too many', `s_${SESSION}0`],
  ['a uuid without dashes', `s_${SESSION.replaceAll('-', '')}`],
  ['an unknown prefix', `x_${SESSION}`],
  ['an upper-case prefix', `S_${SESSION}`],
  ['a bare uuid', SESSION],
  ['leading whitespace', ` s_${SESSION}`],
  ['trailing newline', `s_${SESSION}\n`],
  ['a path traversal attempt', `p_../../${PROJECT}`],
  ['a non-hex uuid', 's_zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz'],
]

for (const [label, param] of REJECTED) {
  test(`${label} maps to null`, () => {
    expect(routeForStartParam(param)).toBeNull()
  })
}

test('every accepted parameter fits Telegram’s 64-character start-param cap', () => {
  const accepted = [
    `s_${SESSION}`,
    `p_${PROJECT}`,
    `s_${SESSION.toUpperCase()}`,
    `p_${'f'.repeat(8)}-${'f'.repeat(4)}-${'f'.repeat(4)}-${'f'.repeat(4)}-${'f'.repeat(12)}`,
  ]
  for (const param of accepted) {
    expect(routeForStartParam(param)).not.toBeNull()
    expect(param.length).toBeLessThanOrEqual(64)
  }
  // And the retired two-id form is exactly the one that did not fit.
  expect(`s_${PROJECT}_${SESSION}`.length).toBeGreaterThan(64)
})

// --- cssColorToHex ----------------------------------------------------------

/** `#rrggbb` -> [r, g, b]. */
const channels = (hex: string | null) => {
  if (!hex || !/^#[0-9a-f]{6}$/.test(hex)) throw new Error(`not a lower-case #rrggbb: ${hex}`)
  return [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16))
}
const expectNear = (actual: string | null, expected: string) => {
  const got = channels(actual)
  const want = channels(expected)
  const off = got.map((v, i) => Math.abs(v - (want[i] ?? 0)))
  expect({ actual, maxChannelError: Math.max(...off) <= 1 }).toEqual({
    actual,
    maxChannelError: true,
  })
}

test('six-digit hex passes through, lower-cased', () => {
  expect(cssColorToHex('#a1b2c3')).toBe('#a1b2c3')
  expect(cssColorToHex('#A1B2C3')).toBe('#a1b2c3')
})

test('three-digit hex is expanded to six', () => {
  expect(cssColorToHex('#abc')).toBe('#aabbcc')
  expect(cssColorToHex('#FFF')).toBe('#ffffff')
})

test('surrounding whitespace (as getPropertyValue returns it) is ignored', () => {
  expect(cssColorToHex('  #abc ')).toBe('#aabbcc')
  expectNear(cssColorToHex(' oklch(0.145 0 0)'), '#0a0a0a')
})

test('oklch(0.145 0 0), the dark theme background, is #0a0a0a (±1 per channel)', () => {
  expectNear(cssColorToHex('oklch(0.145 0 0)'), '#0a0a0a')
})

test('oklch white and black are exact', () => {
  expect(cssColorToHex('oklch(1 0 0)')).toBe('#ffffff')
  expect(cssColorToHex('oklch(0 0 0)')).toBe('#000000')
})

test('lightness as a percentage and hue in deg read the same as the plain numbers', () => {
  expectNear(cssColorToHex('oklch(14.5% 0 0)'), '#0a0a0a')
  expectNear(cssColorToHex('oklch(0.145 0 0deg)'), '#0a0a0a')
})

test('a chromatic colour lands on its sRGB reference: oklch of pure red is #ff0000', () => {
  // CSS Color 4's own conversion of #ff0000 is oklch(0.62796 0.25768 29.2339).
  expectNear(cssColorToHex('oklch(0.62796 0.25768 29.2339)'), '#ff0000')
  // …and of #0000ff is oklch(0.45201 0.31321 264.052).
  expectNear(cssColorToHex('oklch(0.45201 0.31321 264.052)'), '#0000ff')
})

test('an explicit opaque alpha is accepted; a translucent one is not', () => {
  expectNear(cssColorToHex('oklch(0.145 0 0 / 1)'), '#0a0a0a')
  expect(cssColorToHex('oklch(0.145 0 0 / 0.5)')).toBeNull()
  expect(cssColorToHex('oklch(0.145 0 0 / 50%)')).toBeNull()
})

const UNSUPPORTED = [
  '',
  'red',
  'transparent',
  'rgb(10, 10, 10)',
  'hsl(0 0% 4%)',
  'color-mix(in oklab, red, blue)',
  'var(--background)',
  '#abcd',
  '#12345',
  '#gggggg',
  'oklch(0.145 0)',
  'oklch(abc 0 0)',
]
for (const value of UNSUPPORTED) {
  test(`${JSON.stringify(value)} is unsupported and maps to null`, () => {
    expect(cssColorToHex(value)).toBeNull()
  })
}

test('every --background token in the real stylesheet converts', async () => {
  // The colours actually handed to Telegram: if a theme token is written in a
  // form the converter refuses, the Mini App's chrome silently keeps
  // Telegram's own colours in that theme.
  const css = await Bun.file(new URL('../src/styles/globals.css', import.meta.url)).text()
  const tokens = [...css.matchAll(/--background:\s*([^;]+);/g)].map((m) => (m[1] ?? '').trim())
  expect(tokens.length).toBeGreaterThan(0)
  const unconverted = tokens.filter((value) => cssColorToHex(value) === null)
  expect(unconverted).toEqual([])
})
