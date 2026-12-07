import { z } from 'zod'

/** `[major, minor, build]` — the three integers of a `major.minor.build` string. */
export type Version = [number, number, number]

// `major.minor.build` (version.json → vite.config.ts's `__APP_VERSION__`,
// e.g. "0.1.79"), turned into three comparable integers. Every version this
// app compares comes from outside its own bundle — the backend's /api/health
// (which `useHealth` does not validate itself), a file on GitHub — so it is
// parsed, not cast. Anything that is not exactly three dot-separated
// integers — a future format, a backend that hasn't added the field yet,
// `undefined` while a request is still in flight — comes back `undefined`
// rather than throwing, which is what lets callers treat "cannot compare"
// and "compares equal" as the same silent outcome.
const versionSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/)
  .transform((value) => value.split('.').map(Number) as Version)

export function parseVersion(value: string | undefined): Version | undefined {
  if (!value) return undefined
  const result = versionSchema.safeParse(value)
  return result.success ? result.data : undefined
}

/**
 * Numeric, one part at a time, major → minor → build — never a string
 * compare, which would put "1.5.9" after "1.5.10". Negative when `a` is the
 * older version, positive when it is the newer, 0 when they are equal.
 */
export function compareVersions(a: Version, b: Version): number {
  // Destructured rather than indexed in a loop: under
  // `noUncheckedIndexedAccess` a tuple read by a variable index types as
  // possibly `undefined`, even though the length is fixed at 3.
  const [aMajor, aMinor, aBuild] = a
  const [bMajor, bMinor, bBuild] = b
  if (aMajor !== bMajor) return aMajor < bMajor ? -1 : 1
  if (aMinor !== bMinor) return aMinor < bMinor ? -1 : 1
  if (aBuild !== bBuild) return aBuild < bBuild ? -1 : 1
  return 0
}
