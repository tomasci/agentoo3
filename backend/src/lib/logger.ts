import { createConsola } from 'consola'
import { baseEnv } from '@/env/base'

// `@/env/base`, not `@/env`: the logger is shared with processes that have no
// Redis or node database, and `@/env` exits when those are missing.
export const logger = createConsola({ level: baseEnv.LOG_LEVEL }).withTag('agentoo')
