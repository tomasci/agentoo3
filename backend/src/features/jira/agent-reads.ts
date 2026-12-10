// The lookups the agent makes before it changes anything: searching the
// project's tasks, finding a person to assign, learning what a new task of some
// type needs, and seeing which moves a task can make now. Reads only, so they
// work in Talk mode too and are not held back by the changes setting.
//
// Also the permission check the project's Jira settings show, so whoever sets
// the project up sees what the token can and cannot do before the agent finds
// out the hard way.

import { eq } from 'drizzle-orm'
import { db } from '@/db/client'
import { sessions } from '@/db/schema'
import { badRequest, forbidden, notFound } from '@/lib/errors'
import type { JiraPermissionsDto } from './actions-schema'
import { JiraApiError, type JiraFieldMeta } from './client'
import { listProjectIssues, toSummary } from './issues'
import { agentSearchJql, hasOrderBy, jqlIsBalanced, LIST_FIELDS } from './jql'
import { callJira, type ProjectJira, requireProjectJira } from './project-settings'

/** How many people a lookup returns. A name that matches more is too vague to
 * pick from anyway. */
const PEOPLE_LIMIT = 20

/** Projects checked on the settings page; past this, the first ones stand for all. */
const PERMISSION_PROJECTS = 10

async function sessionJira(sessionId: string): Promise<ProjectJira> {
  const [row] = await db
    .select({ projectId: sessions.projectId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1)
  if (!row) throw notFound('Session')
  return requireProjectJira(row.projectId)
}

async function sessionProject(sessionId: string): Promise<string> {
  const [row] = await db
    .select({ projectId: sessions.projectId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1)
  if (!row) throw notFound('Session')
  return row.projectId
}

/** The project a lookup is about: the one asked for, or the project's first key. */
function lookupProject(jira: ProjectJira, asked: string | undefined): string {
  if (asked) return asked
  const first = jira.settings.projectKeys[0]
  if (first) return first
  throw badRequest('Say which Jira project (its key), or which issue')
}

export async function searchForAgent(
  sessionId: string,
  query: { q?: string; jql?: string; limit: number },
) {
  if (query.jql) {
    if (hasOrderBy(query.jql)) throw badRequest('Leave ORDER BY out; results come newest first')
    if (!jqlIsBalanced(query.jql)) throw badRequest('The JQL has unbalanced brackets or quotes')
    const jira = await sessionJira(sessionId)
    const jql = agentSearchJql(query.jql, jira.settings)
    const page = await callJira(
      jira,
      () => jira.client.searchJql({ jql, fields: LIST_FIELDS, maxResults: query.limit }),
      { search: true },
    )
    return {
      issues: page.issues.map((issue) => toSummary(issue, jira.connection.baseUrl)),
      more: page.nextPageToken !== null,
    }
  }
  const projectId = await sessionProject(sessionId)
  const page = await listProjectIssues(projectId, {
    q: query.q,
    tab: 'all',
    limit: query.limit,
  })
  return { issues: page.issues, more: page.nextCursor !== null }
}

export async function findPeople(
  sessionId: string,
  query: { query: string; issueKey?: string; project?: string },
) {
  const jira = await sessionJira(sessionId)
  const people = await callJira(jira, () =>
    jira.client.findAssignableUsers({
      query: query.query,
      ...(query.issueKey
        ? { issueKey: query.issueKey }
        : { project: lookupProject(jira, query.project) }),
      maxResults: PEOPLE_LIMIT,
    }),
  )
  return {
    people: people.map((p) => ({
      accountId: p.accountId,
      displayName: p.displayName,
      email: p.emailAddress,
    })),
  }
}

function fieldDto(field: JiraFieldMeta) {
  return {
    fieldId: field.fieldId,
    name: field.name,
    required: field.required,
    hasDefaultValue: field.hasDefaultValue,
    type: field.type === 'array' && field.items ? `array of ${field.items}` : field.type,
    allowedValues: field.allowedValues?.map((v) => v.name) ?? null,
    moreValues: field.moreValues,
  }
}

/** Set by agentoo itself on every new task, so not the agent's to fill. */
const SET_BY_CREATE = new Set(['project', 'issuetype'])

export async function createOptions(
  sessionId: string,
  query: { project?: string; issueType?: string },
) {
  const jira = await sessionJira(sessionId)
  const project = lookupProject(jira, query.project)
  const keys = jira.settings.projectKeys
  if (keys.length > 0 && !keys.includes(project)) {
    throw forbidden(
      `${project} is outside this project's Jira keys (${keys.join(', ')}); tasks are created inside them`,
    )
  }
  const issueTypes = await callJira(jira, () => jira.client.createMetaIssueTypes(project))
  if (!query.issueType) {
    return { project, issueTypes, issueType: null, fields: null }
  }
  const wanted = query.issueType.trim().toLowerCase()
  const type =
    issueTypes.find((t) => t.id === query.issueType) ??
    issueTypes.find((t) => t.name.toLowerCase() === wanted)
  if (!type) {
    throw badRequest(
      `${project} has no issue type "${query.issueType}". It has: ${issueTypes.map((t) => t.name).join(', ')}`,
    )
  }
  const fields = await callJira(jira, () => jira.client.createMetaFields(project, type.id))
  return {
    project,
    issueTypes,
    issueType: { id: type.id, name: type.name },
    fields: fields
      .filter((f) => !SET_BY_CREATE.has(f.fieldId))
      // Required first, then as Jira lists them.
      .sort((a, b) => Number(b.required) - Number(a.required))
      .map(fieldDto),
  }
}

export async function transitionsFor(sessionId: string, key: string) {
  const jira = await sessionJira(sessionId)
  const [issue, transitions] = await callJira(jira, () =>
    Promise.all([jira.client.getIssue(key, LIST_FIELDS), jira.client.getTransitions(key)]),
  )
  return {
    key: issue.key,
    status: issue.status,
    transitions: transitions.map((t) => ({
      id: t.id,
      name: t.name,
      to: t.to.name,
      toCategory: t.to.statusCategory,
      requiredFields: t.fields.filter((f) => f.required && !f.hasDefaultValue).map(fieldDto),
    })),
  }
}

const PERMISSIONS = {
  browse: 'BROWSE_PROJECTS',
  create: 'CREATE_ISSUES',
  edit: 'EDIT_ISSUES',
  transition: 'TRANSITION_ISSUES',
  assign: 'ASSIGN_ISSUES',
  comment: 'ADD_COMMENTS',
} as const

/** What the token's account may do in each of the project's Jira projects. */
export async function projectPermissions(projectId: string): Promise<JiraPermissionsDto> {
  const jira = await requireProjectJira(projectId)
  const keys: (string | null)[] =
    jira.settings.projectKeys.length > 0
      ? jira.settings.projectKeys.slice(0, PERMISSION_PROJECTS)
      : [null]
  const wanted = Object.values(PERMISSIONS)
  const checks = await callJira(jira, () =>
    Promise.all(
      keys.map(async (projectKey) => {
        // A key Jira does not know (a typo in the settings, a project since
        // deleted) is a 404, and for this list the honest answer is "none".
        const have = await jira.client.myPermissions(projectKey, wanted).catch((error) => {
          if (error instanceof JiraApiError && error.isNotFound)
            return {} as Record<string, boolean>
          throw error
        })
        const out = { projectKey } as JiraPermissionsDto['checks'][number]
        for (const [name, permission] of Object.entries(PERMISSIONS)) {
          out[name as keyof typeof PERMISSIONS] = have[permission] === true
        }
        return out
      }),
    ),
  )
  return { checks }
}
