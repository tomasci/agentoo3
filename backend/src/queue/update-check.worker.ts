// One HTTP fetch of a tiny file, so `concurrency: 1` is explicit here rather
// than inherited from WORKER_CONCURRENCY: the concurrency a deployment sets for
// parallel session turns has nothing to do with how many version checks may run
// at once (at most one, ever).

import { Worker } from 'bullmq'
import { runUpdateCheck } from '@/features/updates/service'
import { logger } from '@/lib/logger'
import { QUEUE_UPDATE_CHECK, redisConnection, type UpdateCheckJob } from './index'

/**
 * Runs one check. Never rethrows: runUpdateCheck already records a failed fetch
 * on the stored state, and the only thing that can still throw is Postgres being
 * unreachable — which the next hourly tick retries anyway, so failing the BullMQ
 * job (attempts: 1) would add a red entry to the queue and nothing else.
 */
export async function processUpdateCheckJob(job: UpdateCheckJob): Promise<void> {
  // A payload is data from Redis, written by a process that may be an older
  // build; anything but 'boot' is treated as the plain scheduled tick, never
  // passed through to pick a skip window.
  const reason = job.reason === 'boot' ? 'boot' : 'scheduled'
  try {
    const status = await runUpdateCheck({ reason })
    logger.debug(
      `Update check (${reason}) done: running ${status.currentVersion}, ` +
        `latest ${status.latestVersion ?? 'unknown'}, ` +
        `${status.lastCheckOk ? 'ok' : `failed (${status.lastError})`}`,
    )
  } catch (error) {
    logger.error(
      `Update check (${reason}) could not be recorded: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export function startUpdateCheckWorker() {
  const worker = new Worker<UpdateCheckJob>(
    QUEUE_UPDATE_CHECK,
    (job) => processUpdateCheckJob(job.data),
    { connection: redisConnection(), concurrency: 1 },
  )
  worker.on('failed', (job, error) => {
    logger.error(`Update check (${job?.data.reason}) failed: ${error.message}`)
  })
  return worker
}
