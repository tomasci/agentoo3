// The Telegram bot process: lets allowlisted users drive agentoo sessions from
// private chats with a bot, one topic per session. Its own process (and its own
// systemd unit) rather than a part of the API or the worker, because it holds a
// 50-second long poll open for as long as it runs and must be restartable
// without touching either. It calls the session services directly rather than
// going through the HTTP API, the way the worker does.
//
// Idle (disabled, or no token) is a state, not an exit: the settings are read
// every few seconds, so turning the bot on from the web UI needs no restart.

import { env } from '@/env'
import { createTelegramClient, redactBotToken } from '@/features/telegram/client'
import { createBot } from '@/features/telegram/poller'
import { createRealServices } from '@/features/telegram/real-services'
import { logger } from '@/lib/logger'

logger.info('Telegram bot starting')

const bot = createBot({
  services: createRealServices(),
  createClient: (token) => createTelegramClient(token, { baseUrl: env.TELEGRAM_API_BASE_URL }),
  log: logger,
})

// A stray rejection (a send that failed after its caller moved on) must not
// take the whole bot down; it is logged, token redacted, and the bot carries on.
process.on('unhandledRejection', (reason) => {
  logger.error(
    `Unhandled rejection: ${redactBotToken(reason instanceof Error ? reason.message : String(reason))}`,
  )
})

let shuttingDown = false
async function shutdown(signal: string) {
  if (shuttingDown) return
  shuttingDown = true
  logger.info(`${signal} received, stopping the Telegram bot`)
  await bot.stop()
  process.exit(0)
}

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))

await bot.run()
