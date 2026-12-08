// The running version.
//
// Read from the package manifest at startup rather than from
// `process.env.npm_package_version`: that variable is only set when a process is
// launched through a package-manager script. The API runs under systemd via
// `bun src/index.ts`, so it was always undefined and the status bar showed the
// hardcoded fallback forever, however many times the version changed.
//
// console.warn here, not the shared `logger`: logger.ts imports `@/env`, and
// src/mark-install.ts (the installer's "an install just happened" marker,
// invoked with only DATABASE_URL set — see that file's own header) imports
// this module for the same VERSION a running API reports. Pulling `@/env` in
// transitively would make that script fail on every other required var
// (REDIS_URL, ...) before it ever touched the database. This failure path
// (an unreadable or malformed package.json) is rare enough on either caller
// that losing the shared logger's formatting here costs nothing real.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

function read(): string {
  // Resolved from this module, not from the working directory, so it holds
  // wherever the process is started from.
  const manifest = join(import.meta.dir, '..', '..', 'package.json')
  try {
    const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version?: unknown }
    if (typeof version === 'string' && version.length > 0) return version
    console.warn(`No version in ${manifest}`)
  } catch (error) {
    console.warn(`Could not read ${manifest}: ${String(error)}`)
  }
  return '0.0.0'
}

export const VERSION = read()

/** `[major, minor, build]` — the three integers of a `major.minor.build` string. */
export type Version = [number, number, number]

// Plain regex rather than zod: this file must stay import-light (see the header
// — mark-install.ts runs it with only DATABASE_URL set).
const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/

// A version also arrives from outside this process (the file on GitHub that the
// update check fetches), so it is parsed, not cast. Anything that is not exactly
// three dot-separated non-negative integers — a future format, `null` before a
// first check has ever succeeded — comes back `undefined` instead of throwing,
// which lets callers treat "cannot compare" the same as "not newer".
//
// isSafeInteger: past 2^53 the numeric compare below would silently call two
// different strings equal.
export function parseVersion(value: string | null | undefined): Version | undefined {
  if (!value) return undefined
  const match = VERSION_PATTERN.exec(value)
  if (!match) return undefined
  const [, major, minor, build] = match
  const parts: Version = [Number(major), Number(minor), Number(build)]
  return parts.every(Number.isSafeInteger) ? parts : undefined
}

/**
 * Numeric, one part at a time, major → minor → build — never a string compare,
 * which would put "1.5.9" after "1.5.10". Negative when `a` is the older
 * version, positive when it is the newer, 0 when they are equal.
 */
export function compareVersions(a: Version, b: Version): number {
  // Destructured rather than indexed in a loop: under `noUncheckedIndexedAccess`
  // a tuple read by a variable index types as possibly `undefined`, even though
  // the length is fixed at 3.
  const [aMajor, aMinor, aBuild] = a
  const [bMajor, bMinor, bBuild] = b
  if (aMajor !== bMajor) return aMajor < bMajor ? -1 : 1
  if (aMinor !== bMinor) return aMinor < bMinor ? -1 : 1
  if (aBuild !== bBuild) return aBuild < bBuild ? -1 : 1
  return 0
}

/** True only when both sides parse and `candidate` is strictly newer than `than`. */
export function isNewerVersion(candidate: string | null | undefined, than: string): boolean {
  const a = parseVersion(candidate)
  const b = parseVersion(than)
  return a !== undefined && b !== undefined && compareVersions(a, b) > 0
}
