// Jira connections: the global list of sites and the credential agentoo uses on
// each, and the live check that decides whether a credential is accepted.
//
// The token is write-only here as everywhere: it is read from the database to
// build a client and from the request that sets it, and it is never copied into
// a DTO, a log line or an error. The DTO below is built field by field from a
// select that does not even fetch the column, so a field added to the table is
// not served by accident.

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { jiraConnections, projectJira } from '@/db/schema'
import { AppError, badRequest, notFound, serviceUnavailable } from '@/lib/errors'
import { logger } from '@/lib/logger'
import {
  createJiraClient,
  JiraApiError,
  type JiraClient,
  JiraNetworkError,
  normalizeSiteUrl,
} from './client'
import type {
  CreateJiraConnectionInput,
  JiraConnectionDto,
  UpdateJiraConnectionInput,
} from './schema'

type ConnectionRow = typeof jiraConnections.$inferSelect

/** How long a live check may take before Jira counts as unreachable. Longer than
 * an ordinary call (the client's own 15s) is not needed: this is one request,
 * or two when the gateway is tried. */
const VERIFY_TIMEOUT_MS = 10_000

// --- reading ---------------------------------------------------------------------

/** Everything a DTO says, and nothing else: `api_token`, `cloud_id`, `use_gateway`
 * and `account_id` are not selected at all. */
const publicColumns = {
  id: jiraConnections.id,
  name: jiraConnections.name,
  kind: jiraConnections.kind,
  baseUrl: jiraConnections.baseUrl,
  email: jiraConnections.email,
  accountName: jiraConnections.accountName,
  lastVerifiedAt: jiraConnections.lastVerifiedAt,
  lastError: jiraConnections.lastError,
  createdAt: jiraConnections.createdAt,
  updatedAt: jiraConnections.updatedAt,
  projectCount: sql<number>`(
    select count(*)::int from ${projectJira}
    where ${projectJira.connectionId} = ${jiraConnections.id}
  )`,
}

type PublicRow = Pick<
  ConnectionRow,
  | 'id'
  | 'name'
  | 'kind'
  | 'baseUrl'
  | 'email'
  | 'accountName'
  | 'lastVerifiedAt'
  | 'lastError'
  | 'createdAt'
  | 'updatedAt'
> & { projectCount: number }

function toDto(row: PublicRow): JiraConnectionDto {
  return {
    id: row.id,
    name: row.name,
    // Cloud is the only kind that exists; see the column's own comment.
    kind: 'cloud',
    baseUrl: row.baseUrl,
    email: row.email,
    accountName: row.accountName,
    lastVerifiedAt: row.lastVerifiedAt?.toISOString() ?? null,
    lastError: row.lastError,
    projectCount: Number(row.projectCount),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

async function dtoFor(id: string): Promise<JiraConnectionDto> {
  const [row] = await db
    .select(publicColumns)
    .from(jiraConnections)
    .where(eq(jiraConnections.id, id))
    .limit(1)
  if (!row) throw notFound('Jira connection')
  return toDto(row)
}

export async function listConnections(): Promise<{ connections: JiraConnectionDto[] }> {
  const rows = await db
    .select(publicColumns)
    .from(jiraConnections)
    .orderBy(jiraConnections.createdAt, jiraConnections.id)
  return { connections: rows.map(toDto) }
}

/** The whole row, token included. For building a client and nothing else. */
export async function loadConnection(id: string): Promise<ConnectionRow> {
  const [row] = await db.select().from(jiraConnections).where(eq(jiraConnections.id, id)).limit(1)
  if (!row) throw notFound('Jira connection')
  return row
}

/** A client for a stored connection, going the way its verification found it must. */
export function clientFor(row: ConnectionRow): JiraClient {
  return createJiraClient({
    baseUrl: row.baseUrl,
    email: row.email,
    apiToken: row.apiToken,
    // A gateway connection with no cloud id is a row nothing here writes. Treated
    // as the plain site rather than thrown on: the site refuses a scoped token, the
    // caller says so and points at the Jira settings, and a verify there repairs it.
    ...(row.useGateway && row.cloudId ? { useGateway: true, cloudId: row.cloudId } : {}),
  })
}

// --- the live check --------------------------------------------------------------

interface Credential {
  baseUrl: string
  email: string
  apiToken: string
}

interface Verified {
  accountId: string
  accountName: string
  useGateway: boolean
  cloudId: string | null
}

const REJECTED = 'Jira rejected this email and token'

/**
 * Why a check against Jira failed, as the error to answer with. The messages are
 * written here, not taken from Jira: they end up in `last_error` and on the Jira
 * page, and what Jira says is for the logs.
 */
function failureOf(error: unknown): Error {
  if (error instanceof JiraApiError) {
    if (error.isAuth) return badRequest(REJECTED)
    if (error.isRateLimited) {
      return serviceUnavailable('Jira is rate limiting requests; try again in a moment')
    }
    if (error.status >= 500) {
      return serviceUnavailable(`Jira answered with an error (HTTP ${error.status})`)
    }
    return badRequest(
      `That address did not answer like a Jira Cloud site (HTTP ${error.status}); check the site address`,
    )
  }
  if (error instanceof JiraNetworkError) {
    switch (error.kind) {
      case 'timeout':
        return serviceUnavailable('Jira did not answer in time')
      case 'network':
        return serviceUnavailable('Jira could not be reached at that address')
      case 'aborted':
        return serviceUnavailable('The check was cancelled')
      case 'bad_response':
        return badRequest(
          'That address did not answer like a Jira Cloud site; check the site address',
        )
    }
  }
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * Whether Jira accepts this email and token, and by which road.
 *
 * Tried on the site first, which is what a classic API token wants. A site that
 * answers 401 or 403 may be refusing a *scoped* token, which is valid only
 * through Atlassian's gateway for that site, so its cloud id is looked up (a
 * public endpoint, no credential sent) and the same call is made there. Success
 * on that road is recorded as such, so every later call goes the same way.
 *
 * Throws an AppError meant to be shown: 400 when Jira said no (or the address is
 * not a Jira site), 503 when Jira could not be asked.
 */
async function verifyCredential(credential: Credential): Promise<Verified> {
  const site = createJiraClient({ ...credential, timeoutMs: VERIFY_TIMEOUT_MS })
  try {
    const me = await site.myself()
    return {
      accountId: me.accountId,
      accountName: me.displayName,
      useGateway: false,
      cloudId: null,
    }
  } catch (error) {
    if (!(error instanceof JiraApiError && error.isAuth)) throw failureOf(error)
  }

  let cloudId: string
  try {
    cloudId = await site.tenantCloudId()
  } catch (error) {
    // No gateway to try. If the site could not be asked a second time that is
    // the news; if it simply has no such lookup, the credential was refused.
    if (error instanceof JiraNetworkError && error.kind !== 'bad_response') throw failureOf(error)
    throw badRequest(REJECTED)
  }

  const gateway = createJiraClient({
    ...credential,
    cloudId,
    useGateway: true,
    timeoutMs: VERIFY_TIMEOUT_MS,
  })
  try {
    const me = await gateway.myself()
    return { accountId: me.accountId, accountName: me.displayName, useGateway: true, cloudId }
  } catch (error) {
    // The site itself already refused this credential, so that refusal is the
    // answer whatever the gateway does: a gateway that cannot be reached, or
    // that does not know this cloud id (404), only means the scoped-token road
    // could not be tried. Passing its failure on would send someone looking for
    // an outage or a wrong address when the likely news is a mistyped token.
    logRefusal(error, 'Jira gateway check failed after the site refused the token')
    throw badRequest(REJECTED)
  }
}

function logRefusal(error: unknown, what: string): void {
  // The message is built from facts that cannot contain the token (client.ts).
  logger.warn(`${what}: ${error instanceof Error ? error.message : 'unknown error'}`)
}

// --- writing ---------------------------------------------------------------------

function siteUrlOrThrow(raw: string): string {
  const url = normalizeSiteUrl(raw)
  if (!url) {
    throw badRequest(
      'Not a valid Jira site address. Use the site itself, e.g. https://acme.atlassian.net',
    )
  }
  return url
}

/** What a successful check writes, over everything it learned. */
const verifiedColumns = (verified: Verified) => ({
  accountId: verified.accountId,
  accountName: verified.accountName,
  useGateway: verified.useGateway,
  cloudId: verified.cloudId,
  lastVerifiedAt: new Date(),
  lastError: null,
})

export async function createConnection(
  input: CreateJiraConnectionInput,
): Promise<JiraConnectionDto> {
  const baseUrl = siteUrlOrThrow(input.baseUrl)
  // Checked before anything is stored: a connection that does not work is not
  // saved to be fixed later, since the page would then list a token nothing has
  // ever accepted.
  let verified: Verified
  try {
    verified = await verifyCredential({ baseUrl, email: input.email, apiToken: input.apiToken })
  } catch (error) {
    logRefusal(error, 'Could not verify a new Jira connection')
    throw error
  }

  const [row] = await db
    .insert(jiraConnections)
    .values({
      name: input.name ?? new URL(baseUrl).host,
      baseUrl,
      email: input.email,
      apiToken: input.apiToken,
      ...verifiedColumns(verified),
    })
    .returning({ id: jiraConnections.id })
  if (!row) throw new Error('Insert returned no row')
  return dtoFor(row.id)
}

export async function updateConnection(
  id: string,
  input: UpdateJiraConnectionInput,
): Promise<JiraConnectionDto> {
  const current = await loadConnection(id)

  const baseUrl = input.baseUrl === undefined ? current.baseUrl : siteUrlOrThrow(input.baseUrl)
  const email = input.email ?? current.email
  const apiToken = input.apiToken ?? current.apiToken
  const credentialChanged =
    baseUrl !== current.baseUrl || email !== current.email || apiToken !== current.apiToken

  // Only a change to what Jira is asked with is asked of Jira: renaming a
  // connection works while the site is down.
  let verified: Verified | undefined
  if (credentialChanged) {
    try {
      verified = await verifyCredential({ baseUrl, email, apiToken })
    } catch (error) {
      logRefusal(error, `Could not verify the changed Jira connection ${id}`)
      throw error
    }
  }

  const [row] = await db
    .update(jiraConnections)
    .set({
      ...(input.name !== undefined && { name: input.name }),
      baseUrl,
      email,
      apiToken,
      ...(verified && verifiedColumns(verified)),
      updatedAt: new Date(),
    })
    .where(eq(jiraConnections.id, id))
    .returning({ id: jiraConnections.id })
  if (!row) throw notFound('Jira connection')
  return dtoFor(id)
}

export async function deleteConnection(id: string): Promise<void> {
  // project_jira.connection_id is ON DELETE SET NULL: the projects that used it
  // are left with no Jira, and keep their scope.
  const rows = await db
    .delete(jiraConnections)
    .where(eq(jiraConnections.id, id))
    .returning({ id: jiraConnections.id })
  if (rows.length === 0) throw notFound('Jira connection')
}

/**
 * Check a stored connection again. Always answers with the connection: a failed
 * check is recorded in `last_error` (and `last_verified_at` is left at the last
 * time it did work) and returned for the page to show, not thrown.
 */
export async function verifyConnection(id: string): Promise<JiraConnectionDto> {
  const row = await loadConnection(id)
  try {
    const verified = await verifyCredential({
      baseUrl: row.baseUrl,
      email: row.email,
      apiToken: row.apiToken,
    })
    await db
      .update(jiraConnections)
      .set({ ...verifiedColumns(verified), updatedAt: new Date() })
      .where(eq(jiraConnections.id, id))
  } catch (error) {
    // The failures worth recording are the ones verifyCredential words for a
    // person (an AppError). Anything else is a bug and surfaces as one.
    if (!(error instanceof AppError)) throw error
    logRefusal(error, `Jira connection ${id} failed its check`)
    await db
      .update(jiraConnections)
      .set({ lastError: error.message, updatedAt: new Date() })
      .where(eq(jiraConnections.id, id))
  }
  return dtoFor(id)
}

/**
 * Remember on the connection that a call made with it was refused, so the page
 * that lists connections says so. Best effort: the caller is already handling
 * the real failure, and a second one here must not replace it.
 */
export async function recordConnectionError(id: string, message: string): Promise<void> {
  try {
    await db
      .update(jiraConnections)
      .set({ lastError: message, updatedAt: new Date() })
      .where(eq(jiraConnections.id, id))
  } catch (error) {
    logger.warn(`Could not record an error on Jira connection ${id}: ${String(error)}`)
  }
}
