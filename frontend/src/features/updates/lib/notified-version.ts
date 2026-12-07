import { logger } from '@/shared/lib/logger'
import { parseVersion } from '@/shared/lib/version'

// Plain localStorage rather than a jotai `atomWithStorage` (shared/store/ui.ts
// does that for the reader's preferences): this is read and written from
// runUpdateCheck, which is a plain async function with no React around it, and
// it has to be read *fresh* on every check — a second open tab may have
// notified about this very version since this one mounted, and an atom read
// once at mount would never hear about it.
const STORAGE_KEY = 'agentoo:update-notified-version'

/** The newest version this browser has already been told about, if any. */
export function readNotifiedVersion(): string | undefined {
  try {
    const value = localStorage.getItem(STORAGE_KEY) ?? undefined
    // A value that is not `major.minor.build` — hand-edited, or from some
    // future format — reads as "never notified", so the worst outcome is one
    // repeat notice rather than silence about every release from then on.
    return parseVersion(value) ? value : undefined
  } catch {
    // Storage can throw (blocked by the browser's privacy settings, or over
    // quota). Reading as "never notified" is the safe side of that failure.
    return undefined
  }
}

export function writeNotifiedVersion(version: string): void {
  try {
    localStorage.setItem(STORAGE_KEY, version)
  } catch (error) {
    // Without a stored value the next hourly check will notify about the same
    // version again, which is worth a line in the log but not worth failing
    // the check for.
    logger.warn('Could not remember which update this browser was told about', error)
  }
}
