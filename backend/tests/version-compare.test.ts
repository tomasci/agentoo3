// lib/version.ts's parse/compare helpers on their own: what counts as a
// version at all, that comparison is numeric part by part (never a string
// compare), and that anything unparseable on either side is "not newer".
//
// version.ts imports nothing from the app (no env, no db, no logger), so this
// runs in the shared `bun test tests/` process without a child.

import { describe, expect, test } from 'bun:test'
import { compareVersions, isNewerVersion, parseVersion, VERSION } from '../src/lib/version'

describe('parseVersion', () => {
  test.each([
    ['0.0.0', [0, 0, 0]],
    ['1.2.3', [1, 2, 3]],
    ['1.5.187', [1, 5, 187]],
    ['10.20.30', [10, 20, 30]],
    // The largest integer a double still represents exactly is accepted.
    [
      `${Number.MAX_SAFE_INTEGER}.0.${Number.MAX_SAFE_INTEGER}`,
      [Number.MAX_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER],
    ],
  ] as const)('%p parses to %p', (input, expected) => {
    expect(parseVersion(input)).toEqual([...expected])
  })

  test.each([
    ['', 'empty'],
    ['dev', 'a word'],
    ['1.2', 'two parts'],
    ['1', 'one part'],
    ['1.2.3.4', 'four parts'],
    ['v1.2.3', 'a v prefix'],
    [' 1.2.3', 'leading space'],
    ['1.2.3 ', 'trailing space'],
    ['1.2.3\n', 'trailing newline'],
    ['1.2.-3', 'a negative part'],
    ['-1.2.3', 'a negative major'],
    ['1.2.3-beta', 'a pre-release suffix'],
    ['1.2.3+build', 'build metadata'],
    ['1..3', 'an empty part'],
    ['1.2.x', 'a non-digit part'],
    ['1.2.3.', 'a trailing dot'],
    ['1.2.1e3', 'an exponent'],
    ['1.2.0x10', 'a hex part'],
    ['1,2,3', 'comma separators'],
    // 2^53: past it two different strings would compare equal.
    [`${2 ** 53}.0.0`, 'a major past MAX_SAFE_INTEGER'],
    [`1.${2 ** 53}.0`, 'a minor past MAX_SAFE_INTEGER'],
    ['1.2.99999999999999999999', 'a build far past MAX_SAFE_INTEGER'],
  ])('%p is not a version (%s)', (input) => {
    expect(parseVersion(input)).toBeUndefined()
  })

  test('null and undefined are not versions, and do not throw', () => {
    expect(parseVersion(null)).toBeUndefined()
    expect(parseVersion(undefined)).toBeUndefined()
  })

  test('the running VERSION parses (it is what every comparison is made against)', () => {
    expect(parseVersion(VERSION)).toHaveLength(3)
  })
})

describe('compareVersions', () => {
  test.each([
    // [older, newer] — differing in exactly one part, each part in turn.
    [[1, 0, 0], [2, 0, 0], 'major'],
    [[1, 2, 0], [1, 3, 0], 'minor'],
    [[1, 2, 3], [1, 2, 4], 'build'],
  ] as const)('%p < %p (by %s), in both directions', (older, newer) => {
    const a = [...older] as [number, number, number]
    const b = [...newer] as [number, number, number]
    expect(compareVersions(a, b)).toBeLessThan(0)
    expect(compareVersions(b, a)).toBeGreaterThan(0)
  })

  test('equal versions compare 0', () => {
    expect(compareVersions([1, 5, 187], [1, 5, 187])).toBe(0)
    expect(compareVersions([0, 0, 0], [0, 0, 0])).toBe(0)
  })

  test('numeric, not lexical: 1.5.9 < 1.5.10 and 1.9.0 < 1.10.0', () => {
    expect(compareVersions([1, 5, 9], [1, 5, 10])).toBeLessThan(0)
    expect(compareVersions([1, 9, 0], [1, 10, 0])).toBeLessThan(0)
    expect(compareVersions([9, 0, 0], [10, 0, 0])).toBeLessThan(0)
  })

  test('a higher major wins over any minor/build: 2.0.0 > 1.99.99', () => {
    expect(compareVersions([2, 0, 0], [1, 99, 99])).toBeGreaterThan(0)
    expect(compareVersions([1, 99, 99], [2, 0, 0])).toBeLessThan(0)
  })

  test('a higher minor wins over any build: 1.3.0 > 1.2.999', () => {
    expect(compareVersions([1, 3, 0], [1, 2, 999])).toBeGreaterThan(0)
  })
})

describe('isNewerVersion', () => {
  test('strictly newer only', () => {
    expect(isNewerVersion('1.5.10', '1.5.9')).toBe(true)
    expect(isNewerVersion('2.0.0', '1.99.99')).toBe(true)
    expect(isNewerVersion('1.5.9', '1.5.10')).toBe(false)
    expect(isNewerVersion('1.5.9', '1.5.9')).toBe(false)
  })

  test.each([
    [null, '1.0.0'],
    [undefined, '1.0.0'],
    ['', '1.0.0'],
    ['dev', '1.0.0'],
    ['v9.9.9', '1.0.0'],
    ['9.9.9', 'dev'],
    ['9.9.9', ''],
    ['9.9.9', '1.0'],
    ['dev', 'dev'],
  ])('%p vs %p: an unparseable side is never newer', (candidate, than) => {
    expect(isNewerVersion(candidate, than)).toBe(false)
  })

  test('relative to the running VERSION', () => {
    const parsed = parseVersion(VERSION)
    if (!parsed) throw new Error(`VERSION ${VERSION} does not parse`)
    const [major, minor, build] = parsed
    expect(isNewerVersion(`${major}.${minor}.${build + 1}`, VERSION)).toBe(true)
    expect(isNewerVersion(`${major}.${minor + 1}.0`, VERSION)).toBe(true)
    expect(isNewerVersion(`${major + 1}.0.0`, VERSION)).toBe(true)
    expect(isNewerVersion(VERSION, VERSION)).toBe(false)
    if (build > 0) expect(isNewerVersion(`${major}.${minor}.${build - 1}`, VERSION)).toBe(false)
  })
})
