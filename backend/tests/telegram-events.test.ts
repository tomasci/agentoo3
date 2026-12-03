// See run-isolated.ts's own header, and telegram-events.scenarios.ts's, for
// why the subscribeAllSessions scenarios run in their own subprocess.

import { test } from 'bun:test'
import { runIsolatedScenarios } from './run-isolated'

test('telegram-events scenarios (subscribeAllSessions over fake Redis) pass in their own process', async () => {
  await runIsolatedScenarios('telegram-events.scenarios.ts')
}, 60_000)
