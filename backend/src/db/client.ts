import { env } from '@/env'
import { createDb, withAdvisoryLock as withAdvisoryLockOn } from './factory'
import * as schema from './schema'

// Constructed on first use, not at import.
//
// postgres.js parses the connection string in its constructor, so building the
// client at module scope meant anything that merely imported a route — such as
// rendering the OpenAPI document — needed a real, parseable DATABASE_URL and
// crashed without one. The proxy keeps `db.select(...)` reading normally at every
// call site while deferring construction until a query actually happens.
//
// The handle itself is built by db/factory.ts, which the hub shares; this module
// is only this node's DATABASE_URL and schema bound to it.

let instance: ReturnType<typeof createClient> | undefined

function createClient() {
  return createDb(env.DATABASE_URL, schema)
}

function client() {
  if (!instance) instance = createClient()
  return instance
}

export type Database = ReturnType<typeof createClient>['db']

export const db = new Proxy({} as Database, {
  get: (_target, property, receiver) => Reflect.get(client().db, property, receiver),
}) as Database

/** The underlying postgres.js handle, for shutdown. */
export const closeDb = async (): Promise<void> => {
  if (instance) await instance.sql.end({ timeout: 5 })
  instance = undefined
}

/**
 * `withAdvisoryLock` (db/factory.ts) on this node's pool. See there for what it
 * holds, what it needs and the ceiling that follows.
 */
export async function withAdvisoryLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return withAdvisoryLockOn(client().sql, key, fn)
}
