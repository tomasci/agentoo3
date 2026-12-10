// Where the bot keeps its Jira draft cards: which message in which topic shows
// which draft (telegram_jira_cards). Reached through BotServices, like every
// other table the bot reads, so the bot's own logic stays testable without a
// database.

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { telegramJiraCards, telegramTopics } from '@/db/schema'

export interface JiraCard {
  id: string
  topicId: string
  chatId: number
  messageThreadId: number
  actionId: string
  turnId: string
  messageId: number
  shown: string
  createdAt: Date
}

const selection = {
  id: telegramJiraCards.id,
  topicId: telegramJiraCards.topicId,
  chatId: telegramTopics.chatId,
  messageThreadId: telegramTopics.messageThreadId,
  actionId: telegramJiraCards.actionId,
  turnId: telegramJiraCards.turnId,
  messageId: telegramJiraCards.messageId,
  shown: telegramJiraCards.shown,
  createdAt: telegramJiraCards.createdAt,
}

/** Every card of a session's drafts, in every topic bound to it, oldest first. */
export async function cardsForSession(sessionId: string): Promise<JiraCard[]> {
  return db
    .select(selection)
    .from(telegramJiraCards)
    .innerJoin(telegramTopics, eq(telegramTopics.id, telegramJiraCards.topicId))
    .where(eq(telegramTopics.sessionId, sessionId))
    .orderBy(telegramJiraCards.createdAt, telegramJiraCards.id)
}

/**
 * Records that `messageId` in `topicId` now shows `actionId`. A draft already
 * shown in that topic moves to the new message, and the previous one is
 * returned so the caller can say it was replaced.
 */
export async function placeCard(card: {
  topicId: string
  actionId: string
  turnId: string
  messageId: number
  shown: string
}): Promise<{ previousMessageId: number | null }> {
  return db.transaction(async (tx) => {
    const [previous] = await tx
      .select({ messageId: telegramJiraCards.messageId })
      .from(telegramJiraCards)
      .where(
        sql`${telegramJiraCards.topicId} = ${card.topicId} and ${telegramJiraCards.actionId} = ${card.actionId}`,
      )
      .for('update')
    const now = new Date()
    await tx
      .insert(telegramJiraCards)
      .values({ ...card, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [telegramJiraCards.topicId, telegramJiraCards.actionId],
        set: {
          turnId: card.turnId,
          messageId: card.messageId,
          shown: card.shown,
          createdAt: now,
          updatedAt: now,
        },
      })
    return {
      previousMessageId:
        previous && previous.messageId !== card.messageId ? previous.messageId : null,
    }
  })
}

/** What the card's message shows after an edit. */
export async function setCardShown(id: string, shown: string): Promise<void> {
  await db
    .update(telegramJiraCards)
    .set({ shown, updatedAt: new Date() })
    .where(eq(telegramJiraCards.id, id))
}

/** Forgets a card whose message is gone (deleted in Telegram). */
export async function dropCard(id: string): Promise<void> {
  await db.delete(telegramJiraCards).where(eq(telegramJiraCards.id, id))
}
