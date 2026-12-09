// Whether a session's project has Jira, for the buttons that offer the task
// picker: beside "Open in app" under a topic's messages, and on /task.

import { type BotLogger, describeError } from './runtime'
import type { BotServices } from './services'

/** Whether the project has a Jira connection to pick tasks from. Throws what
 * the service threw: for a caller to whom not knowing is an answer of its own
 * (/task says the lookup failed rather than that there is no Jira). */
export async function projectHasJira(
  services: Pick<BotServices, 'jira'>,
  projectId: string,
): Promise<boolean> {
  return (await services.jira.getProjectJira(projectId)).connectionId !== null
}

/** The same, for a keyboard: a lookup that fails is "no", since the message is
 * worth sending without the button and a missing button is the harmless way to
 * be wrong. Logged at debug, like the other buttons a message goes without. */
export async function keyboardHasJira(
  services: Pick<BotServices, 'jira'>,
  log: Pick<BotLogger, 'debug'>,
  projectId: string,
): Promise<boolean> {
  try {
    return await projectHasJira(services, projectId)
  } catch (error) {
    log.debug(`No Jira button for project ${projectId}: ${describeError(error)}`)
    return false
  }
}
