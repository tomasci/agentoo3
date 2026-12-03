// Runs jobs one at a time per key. The same shape three times over in the bot
// (a session's events must be handled in order, a topic must not be relayed to
// twice at once, a chat's updates must not overtake each other), so it is one
// small thing instead of three copies of the promise-chain idiom.

export interface KeyedQueue {
  /** Runs `job` after everything already queued under `key`. A job that
   * throws rejects its own promise and does not stop the ones behind it. */
  run<T>(key: string, job: () => Promise<T>): Promise<T>
  /** Resolves once every job queued so far has finished. */
  idle(): Promise<void>
}

export function createKeyedQueue(): KeyedQueue {
  const tails = new Map<string, Promise<void>>()
  return {
    run(key, job) {
      const result = (tails.get(key) ?? Promise.resolve()).then(job)
      const tail = result.then(
        () => {},
        () => {},
      )
      tails.set(key, tail)
      // A key that has gone quiet should not stay in the map for the life of
      // the process.
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key)
      })
      return result
    },
    async idle() {
      while (tails.size > 0) await Promise.all([...tails.values()])
    },
  }
}
