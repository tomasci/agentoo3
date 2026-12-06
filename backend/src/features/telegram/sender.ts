// One serial queue per chat, for everything the bot sends.
//
// Telegram's flood control is per chat, and a 429 names how long that chat
// must be left alone. Two things follow, and both are the reason sends do not
// go straight to the client: messages to one chat must go out one at a time and
// in the order they were queued (a relayed answer must not overtake the one
// before it), and when Telegram says wait, *that chat's* queue waits, while
// other chats carry on.
//
// A progress indicator is the exception to "every send is delivered": a typing
// action, or an edit of the status message, is replaced by the next one, so when
// the chat is being rate-limited it is dropped rather than queued behind the
// wait to be shown stale.

import { TelegramApiError } from './client'
import type { Clock } from './runtime'

export interface ChatSender {
  /** Runs `task` after everything already queued for `chatId`. Retries it
   * (after the wait Telegram asked for) when Telegram answers 429. Anything
   * else the task throws is the caller's to handle. */
  run<T>(chatId: number, task: () => Promise<T>): Promise<T>
  /** Like `run`, for a send that is not worth waiting for: dropped (resolving
   * `undefined`) while the chat is rate-limited, and not retried on a 429. */
  runLossy<T>(chatId: number, task: () => Promise<T>): Promise<T | undefined>
  /** Resolves once everything queued so far has finished. For tests and shutdown. */
  idle(): Promise<void>
}

export interface ChatSenderOptions {
  clock: Clock
  /** Tries per task before a 429 is handed back to the caller. */
  maxAttempts?: number
  /** A wait longer than this is not served in the queue: the 429 is handed
   * back, so one chat's long ban cannot hold a queue (and its callers) for
   * minutes. */
  maxWaitMs?: number
}

export function createChatSender(options: ChatSenderOptions): ChatSender {
  const { clock } = options
  const maxAttempts = options.maxAttempts ?? 4
  const maxWaitMs = options.maxWaitMs ?? 120_000

  const tails = new Map<number, Promise<void>>()
  const pausedUntil = new Map<number, number>()

  const pauseRemaining = (chatId: number): number => {
    const until = pausedUntil.get(chatId)
    if (until === undefined) return 0
    const remaining = until - clock.now()
    if (remaining <= 0) pausedUntil.delete(chatId)
    return Math.max(0, remaining)
  }

  async function attempt<T>(
    chatId: number,
    task: () => Promise<T>,
    lossy: boolean,
  ): Promise<T | undefined> {
    for (let tries = 1; ; tries += 1) {
      const wait = pauseRemaining(chatId)
      if (wait > 0) {
        if (lossy) return undefined
        await clock.sleep(wait)
      }
      try {
        return await task()
      } catch (error) {
        if (!(error instanceof TelegramApiError) || error.code !== 429) throw error
        const waitMs = Math.ceil((error.retryAfter ?? 1) * 1000)
        if (waitMs > maxWaitMs) throw error
        pausedUntil.set(chatId, clock.now() + waitMs)
        if (lossy) return undefined
        if (tries >= maxAttempts) throw error
      }
    }
  }

  function enqueue<T>(chatId: number, job: () => Promise<T>): Promise<T> {
    const result = (tails.get(chatId) ?? Promise.resolve()).then(job)
    const tail = result.then(
      () => {},
      () => {},
    )
    tails.set(chatId, tail)
    // A chat that has gone quiet should not stay in the map for the life of the process.
    void tail.then(() => {
      if (tails.get(chatId) === tail) tails.delete(chatId)
    })
    return result
  }

  return {
    run: (chatId, task) =>
      enqueue(
        chatId,
        () => attempt(chatId, task, false) as Promise<Awaited<ReturnType<typeof task>>>,
      ),
    runLossy: (chatId, task) => enqueue(chatId, () => attempt(chatId, task, true)),
    async idle() {
      while (tails.size > 0) await Promise.all([...tails.values()])
    },
  }
}
