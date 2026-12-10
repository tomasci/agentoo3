// What the bot needs from the rest of the app, as one object it is handed.
//
// The bot calls the services directly (it is not an HTTP client of the API),
// which is also what makes it hard to test: those modules reach for Postgres,
// Redis and the filesystem. So nothing in inbound/outbound/poller imports them.
// They take a BotServices, `real-services.ts` builds the real one, and a test
// builds one from fakes. The types are taken from the modules themselves (a
// type-only import, erased at build time), so a fake that drifts from the real
// signature stops compiling.

import type * as attachments from '@/features/attachments/service'
import type * as jiraActions from '@/features/jira/actions'
import type * as jira from '@/features/jira/project-settings'
import type * as projects from '@/features/projects/service'
import type * as sessions from '@/features/sessions/service'
import type { subscribeAllSessions } from '@/lib/events'
import type * as bindings from './bindings'
import type * as jiraCards from './jira-cards-store'
import type * as newSessions from './new-sessions'
import type * as settings from './settings'

/** An agent a session can be started with. */
export interface OrchestratorChoice {
  name: string
  description: string
}

export interface BotServices {
  bindings: Pick<
    typeof bindings,
    | 'advanceCursor'
    | 'bindTopic'
    | 'bindingsForSession'
    | 'boundSessionIds'
    | 'clearStatusMessage'
    | 'dropBinding'
    | 'endedTurnsSince'
    | 'findBySession'
    | 'findByThread'
    | 'findTopicById'
    | 'firstPromptAfter'
    | 'getUser'
    | 'isAllowed'
    | 'lastFinalAnswer'
    | 'listAllowedUsers'
    | 'listBindings'
    | 'listTombstones'
    | 'markUnreachable'
    | 'openTurnPromptSeq'
    | 'rewindToOpenTurns'
    | 'setStatusMessage'
    | 'setTopicMode'
    | 'touchUser'
  >
  sessions: Pick<
    typeof sessions,
    | 'createSession'
    | 'getSessionLocation'
    | 'interruptSession'
    | 'listMessages'
    | 'listSessions'
    | 'sendMessage'
    | 'sessionSummariesFor'
    | 'updateSession'
  >
  /** What auto-linking reads about sessions the bot did not make: the new ones,
   * where they came from, and the compactions that finished. */
  newSessions: Pick<
    typeof newSessions,
    | 'automationSessionIds'
    | 'findCompactionByResult'
    | 'listFinishedCompactionsAfter'
    | 'listSessionsAfter'
    | 'openAutomationDispatches'
  >
  projects: Pick<typeof projects, 'getProject' | 'listProjects'>
  /** `listFiles` is what the bot reads to say what is waiting to go with the
   * next message (each file's `waiting`, the one definition every client shows). */
  attachments: Pick<typeof attachments, 'listFiles' | 'uploadFile'>
  /** Whether a project has a Jira connection, for the task picker's entry points. */
  jira: Pick<typeof jira, 'getProjectJira'>
  /** The agent's Jira drafts: read for their cards, sent or discarded from
   * their buttons (as the person, like the app's buttons). */
  jiraActions: Pick<typeof jiraActions, 'discardDraft' | 'listActions' | 'sendDraft'>
  /** Which message shows which draft, in which topic. */
  jiraCards: Pick<typeof jiraCards, 'cardsForSession' | 'dropCard' | 'placeCard' | 'setCardShown'>
  /** The library's orchestrator agents, the choices of the new-session flow. */
  agents: { listOrchestrators(): Promise<OrchestratorChoice[]> }
  settings: Pick<typeof settings, 'readPollerState' | 'readTelegramSettings' | 'writePollerState'>
  subscribe: typeof subscribeAllSessions
}
