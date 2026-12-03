// Making a change to the allowlist visible to the people on it.
//
// The allowlist is edited through an API that has no login of its own (like
// the rest of this app, it is meant to be reachable only from the tailnet), so
// anything on that network, or any agent running on the box, can add itself.
// Nobody is told when that happens unless something says so. This does: every
// time the list differs from the one the bot last saw, each person who was on
// both lists gets a message naming who was added and who was removed.
//
// The snapshot it compares against lives in the poller's state row, so the
// comparison survives a restart: a change made while the bot was down is still
// reported when it comes back. On the very first look there is nothing to
// compare with, and the list is just recorded.

import type { TelegramUser } from './bindings'
import { TelegramApiError } from './client'
import type { BotContext } from './context'
import { localeOf, tHtml } from './i18n'
import { replyHtml } from './messaging'
import { describeError } from './runtime'

export interface AllowlistWatcher {
  /** Compares the list with the last snapshot, notifies, and stores the new one. */
  check(): Promise<void>
}

/** A user as the notice names them: the id, and whatever note or name we have. */
export function describeUser(id: number, note: string | null | undefined): string {
  return note ? `${id} (${note})` : String(id)
}

const noteOf = (user: Pick<TelegramUser, 'label' | 'displayName'>): string | null =>
  user.label?.trim() || user.displayName?.trim() || null

export function createAllowlistWatcher(ctx: BotContext): AllowlistWatcher {
  const { services, log } = ctx
  /** undefined: not read yet. The bot is the only writer of the snapshot, so
   * once read it is kept rather than re-read every tick. */
  let snapshot: number[] | null | undefined
  /** Notes for the people seen on earlier ticks, so a removed user (whose row
   * is gone, label and all) can still be named by more than their id. */
  const notes = new Map<number, string | null>()

  async function notify(user: TelegramUser, added: TelegramUser[], removed: number[]) {
    const locale = localeOf(user.languageCode)
    const lines = [tHtml(locale, 'allowlist.changed')]
    if (added.length > 0) {
      const users = added.map((u) => describeUser(u.telegramUserId, noteOf(u))).join(', ')
      lines.push(tHtml(locale, 'allowlist.added', { users }))
    }
    if (removed.length > 0) {
      const users = removed.map((id) => describeUser(id, notes.get(id))).join(', ')
      lines.push(tHtml(locale, 'allowlist.removed', { users }))
    }
    lines.push(tHtml(locale, 'allowlist.hint'))
    await replyHtml(ctx, { chatId: user.telegramUserId }, lines.join('\n'))
  }

  return {
    async check() {
      const users = await services.bindings.listAllowedUsers()
      const ids = users.map((user) => user.telegramUserId)
      if (snapshot === undefined) {
        snapshot = (await services.settings.readPollerState())?.allowlistSnapshot ?? null
      }

      const remember = () => {
        for (const user of users) notes.set(user.telegramUserId, noteOf(user))
      }

      if (snapshot === null) {
        await services.settings.writePollerState({ allowlistSnapshot: ids })
        snapshot = ids
        remember()
        return
      }

      const before = new Set(snapshot)
      const now = new Set(ids)
      const added = users.filter((user) => !before.has(user.telegramUserId))
      const removed = snapshot.filter((id) => !now.has(id))
      if (added.length === 0 && removed.length === 0) {
        remember()
        return
      }

      // Told about the change: those who were on the list before and still are.
      // Someone just added has nothing to compare, and someone removed can no
      // longer be written to.
      for (const user of users) {
        if (!before.has(user.telegramUserId) || user.unreachableAt !== null) continue
        try {
          await notify(user, added, removed)
        } catch (error) {
          if (error instanceof TelegramApiError && error.isBlocked) {
            await services.bindings.markUnreachable(user.telegramUserId)
          } else {
            // One person who cannot be reached must not keep the others from
            // being told.
            log.warn(
              `Could not tell ${user.telegramUserId} the allowlist changed: ${describeError(error)}`,
            )
          }
        }
      }

      await services.settings.writePollerState({ allowlistSnapshot: ids })
      snapshot = ids
      remember()
    },
  }
}
