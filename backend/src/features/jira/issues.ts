// Listing, searching and viewing a project's Jira issues, and attaching one to a
// session as a file.
//
// Everything here reads Jira live and keeps nothing: an issue is fetched when it
// is asked for, so what the picker shows and what an attach saves are what Jira
// says at that moment. The saved copy is a file like any upload (see
// attachIssueToSession), which is what makes it announced to the agent, shown in
// the history and kept on disk for the session without a second mechanism.

import { eq } from 'drizzle-orm'
import { db } from '@/db/client'
import { sessions } from '@/db/schema'
import type { FileOrigin, SessionFileDto } from '@/features/attachments/schema'
import { storeFile } from '@/features/attachments/service'
import { notFound } from '@/lib/errors'
import { JiraApiError, type JiraClient, type JiraIssue } from './client'
import {
  classifySearch,
  DETAIL_FIELDS,
  keysForNumber,
  LIST_FIELDS,
  searchTerms,
  tabJql,
  textSearchJql,
} from './jql'
import { buildIssueMarkdown, issueUrl } from './markdown'
import { callJira, type ProjectJira, requireProjectJira } from './project-settings'
import type {
  AttachJiraIssueResultDto,
  JiraIssueDetailDto,
  JiraIssueListDto,
  JiraIssueListQuery,
  JiraIssueSummaryDto,
} from './schema'
import { jiraIssueKeySchema } from './schema'

/** How many comments go into the document, newest of them. */
const COMMENTS_IN_DOCUMENT = 20

export function toSummary(issue: JiraIssue, siteUrl: string): JiraIssueSummaryDto {
  return {
    key: issue.key,
    id: issue.id,
    summary: issue.summary,
    status: issue.status,
    statusCategory: issue.statusCategory,
    issueType: issue.issueType,
    priority: issue.priority,
    assignee: issue.assignee,
    updatedAt: issue.updated,
    url: issueUrl(siteUrl, issue.key),
  }
}

/** The issue, or null if Jira says there is none (or none this account may see). */
async function findIssue(client: JiraClient, key: string): Promise<JiraIssue | null> {
  try {
    return await client.getIssue(key, LIST_FIELDS)
  } catch (error) {
    if (error instanceof JiraApiError && error.isNotFound) return null
    throw error
  }
}

export async function listProjectIssues(
  projectId: string,
  query: JiraIssueListQuery,
): Promise<JiraIssueListDto> {
  const jira = await requireProjectJira(projectId)
  const { client, connection } = jira
  const scope = jira.settings
  const intent = classifySearch(query.q)

  let jql: string
  if (intent.kind === 'empty') {
    jql = tabJql(query.tab, scope)
  } else {
    // A key or a number is tried as an issue first, but only on the first page: a
    // later page is asking for more of the text search, and would otherwise get
    // the same issue again at the top of every page.
    if (!query.cursor && intent.kind !== 'text') {
      const keys =
        intent.kind === 'key' ? [intent.key] : keysForNumber(intent.number, scope.projectKeys)
      const found = await callJira(
        jira,
        async () => (await Promise.all(keys.map((key) => findIssue(client, key)))).filter(isIssue),
        { search: true },
      )
      if (found.length > 0) {
        return { issues: found.map((i) => toSummary(i, connection.baseUrl)), nextCursor: null }
      }
    }
    // Not found as an issue, or not asked as one: the words are searched for.
    const terms = intent.kind === 'text' ? intent.terms : searchTerms(query.q ?? '')
    const textJql = textSearchJql(terms, scope)
    // Nothing left to search for once the reserved characters are gone.
    if (textJql === null) return { issues: [], nextCursor: null }
    jql = textJql
  }

  const page = await callJira(
    jira,
    () =>
      client.searchJql({
        jql,
        fields: LIST_FIELDS,
        maxResults: query.limit,
        nextPageToken: query.cursor,
      }),
    { search: true },
  )
  return {
    issues: page.issues.map((i) => toSummary(i, connection.baseUrl)),
    nextCursor: page.nextPageToken,
  }
}

const isIssue = (issue: JiraIssue | null): issue is JiraIssue => issue !== null

/** The issue and its comments, fetched together, and the document they make. */
export async function fetchDocument(
  jira: ProjectJira,
  key: string,
): Promise<{ issue: JiraIssue; markdown: string }> {
  const { client, connection } = jira
  const [fetched, comments] = await callJira(jira, () =>
    Promise.all([
      client.getIssue(key, DETAIL_FIELDS),
      client.getComments(key, { maxResults: COMMENTS_IN_DOCUMENT }),
    ]),
  )
  // The key Jira reports is the canonical one (an issue moved to another project
  // answers to its old key too), and it names the file and the task in what the
  // agent is told. It comes from the other side of the network, so it is held to
  // the shape of a key before it is trusted to be one.
  const reported = jiraIssueKeySchema.safeParse(fetched.key)
  const issue = { ...fetched, key: reported.success ? reported.data : key }
  return { issue, markdown: buildIssueMarkdown({ issue, comments, siteUrl: connection.baseUrl }) }
}

export async function getProjectIssue(projectId: string, key: string): Promise<JiraIssueDetailDto> {
  const jira = await requireProjectJira(projectId)
  const { issue, markdown } = await fetchDocument(jira, key)
  return {
    ...toSummary(issue, jira.connection.baseUrl),
    issueUpdatedAt: issue.updated,
    markdown,
  }
}

/**
 * Save an issue into a session as `AB-1234.md`, through the same path as an
 * upload: quotas, the dedupe on content, the manifest, and the announcement to
 * the agent on the next message are all that path's, not copies of it here.
 *
 * Attaching the same task twice costs nothing and says so. The document holds
 * nothing that changes unless the issue does (markdown.ts), so an unchanged task
 * has the same checksum as the copy already in the session and is deduplicated
 * to it. What the caller is told depends on whether the agent has seen that
 * copy: if it was already announced, the next message would not mention it
 * again, which is what `alreadyInSession` reports; if it is still waiting in the
 * tray, attaching it again is a no-op that changes nothing, and is reported as
 * the ordinary attach it looks like to the person.
 */
export async function attachIssueToSession(
  sessionId: string,
  key: string,
): Promise<AttachJiraIssueResultDto & { file: SessionFileDto }> {
  const [session] = await db
    .select({ projectId: sessions.projectId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1)
  if (!session) throw notFound('Session')

  const jira = await requireProjectJira(session.projectId)
  const result = await storeIssueCopy(sessionId, jira, key)
  return { file: result.file, alreadyInSession: result.deduped && result.announced }
}

/**
 * The issue fetched now and saved into the session as `AB-1234.md`: the attach
 * above, and the copy the agent's own Jira work keeps (actions.ts), which
 * passes `announcedSeq` because the agent already knows what it opened or
 * changed, and the copy must not wait in the tray for the next message.
 */
export async function storeIssueCopy(
  sessionId: string,
  jira: ProjectJira,
  key: string,
  options: { announcedSeq?: number } = {},
): Promise<Awaited<ReturnType<typeof storeFile>> & { issue: JiraIssue; markdown: string }> {
  const { issue, markdown } = await fetchDocument(jira, key)

  const origin: FileOrigin = {
    kind: 'jira',
    key: issue.key,
    summary: issue.summary,
    status: issue.status,
    statusCategory: issue.statusCategory,
    issueType: issue.issueType,
    url: issueUrl(jira.connection.baseUrl, issue.key),
    issueUpdatedAt: issue.updated,
    fetchedAt: new Date().toISOString(),
  }
  const bytes = new TextEncoder().encode(markdown)
  const result = await storeFile(
    sessionId,
    `${issue.key}.md`,
    new Blob([bytes]).stream(),
    'text/markdown',
    bytes.length,
    { origin, ...(options.announcedSeq !== undefined && { announcedSeq: options.announcedSeq }) },
  )
  return { ...result, issue, markdown }
}
