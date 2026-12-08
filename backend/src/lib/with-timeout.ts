/**
 * Rejects if `work` has not settled within `ms`. The work itself is not
 * cancelled — a promise cannot be — so this bounds how long a *caller* waits,
 * nothing more.
 *
 * It exists for calls into Redis: the shared connection (queue/index.ts) is
 * built with `maxRetriesPerRequest: null`, which BullMQ requires, and that
 * means a command issued while Redis is down is queued until it comes back
 * rather than failing. Without a deadline, an HTTP request or a CLI run that
 * touches the queue simply never answers.
 */
export function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
  })
  // race() subscribes to both sides, so a rejection that arrives after the
  // other side won is still handled and never becomes an unhandled rejection.
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer))
}
