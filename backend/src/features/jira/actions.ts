// What the agent does in Jira from a session: the tasks it opens, the changes it
// asks for, and the drafts waiting for a person to send them.
//
// Every change is one request (actions-schema.ts), and every request is checked
// here, not in the agent's tools: the API has no authentication and the agent
// can reach it with curl as easily as through its MCP server, so a rule that
// lived in the tool would be a suggestion. The rules:
//
//  - The project must have changes turned on (project_jira.agent_changes).
//  - The issue, or the project a new one goes into, must be inside the
//    project's Jira keys, when it has any. The token can write wherever its
//    owner can; the keys are where this project works.
//  - Creating a task, commenting, and touching a description wait as drafts
//    until a person sends them: press Send in the app, or ask the agent to in a
//    message written after the draft was made. That last part is what the
//    agent's own `actor: 'agent'` is held to (sendDraft), so a draft cannot be
//    made and sent in the same breath. Moving a task and assigning it change
//    one field each, and happen right away.
//  - At most MAX_CHANGES_PER_TURN changes per turn, so a loop cannot flood a
//    team's Jira.
//
// Every change Jira accepts refreshes the session's copy of the task (issues.ts
// storeIssueCopy), stored as already announced: the agent did it and knows, so
// neither the next turn nor the mid-turn relay announces it back as news.

import { join } from 'node:path'
import {
  and,
  asc,
  count,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  or,
  sql,
} from 'drizzle-orm'
import { db } from '@/db/client'
import { jiraActions, messages, sessionFiles, sessions } from '@/db/schema'
import { AppError, badRequest, conflict, forbidden, notFound, tooManyRequests } from '@/lib/errors'
import { publishSessionEvent } from '@/lib/events'
import { logger } from '@/lib/logger'
import { sessionUploadsDir } from '@/lib/paths'
import {
  type JiraActionContext,
  type JiraActionDto,
  type JiraActionRequest,
  type JiraActionResult,
  jiraActionRequestSchema,
  type OpenJiraIssueResultDto,
  type StoredJiraRequest,
} from './actions-schema'
import type { JiraIssue, JiraIssueTypeMeta, JiraTransition } from './client'
import { storeIssueCopy } from './issues'
import { DETAIL_FIELDS, LIST_FIELDS } from './jql'
import { issueUrl } from './markdown'
import {
  type AdfDoc,
  type AdfNode,
  AGENT_MARK,
  hasContentMarkdownLoses,
  markdownToAdf,
  mentionsIn,
} from './markdown-to-adf'
import { callJira, type ProjectJira, requireProjectJira } from './project-settings'

export type Actor = 'agent' | 'user'

/** Changes (not tasks opened) one turn may ask for. */
export const MAX_CHANGES_PER_TURN = 30

/** How much of an opened task the agent gets in the tool's answer. The whole
 * copy is on disk, and the answer says where. */
const OPEN_MARKDOWN_CHARS = 40_000

/** A send that started this long ago and never finished (the process died
 * mid-request) is taken as not sent, so the draft can be sent again. */
const STALE_SEND_MS = 2 * 60_000

const ISSUE_FIELDS = [...LIST_FIELDS, 'project']

type ActionRow = typeof jiraActions.$inferSelect

// --- the session, its turn, its Jira ----------------------------------------------

async function projectOf(sessionId: string): Promise<string> {
  const [row] = await db
    .select({ projectId: sessions.projectId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1)
  if (!row) throw notFound('Session')
  return row.projectId
}

/** The prompt whose turn is running now, if one is: only one runs at a time. */
async function openTurn(sessionId: string): Promise<{ id: string; seq: number } | null> {
  const [row] = await db
    .select({ id: messages.id, seq: messages.seq })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.type, 'prompt'),
        isNotNull(messages.turnStartedAt),
        isNull(messages.turnEndedAt),
      ),
    )
    .orderBy(sql`${messages.seq} desc`)
    .limit(1)
  return row ?? null
}

/** The seq a copy made now is stored as announced at: the running turn's, or
 * the latest prompt's when none runs (a person sent a draft between turns). */
async function copySeq(sessionId: string): Promise<number> {
  const turn = await openTurn(sessionId)
  if (turn) return turn.seq
  const [row] = await db
    .select({ seq: messages.seq })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.type, 'prompt')))
    .orderBy(sql`${messages.seq} desc`)
    .limit(1)
  return row?.seq ?? 0
}

function requireChanges(jira: ProjectJira): void {
  if (!jira.settings.agentChanges) {
    throw conflict("Changes to Jira are turned off for this project (the project's Jira settings)")
  }
}

/** A refusal for an issue or project outside the project's Jira keys. */
function requireInScope(jira: ProjectJira, projectKey: string | null, what: string): void {
  const keys = jira.settings.projectKeys
  if (keys.length === 0) return
  if (projectKey && keys.includes(projectKey.toUpperCase())) return
  throw forbidden(
    `${what} is in Jira project ${projectKey ?? '(unknown)'}, outside this project's Jira keys ` +
      `(${keys.join(', ')}). Changes stay inside them; to work there, add ${projectKey ?? 'it'} ` +
      "in the project's Jira settings.",
  )
}

/** The project a new task goes into: the one asked for, or the only one. */
function projectForCreate(jira: ProjectJira, asked: string | undefined): string {
  const keys = jira.settings.projectKeys
  if (asked) {
    requireInScope(jira, asked, 'The new task')
    return asked
  }
  if (keys.length === 1) return keys[0] as string
  throw badRequest(
    keys.length > 1
      ? `Say which Jira project the task goes into: one of ${keys.join(', ')}`
      : 'Say which Jira project the task goes into (its key)',
  )
}

function resolveAssignee(jira: ProjectJira, assignee: string | null): string | null {
  if (assignee === null) return null
  if (assignee.toLowerCase() !== 'me') return assignee
  if (!jira.connection.accountId) {
    throw badRequest(
      "This connection's own account is not known yet; check the connection in Settings → Jira",
    )
  }
  return jira.connection.accountId
}

/** Jira labels cannot hold spaces. */
const labelOf = (label: string): string => label.trim().replace(/\s+/g, '-')

const norm = (text: string | null | undefined): string =>
  (text ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

async function fetchIssue(jira: ProjectJira, key: string, fields: string[]): Promise<JiraIssue> {
  return callJira(jira, () => jira.client.getIssue(key, fields))
}

// --- what a request turns into --------------------------------------------------

/** Whether a request waits for a person before it reaches Jira. */
export function isDraftKind(request: JiraActionRequest): boolean {
  if (request.kind === 'create' || request.kind === 'comment') return true
  return request.kind === 'edit' && request.description !== undefined
}

function matchIssueType(types: JiraIssueTypeMeta[], asked: string): JiraIssueTypeMeta | undefined {
  return types.find((t) => t.id === asked) ?? types.find((t) => norm(t.name) === norm(asked))
}

/** The assignee a request names, by name, for its card. */
async function assigneeName(
  jira: ProjectJira,
  assignee: string | null | undefined,
): Promise<string | null | undefined> {
  if (assignee === undefined) return undefined
  const id = resolveAssignee(jira, assignee)
  if (id === null) return null
  if (id === jira.connection.accountId && jira.connection.accountName) {
    return jira.connection.accountName
  }
  const name = await callJira(jira, () => jira.client.userName(id))
  if (name === null)
    throw badRequest(`Jira has no user with accountId ${id}; look them up with find_people`)
  return name
}

/**
 * Checks a request against Jira and the project before it is stored or run,
 * and returns it in the form that will be stored (a new task's project filled
 * in), with what its card says about it. A draft is checked as well as a
 * change made at once, so that what the agent hears back about a bad request
 * is now, not when a person presses Send.
 */
async function checked(
  jira: ProjectJira,
  request: JiraActionRequest,
): Promise<{ request: JiraActionRequest; context: JiraActionContext }> {
  if (request.kind === 'create') {
    const project = projectForCreate(jira, request.project)
    const types = await callJira(jira, () => jira.client.createMetaIssueTypes(project))
    if (!matchIssueType(types, request.issueType)) {
      throw badRequest(
        `${project} has no issue type "${request.issueType}". It has: ${types.map((t) => t.name).join(', ') || 'none this account may create'}`,
      )
    }
    return {
      request: { ...request, project },
      context: { target: null, assigneeName: await assigneeName(jira, request.assignee) },
    }
  }
  const issue = await fetchIssue(jira, request.key, ISSUE_FIELDS)
  requireInScope(jira, issue.projectKey, issue.key)
  const target = {
    key: issue.key,
    summary: issue.summary,
    status: issue.status,
    statusCategory: issue.statusCategory,
  }
  return {
    request: { ...request, key: issue.key } as JiraActionRequest,
    context: {
      target,
      ...(request.kind === 'assign' && {
        assigneeName: await assigneeName(jira, request.assignee),
      }),
    },
  }
}

/** The session's copy of the task, refreshed. A copy that cannot be saved (the
 * session is out of attachment space) does not undo what Jira already did. */
async function refreshCopy(
  sessionId: string,
  jira: ProjectJira,
  key: string,
): Promise<{ fileId: string | null; issue: JiraIssue | null }> {
  try {
    const stored = await storeIssueCopy(sessionId, jira, key, {
      announcedSeq: await copySeq(sessionId),
    })
    return { fileId: stored.file.id, issue: stored.issue }
  } catch (error) {
    logger.warn(
      `Jira: could not refresh the copy of ${key} in session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
    )
    return { fileId: null, issue: null }
  }
}

function resultFor(
  jira: ProjectJira,
  key: string,
  after: JiraIssue | null,
  fileId: string | null,
  extra: Partial<JiraActionResult> = {},
): JiraActionResult {
  return {
    key: after?.key ?? key,
    url: issueUrl(jira.connection.baseUrl, after?.key ?? key),
    summary: after?.summary ?? null,
    status: after?.status ?? null,
    statusCategory: after?.statusCategory ?? 'unknown',
    fileId,
    ...extra,
  }
}

/** Jira's description as a list of ADF blocks, its own footer left off so an
 * append does not end up with two. */
function blocksOf(description: unknown): AdfNode[] {
  if (typeof description === 'string') {
    return description.trim() === ''
      ? []
      : [{ type: 'paragraph', content: [{ type: 'text', text: description }] }]
  }
  const content = (description as { content?: unknown } | null)?.content
  if (!Array.isArray(content)) return []
  const blocks = content.filter((b): b is AdfNode => typeof b === 'object' && b !== null)
  const last = blocks.at(-1)
  const isMark =
    last?.type === 'paragraph' &&
    last.content?.length === 1 &&
    last.content[0]?.type === 'text' &&
    last.content[0]?.text?.trim() === AGENT_MARK
  return isMark ? blocks.slice(0, -1) : blocks
}

/** The fields shared by create and edit, in Jira's shape. */
function commonFields(request: {
  priority?: string
  labels?: string[]
  components?: string[]
  fields?: Record<string, unknown>
}): Record<string, unknown> {
  return {
    ...(request.fields ?? {}),
    ...(request.priority !== undefined && { priority: { name: request.priority } }),
    ...(request.labels !== undefined && { labels: [...new Set(request.labels.map(labelOf))] }),
    ...(request.components !== undefined && {
      components: request.components.map((name) => ({ name })),
    }),
  }
}

function pickTransition(
  issue: JiraIssue,
  transitions: JiraTransition[],
  asked: string,
): JiraTransition {
  const byId = transitions.find((t) => t.id === asked)
  if (byId) return byId
  const wanted = norm(asked)
  const byName = transitions.filter((t) => norm(t.name) === wanted)
  const byStatus = transitions.filter((t) => norm(t.to.name) === wanted)
  const found = byName.length > 0 ? byName : byStatus
  const available = transitions
    .map((t) => `"${t.name}" (id ${t.id}) → ${t.to.name ?? '?'}`)
    .join('; ')
  if (found.length === 1) return found[0] as JiraTransition
  if (found.length > 1) {
    throw badRequest(
      `More than one transition of ${issue.key} matches "${asked}": ${found.map((t) => `"${t.name}" (id ${t.id})`).join(', ')}. Pass the id.`,
    )
  }
  if (norm(issue.status) === wanted) {
    throw badRequest(`${issue.key} is already in ${issue.status}`)
  }
  throw badRequest(
    `${issue.key} (${issue.status ?? 'no status'}) has no transition "${asked}" now. Available: ${available || 'none'}`,
  )
}

/** Runs a checked request against Jira. Throws the AppError to answer with. */
async function execute(
  sessionId: string,
  jira: ProjectJira,
  request: JiraActionRequest,
): Promise<JiraActionResult> {
  const { client } = jira
  switch (request.kind) {
    case 'create': {
      const project = projectForCreate(jira, request.project)
      const types = await callJira(jira, () => client.createMetaIssueTypes(project))
      const type = matchIssueType(types, request.issueType)
      if (!type) throw badRequest(`${project} has no issue type "${request.issueType}"`)
      const fields: Record<string, unknown> = {
        ...commonFields(request),
        project: { key: project },
        issuetype: { id: type.id },
        summary: request.summary,
        description: markdownToAdf(request.description ?? '', { mark: true }),
        ...(request.assignee !== undefined && {
          assignee: (() => {
            const id = resolveAssignee(jira, request.assignee ?? null)
            return id === null ? null : { accountId: id }
          })(),
        }),
        ...(request.parent && { parent: { key: request.parent } }),
      }
      const created = await callJira(jira, () => client.createIssue(fields), { write: true })
      const copy = await refreshCopy(sessionId, jira, created.key)
      return resultFor(jira, created.key, copy.issue, copy.fileId)
    }

    case 'edit': {
      const issue = await fetchIssue(jira, request.key, DETAIL_FIELDS)
      requireInScope(jira, issue.projectKey, issue.key)
      const fields: Record<string, unknown> = {
        ...commonFields(request),
        ...(request.summary !== undefined && { summary: request.summary }),
      }
      if (request.description !== undefined) {
        if (request.descriptionMode === 'replace') {
          if (hasContentMarkdownLoses(issue.description)) {
            throw badRequest(
              `${issue.key}'s description has images, attachments or macros that Markdown cannot ` +
                "carry, and replacing it would delete them. Use descriptionMode 'append', or ask " +
                'the user to make this change in Jira.',
            )
          }
          fields.description = markdownToAdf(request.description, {
            mark: true,
            mentions: mentionsIn(issue.description),
          })
        } else {
          const added = markdownToAdf(request.description, { mark: true })
          const doc: AdfDoc = {
            type: 'doc',
            version: 1,
            content: [...blocksOf(issue.description), ...added.content],
          }
          fields.description = doc
        }
      }
      await callJira(jira, () => client.editIssue(issue.key, fields), { write: true })
      const copy = await refreshCopy(sessionId, jira, issue.key)
      return resultFor(jira, issue.key, copy.issue, copy.fileId, { changed: Object.keys(fields) })
    }

    case 'assign': {
      const issue = await fetchIssue(jira, request.key, ISSUE_FIELDS)
      requireInScope(jira, issue.projectKey, issue.key)
      const accountId = resolveAssignee(jira, request.assignee)
      await callJira(jira, () => client.assignIssue(issue.key, accountId), { write: true })
      const copy = await refreshCopy(sessionId, jira, issue.key)
      return resultFor(jira, issue.key, copy.issue, copy.fileId, {
        assigneeBefore: issue.assignee,
        assigneeAfter: copy.issue ? copy.issue.assignee : null,
      })
    }

    case 'transition': {
      const issue = await fetchIssue(jira, request.key, ISSUE_FIELDS)
      requireInScope(jira, issue.projectKey, issue.key)
      const transitions = await callJira(jira, () => client.getTransitions(issue.key))
      const transition = pickTransition(issue, transitions, request.to)
      const given = request.fields ?? {}
      const missing = transition.fields.filter(
        (f) => f.required && !f.hasDefaultValue && !(f.fieldId in given),
      )
      if (missing.length > 0) {
        const list = missing
          .map((f) => {
            const values = f.allowedValues?.map((v) => v.name).join(', ')
            return `${f.fieldId} (${f.name}${values ? `: one of ${values}` : ''})`
          })
          .join('; ')
        throw badRequest(
          `Moving ${issue.key} through "${transition.name}" needs: ${list}. Pass them in fields, ` +
            'e.g. {"resolution": {"name": "Done"}}.',
        )
      }
      await callJira(jira, () => client.transitionIssue(issue.key, transition.id, request.fields), {
        write: true,
      })
      const copy = await refreshCopy(sessionId, jira, issue.key)
      return resultFor(jira, issue.key, copy.issue, copy.fileId, { fromStatus: issue.status })
    }

    case 'comment': {
      const issue = await fetchIssue(jira, request.key, ISSUE_FIELDS)
      requireInScope(jira, issue.projectKey, issue.key)
      const body = markdownToAdf(request.body, { mark: true })
      const { id } = await callJira(jira, () => client.addComment(issue.key, body), {
        write: true,
      })
      const copy = await refreshCopy(sessionId, jira, issue.key)
      const url = issueUrl(jira.connection.baseUrl, issue.key)
      return resultFor(jira, issue.key, copy.issue, copy.fileId, {
        commentId: id,
        commentUrl: id ? `${url}?focusedCommentId=${encodeURIComponent(id)}` : null,
      })
    }
  }
}

// --- rows -------------------------------------------------------------------------

function describe(request: StoredJiraRequest): string {
  switch (request.kind) {
    case 'open':
      return `opened ${request.key}`
    case 'create':
      return `create a ${request.issueType} in ${request.project ?? 'Jira'}: "${request.summary}"`
    case 'edit':
      return `change ${request.key}`
    case 'assign':
      return `assign ${request.key}`
    case 'transition':
      return `move ${request.key} to ${request.to}`
    case 'comment':
      return `comment on ${request.key}`
  }
}

function toDto(row: ActionRow, note?: string): JiraActionDto {
  return {
    id: row.id,
    sessionId: row.sessionId,
    turnId: row.turnId,
    kind: row.kind,
    state: row.state,
    request: row.request as unknown as Record<string, unknown>,
    result: row.result ?? null,
    context: row.context ?? null,
    error: row.error,
    sentBy: row.sentBy ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    doneAt: row.doneAt?.toISOString() ?? null,
    ...(note && { note }),
  }
}

async function changed(sessionId: string): Promise<void> {
  await publishSessionEvent({ kind: 'jira_actions', sessionId })
}

async function loadAction(sessionId: string, actionId: string): Promise<ActionRow> {
  const [row] = await db
    .select()
    .from(jiraActions)
    .where(and(eq(jiraActions.id, actionId), eq(jiraActions.sessionId, sessionId)))
    .limit(1)
  if (!row) throw notFound('Jira action')
  return row
}

function requireDraft(row: ActionRow): void {
  if (row.state === 'draft') return
  if (row.state === 'done') throw conflict('This draft was already sent')
  if (row.state === 'discarded') throw conflict('This draft was discarded')
  throw conflict('This draft is being sent')
}

/** A stored request, checked again: it is JSON, and could have been written by
 * another version of this code. */
function storedRequest(row: ActionRow): JiraActionRequest {
  const parsed = jiraActionRequestSchema.safeParse(row.request)
  if (!parsed.success)
    throw conflict('This draft can no longer be read; ask the agent for a new one')
  return parsed.data
}

async function guardTurnBudget(sessionId: string, turnId: string | null): Promise<void> {
  if (!turnId) return
  const [row] = await db
    .select({ n: count() })
    .from(jiraActions)
    .where(
      and(
        eq(jiraActions.sessionId, sessionId),
        eq(jiraActions.turnId, turnId),
        ne(jiraActions.kind, 'open'),
      ),
    )
  if ((row?.n ?? 0) >= MAX_CHANGES_PER_TURN) {
    throw tooManyRequests(
      `This turn has already asked for ${MAX_CHANGES_PER_TURN} Jira changes, the most one turn may. ` +
        'Tell the user what is left; they can ask for the rest in a new message.',
    )
  }
}

// --- the operations ---------------------------------------------------------------

export async function listActions(sessionId: string): Promise<JiraActionDto[]> {
  await projectOf(sessionId)
  const rows = await db
    .select()
    .from(jiraActions)
    .where(eq(jiraActions.sessionId, sessionId))
    .orderBy(asc(jiraActions.createdAt), asc(jiraActions.id))
  return rows.map((row) => toDto(row))
}

/**
 * A change the agent (or a person) asks for: stored as a draft, or run now,
 * depending on its kind (isDraftKind). With `draftId`, the draft is revised in
 * place instead.
 */
export async function submitAction(
  sessionId: string,
  input: JiraActionRequest,
  options: { actor: Actor; draftId?: string },
): Promise<JiraActionDto> {
  const projectId = await projectOf(sessionId)
  const jira = await requireProjectJira(projectId)
  requireChanges(jira)

  if (options.draftId) {
    const row = await loadAction(sessionId, options.draftId)
    if (row.kind !== input.kind) {
      throw badRequest(`Draft ${row.id} is a ${row.kind}, not a ${input.kind}`)
    }
    // The agent's own revision is a new version the user has not seen: its
    // card moves under the turn that made it, the one whose reply says so.
    const turn = await openTurn(sessionId)
    return reviseDraft(sessionId, row.id, input, { note: true, turnId: turn?.id, actor: 'agent' })
  }

  const turn = await openTurn(sessionId)
  if (options.actor === 'agent') await guardTurnBudget(sessionId, turn?.id ?? null)
  const { request, context } = await checked(jira, input)

  if (isDraftKind(request)) {
    const [row] = await db
      .insert(jiraActions)
      .values({
        sessionId,
        turnId: turn?.id ?? null,
        kind: request.kind,
        state: 'draft',
        request,
        context,
      })
      .returning()
    if (!row) throw new Error('Insert returned no row')
    await changed(sessionId)
    return toDto(
      row,
      `Saved as draft ${row.id} (${describe(request)}); nothing is in Jira yet. The user sees it ` +
        'under your reply, with Send, Edit and Discard. Tell them it is ready. Send it with ' +
        'send_draft only when they ask you to in a later message; to change it first, call the ' +
        'same tool again with this draftId and only the fields that change.',
    )
  }

  const result = await execute(sessionId, jira, request)
  const now = new Date()
  const [row] = await db
    .insert(jiraActions)
    .values({
      sessionId,
      turnId: turn?.id ?? null,
      kind: request.kind,
      state: 'done',
      request,
      result,
      context,
      sentBy: options.actor,
      doneAt: now,
    })
    .returning()
  if (!row) throw new Error('Insert returned no row')
  await changed(sessionId)
  return toDto(row, `Done: ${describe(request)}. ${result.url}`)
}

/** Replaces a draft's request (the agent revising it, or a person editing it
 * on its card). Checked like a new one. */
export async function reviseDraft(
  sessionId: string,
  actionId: string,
  input: JiraActionRequest,
  options: { note?: boolean; turnId?: string; actor?: Actor } = {},
): Promise<JiraActionDto> {
  const row = await loadAction(sessionId, actionId)
  requireDraft(row)
  if (row.kind !== input.kind) throw badRequest(`This draft is a ${row.kind}, not a ${input.kind}`)
  const jira = await requireProjectJira(await projectOf(sessionId))
  requireChanges(jira)
  const { request, context } = await checked(jira, input)
  if (!isDraftKind(request)) {
    throw badRequest(
      'A draft can only hold a change that waits for the user (create, comment, description)',
    )
  }
  const [updated] = await db
    .update(jiraActions)
    .set({
      request,
      context,
      error: null,
      updatedAt: new Date(),
      ...(options.turnId && { turnId: options.turnId }),
      // A person's edit is news for the agent; the agent's own revision is not,
      // and it is made knowing the draft as it stands.
      ...(options.actor && { newsForAgent: options.actor === 'user' }),
    })
    .where(and(eq(jiraActions.id, row.id), eq(jiraActions.state, 'draft')))
    .returning()
  if (!updated) throw conflict('This draft was sent or discarded meanwhile')
  await changed(sessionId)
  return toDto(
    updated,
    options.note ? `Draft ${updated.id} updated; still waiting for the user.` : undefined,
  )
}

/**
 * Sends a draft to Jira.
 *
 * The agent may only send a draft the user has seen and answered: some prompt
 * must have arrived after the draft last changed (made, revised, or edited on
 * its card), so a version the agent rewrote a moment ago waits for the user like
 * a new one. A person pressing Send has obviously seen it.
 *
 * Claimed atomically (`draft` → `sending`), so two presses, or a press and the
 * agent, cannot both reach Jira. A failure puts it back as a draft with the
 * reason on it, to be fixed and sent again.
 */
export async function sendDraft(
  sessionId: string,
  actionId: string,
  actor: Actor,
): Promise<JiraActionDto> {
  const row = await loadAction(sessionId, actionId)
  requireDraft(row)
  if (actor === 'agent') {
    const [later] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, sessionId),
          eq(messages.type, 'prompt'),
          gt(messages.createdAt, row.updatedAt),
        ),
      )
      .limit(1)
    if (!later) {
      throw forbidden(
        'This draft was made in this turn, and the user has not seen it yet. It waits for them: ' +
          'they press Send, or ask you to send it in a new message.',
      )
    }
  }
  const request = storedRequest(row)
  const jira = await requireProjectJira(await projectOf(sessionId))
  requireChanges(jira)

  const stale = new Date(Date.now() - STALE_SEND_MS)
  const [claimed] = await db
    .update(jiraActions)
    .set({ state: 'sending', updatedAt: new Date() })
    .where(
      and(
        eq(jiraActions.id, row.id),
        or(
          eq(jiraActions.state, 'draft'),
          and(eq(jiraActions.state, 'sending'), lt(jiraActions.updatedAt, stale)),
        ),
      ),
    )
    .returning()
  if (!claimed) throw conflict('This draft is being sent, or was sent or discarded meanwhile')
  await changed(sessionId)

  let result: JiraActionResult
  try {
    result = await execute(sessionId, jira, request)
  } catch (error) {
    const reason = error instanceof AppError ? error.message : 'Sending failed'
    await db
      .update(jiraActions)
      .set({ state: 'draft', error: reason, updatedAt: new Date() })
      .where(eq(jiraActions.id, row.id))
    await changed(sessionId)
    throw error
  }
  const now = new Date()
  const [done] = await db
    .update(jiraActions)
    .set({
      state: 'done',
      result,
      error: null,
      sentBy: actor,
      doneAt: now,
      updatedAt: now,
      // Sent by a person, the agent has to be told; sent by the agent, it
      // knows, and whatever news the draft had is now beside the point.
      newsForAgent: actor === 'user',
    })
    .where(eq(jiraActions.id, row.id))
    .returning()
  await changed(sessionId)
  if (!done) throw new Error('Update returned no row')
  return toDto(done, `Sent: ${describe(request)}. ${result.url}`)
}

export async function discardDraft(
  sessionId: string,
  actionId: string,
  actor: Actor = 'user',
): Promise<JiraActionDto> {
  const row = await loadAction(sessionId, actionId)
  requireDraft(row)
  const [updated] = await db
    .update(jiraActions)
    .set({
      state: 'discarded',
      updatedAt: new Date(),
      ...(actor === 'user' && { newsForAgent: true }),
    })
    .where(and(eq(jiraActions.id, row.id), eq(jiraActions.state, 'draft')))
    .returning()
  if (!updated) throw conflict('This draft was sent or discarded meanwhile')
  await changed(sessionId)
  return toDto(updated, `Draft ${updated.id} discarded.`)
}

/**
 * The agent opening a task: fetched now, its copy kept in the session (shown
 * under the turn, with the same preview as a task a person attached), and its
 * text handed back. Reading is never turned off by the changes setting.
 */
export async function openIssue(sessionId: string, key: string): Promise<OpenJiraIssueResultDto> {
  const projectId = await projectOf(sessionId)
  const jira = await requireProjectJira(projectId)
  const turn = await openTurn(sessionId)
  const stored = await storeIssueCopy(sessionId, jira, key, {
    announcedSeq: await copySeq(sessionId),
  })
  const { issue, markdown, file } = stored
  const result = resultFor(jira, issue.key, issue, file.id)
  const context: JiraActionContext = {
    target: {
      key: issue.key,
      summary: issue.summary,
      status: issue.status,
      statusCategory: issue.statusCategory,
    },
  }

  // One card per task per turn: opening it again updates it.
  const [existing] = turn
    ? await db
        .select({ id: jiraActions.id })
        .from(jiraActions)
        .where(
          and(
            eq(jiraActions.sessionId, sessionId),
            eq(jiraActions.turnId, turn.id),
            eq(jiraActions.kind, 'open'),
            sql`${jiraActions.request}->>'key' = ${issue.key}`,
          ),
        )
        .limit(1)
    : []
  const now = new Date()
  if (existing) {
    await db
      .update(jiraActions)
      .set({ result, context, updatedAt: now, doneAt: now })
      .where(eq(jiraActions.id, existing.id))
  } else {
    await db.insert(jiraActions).values({
      sessionId,
      turnId: turn?.id ?? null,
      kind: 'open',
      state: 'done',
      request: { kind: 'open', key: issue.key },
      result,
      context,
      sentBy: 'agent',
      doneAt: now,
    })
  }
  await changed(sessionId)

  const chars = Array.from(markdown)
  const truncated = chars.length > OPEN_MARKDOWN_CHARS
  return {
    key: issue.key,
    summary: issue.summary,
    status: issue.status,
    url: result.url,
    path: await copyPath(sessionId, file.id),
    markdown: truncated
      ? `${chars.slice(0, OPEN_MARKDOWN_CHARS).join('')}\n\n_[cut here; the whole task is in the file]_`
      : markdown,
    truncated,
  }
}

// --- telling the agent what the person did ------------------------------------------

/** One line of the person's text, for the agent's note. */
const excerpt = (text: string, max = 300): string => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`
}

function newsLine(row: ActionRow): string {
  const what = describe(row.request)
  if (row.state === 'discarded') return `- Discarded draft ${row.id} (${what}).`
  if (row.state === 'done') {
    const r = row.result
    const done =
      row.kind === 'create' && r
        ? `created ${r.key} (${r.url})`
        : r
          ? `done on ${r.key} (${r.commentUrl ?? r.url})`
          : 'done'
    return `- Sent draft ${row.id} (${what}): ${done}.`
  }
  const request = row.request as { body?: unknown; summary?: unknown; description?: unknown }
  const text = [request.summary, request.body ?? request.description]
    .filter((v): v is string => typeof v === 'string' && v !== '')
    .join(' — ')
  return `- Edited draft ${row.id} (${what}); it is still a draft and now reads: "${excerpt(text)}"`
}

/**
 * What a person did to the agent's drafts since it last heard — sent, edited
 * or discarded them from the app — as a note for the start of the next turn,
 * and the rows it covers, now marked as told. The system prompt lists the
 * session's Jira work too, but an agent reads its own conversation as the
 * truth, and its conversation still says "draft"; this is what corrects it.
 * Empty when there is nothing to tell.
 */
export async function takeJiraNews(sessionId: string): Promise<{ note: string; ids: string[] }> {
  const rows = await db
    .update(jiraActions)
    .set({ newsForAgent: false })
    .where(and(eq(jiraActions.sessionId, sessionId), eq(jiraActions.newsForAgent, true)))
    .returning()
  if (rows.length === 0) return { note: '', ids: [] }
  rows.sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
  const note = [
    '[Jira] Since your last reply, the user acted on your Jira drafts in the app:',
    ...rows.map(newsLine),
  ].join('\n')
  return { note, ids: rows.map((r) => r.id) }
}

/** Puts news back for a turn that never got to tell it (interrupted, failed). */
export async function returnJiraNews(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await db.update(jiraActions).set({ newsForAgent: true }).where(inArray(jiraActions.id, ids))
}

/** Where the session's copy is on disk, for the agent to Read. */
async function copyPath(sessionId: string, fileId: string): Promise<string | null> {
  const [row] = await db
    .select({ storedName: sessionFiles.storedName, status: sessionFiles.status })
    .from(sessionFiles)
    .where(eq(sessionFiles.id, fileId))
    .limit(1)
  return row && row.status === 'ready' ? join(sessionUploadsDir(sessionId), row.storedName) : null
}

/** Drafts listed in the agent's prompt at most; more than this waiting is a
 * session that has lost track, and the drafts tool lists them all. */
const PROMPT_DRAFTS = 20

/**
 * What the agent's prompt lists of the session's Jira work, oldest first:
 * every draft still waiting (it is the agent's to send when asked, however
 * long ago it was made), and the latest `limit` of the rest.
 */
export async function recentActions(sessionId: string, limit: number): Promise<ActionRow[]> {
  const notOpen = and(eq(jiraActions.sessionId, sessionId), ne(jiraActions.kind, 'open'))
  const waiting = inArray(jiraActions.state, ['draft', 'sending'])
  const [drafts, rest] = await Promise.all([
    db
      .select()
      .from(jiraActions)
      .where(and(notOpen, waiting))
      .orderBy(sql`${jiraActions.createdAt} desc`)
      .limit(PROMPT_DRAFTS),
    db
      .select()
      .from(jiraActions)
      .where(and(notOpen, not(waiting)))
      .orderBy(sql`${jiraActions.createdAt} desc`)
      .limit(limit),
  ])
  return [...drafts, ...rest].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
  )
}

export type JiraActionRow = ActionRow
export { describe as describeJiraRequest }
