// Building a database handle from a connection string and a schema, with no
// opinion about where either comes from.
//
// `db/client.ts` is this node's one handle: it reads DATABASE_URL from `@/env`
// and uses the node's schema. The hub keeps its own database (`agentoo_hub`)
// with its own schema and no Redis, so it cannot import that module, which
// pulls in the node environment. Both build theirs here instead.
//
// Imports no `@/env`, and must keep it that way — tests/foundation-imports.test.ts
// fails if it reaches it.

import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'

/** One pool per process; the API and the worker each get their own. */
export const DEFAULT_POOL_SIZE = 10

/**
 * A postgres.js pool and the drizzle handle over it. Nothing connects until
 * the first query, but postgres.js parses the connection string right here, so
 * a caller that must be importable without a database (`db/client.ts`) defers
 * calling this until first use.
 */
export function createDb<TSchema extends Record<string, unknown>>(
  url: string,
  schema: TSchema,
  options: { max?: number } = {},
) {
  const sql = postgres(url, { max: options.max ?? DEFAULT_POOL_SIZE, onnotice: () => {} })
  return { sql, db: drizzle(sql, { schema }) }
}

/**
 * Runs `fn` while holding a Postgres session-level advisory lock keyed on
 * `key`, on a connection reserved just for that lock. Not a transaction
 * wrapping `fn`: `fn` is free to use the database normally — its own
 * transactions, its own connections borrowed from the same pool this reserves
 * from — without this lock's own connection becoming a bottleneck for queries
 * that have nothing to do with `key`. The lock lives in Postgres itself, not
 * this process, which is the point: two different processes (an API server and
 * a worker, say) serialising on the same key is exactly what a caller like
 * features/learning/suggestions.ts's per-target apply lock needs, and an
 * in-process mutex (a `Map`, a module-level promise chain) could never give
 * that.
 *
 * `hashtextextended` turns `key` into the bigint `pg_advisory_lock` wants —
 * Postgres's own stable text hash, so nothing outside this function needs to
 * agree on how to pack a string into two int4 halves by hand.
 *
 * Unlocking is attempted even if `fn` threw, and the reserved connection is
 * released even if unlocking itself failed (the connection dropping out from
 * under us, most likely) — `pg_advisory_unlock` of a lock this session does
 * not hold is a harmless false, not an error, so there is no harm in asking.
 *
 * The ceiling this has, stated because it is easy to miss: every caller keeps
 * one connection of the pool while it waits for the lock, and the caller that
 * holds the lock then needs a second one from the same pool for `fn`'s own
 * queries. So `max` concurrent callers (across all keys) leave `fn` with no
 * connection to run on, and the pool stalls for everyone, including requests
 * unrelated to any lock. The callers today (a backup run, of which a process
 * has at most a couple waiting at once; a person applying one library
 * suggestion) come nowhere near the default of ten. A caller that could fan
 * out to that many at once has to bound its own concurrency below the pool
 * size, or be given a pool sized for it.
 */
export async function withAdvisoryLock<T>(
  sql: ReturnType<typeof postgres>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const reserved = await sql.reserve()
  try {
    await reserved`select pg_advisory_lock(hashtextextended(${key}, 0))`
    return await fn()
  } finally {
    try {
      await reserved`select pg_advisory_unlock(hashtextextended(${key}, 0))`
    } finally {
      reserved.release()
    }
  }
}
