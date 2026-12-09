// What "waiting to go with the next message" means for a session file, in one
// place, so every client shows (and the send path checks) the same answer.
//
// A file is waiting when:
//   - it is ready and not deleted (a missing file is not worth announcing);
//   - no turn has announced it (`announced_seq IS NULL`);
//   - and no message that was sent and is still queued has claimed it. The worker
//     links every unannounced file to the message whose turn it is starting, so a
//     file that is older than a still-pending prompt is already spoken for: it
//     goes with that message, not with the next one anyone sends.
//
// Done as one SQL expression rather than a read of the newest pending prompt
// followed by a compare in JavaScript: the compare then happens on Postgres's
// microsecond timestamps, not on the milliseconds a Date keeps (a file and a
// prompt created in the same millisecond would otherwise tie whichever came
// first), and the same expression is a column in a listing and a condition in a
// WHERE. A session has a handful of pending prompts at most, and
// messages_pending_idx is keyed on exactly that, so the lookup costs next to nothing.

import { and, eq, getTableColumns, getTableName, type SQL, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { db } from '@/db/client'
import { messages, sessionFiles } from '@/db/schema'

/**
 * A column as `"table"."column"`, spelled out. Drizzle leaves a column it
 * interpolates into a select list unqualified when the query has one table, and
 * here that is wrong: inside the subquery below, an unqualified `session_id` or
 * `created_at` means the messages table's own, and the comparison would hold for
 * every pending prompt in the database.
 */
const qualified = (column: AnyPgColumn): SQL =>
  sql.raw(`"${getTableName(column.table)}"."${column.name}"`)

/** Is this `session_files` row waiting? Valid wherever the table is in scope. */
export const fileIsWaiting: SQL<boolean> = sql<boolean>`(
  ${qualified(sessionFiles.status)} = 'ready'
  and ${qualified(sessionFiles.deletedAt)} is null
  and ${qualified(sessionFiles.announcedSeq)} is null
  and not exists (
    select 1 from ${messages}
    where ${qualified(messages.sessionId)} = ${qualified(sessionFiles.sessionId)}
      and ${qualified(messages.type)} = 'prompt'
      and ${qualified(messages.pending)}
      and ${qualified(messages.createdAt)} >= ${qualified(sessionFiles.createdAt)}
  )
)`

/** A `session_files` row with the one derived fact every DTO carries. */
export type SessionFileRow = typeof sessionFiles.$inferSelect & { waiting: boolean }

/** The columns to select (or return) wherever a SessionFileDto will be built from the row. */
export const sessionFileSelection = { ...getTableColumns(sessionFiles), waiting: fileIsWaiting }

/** Whether anything in the session is waiting to go with its next message. */
export async function hasWaitingFiles(sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sessionFiles.id })
    .from(sessionFiles)
    .where(and(eq(sessionFiles.sessionId, sessionId), fileIsWaiting))
    .limit(1)
  return row !== undefined
}
