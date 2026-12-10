// A project's Jira settings (which connection, and the scope its task picker is
// limited to), and the one door every Jira call made on a project's behalf goes
// through: requireProjectJira to get a client, callJira to run something with it
// and turn whatever goes wrong into the response the caller should see.

import { eq } from 'drizzle-orm'
import { db } from '@/db/client'
import { jiraConnections, projectJira, projects } from '@/db/schema'
import {
  badGateway,
  badRequest,
  conflict,
  forbidden,
  notFound,
  serviceUnavailable,
} from '@/lib/errors'
import { logger } from '@/lib/logger'
import { JiraApiError, type JiraClient, JiraNetworkError } from './client'
import { clientFor, recordConnectionError } from './connections'
import { hasOrderBy } from './jql'
import type { ProjectJiraDto, PutProjectJiraInput } from './schema'

/** The SQLSTATE for a foreign key violation: here, a connection deleted between
 * the check that it exists and the write that points at it. */
const FOREIGN_KEY_VIOLATION = '23503'

function isForeignKeyViolation(error: unknown): boolean {
  const code = (candidate: unknown) => (candidate as { code?: unknown } | null)?.code
  return (
    code(error) === FOREIGN_KEY_VIOLATION ||
    code((error as { cause?: unknown } | null)?.cause) === FOREIGN_KEY_VIOLATION
  )
}

async function requireProject(projectId: string): Promise<void> {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1)
  if (!row) throw notFound('Project')
}

// --- the settings page -----------------------------------------------------------

const NO_JIRA: ProjectJiraDto = {
  connectionId: null,
  connection: null,
  projectKeys: [],
  defaultJql: null,
  agentChanges: true,
  agentInstructions: null,
}

async function settingsDto(projectId: string): Promise<ProjectJiraDto> {
  const [row] = await db
    .select({
      projectKeys: projectJira.projectKeys,
      defaultJql: projectJira.defaultJql,
      agentChanges: projectJira.agentChanges,
      agentInstructions: projectJira.agentInstructions,
      connectionId: jiraConnections.id,
      connectionName: jiraConnections.name,
      connectionBaseUrl: jiraConnections.baseUrl,
      connectionAccountName: jiraConnections.accountName,
      connectionLastError: jiraConnections.lastError,
    })
    .from(projectJira)
    .leftJoin(jiraConnections, eq(jiraConnections.id, projectJira.connectionId))
    .where(eq(projectJira.projectId, projectId))
    .limit(1)
  if (!row) return NO_JIRA
  return {
    connectionId: row.connectionId,
    connection:
      row.connectionId === null
        ? null
        : {
            id: row.connectionId,
            name: row.connectionName ?? '',
            baseUrl: row.connectionBaseUrl ?? '',
            accountName: row.connectionAccountName,
            lastError: row.connectionLastError,
          },
    // Kept even with no connection, so reconnecting does not mean retyping them.
    projectKeys: row.projectKeys,
    defaultJql: row.defaultJql,
    agentChanges: row.agentChanges,
    agentInstructions: row.agentInstructions,
  }
}

export async function getProjectJira(projectId: string): Promise<ProjectJiraDto> {
  await requireProject(projectId)
  return settingsDto(projectId)
}

export async function putProjectJira(
  projectId: string,
  input: PutProjectJiraInput,
): Promise<ProjectJiraDto> {
  await requireProject(projectId)

  if (input.connectionId !== null) {
    const [connection] = await db
      .select({ id: jiraConnections.id })
      .from(jiraConnections)
      .where(eq(jiraConnections.id, input.connectionId))
      .limit(1)
    if (!connection) throw badRequest('That Jira connection does not exist')
  }

  const defaultJql = input.defaultJql?.trim() || null
  if (defaultJql !== null && hasOrderBy(defaultJql)) {
    // The picker sorts its own results, and this is ANDed into every one of its
    // queries: a second ORDER BY would break all of them.
    throw badRequest('The filter cannot contain ORDER BY; the list sorts itself')
  }
  // In the order given, first occurrence kept: the order is the order the
  // composer tries a bare issue number against them.
  const projectKeys = [...new Set(input.projectKeys)]
  // Both optional: a client that does not know about them (an older page, a
  // script) leaves them as they are rather than resetting them.
  const agent = {
    ...(input.agentChanges !== undefined && { agentChanges: input.agentChanges }),
    ...(input.agentInstructions !== undefined && {
      agentInstructions: input.agentInstructions?.trim() || null,
    }),
  }

  try {
    await db
      .insert(projectJira)
      .values({ projectId, connectionId: input.connectionId, projectKeys, defaultJql, ...agent })
      .onConflictDoUpdate({
        target: projectJira.projectId,
        set: {
          connectionId: input.connectionId,
          projectKeys,
          defaultJql,
          ...agent,
          updatedAt: new Date(),
        },
      })
  } catch (error) {
    if (isForeignKeyViolation(error)) throw badRequest('That Jira connection does not exist')
    throw error
  }
  return settingsDto(projectId)
}

export async function deleteProjectJira(projectId: string): Promise<void> {
  await requireProject(projectId)
  // Nothing to find is fine: the project has no Jira either way.
  await db.delete(projectJira).where(eq(projectJira.projectId, projectId))
}

// --- calling Jira for a project --------------------------------------------------

export interface ProjectJira {
  settings: {
    projectKeys: string[]
    defaultJql: string | null
    agentChanges: boolean
    agentInstructions: string | null
  }
  /** `accountId` and `accountName` are who the token belongs to, from its last
   * check: who "me" is. */
  connection: {
    id: string
    name: string
    baseUrl: string
    accountId: string | null
    accountName: string | null
  }
  client: JiraClient
}

/**
 * The Jira a project works with, or a 404 if there is no such project and a 409
 * if it has none. The 409 is not an error in the project: it is the state a
 * project is in until someone connects it, and the composer is expected to
 * have asked the settings (which never fail that way) before calling this.
 */
export async function requireProjectJira(projectId: string): Promise<ProjectJira> {
  await requireProject(projectId)
  const [row] = await db
    .select({
      projectKeys: projectJira.projectKeys,
      defaultJql: projectJira.defaultJql,
      agentChanges: projectJira.agentChanges,
      agentInstructions: projectJira.agentInstructions,
      connection: jiraConnections,
    })
    .from(projectJira)
    .innerJoin(jiraConnections, eq(jiraConnections.id, projectJira.connectionId))
    .where(eq(projectJira.projectId, projectId))
    .limit(1)
  if (!row) throw conflict('This project has no Jira connection')
  return {
    settings: {
      projectKeys: row.projectKeys,
      defaultJql: row.defaultJql,
      agentChanges: row.agentChanges,
      agentInstructions: row.agentInstructions,
    },
    connection: {
      id: row.connection.id,
      name: row.connection.name,
      baseUrl: row.connection.baseUrl,
      accountId: row.connection.accountId,
      accountName: row.connection.accountName,
    },
    client: clientFor(row.connection),
  }
}

/**
 * Runs `call` and turns a Jira failure into the AppError to answer with. One
 * function for every route that reaches Jira, so a refused token reads the same
 * whether it was found listing, previewing or attaching.
 *
 * `search` says a 400 from Jira is about the query (a filter the project owner
 * wrote that is not valid JQL, most likely), which is the caller's to fix and so
 * a 400 here too, with Jira's own words. Anywhere else a 400 is not something
 * the caller did.
 */
export async function callJira<T>(
  jira: Pick<ProjectJira, 'connection'>,
  call: () => Promise<T>,
  options: { search?: boolean; write?: boolean } = {},
): Promise<T> {
  try {
    return await call()
  } catch (error) {
    throw await failureFor(jira.connection, error, options)
  }
}

/** Jira's reasons, field complaints named by their field, as one line. The
 * messages already hold each field complaint's text without its field, so
 * those are left to the named form. */
export function jiraReasons(error: JiraApiError): string {
  const fieldMessages = new Set(Object.values(error.fieldErrors))
  return [
    ...error.messages.filter((m) => !fieldMessages.has(m)),
    ...Object.entries(error.fieldErrors).map(([field, message]) => `${field}: ${message}`),
  ].join('; ')
}

async function failureFor(
  connection: ProjectJira['connection'],
  error: unknown,
  options: { search?: boolean; write?: boolean },
): Promise<unknown> {
  const search = options.search === true
  if (error instanceof JiraApiError) {
    logger.warn(`Jira ${error.operation} for connection ${connection.id}: HTTP ${error.status}`)
    // A change Jira will not make for this account (no permission to move the
    // issue, a field it may not set) is a 403 too, and it says nothing about
    // the token, which just proved it works. Only a 401 marks the token bad
    // here; a 403 on a read still does, as before, since there it is how a
    // token without the scope shows.
    if (options.write && error.status === 403) {
      const why = jiraReasons(error)
      return forbidden(`Jira did not allow this${why ? `: ${why}` : ''}`)
    }
    if (error.isAuth) {
      await recordConnectionError(connection.id, `Jira refused the token (HTTP ${error.status})`)
      return badGateway(
        `Jira refused the token for ${connection.name}; check it in Settings → Jira`,
      )
    }
    if (error.isNotFound) return notFound('Jira issue')
    if (error.isRateLimited) {
      const wait = error.retryAfter === undefined ? '' : ` in ${error.retryAfter} s`
      return serviceUnavailable(`Jira is rate limiting requests; try again${wait}`)
    }
    if (search && error.status === 400) {
      return badRequest(
        `Jira rejected the search${error.messages.length > 0 ? `: ${error.messages.join('; ')}` : ''}`,
      )
    }
    // A write Jira refused for what it says (a required field, a value it does
    // not know, a transition that is not there any more): the caller's to fix,
    // so a 400 with Jira's own words, field names included.
    if (options.write && [400, 409, 422].includes(error.status)) {
      const why = jiraReasons(error)
      return badRequest(`Jira refused the change${why ? `: ${why}` : ''}`)
    }
    return badGateway(`Jira answered with an error (HTTP ${error.status})`)
  }
  if (error instanceof JiraNetworkError) {
    logger.warn(`Jira ${error.operation} for connection ${connection.id}: ${error.kind}`)
    switch (error.kind) {
      case 'timeout':
        return serviceUnavailable('Jira did not answer in time')
      case 'network':
        return serviceUnavailable('Jira could not be reached')
      case 'aborted':
        return serviceUnavailable('The request to Jira was cancelled')
      case 'bad_response':
        return badGateway('Jira answered with something unexpected')
    }
  }
  return error
}
