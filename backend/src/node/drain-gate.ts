// Refuses the requests a draining node must not start.
//
// A drain pauses the queues that carry session turns, idea prompts and project
// setup, and those requests are *accepted* and wait in the paused queue — a
// user who sends a message during an update loses nothing. Three kinds of
// request are different: a compaction, a docker operation and an editor start
// each begin a long-running piece of work on a queue that is not paused (a
// restart in the middle would cut it off), and nothing is waiting for them the
// way a turn is. Those answer 503 `node_draining` up front instead. See
// queue/drain.ts for the other half.
//
// Do not call this from sendMessage, session creation, automations, idea
// handoff or Telegram. Refusing there would turn "your message is queued"
// into an error for something that was going to work a few minutes later.

import { AppError } from '@/lib/errors'
import { logger } from '@/lib/logger'
import { withTimeout } from '@/lib/with-timeout'
import { type NodeDrainRecord, readNodeDrainRecord } from './drain-record'

/** How long a read of the record is reused. A drain lasts minutes, and the gate
 * sits on endpoints that are hit in bursts; two seconds is invisible to a
 * person and keeps this to one cheap query per burst. */
export const NODE_DRAIN_GATE_TTL_MS = 2_000

/** The longest a request waits on that read before carrying on without it. */
const READ_TIMEOUT_MS = 1_500

let cached: { record: NodeDrainRecord | null; expiresAt: number } | undefined
let inFlight: Promise<NodeDrainRecord | null> | undefined
let lastWarnAt = 0

/** Forget the cached record. Called by whatever in this process changes it
 * (queue/drain.ts), so the change is felt at once here rather than up to two
 * seconds later; another process's change is picked up when the TTL runs out. */
export function invalidateNodeDrainGate(): void {
  cached = undefined
}

async function currentRecord(): Promise<NodeDrainRecord | null> {
  const now = Date.now()
  if (cached && cached.expiresAt > now) return cached.record
  // Concurrent requests share one read rather than each issuing their own.
  inFlight ??= (async () => {
    try {
      const record = await withTimeout(readNodeDrainRecord(), READ_TIMEOUT_MS, 'Node drain read')
      cached = { record, expiresAt: Date.now() + NODE_DRAIN_GATE_TTL_MS }
      return record
    } catch (error) {
      // Fails open, on purpose. The gate is the polite half of a drain: the
      // pause on the queues is what actually stops turns, and the updater
      // waits for every queue to be idle before it restarts anything, so a
      // request let through here only makes that wait longer. Refusing every
      // docker/editor/compaction request because the database hiccuped would
      // be a worse failure than the one it guards against. The outcome is
      // cached for the usual TTL so an outage costs one attempt per window,
      // not one timeout per request.
      cached = { record: null, expiresAt: Date.now() + NODE_DRAIN_GATE_TTL_MS }
      if (Date.now() - lastWarnAt > 60_000) {
        lastWarnAt = Date.now()
        // The message only: drizzle's own string form carries the whole query.
        const why = error instanceof Error ? (error.cause ?? error) : error
        logger.warn(
          `Could not read the node drain record; letting requests through: ${
            why instanceof Error ? why.message.split('\n')[0] : String(why)
          }`,
        )
      }
      return null
    } finally {
      inFlight = undefined
    }
  })()
  return inFlight
}

const WHY: Record<NodeDrainRecord['reason'], string> = {
  update: 'agentoo is installing an update',
  install: 'agentoo is being installed or upgraded',
  manual: 'this node has been paused for maintenance',
}

/** Throws 503 `node_draining` while the node is draining; returns otherwise. */
export async function assertNotDraining(): Promise<void> {
  const record = await currentRecord()
  if (!record) return
  throw new AppError(
    `Not starting this right now: ${WHY[record.reason]}. Try again in a few minutes.`,
    503,
    { code: 'node_draining' },
  )
}
