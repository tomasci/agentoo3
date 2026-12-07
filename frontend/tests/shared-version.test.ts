// shared/lib/version.ts: the `major.minor.build` parser and comparator shared
// by the version-skew notice (features/health) and the update check
// (features/updates). Anything that is not exactly three dot-separated
// non-negative integers parses as `undefined`, never throws; comparison is
// numeric one part at a time, major → minor → build.

import { expect, test } from 'bun:test'
import { compareVersions, parseVersion, type Version } from '../src/shared/lib/version'

// --- parseVersion ----------------------------------------------------------------

test('a well-formed version parses to three integers', () => {
  expect(parseVersion('1.5.186')).toEqual([1, 5, 186])
  expect(parseVersion('0.0.0')).toEqual([0, 0, 0])
})

test('leading zeros are read as the number, not as octal or a string', () => {
  expect(parseVersion('01.05.010')).toEqual([1, 5, 10])
})

for (const value of [
  'dev',
  '',
  undefined,
  '1.2',
  '1.2.3.4',
  'v1.2.3',
  ' 1.2.3',
  '1.2.3 ',
  '1.2.-3',
  '1.2.3-beta',
  '1..3',
  '1.2.x',
]) {
  test(`${JSON.stringify(value)} does not parse, and does not throw`, () => {
    expect(() => parseVersion(value)).not.toThrow()
    expect(parseVersion(value)).toBeUndefined()
  })
}

// --- compareVersions -------------------------------------------------------------

test('equal versions compare as 0', () => {
  expect(compareVersions([1, 5, 186], [1, 5, 186])).toBe(0)
})

const pairs: [string, Version, Version][] = [
  ['major', [1, 9, 9], [2, 0, 0]],
  ['minor', [1, 4, 99], [1, 5, 0]],
  ['build', [1, 5, 186], [1, 5, 187]],
]
for (const [part, older, newer] of pairs) {
  test(`a lower ${part} is older (<0), a higher one newer (>0)`, () => {
    expect(compareVersions(older, newer)).toBeLessThan(0)
    expect(compareVersions(newer, older)).toBeGreaterThan(0)
  })
}

test('comparison is numeric, not lexicographic', () => {
  // A string compare would put "1.5.9" after "1.5.10".
  expect(compareVersions([1, 5, 9], [1, 5, 10])).toBeLessThan(0)
  expect(compareVersions([1, 5, 10], [1, 5, 9])).toBeGreaterThan(0)
  expect(compareVersions([1, 9, 0], [1, 10, 0])).toBeLessThan(0)
})

test('a higher major wins no matter how high the lower parts of the other are', () => {
  expect(compareVersions([2, 0, 0], [1, 99, 99])).toBeGreaterThan(0)
  expect(compareVersions([1, 99, 99], [2, 0, 0])).toBeLessThan(0)
})

test('a higher minor wins over a higher build', () => {
  expect(compareVersions([1, 6, 0], [1, 5, 999])).toBeGreaterThan(0)
})

test('round trip: parse then compare orders real version strings', () => {
  const parse = (v: string) => parseVersion(v) as Version
  const sorted = ['1.5.10', '0.9.99', '1.5.9', '2.0.0', '1.10.0']
    .map(parse)
    .sort(compareVersions)
    .map((v) => v.join('.'))
  expect(sorted).toEqual(['0.9.99', '1.5.9', '1.5.10', '1.10.0', '2.0.0'])
})
