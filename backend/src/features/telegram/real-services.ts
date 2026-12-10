// The BotServices the bot process runs with: the app's own functions.
// Kept apart from services.ts so that the modules which only need the types do
// not load the whole backend.

import { listFiles, uploadFile } from '@/features/attachments/service'
import { discardDraft, listActions, sendDraft } from '@/features/jira/actions'
import { getProjectJira } from '@/features/jira/project-settings'
import { getProject, listProjects } from '@/features/projects/service'
import {
  createSession,
  getSessionLocation,
  interruptSession,
  listMessages,
  listSessions,
  sendMessage,
  sessionSummariesFor,
  updateSession,
} from '@/features/sessions/service'
import { subscribeAllSessions } from '@/lib/events'
import { listAgents, orchestrators } from '@/library'
import * as bindings from './bindings'
import { cardsForSession, dropCard, placeCard, setCardShown } from './jira-cards-store'
import * as newSessions from './new-sessions'
import type { BotServices } from './services'
import * as settings from './settings'

export function createRealServices(): BotServices {
  return {
    bindings,
    sessions: {
      createSession,
      getSessionLocation,
      interruptSession,
      listMessages,
      listSessions,
      sendMessage,
      sessionSummariesFor,
      updateSession,
    },
    newSessions,
    projects: { getProject, listProjects },
    attachments: { listFiles, uploadFile },
    jira: { getProjectJira },
    jiraActions: { discardDraft, listActions, sendDraft },
    jiraCards: { cardsForSession, dropCard, placeCard, setCardShown },
    agents: {
      // The same list the web UI's new-session form offers (every library agent
      // with role orchestrator, by name), read from the same place.
      listOrchestrators: async () =>
        orchestrators(await listAgents()).map(({ name, description }) => ({ name, description })),
    },
    settings,
    subscribe: subscribeAllSessions,
  }
}
