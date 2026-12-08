// The node drain record: the one row that says "this node is draining, and
// this is who asked". It is the source of truth; whether the queues are paused
// in Redis only follows it (queue/drain.ts applies it, node/drain-watch.ts
// keeps the two in step).
//
// It lives in system_settings under `node_drain` — no migration, and it
// survives a Redis flush, which a flag kept in Redis would not.
//
// This file is deliberately free of BullMQ. The drain gate
// (node/drain-gate.ts) is imported by the docker, editor and compaction
// services, and those are loaded by test files that replace queue/index.ts with
// partial stand-ins; the gate must not drag the queue module in behind them.
//
// Bare 'zod' rather than '@hono/zod-openapi's: nothing here is exposed over
// HTTP, and the CLI (src/cli/node-drain.ts) imports this without a router.

import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db/client'
import { systemSettings } from '@/db/schema'

export const NODE_DRAIN_KEY = 'node_drain'

export const NODE_DRAIN_REASONS = ['update', 'install', 'manual'] as const

export const nodeDrainRecordSchema = z.object({
  owner: z.string().min(1).max(128),
  reason: z.enum(NODE_DRAIN_REASONS),
  startedAt: z.iso.datetime({ offset: true }),
})
export type NodeDrainRecord = z.infer<typeof nodeDrainRecordSchema>

/**
 * What the row holds, with "no row" and "a row nobody can read" kept apart.
 *
 * They must not be conflated. Treating an unreadable record as absent would
 * let the watch resume queues that a newer version of this code (a reason this
 * build has never heard of, say) deliberately paused. An unreadable record is
 * left alone, and only an explicit force-end removes it.
 */
export type StoredNodeDrain =
  | { kind: 'none' }
  | { kind: 'unreadable'; value: unknown }
  | { kind: 'record'; record: NodeDrainRecord }

export async function readStoredNodeDrain(): Promise<StoredNodeDrain> {
  const [row] = await db
    .select({ value: systemSettings.value })
    .from(systemSettings)
    .where(eq(systemSettings.key, NODE_DRAIN_KEY))
    .limit(1)
  if (!row) return { kind: 'none' }
  const parsed = nodeDrainRecordSchema.safeParse(row.value)
  return parsed.success
    ? { kind: 'record', record: parsed.data }
    : { kind: 'unreadable', value: row.value }
}

/** The record, or null for both "no drain" and "unreadable row". */
export async function readNodeDrainRecord(): Promise<NodeDrainRecord | null> {
  const stored = await readStoredNodeDrain()
  return stored.kind === 'record' ? stored.record : null
}

/**
 * Writes `record` only if no row exists. A single statement, so two callers
 * racing to begin a drain cannot both believe they own it: exactly one insert
 * lands, and the other reads what the winner wrote.
 */
export async function insertNodeDrainIfAbsent(record: NodeDrainRecord): Promise<boolean> {
  const inserted = await db
    .insert(systemSettings)
    .values({ key: NODE_DRAIN_KEY, value: record, updatedAt: new Date() })
    .onConflictDoNothing()
    .returning({ key: systemSettings.key })
  return inserted.length > 0
}

/** Replaces whatever the row holds. Only for a row that is unreadable: a
 * readable one is somebody's drain and is never taken over. */
export async function replaceNodeDrain(record: NodeDrainRecord): Promise<void> {
  await db
    .insert(systemSettings)
    .values({ key: NODE_DRAIN_KEY, value: record, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: { value: record, updatedAt: new Date() },
    })
}

/**
 * Deletes the row — only if `owner` holds it, unless `owner` is undefined.
 * The ownership test is in the DELETE itself, so there is no gap between
 * "is this mine" and "remove it" for another owner to slip a new drain into.
 */
export async function deleteNodeDrain(owner: string | undefined): Promise<boolean> {
  const key = eq(systemSettings.key, NODE_DRAIN_KEY)
  const deleted = await db
    .delete(systemSettings)
    .where(owner === undefined ? key : and(key, sql`${systemSettings.value}->>'owner' = ${owner}`))
    .returning({ key: systemSettings.key })
  return deleted.length > 0
}
