import { logger } from '@/shared/lib/logger'

// Plain localStorage rather than a jotai `atomWithStorage` (shared/store/ui.ts
// does that for the reader's preferences): this is read and written from
// runUpdateCheck, which is a plain async function with no React around it, and
// it has to be read *fresh* on every check — a second open tab may have
// notified about this very release since this one mounted, and an atom read
// once at mount would never hear about it.
//
// Keyed by the commit rather than the version it carried: the version comes
// from a file in the repository and two commits can share one, and the server
// is what decides "a newer release" now, by commit. This key replaced
// `agentoo:update-notified-version`; the old entry is simply never read again.
const STORAGE_KEY = 'agentoo:update-notified-sha'
const SHA = /^[0-9a-f]{40}$/

/** The commit this browser was last told about, if any. */
export function readNotifiedSha(): string | undefined {
  try {
    const value = localStorage.getItem(STORAGE_KEY) ?? undefined
    // A value that is not a commit sha — hand-edited, or from some future
    // format — reads as "never notified", so the worst outcome is one repeat
    // notice rather than silence about every release from then on.
    return value !== undefined && SHA.test(value) ? value : undefined
  } catch {
    // Storage can throw (blocked by the browser's privacy settings, or over
    // quota). Reading as "never notified" is the safe side of that failure.
    return undefined
  }
}

export function writeNotifiedSha(sha: string): void {
  try {
    localStorage.setItem(STORAGE_KEY, sha)
  } catch (error) {
    // Without a stored value the next hourly check will notify about the same
    // release again, which is worth a line in the log but not worth failing
    // the check for.
    logger.warn('Could not remember which update this browser was told about', error)
  }
}
