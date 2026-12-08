// Scheduled Postgres backups on this node: one run, from whichever of its
// three callers started it: the worker's daily job (queue/db-backup.worker.ts),
// the worker's boot check, or `bun run backup` by hand (src/backup.ts). The
// operator's side of it (where the files live, retention, restoring) is the
// "Backups" section of the top-level README.md.
//
// The routine is core.ts's `runBackup`, which takes what it depends on as a
// parameter. This is only the node's binding of it: DATABASE_URL, BACKUPS_DIR
// and BACKUP_RETENTION_COUNT from `@/env`, this node's pool for the Postgres
// advisory lock (`withAdvisoryLock` in db/client.ts), and the lock key. Same
// directory, same naming, same lock, same retention as before it was split.
//
// runDbBackup never throws. Every failure is logged at error level, with what
// is still on disk, and returned, so nothing about a backup can take the
// worker down.

import { db, withAdvisoryLock } from '@/db/client'
import { env } from '@/env'
import { type BackupOptions, runBackup } from './core'

export {
  BACKUP_TIMEOUT_MS,
  type DbBackupReason,
  type DbBackupResult,
  SKIP_IF_NEWER_THAN_MS,
} from './core'

export const DB_BACKUP_LOCK_KEY = 'agentoo:db-backup'

export interface RunDbBackupOptions extends BackupOptions {
  /** Defaults to env.BACKUPS_DIR. */
  dir?: string
  /** Defaults to env.BACKUP_RETENTION_COUNT. */
  keep?: number
}

export function runDbBackup(options: RunDbBackupOptions) {
  const { dir, keep, ...rest } = options
  return runBackup(
    {
      databaseUrl: env.DATABASE_URL,
      dir: dir ?? env.BACKUPS_DIR,
      keep: keep ?? env.BACKUP_RETENTION_COUNT,
      lockKey: DB_BACKUP_LOCK_KEY,
      withLock: withAdvisoryLock,
      db,
    },
    rest,
  )
}
