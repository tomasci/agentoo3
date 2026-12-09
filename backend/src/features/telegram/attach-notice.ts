// The Telegram task picker's side of "tell the bot": the page runs inside
// Telegram, attaches Jira tasks through the ordinary files API, and then says
// which files it added. The bot is a separate process that follows session
// events, so this publishes one for it (see `telegram_attached` in lib/events.ts).

import { and, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '@/db/client'
import { sessionFiles, sessions } from '@/db/schema'
import { notFound } from '@/lib/errors'
import { publishSessionEvent } from '@/lib/events'

/**
 * Passes `fileIds` on to the bot, minus anything that is not a live file of this
 * session. The ids come from a client, so they are only believed as far as the
 * database confirms them: what the bot is told about is what this session has.
 * Nothing is published when none is left. Publishing is best-effort like every
 * session event, so a Redis blip costs the confirmation, not the request.
 */
export async function notifyAttachedFromTelegram(
  sessionId: string,
  fileIds: string[],
): Promise<void> {
  // Postgres hands ids back lowercase and a uuid is valid in either case.
  const wanted = [...new Set(fileIds.map((id) => id.toLowerCase()))]

  const [session] = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1)
  if (!session) throw notFound('Session')

  const rows = await db
    .select({ id: sessionFiles.id })
    .from(sessionFiles)
    .where(
      and(
        eq(sessionFiles.sessionId, sessionId),
        inArray(sessionFiles.id, wanted),
        isNull(sessionFiles.deletedAt),
      ),
    )
  const live = new Set(rows.map((row) => row.id))
  // In the order the page sent them, each once.
  const kept = wanted.filter((id) => live.has(id))
  if (kept.length === 0) return

  await publishSessionEvent({ kind: 'telegram_attached', sessionId, fileIds: kept })
}
