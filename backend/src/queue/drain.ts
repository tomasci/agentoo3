// Node drain: stop a node starting new turns, let the running ones finish, and
// say when it is quiet enough to restart.
//
// "drain" already names a turn outcome elsewhere in this codebase (`drained`),
// so everything here says *node* drain.
//
// Three kinds of queue, three behaviours:
//   - paused (NODE_DRAIN_PAUSED_QUEUES): session turns, idea prompts and
//     project setup. Work is still accepted and simply waits; a running job
//     finishes, a new one does not start. Pausing is `Queue.pause()`, which in
//     BullMQ 6.3.4 sets a `paused` field in the queue's Redis meta hash and
//     nothing else — jobs stay in `wait`, the flag outlives a worker restart,
//     and `setGlobalConcurrency` (queue/session-concurrency.ts, every 5 s)
//     does not clear it. tests/node-drain-bullmq.test.ts proves each of those
//     against a real Redis rather than leaving them as a claim in a comment.
//   - refused (NODE_DRAIN_REFUSED_QUEUES): compaction, docker and editor work.
//     Not paused: the API turns the request away instead (node/drain-gate.ts),
//     and anything already running is waited for like any other job.
//   - everything else (backups, sweeps, schedules): untouched. They are short,
//     idempotent or both.
//
// The record in system_settings (node/drain-record.ts) is the source of truth
// and the Redis flag follows it, so it is written *before* anything is paused
// and deleted *before* anything is resumed. A crash between the two steps
// leaves a record with queues not (yet) paused, which node/drain-watch.ts
// repairs; the opposite order would leave queues paused with no record, which
// is a node that looks healthy and quietly starts nothing.
//
// Namespace import of the queue module, for the reason compaction.ts gives for
// its own: tests replace queue/index.ts wholesale with lists of the exports
// they know about, and a named import of one they lack is a hard load error.

import type { Queue } from 'bullmq'
import { logger } from '@/lib/logger'
import { invalidateNodeDrainGate } from '@/node/drain-gate'
import {
  deleteNodeDrain,
  insertNodeDrainIfAbsent,
  type NodeDrainRecord,
  readNodeDrainRecord,
  readStoredNodeDrain,
  replaceNodeDrain,
} from '@/node/drain-record'
import * as queueIndex from '@/queue'

export type { NodeDrainRecord } from '@/node/drain-record'

export const NODE_DRAIN_PAUSED_QUEUES = [
  queueIndex.QUEUE_SESSION_RUN,
  queueIndex.QUEUE_IDEA_PROMPT,
  queueIndex.QUEUE_PROJECT_SETUP,
] as const

export const NODE_DRAIN_REFUSED_QUEUES = [
  queueIndex.QUEUE_SESSION_COMPACTION,
  queueIndex.QUEUE_DOCKER_OP,
  queueIndex.QUEUE_EDITOR_OP,
] as const

type PausedName = (typeof NODE_DRAIN_PAUSED_QUEUES)[number]
type RefusedName = (typeof NODE_DRAIN_REFUSED_QUEUES)[number]

/** The subset of a BullMQ Queue this module uses, so a test can hand in a
 * stand-in without constructing one. */
export type DrainQueue = Pick<Queue, 'pause' | 'resume' | 'isPaused' | 'getJobCounts'>

// Resolved on each call, not at import: see the namespace-import note above.
function handles(): Record<PausedName | RefusedName, DrainQueue> {
  return {
    [queueIndex.QUEUE_SESSION_RUN]: queueIndex.sessionRunQueue,
    [queueIndex.QUEUE_IDEA_PROMPT]: queueIndex.ideaPromptQueue,
    [queueIndex.QUEUE_PROJECT_SETUP]: queueIndex.projectSetupQueue,
    [queueIndex.QUEUE_SESSION_COMPACTION]: queueIndex.sessionCompactionQueue,
    [queueIndex.QUEUE_DOCKER_OP]: queueIndex.dockerOpQueue,
    [queueIndex.QUEUE_EDITOR_OP]: queueIndex.editorOpQueue,
  }
}

/** The paused-kind queues that are paused right now. */
export async function pausedNodeDrainQueues(): Promise<PausedName[]> {
  const all = handles()
  const flags = await Promise.all(NODE_DRAIN_PAUSED_QUEUES.map((name) => all[name].isPaused()))
  return NODE_DRAIN_PAUSED_QUEUES.filter((_, i) => flags[i])
}

/** Pauses every paused-kind queue that is not paused already. Returns the names
 * it actually paused, which is how the watch knows it repaired something. */
export async function applyNodeDrainPause(): Promise<PausedName[]> {
  const all = handles()
  const paused = new Set(await pausedNodeDrainQueues())
  const todo = NODE_DRAIN_PAUSED_QUEUES.filter((name) => !paused.has(name))
  await Promise.all(todo.map((name) => all[name].pause()))
  return todo
}

/** Resumes every paused-kind queue that is paused. Returns the names it resumed. */
export async function releaseNodeDrainPause(): Promise<PausedName[]> {
  const all = handles()
  const todo = await pausedNodeDrainQueues()
  await Promise.all(todo.map((name) => all[name].resume()))
  return todo
}

/**
 * Starts a drain, or joins one already held by the same owner.
 *
 * Returns the record in force. When that record's `owner` is not the one
 * asked for, somebody else's drain is already running and nothing was changed:
 * a drain is never taken over, because two parties each believing they hold
 * it means the first to finish resumes the node under the other.
 *
 * If pausing fails (Redis unreachable), this throws with the record already
 * written. That is intended — the record is the truth, the watch re-applies
 * the pause as soon as Redis answers, and the caller decides whether to end it.
 */
export async function beginNodeDrain(r: {
  owner: string
  reason: NodeDrainRecord['reason']
}): Promise<NodeDrainRecord> {
  const candidate: NodeDrainRecord = {
    owner: r.owner,
    reason: r.reason,
    startedAt: new Date().toISOString(),
  }

  let record = candidate
  for (let attempt = 0; ; attempt++) {
    if (await insertNodeDrainIfAbsent(candidate)) break

    const stored = await readStoredNodeDrain()
    if (stored.kind === 'record') {
      // Another owner's drain, or this owner's own from an earlier call: in
      // neither case is there anything to write.
      if (stored.record.owner !== r.owner) return stored.record
      record = stored.record
      break
    }
    if (stored.kind === 'unreadable') {
      logger.warn('Replacing an unreadable node drain record')
      await replaceNodeDrain(candidate)
      break
    }
    // Deleted between the insert and the read: the insert is worth another go,
    // but not an unbounded number of them.
    if (attempt >= 2) throw new Error('Could not record the node drain: the record keeps changing')
  }

  invalidateNodeDrainGate()
  await applyNodeDrainPause()
  logger.info(`Node drain begun by ${record.owner} (${record.reason})`)
  return record
}

/**
 * Ends a drain: removes the record, then resumes the queues.
 *
 *   'ended'      the record was this owner's (or `force` was set) and is gone.
 *   'not_owner'  a drain exists and belongs to somebody else; nothing changed.
 *   'none'       there was no drain.
 *
 * Queues are resumed for 'none' as well. A previous end that crashed between
 * its two steps leaves exactly that state, and asking to end a drain that is
 * not there is the natural way to repair it.
 */
export async function endNodeDrain(
  owner: string,
  opts: { force?: boolean } = {},
): Promise<'ended' | 'not_owner' | 'none'> {
  const deleted = await deleteNodeDrain(opts.force ? undefined : owner)
  if (!deleted) {
    const stored = await readStoredNodeDrain()
    if (stored.kind !== 'none') return 'not_owner'
  }

  invalidateNodeDrainGate()
  await resumeUnlessRedrained()
  if (deleted) logger.info(`Node drain ended by ${owner}${opts.force ? ' (forced)' : ''}`)
  return deleted ? 'ended' : 'none'
}

/**
 * Resumes, then checks nobody began a drain in the gap and puts the pause
 * back if they did. The window is a few milliseconds and the watch would close
 * it within five seconds anyway; this just does not leave it open.
 */
async function resumeUnlessRedrained(): Promise<void> {
  await releaseNodeDrainPause()
  const stored = await readStoredNodeDrain()
  if (stored.kind !== 'none') await applyNodeDrainPause()
}

export interface NodeDrainStatus {
  record: NodeDrainRecord | null
  /** The session-run queue's active jobs: turns (and learning runs) in flight. */
  running: number
  /** The session-run queue's waiting + prioritized + delayed jobs. */
  waiting: number
  /** Active jobs per queue, only for queues that have any. */
  busy: Record<string, number>
  /** Nothing is active in any of the six queues: safe to restart the worker. */
  ready: boolean
}

export async function nodeDrainStatus(): Promise<NodeDrainStatus> {
  const all = handles()
  const names = [...NODE_DRAIN_PAUSED_QUEUES, ...NODE_DRAIN_REFUSED_QUEUES] as const

  const [record, counts] = await Promise.all([
    readNodeDrainRecord(),
    Promise.all(
      names.map(
        async (name) =>
          [
            name,
            await all[name].getJobCounts('active', 'waiting', 'prioritized', 'delayed'),
          ] as const,
      ),
    ),
  ])

  const busy: Record<string, number> = {}
  let running = 0
  let waiting = 0
  for (const [name, c] of counts) {
    const active = c.active ?? 0
    if (active > 0) busy[name] = active
    if (name === queueIndex.QUEUE_SESSION_RUN) {
      running = active
      waiting = (c.waiting ?? 0) + (c.prioritized ?? 0) + (c.delayed ?? 0)
    }
  }
  return { record, running, waiting, busy, ready: Object.keys(busy).length === 0 }
}
