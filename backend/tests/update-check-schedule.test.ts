// See run-isolated.ts's own header for why this file only spawns
// update-check-schedule.scenarios.ts as its own subprocess rather than
// importing it directly into this shared `bun test tests/` process.

import { test } from 'bun:test'
import { runIsolatedScenarios } from './run-isolated'

test('update-check schedule scenarios pass in their own isolated process', async () => {
  await runIsolatedScenarios('update-check-schedule.scenarios.ts')
}, 30_000)
