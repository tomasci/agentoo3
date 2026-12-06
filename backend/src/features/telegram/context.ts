// Everything one configuration of the bot shares: the Telegram client for the
// current token, the send queue, the services, and what the settings said about
// where the bot and the web UI live. The poller builds a new one whenever the
// settings change and hands it to inbound and outbound, so neither has to know
// that a token can change under it.

import type { TelegramClient } from './client'
import type { BotLogger, Clock } from './runtime'
import type { ChatSender } from './sender'
import type { BotServices } from './services'

export interface BotContext {
  client: TelegramClient
  sender: ChatSender
  services: BotServices
  clock: Clock
  log: BotLogger
  /** The bot's @username, for t.me links. Null if Telegram did not say. */
  botUsername: string | null
  /** The web UI's address as the phone reaches it, without a trailing slash. */
  publicBaseUrl: string | null
  /** Whether a status message shows what the agent was last thinking (the
   * 💭 line). Read from the settings, so a change comes with a reconfigure. */
  showThoughts: boolean
  /** In [0, 1). Where an id or a token is made, so a test can fix it. */
  random: () => number
}
