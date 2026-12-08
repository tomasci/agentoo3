// Keeps the node drain record and the queues' paused flag in step, and ends a
// drain whose owner has vanished.
//
// Runs in the API process (src/index.ts), every NODE_DRAIN_WATCH_MS. It is the
// safety net under three failures that would otherwise leave a node quietly
// not working:
//
//   - Redis lost the flag (a flush, a restart without persistence) while the
//     record says the node is draining: the pause is applied again.
//   - A queue is paused but there is no record — the end of a drain crashed
//     half way, or somebody paused by hand: it is resumed.
//   - The owner is gone. An updater that died mid-run, or an installer that was
//     killed, never calls `end`, and nobody else would: the drain is ended.
//
// An owner is judged by what its name says it is. `update-<runId>` is a run of
// the updater and is gone when status.json no longer shows that run running
// with a live heartbeat; `install-<pid>` is the installer's process and is gone
// when no process has that pid. Any other owner (`manual`, a name a later
// version invents) is never ended here — only a human, with `--force`.
//
// The tick follows queue/session-concurrency.ts's pattern — guarded so at most
// one is in flight, unref'd, and never throwing out of the timer — because the
// failure it must survive is the same one: Redis down is a stall, not an error.

import { isRunStale, readStatusDetailed, updatePaths } from '@/features/update-run/files'
import { logger } from '@/lib/logger'
import {
  applyNodeDrainPause,
  endNodeDrain,
  pausedNodeDrainQueues,
  releaseNodeDrainPause,
} from '@/queue/drain'
import { type NodeDrainRecord, readStoredNodeDrain } from './drain-record'

export const NODE_DRAIN_WATCH_MS = 5_000

export interface NodeDrainWatchDeps {
  now?: () => number
  /** `process.kill`, replaceable so the EPERM branch is testable by a process
   * that is not unprivileged. */
  kill?: (pid: number, signal: 0) => void
}

type Verdict = { orphan: true; why: string } | { orphan: false }

const ALIVE: Verdict = { orphan: false }

/** Whether a process with this pid exists. EPERM means it does and is not
 * ours to signal — the installer runs as root and this does not — so it counts
 * as alive. */
function pidExists(
  pid: number,
  kill: NonNullable<NodeDrainWatchDeps['kill']>,
): boolean | undefined {
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as { code?: string } | undefined)?.code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    return undefined
  }
}

async function judgeOwner(record: NodeDrainRecord, deps: NodeDrainWatchDeps): Promise<Verdict> {
  const now = (deps.now ?? Date.now)()

  if (record.owner.startsWith('update-')) {
    const runId = record.owner.slice('update-'.length)
    const status = await readStatusDetailed(updatePaths())
    // A file that exists but cannot be read or understood proves nothing about
    // the run, and ending the drain on a guess would let new turns start in the
    // middle of an update. Left alone; readStatusDetailed has already said why.
    if (status.kind === 'unreadable' || status.kind === 'malformed') return ALIVE
    if (status.kind === 'missing') return { orphan: true, why: 'status.json is gone' }
    if (status.value.state !== 'running') {
      return { orphan: true, why: `the run is ${status.value.state}` }
    }
    if (status.value.runId !== runId) {
      return { orphan: true, why: `status.json is now run ${status.value.runId}` }
    }
    if (isRunStale(status.value, now)) {
      return { orphan: true, why: 'the run has not reported in for over five minutes' }
    }
    return ALIVE
  }

  const installer = /^install-(\d+)$/.exec(record.owner)
  if (installer) {
    const pid = Number(installer[1])
    // pid 0 would signal this process's own group and always "exist".
    if (!Number.isSafeInteger(pid) || pid < 1) return ALIVE
    const exists = pidExists(pid, deps.kill ?? ((p, signal) => process.kill(p, signal)))
    if (exists === false) return { orphan: true, why: `process ${pid} no longer exists` }
  }
  return ALIVE
}

/**
 * One pass. Exported so tests can drive it directly and deterministically; the
 * timer below is only the schedule. Throws on a failed read or write — the
 * timer, not this, decides that is something to log and carry on from.
 */
export async function reconcileNodeDrain(deps: NodeDrainWatchDeps = {}): Promise<void> {
  const stored = await readStoredNodeDrain()

  if (stored.kind === 'unreadable') {
    // Neither resumed nor paused: whatever wrote this may know something this
    // build does not. See StoredNodeDrain.
    warnChanged('unreadable', 'The node drain record cannot be read; leaving the queues alone')
    return
  }
  clearWarning('unreadable')

  if (stored.kind === 'none') {
    if ((await pausedNodeDrainQueues()).length === 0) return
    // Re-read just before acting: a drain that began after the read above, and
    // paused after the check above, is not ours to undo.
    if ((await readStoredNodeDrain()).kind !== 'none') return
    const resumed = await releaseNodeDrainPause()
    if (resumed.length > 0) {
      logger.warn(`No node drain is recorded; resumed paused queues: ${resumed.join(', ')}`)
    }
    return
  }

  const { record } = stored
  const verdict = await judgeOwner(record, deps)
  if (verdict.orphan) {
    // Owner-scoped, so if the record changed hands since it was read this is a
    // no-op rather than ending somebody else's drain.
    const result = await endNodeDrain(record.owner)
    logger.warn(`Ended node drain ${record.owner} (${verdict.why}): ${result}`)
    return
  }

  const repaired = await applyNodeDrainPause()
  if (repaired.length > 0) {
    logger.warn(`Node drain ${record.owner} is active; paused queues again: ${repaired.join(', ')}`)
  }
}

// A persistent problem would otherwise log on every tick.
const warned = new Map<string, string>()
function warnChanged(key: string, message: string): void {
  if (warned.get(key) === message) return
  warned.set(key, message)
  logger.warn(message)
}
function clearWarning(key: string): void {
  warned.delete(key)
}

/**
 * Starts the watch: a pass now, then one every `intervalMs`. Returns a
 * function that stops it. Guarded so a pass that hangs (Redis unreachable
 * stalls rather than rejects) is not joined by a new one every interval.
 */
export function startNodeDrainWatch(
  opts: { intervalMs?: number } & NodeDrainWatchDeps = {},
): () => void {
  let inFlight = false

  const tick = () => {
    if (inFlight) return
    inFlight = true
    reconcileNodeDrain(opts)
      .then(() => clearWarning('tick'))
      .catch((error) => warnChanged('tick', `Node drain watch failed: ${String(error)}`))
      .finally(() => {
        inFlight = false
      })
  }

  tick()
  const interval = setInterval(tick, opts.intervalMs ?? NODE_DRAIN_WATCH_MS)
  interval.unref()
  return () => clearInterval(interval)
}
