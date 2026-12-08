// See phase-u-verify-contract.scenarios.ts: it replaces queue/drain.ts, so it
// runs in its own process (run-isolated.ts explains why).

import { test } from 'bun:test'
import { runIsolatedScenarios } from './run-isolated'

test('phase-u contract round-trip scenarios pass in their own isolated process', async () => {
  await runIsolatedScenarios('phase-u-verify-contract.scenarios.ts')
}, 600_000)
