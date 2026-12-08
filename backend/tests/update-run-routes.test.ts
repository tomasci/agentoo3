// See run-isolated.ts's own header for why this file only spawns
// update-run-routes.scenarios.ts as its own subprocess rather than importing it
// directly into this shared `bun test tests/` process: those scenarios replace
// queue/drain.ts for the whole process.

import { test } from 'bun:test'
import { runIsolatedScenarios } from './run-isolated'

test('update-run-routes scenarios pass in their own isolated process', async () => {
  await runIsolatedScenarios('update-run-routes.scenarios.ts')
}, 60_000)
