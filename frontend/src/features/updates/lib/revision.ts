import type { UpdateRun, UpdateSource } from '../model/types'

// When the updater could not read its config (`no_config`, `untrusted_config`)
// it still has to write a status file of the right *type*, so `run.from` is
// forty zeros with version `0.0.0` and `run.source` is two empty strings
// (backend/README.md, "status.json"). They are placeholders, not facts, and
// must never reach the screen as if they were.
const PLACEHOLDER_SHA = /^0{40}$/
const PLACEHOLDER_VERSION = '0.0.0'

/** The first seven characters of a commit sha, or `null` when there is none. */
export function shortSha(sha: string | null | undefined): string | null {
  if (!sha || PLACEHOLDER_SHA.test(sha)) return null
  return sha.slice(0, 7)
}

/** A run's `from` or `to` version, or `null` when it is a placeholder or missing. */
export function realVersion(revision: UpdateRun['from'] | UpdateRun['to']): string | null {
  if (!revision) return null
  if (PLACEHOLDER_SHA.test(revision.sha) || revision.version === PLACEHOLDER_VERSION) return null
  return revision.version
}

/** A repository and branch that were really configured, or `null` for the
 *  empty-string placeholder a run carries when the config could not be read. */
export function realSource(source: UpdateSource | null | undefined): UpdateSource | null {
  if (!source || source.repo.trim() === '' || source.branch.trim() === '') return null
  return source
}
