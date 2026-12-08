// See phase-u2-verify-routes.scenarios.ts: it fakes bullmq, ioredis and
// queue/drain.ts for its whole process, so it runs in its own (run-isolated.ts).

import { test } from 'bun:test'
import { runIsolatedScenarios } from './run-isolated'

test('phase-u2 update-run routes, through the whole app, pass in their own isolated process', async () => {
  await runIsolatedScenarios('phase-u2-verify-routes.scenarios.ts')
}, 120_000)
