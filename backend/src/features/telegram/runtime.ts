// The three things every part of the bot process needs from its surroundings
// and that a test wants to replace: a clock, a logger, and a way to print an
// error without leaking the bot token. Kept free of imports from the app (no
// env, no db) so the modules that only need these stay loadable on their own.

import { redactBotToken } from './client'

export interface BotLogger {
  debug(message: string): void
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

/**
 * Time, as a seam. The bot throttles status edits, backs off after failures, waits
 * out Telegram's flood control and debounces albums; a test that had to wait
 * those out in real time would take minutes, and one that faked the global
 * timers would fake them for everything else in the process too.
 */
export interface Clock {
  now(): number
  /** Runs `fn` after `ms`. Returns a function that cancels it. */
  after(ms: number, fn: () => void): () => void
  /** Resolves after `ms`, or as soon as `signal` aborts. Never rejects: a
   * caller waiting out a backoff checks its own stop flag afterwards. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

export const systemClock: Clock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms)
    return () => clearTimeout(timer)
  },
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve()
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      signal?.addEventListener('abort', done, { once: true })
    }),
}

/**
 * An error as one line that is safe to log. The Telegram client already keeps
 * the token out of its own errors; the redaction here is for everything else
 * that might have quoted a URL on the way up (an error from a wrapped call, a
 * message built from a fetch failure).
 */
export function describeError(error: unknown, token?: string): string {
  const text = error instanceof Error ? error.message : String(error)
  return redactBotToken(text, token)
}
