// Old runDbBackup (3d76365e's service.ts, materialized against the current
// tree) and the new node wrapper (service.ts over core.ts), run with the same
// fakes: `@/db/client` records which lock key each run takes and answers the
// two questions a run asks the database; pg_dump is a script; the clock is
// fixed. BACKUPS_DIR and BACKUP_RETENTION_COUNT come from this child's own
// environment, set by phase-0-verify-backups.test.ts, so "the wrapper reads the
// same settings" is a claim about `@/env`, not about arguments.

import { mock } from 'bun:test'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { materializeOld, SRC } from './phase-0-verify-old-code'

const OUT = process.env.PHASE0_OUT_DIR ?? ''
const BIN = process.env.PHASE0_FAKE_PG_DUMP ?? ''

// This writes dumps into BACKUPS_DIR and applies retention there, which
// deletes files. Run by hand from a shell that carries a live install's
// BACKUPS_DIR it would do that to real backups, so it refuses to run at all
// unless the directory is the scratch one the parent made under the temp dir.
const scratchRoot = resolve(tmpdir())
const backupsDir = resolve(process.env.BACKUPS_DIR ?? '')
if (
  !OUT ||
  !BIN ||
  !resolve(OUT).startsWith(`${scratchRoot}${sep}`) ||
  !backupsDir.startsWith(`${resolve(OUT)}${sep}`)
) {
  console.error(
    'phase-0-verify-backups-child.ts is started by phase-0-verify-backups.test.ts, with ' +
      'PHASE0_OUT_DIR under the temp dir and BACKUPS_DIR inside it; refusing to run otherwise.',
  )
  process.exit(2)
}

const locks: string[] = []
mock.module(`${SRC}/db/client.ts`, () => ({
  db: { execute: async () => [{ num: '170002', text: '17.2', bytes: '1000' }] },
  closeDb: async () => {},
  withAdvisoryLock: async <T>(key: string, fn: () => Promise<T>) => {
    locks.push(key)
    return fn()
  },
}))

const { env } = await import(`${SRC}/env.ts`)
const statfs = async () => ({ bsize: 4096, frsize: 4096, blocks: 1e9, bavail: 9e8 })

async function runAll(runDbBackup: (o: unknown) => Promise<unknown>, startMs: number) {
  const results: unknown[] = []
  // Manual runs never skip, so each writes a dump; four of them against a
  // retention of BACKUP_RETENTION_COUNT shows which ones are kept.
  for (let i = 0; i < 4; i++) {
    const at = new Date(startMs + i * 60_000)
    results.push(await runDbBackup({ reason: 'manual', pgDump: BIN, statfs, now: () => at }))
  }
  // A boot run right after: skipped, since the newest is minutes old.
  const at = new Date(startMs + 5 * 60_000)
  results.push(await runDbBackup({ reason: 'boot', pgDump: BIN, statfs, now: () => at }))
  // An explicit dir and keep still override the settings.
  const override = join(OUT, 'override')
  results.push(await runDbBackup({ reason: 'manual', pgDump: BIN, statfs, now: () => at, dir: override, keep: 1 }))
  return results
}

/** Strip what legitimately differs between two runs: durations. */
const stable = (results: unknown[]) =>
  JSON.parse(JSON.stringify(results, (k, v) => (k === 'durationMs' ? 0 : v)))

const oldService = await import(await materializeOld('features/backups/service.ts', OUT))
const newService = await import(`${SRC}/features/backups/service.ts`)

const facts: Record<string, unknown> = {}
const dir = env.BACKUPS_DIR

locks.length = 0
const oldResults = stable(await runAll(oldService.runDbBackup, Date.UTC(2026, 9, 15, 2, 30)))
const oldFiles = (await readdir(dir)).sort()
const oldOverride = (await readdir(join(OUT, 'override'))).sort()
facts.old = { results: oldResults, files: oldFiles, override: oldOverride, locks: [...locks] }

// Same directory, emptied, so both start from nothing.
for (const f of oldFiles) await Bun.file(join(dir, f)).delete()
for (const f of oldOverride) await Bun.file(join(OUT, 'override', f)).delete()

locks.length = 0
const newResults = stable(await runAll(newService.runDbBackup, Date.UTC(2026, 9, 15, 2, 30)))
facts.new = {
  results: newResults,
  files: (await readdir(dir)).sort(),
  override: (await readdir(join(OUT, 'override'))).sort(),
  locks: [...locks],
}
facts.lockKeyExport = { old: oldService.DB_BACKUP_LOCK_KEY, new: newService.DB_BACKUP_LOCK_KEY }
facts.constants = {
  old: [oldService.BACKUP_TIMEOUT_MS, oldService.SKIP_IF_NEWER_THAN_MS],
  new: [newService.BACKUP_TIMEOUT_MS, newService.SKIP_IF_NEWER_THAN_MS],
}
facts.dir = dir
facts.exportNames = { old: Object.keys(oldService).sort(), new: Object.keys(newService).sort() }

console.log(`__FACTS__${JSON.stringify(facts)}__FACTS__`)
process.exit(0)
