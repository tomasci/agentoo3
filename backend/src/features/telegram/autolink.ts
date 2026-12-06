// Auto-linking: a topic for every session that appears, for the users who asked
// for one, and the notes that tie a compacted session to the one it came from.
//
// It is a scan, not a subscription. A session has no event that says "created"
// (the stream is per session, and only for sessions someone follows), and a
// scan is what makes the catch-up after downtime the same code as the live path:
// the bot remembers how far it got (a watermark in the poller's state, see
// settings.ts), and everything after that is looked at, whether it appeared a
// second ago or while the bot was off. The supervisor's tick calls `tick`.
//
// Two scans share a pass. Sessions are walked by `(created_at, id)` and linked
// for each opted-in user (rules in autolink-rules.ts). Compactions are walked by
// `(finished_at, id)` and announced in the chats that have the source session
// (compaction-links.ts). Compactions get their own walk because the marker that
// says a session is a compaction's result is written well after the session row,
// and the compaction's own row is the one write that comes after everything it
// points at: following it needs no guess about timing.
//
// The scan runs whenever the bot does, whoever has auto-linking on: the
// compaction notes are for everyone, and the position has to keep up either way
// or turning the option on would link a pile of sessions made before.
//
// At-least-once, made safe by being idempotent. The watermark is written after
// the work and only up to what was finished, so a crash replays a few sessions;
// the linker finds the topics already there and does nothing.

import { AppError } from '@/lib/errors'
import {
  awaitsOrigin,
  BATCH_SIZE,
  GRACE_MS,
  isUnreachableError,
  MAX_ATTEMPTS,
  NIL_UUID,
  PASS_BUDGET_MS,
  retryDelayMs,
  wantsAutoLink,
} from './autolink-rules'
import type { TelegramUser } from './bindings'
import { createCompactionLinks } from './compaction-links'
import type { BotContext } from './context'
import { localeOf, t } from './i18n'
import { createKeyedQueue } from './keyed-queue'
import { createLinker, type LinkHooks } from './link'
import type { FinishedCompaction, NewSession } from './new-sessions'
import { describeError } from './runtime'
import type { CompactionWatermark, SessionWatermark } from './settings'

export interface AutoLinker {
  /** One pass: links the sessions that appeared since the last one, and
   * announces the compactions that finished. Never leaves a half-made link
   * unrecorded: what it could not finish stays ahead of the watermark. */
  tick(): Promise<void>
  /** Stops starting new work. A session in the middle of linking finishes. */
  stop(): void
}

/** One pass at a time across the whole process. The poller builds a new
 * AutoLinker whenever the settings change and the old one can be mid-pass; two
 * passes reading the same watermark would each do the same work, and the later
 * write could move it backwards. */
const passes = createKeyedQueue()

type Project = { id: string; name: string }

export function createAutoLinker(ctx: BotContext, hooks: LinkHooks): AutoLinker {
  const { services, clock, log } = ctx
  const linker = createLinker(ctx, hooks)
  const compactionLinks = createCompactionLinks(ctx, linker)

  let stopped = false
  /** Failed tries, by session (or `compaction:<id>`), and when the next may be
   * made. In memory: a restart gives each another full set of tries, which is
   * as bounded as it needs to be. */
  const retries = new Map<string, { attempts: number; nextAt: number }>()

  /** Records a failed try. 'retry' means the item stays at the head of its scan
   * until its time comes; 'give-up' means it has had its tries. */
  function noteFailure(key: string, what: string): 'retry' | 'give-up' {
    const attempts = (retries.get(key)?.attempts ?? 0) + 1
    if (attempts >= MAX_ATTEMPTS) {
      retries.delete(key)
      log.warn(`Giving up on ${what} after ${attempts} tries`)
      return 'give-up'
    }
    retries.set(key, { attempts, nextAt: clock.now() + retryDelayMs(attempts) })
    return 'retry'
  }

  const waiting = (key: string): boolean => (retries.get(key)?.nextAt ?? 0) > clock.now()

  // --- one pass ---------------------------------------------------------------

  async function pass(): Promise<void> {
    if (stopped) return
    // Read at the start of every pass rather than kept: this is the only writer
    // of both positions, and the read is one row.
    const state = await services.settings.readPollerState()
    const startedAt = clock.now()

    // First look: start at "now". Nothing before it is linked, which is what
    // "only sessions created after the user turned it on" needs as a floor.
    const sessionFrom = state?.sessionWatermark ?? null
    const compactionFrom = state?.compactionWatermark ?? null
    if (!sessionFrom || !compactionFrom) {
      const iso = new Date(startedAt).toISOString()
      await services.settings.writePollerState({
        ...(!sessionFrom && { sessionWatermark: { createdAt: iso, id: NIL_UUID } }),
        ...(!compactionFrom && { compactionWatermark: { finishedAt: iso, id: NIL_UUID } }),
      })
    }

    // Shared by both scans, and only read if there is something to look at.
    let allowed: Promise<TelegramUser[]> | null = null
    const users = () => {
      allowed ??= services.bindings.listAllowedUsers()
      return allowed
    }
    const projects = new Map<string, Promise<Project | null>>()
    const projectOf = (projectId: string) => {
      let known = projects.get(projectId)
      if (!known) {
        known = services.projects.getProject(projectId).catch((error) => {
          // Deleted since: its sessions went with it, and there is nothing to link.
          if (error instanceof AppError && error.status === 404) return null
          throw error
        })
        projects.set(projectId, known)
      }
      return known
    }
    const deadline = startedAt + PASS_BUDGET_MS

    // One scan failing (a query, the watermark write) must not stop the other.
    if (sessionFrom) {
      await scanSessions(sessionFrom, deadline, users, projectOf).catch((error) =>
        log.warn(`Could not link new sessions: ${describeError(error)}`),
      )
    }
    if (compactionFrom) {
      await scanCompactions(compactionFrom, deadline, users, projectOf).catch((error) =>
        log.warn(`Could not announce compactions: ${describeError(error)}`),
      )
    }
  }

  // --- sessions ---------------------------------------------------------------

  async function scanSessions(
    from: SessionWatermark,
    deadline: number,
    users: () => Promise<TelegramUser[]>,
    projectOf: (projectId: string) => Promise<Project | null>,
  ): Promise<void> {
    const batch = await services.newSessions.listSessionsAfter(
      from,
      new Date(clock.now() - GRACE_MS),
      BATCH_SIZE,
    )
    if (batch.length === 0) return

    // One query each for the whole batch, not one per session.
    const [allowed, automation, dispatches] = await Promise.all([
      users(),
      services.newSessions.automationSessionIds(batch.map((session) => session.id)),
      services.newSessions.openAutomationDispatches(),
    ])

    let last: NewSession | null = null
    for (const session of batch) {
      if (stopped || clock.now() > deadline) break
      // The head of the scan waits for its retry; nothing behind it is passed,
      // because the watermark cannot skip a session.
      if (waiting(session.id)) break
      const fromAutomation = automation.has(session.id)
      // Not recorded as an automation's (yet): see awaitsOrigin for why it can
      // still turn out to be one.
      if (!fromAutomation && awaitsOrigin(session, dispatches, clock.now())) break

      const recipients = allowed.filter((user) => wantsAutoLink(user, session, fromAutomation))
      if (recipients.length > 0) {
        let transient: boolean
        try {
          const project = await projectOf(session.projectId)
          transient = project ? await linkSession(session, project, recipients) : false
        } catch (error) {
          log.warn(
            `Could not look up the project of session ${session.id}: ${describeError(error)}`,
          )
          transient = true
        }
        if (transient && noteFailure(session.id, `linking session ${session.id}`) === 'retry') break
      }
      retries.delete(session.id)
      last = session
    }

    if (last) {
      await services.settings.writePollerState({
        sessionWatermark: { createdAt: last.createdAt.toISOString(), id: last.id },
      })
    }
  }

  /** Links `session` into each recipient's chat, side by side (the chats are
   * different queues). True if any of them failed in a way worth another try. */
  async function linkSession(
    session: NewSession,
    project: Project,
    recipients: TelegramUser[],
  ): Promise<boolean> {
    const outcomes = await Promise.all(
      recipients.map(async (user) => {
        const chatId = user.telegramUserId
        const locale = localeOf(user.languageCode)
        try {
          await linker.link({
            chatId,
            locale,
            project,
            sessionId: session.id,
            sessionTitle: session.title,
            untitled: t(locale, 'session.untitled'),
            kind: 'auto',
            mode: user.defaultMode,
          })
          return false
        } catch (error) {
          if (isUnreachableError(error)) {
            // Blocked, or never started: skipped, and not retried. The mark
            // stops the next session from trying again, and clears when they write.
            try {
              await services.bindings.markUnreachable(chatId)
              return false
            } catch (markError) {
              log.warn(`Could not mark ${chatId} unreachable: ${describeError(markError)}`)
              return true
            }
          }
          log.warn(
            `Could not link session ${session.id} into chat ${chatId}: ${describeError(error)}`,
          )
          return true
        }
      }),
    )
    return outcomes.includes(true)
  }

  // --- compactions --------------------------------------------------------------

  async function scanCompactions(
    from: CompactionWatermark,
    deadline: number,
    users: () => Promise<TelegramUser[]>,
    projectOf: (projectId: string) => Promise<Project | null>,
  ): Promise<void> {
    const batch = await services.newSessions.listFinishedCompactionsAfter(
      from,
      new Date(clock.now() - GRACE_MS),
      BATCH_SIZE,
    )
    if (batch.length === 0) return
    const allowed = new Map((await users()).map((user) => [user.telegramUserId, user]))

    let last: FinishedCompaction | null = null
    for (const compaction of batch) {
      if (stopped || clock.now() > deadline) break
      const key = `compaction:${compaction.id}`
      if (waiting(key)) break

      let transient: boolean
      try {
        transient = await announceCompaction(compaction, allowed, projectOf)
      } catch (error) {
        log.warn(`Could not announce compaction ${compaction.id}: ${describeError(error)}`)
        transient = true
      }
      if (transient && noteFailure(key, `announcing compaction ${compaction.id}`) === 'retry') break
      retries.delete(key)
      compactionLinks.forget(compaction.id)
      last = compaction
    }

    if (last) {
      await services.settings.writePollerState({
        compactionWatermark: { finishedAt: last.finishedAt.toISOString(), id: last.id },
      })
    }
  }

  /** True if some chat failed in a way worth another try. */
  async function announceCompaction(
    compaction: FinishedCompaction,
    allowed: Map<number, TelegramUser>,
    projectOf: (projectId: string) => Promise<Project | null>,
  ): Promise<boolean> {
    const topics = await services.bindings.bindingsForSession(compaction.sourceSessionId)
    if (topics.length === 0) return false
    const project = await projectOf(compaction.resultProjectId)
    if (!project) return false

    const outcomes = await Promise.all(
      topics.map(async (topic) => {
        const user = allowed.get(topic.chatId)
        // Gone from the list (its bindings go with it), or known not to be reachable.
        if (!user || user.unreachableAt !== null) return false
        try {
          await compactionLinks.announce({ topic, user, compaction, project })
          return false
        } catch (error) {
          if (isUnreachableError(error)) {
            try {
              await services.bindings.markUnreachable(topic.chatId)
              return false
            } catch (markError) {
              log.warn(`Could not mark ${topic.chatId} unreachable: ${describeError(markError)}`)
              return true
            }
          }
          log.warn(
            `Could not tell chat ${topic.chatId} about compaction ${compaction.id}: ${describeError(error)}`,
          )
          return true
        }
      }),
    )
    return outcomes.includes(true)
  }

  return {
    tick: () => passes.run('autolink', pass),
    stop() {
      stopped = true
    },
  }
}
