// Runs every database-backed scenario of the agent's Jira work once, against
// the throwaway cluster its parent started, and prints what happened as JSON.
// The assertions live in jira-actions-db.test.ts; see attachments-db-child.ts
// for why this is a child process.
//
// Jira is the fake in tests/jira-fake.ts behind the client's fetch hook. Turns
// are prompt rows with the columns a worker stamps when it claims one, since
// the rules (which turn made a draft, whether the user has written since) are
// read off those.

import { mock } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { and, eq } from 'drizzle-orm'
import { createApp } from '@/app'
import { closeDb, db } from '@/db/client'
import {
  jiraActions,
  jiraConnections,
  messages,
  projects,
  sessionFiles,
  sessions,
  telegramTopics,
  telegramUsers,
} from '@/db/schema'
import { setJiraFetchForTests } from '@/features/jira/client'
import { jiraActionSchema } from '@/features/jira/actions-schema'
import { assertDisposableTestDb } from './disposable-db-guard'
import { createFakeJira, FAKE_EMAIL, FAKE_SITE, FAKE_TOKEN } from './jira-fake'

await assertDisposableTestDb()

// What the routes announce, recorded instead of published: there is no Redis.
const events: { kind: string; sessionId: string }[] = []
const realEvents = await import('@/lib/events')
mock.module(`${new URL('../src', import.meta.url).pathname}/lib/events.ts`, () => ({
  ...realEvents,
  publishSessionEvent: async (event: { kind: string; sessionId: string }) => {
    events.push({ kind: event.kind, sessionId: event.sessionId })
  },
}))
// optionsFor's neighbours that need a repo or the library, which this does not
// set up. Everything Jira-related in it is the real code.
mock.module('@/features/library/service', () => ({ syncProjectPlugin: async () => {} }))
mock.module('@/features/ssh-keys/service', () => ({ keyPathFor: async () => null }))
mock.module('@/lib/git', () => ({
  isGitRepo: async () => false,
  configureRepoSsh: async () => ({ ok: true, stderr: '' }),
}))

const app = createApp()
const fake = createFakeJira()
setJiraFetchForTests(fake.fetch)
const facts: Record<string, unknown> = {}

interface Reply {
  status: number
  json: Record<string, unknown> & { error?: string }
}

async function call(method: string, path: string, body?: unknown): Promise<Reply> {
  const res = await app.request(`/api${path}`, {
    method,
    ...(body !== undefined && {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : {} }
}

const short = (r: Reply) => ({ status: r.status, error: r.json.error ?? null })

async function newProject(name: string): Promise<{ id: string; slug: string }> {
  const slug = `${name}-${randomUUID().slice(0, 8)}`
  const [row] = await db
    .insert(projects)
    .values({ name, slug, source: 'empty', status: 'ready' })
    .returning({ id: projects.id })
  if (!row) throw new Error('no project row')
  return { id: row.id, slug }
}

async function newSession(projectId: string): Promise<string> {
  const [row] = await db
    .insert(sessions)
    .values({ projectId, status: 'running' })
    .returning({ id: sessions.id })
  if (!row) throw new Error('no session row')
  return row.id
}

let seq = 0
/** A prompt whose turn has started and not ended: the running turn. */
async function startTurn(sessionId: string, at = new Date()): Promise<{ id: string; seq: number }> {
  seq += 1
  const [row] = await db
    .insert(messages)
    .values({
      sessionId,
      seq,
      type: 'prompt',
      payload: { text: `turn ${seq}` },
      turnStartedAt: at,
      createdAt: at,
    })
    .returning({ id: messages.id, seq: messages.seq })
  if (!row) throw new Error('no prompt row')
  return row
}

async function endTurn(turnId: string): Promise<void> {
  await db
    .update(messages)
    .set({ turnEndedAt: new Date(), turnOutcome: 'completed' })
    .where(eq(messages.id, turnId))
}

const later = (seconds: number) => new Date(Date.now() + seconds * 1000)

const actionsOf = async (sessionId: string) =>
  ((await call('GET', `/sessions/${sessionId}/jira/actions`)).json.actions ?? []) as Record<
    string,
    unknown
  >[]

/** The text of an ADF tree, flattened, for asserting on what reached Jira. */
function adfText(node: unknown): string {
  if (!node || typeof node !== 'object') return ''
  const n = node as { type?: string; text?: string; content?: unknown[]; attrs?: { id?: string } }
  if (n.type === 'text') return n.text ?? ''
  if (n.type === 'mention') return `<@${n.attrs?.id}>`
  const inner = (n.content ?? []).map(adfText).join(n.type === 'doc' ? '\n' : '')
  return inner
}

const markCount = (adf: unknown) => adfText(adf).split('— Agentoo').length - 1

async function main() {
  // --- setup: a connection, a project working in AB, a session -----------------
  const connection = await call('POST', '/jira/connections', {
    baseUrl: FAKE_SITE,
    email: FAKE_EMAIL,
    apiToken: FAKE_TOKEN,
  })
  if (connection.status !== 201) throw new Error(`connection: ${JSON.stringify(connection.json)}`)
  const connectionId = String(connection.json.id)
  const project = await newProject('agent-jira')
  const put = await call('PUT', `/projects/${project.id}/jira`, {
    connectionId,
    projectKeys: ['AB'],
    defaultJql: null,
  })
  const session = await newSession(project.id)

  // --- settings ----------------------------------------------------------------
  {
    const defaults = put.json
    const withAgent = await call('PUT', `/projects/${project.id}/jira`, {
      connectionId,
      projectKeys: ['AB'],
      defaultJql: null,
      agentChanges: false,
      agentInstructions: '  Backend bugs: type Bug, component Backend.  ',
    })
    // An older client that knows nothing of the agent settings leaves them alone.
    const olderClient = await call('PUT', `/projects/${project.id}/jira`, {
      connectionId,
      projectKeys: ['AB'],
      defaultJql: null,
    })
    const tooLong = await call('PUT', `/projects/${project.id}/jira`, {
      connectionId,
      projectKeys: ['AB'],
      agentInstructions: 'x'.repeat(4001),
    })
    facts.settings = {
      defaults: { agentChanges: defaults.agentChanges, agentInstructions: defaults.agentInstructions },
      withAgent: {
        agentChanges: withAgent.json.agentChanges,
        agentInstructions: withAgent.json.agentInstructions,
      },
      olderClient: {
        agentChanges: olderClient.json.agentChanges,
        agentInstructions: olderClient.json.agentInstructions,
      },
      tooLong: tooLong.status,
    }
  }

  // Changes off (from the step above): reads work, changes are refused.
  {
    const turn = await startTurn(session)
    const opened = await call('POST', `/sessions/${session}/jira/open`, { key: 'AB-1' })
    const refused = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'transition', key: 'AB-1', to: 'Ready for QA' },
      actor: 'agent',
    })
    facts.changesOff = { open: opened.status, change: short(refused), status: fake.issues.get('AB-1')?.status }
    await endTurn(turn.id)
    await db.delete(jiraActions).where(eq(jiraActions.sessionId, session))
    await call('PUT', `/projects/${project.id}/jira`, {
      connectionId,
      projectKeys: ['AB'],
      defaultJql: null,
      agentChanges: true,
    })
  }

  // --- opening a task ----------------------------------------------------------
  const t1 = await startTurn(session)
  {
    events.length = 0
    const opened = await call('POST', `/sessions/${session}/jira/open`, { key: 'ab-1' })
    const again = await call('POST', `/sessions/${session}/jira/open`, { key: 'AB-1' })
    const outside = await call('POST', `/sessions/${session}/jira/open`, { key: 'CD-12' })
    const missing = await call('POST', `/sessions/${session}/jira/open`, { key: 'AB-999' })
    const rows = await db.select().from(sessionFiles).where(eq(sessionFiles.sessionId, session))
    const files = (await call('GET', `/sessions/${session}/files`)).json.files as {
      originalFilename: string
      waiting: boolean
    }[]
    const actions = await actionsOf(session)
    const onDisk = opened.json.path ? await readFile(String(opened.json.path), 'utf8') : null
    facts.open = {
      status: opened.status,
      body: {
        key: opened.json.key,
        summary: opened.json.summary,
        status: opened.json.status,
        url: opened.json.url,
        truncated: opened.json.truncated,
        startsWith: String(opened.json.markdown).slice(0, 40),
      },
      pathMatchesFile: onDisk === opened.json.markdown,
      again: again.status,
      outside: outside.status,
      missing: missing.status,
      files: rows.map((r) => ({
        name: r.originalFilename,
        announcedSeq: r.announcedSeq,
        origin: (r.origin as { key?: string } | null)?.key ?? null,
      })),
      waiting: files.map((f) => [f.originalFilename, f.waiting]),
      actions: actions.map((a) => ({
        kind: a.kind,
        state: a.state,
        turnId: a.turnId,
        key: (a.result as { key?: string } | null)?.key,
        fileId: (a.result as { fileId?: string } | null)?.fileId ?? null,
        valid: jiraActionSchema.safeParse(a).success,
      })),
      t1: { id: t1.id, seq: t1.seq },
      events: events.filter((e) => e.kind === 'jira_actions').length,
    }
  }

  // --- reads for the agent -------------------------------------------------------
  {
    const people = await call('GET', `/sessions/${session}/jira/people?query=maks`)
    const peopleByIssue = await call('GET', `/sessions/${session}/jira/people?query=ann&issueKey=AB-1`)
    const types = await call('GET', `/sessions/${session}/jira/create-options`)
    const bugFields = await call('GET', `/sessions/${session}/jira/create-options?issueType=bug`)
    const noType = await call('GET', `/sessions/${session}/jira/create-options?issueType=Epic`)
    const outsideTypes = await call('GET', `/sessions/${session}/jira/create-options?project=CD`)
    const transitions = await call('GET', `/sessions/${session}/jira/transitions?key=AB-1`)
    fake.requests.length = 0
    const jql = await call(
      'GET',
      `/sessions/${session}/jira/search?jql=${encodeURIComponent('labels = auth')}&limit=5`,
    )
    const jqlSent = fake.requests.find((r) => r.url.endsWith('/search/jql'))?.body?.jql
    const orderBy = await call(
      'GET',
      `/sessions/${session}/jira/search?jql=${encodeURIComponent('labels = auth ORDER BY created')}`,
    )
    const escape = await call(
      'GET',
      `/sessions/${session}/jira/search?jql=${encodeURIComponent('labels = auth) OR (project = HR')}`,
    )
    const words = await call('GET', `/sessions/${session}/jira/search?q=login`)
    facts.reads = {
      people: { status: people.status, body: people.json },
      peopleByIssue: (peopleByIssue.json.people as { accountId: string }[]).map((p) => p.accountId),
      types: types.json,
      bugFields: {
        status: bugFields.status,
        issueType: bugFields.json.issueType,
        fields: (bugFields.json.fields as { fieldId: string; required: boolean; allowedValues: string[] | null }[]).map(
          (f) => [f.fieldId, f.required, f.allowedValues],
        ),
      },
      noType: short(noType),
      outsideTypes: short(outsideTypes),
      transitions: transitions.json,
      jql: { status: jql.status, keys: (jql.json.issues as { key: string }[]).map((i) => i.key), sent: jqlSent },
      orderBy: orderBy.status,
      escape: escape.status,
      words: { status: words.status, count: (words.json.issues as unknown[]).length },
    }
  }

  // --- creating a task: a draft first ---------------------------------------------
  {
    fake.requests.length = 0
    const draft = await call('POST', `/sessions/${session}/jira/actions`, {
      request: {
        kind: 'create',
        issueType: 'bug',
        summary: 'Saving a profile crashes',
        description: '## Steps\n\n1. Open the profile\n2. Save\n\nAsk [~accountid:acct-4].',
        assignee: 'acct-2',
        priority: 'High',
        labels: ['be bug', 'crash'],
        components: ['Backend'],
      },
      actor: 'agent',
    })
    const draftId = String(draft.json.id)
    const createdBeforeSend = fake.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/rest/api/3/issue')).length
    const badType = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'create', issueType: 'Epic', summary: 'x' },
      actor: 'agent',
    })
    const outside = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'create', project: 'CD', issueType: 'Task', summary: 'x' },
      actor: 'agent',
    })
    // The agent may not send what it drafted in the same turn.
    const agentSameTurn = await call('POST', `/sessions/${session}/jira/actions/${draftId}/send`, {
      actor: 'agent',
    })
    // A person presses Send.
    const sent = await call('POST', `/sessions/${session}/jira/actions/${draftId}/send`, { actor: 'user' })
    const sentAgain = await call('POST', `/sessions/${session}/jira/actions/${draftId}/send`, { actor: 'user' })
    const createdKey = String((sent.json.result as { key?: string } | null)?.key)
    const created = fake.issues.get(createdKey)
    const copy = await db
      .select()
      .from(sessionFiles)
      .where(and(eq(sessionFiles.sessionId, session), eq(sessionFiles.originalFilename, `${createdKey}.md`)))
    facts.create = {
      draft: {
        status: draft.status,
        state: draft.json.state,
        kind: draft.json.kind,
        project: (draft.json.request as { project?: string }).project,
        turnId: draft.json.turnId,
        note: String(draft.json.note ?? ''),
        sentBy: draft.json.sentBy,
        context: draft.json.context,
        valid: jiraActionSchema.safeParse(draft.json).success,
      },
      createdBeforeSend,
      badType: short(badType),
      outside: short(outside),
      agentSameTurn: short(agentSameTurn),
      sent: {
        status: sent.status,
        state: sent.json.state,
        sentBy: sent.json.sentBy,
        result: sent.json.result,
        error: sent.json.error,
      },
      sentAgain: short(sentAgain),
      createdKey,
      issue: created && {
        summary: created.summary,
        issueType: created.issueType,
        assignee: created.assignee,
        priority: created.priority,
        labels: created.labels,
        components: created.components,
        text: adfText(created.description),
        marks: markCount(created.description),
      },
      copy: copy.map((r) => ({ announcedSeq: r.announcedSeq, origin: (r.origin as { key?: string }).key })),
    }
  }

  // --- comments: revise, discard, and the agent sending after the user wrote ------
  let commentDraftId = ''
  {
    const first = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'comment', key: 'AB-1', body: 'Fixed in the encoder.' },
      actor: 'agent',
    })
    commentDraftId = String(first.json.id)
    const revised = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'comment', key: 'AB-1', body: 'Fixed in the encoder; see PR #12.' },
      actor: 'agent',
      draftId: commentDraftId,
    })
    const wrongKind = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'transition', key: 'AB-1', to: 'Done' },
      actor: 'agent',
      draftId: commentDraftId,
    })
    // A person edits it on its card.
    const edited = await call('PUT', `/sessions/${session}/jira/actions/${commentDraftId}`, {
      request: { kind: 'comment', key: 'AB-1', body: 'Fixed in the encoder; see PR #12. Thanks Bo!' },
    })
    const toDiscard = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'comment', key: 'AB-2', body: 'Not needed.' },
      actor: 'agent',
    })
    const discarded = await call('POST', `/sessions/${session}/jira/actions/${toDiscard.json.id}/discard`)
    const sendDiscarded = await call('POST', `/sessions/${session}/jira/actions/${toDiscard.json.id}/send`, {
      actor: 'user',
    })

    // The turn ends; the user writes "send it"; the next turn's agent may send.
    await endTurn(t1.id)
    const t2 = await startTurn(session, later(2))
    const commentsBefore = fake.issues.get('AB-1')?.comments?.length ?? 0
    const agentSends = await call('POST', `/sessions/${session}/jira/actions/${commentDraftId}/send`, {
      actor: 'agent',
    })
    const posted = fake.issues.get('AB-1')?.comments?.at(-1)
    facts.comment = {
      first: { status: first.status, state: first.json.state, context: first.json.context },
      revised: { status: revised.status, id: revised.json.id, body: (revised.json.request as { body: string }).body },
      wrongKind: short(wrongKind),
      edited: { status: edited.status, body: (edited.json.request as { body: string }).body },
      discarded: { status: discarded.status, state: discarded.json.state },
      sendDiscarded: short(sendDiscarded),
      agentSends: {
        status: agentSends.status,
        state: agentSends.json.state,
        sentBy: agentSends.json.sentBy,
        commentUrl: (agentSends.json.result as { commentUrl?: string } | null)?.commentUrl ?? null,
      },
      added: (fake.issues.get('AB-1')?.comments?.length ?? 0) - commentsBefore,
      postedText: adfText(posted?.body),
      postedMarks: markCount(posted?.body),
      t2: t2.id,
    }

    // --- moving and assigning: at once ------------------------------------------
    const moved = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'transition', key: 'AB-1', to: 'ready for qa' },
      actor: 'agent',
    })
    const nowhere = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'transition', key: 'AB-1', to: 'Shipped' },
      actor: 'agent',
    })
    const same = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'transition', key: 'AB-1', to: 'Ready for QA' },
      actor: 'agent',
    })
    const needsResolution = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'transition', key: 'AB-2', to: 'Done' },
      actor: 'agent',
    })
    const withResolution = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'transition', key: 'AB-2', to: 'Done', fields: { resolution: { name: 'Done' } } },
      actor: 'agent',
    })
    fake.behaviour.forbidTransitions = true
    const forbidden = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'transition', key: 'AB-10', to: 'Start' },
      actor: 'agent',
    })
    fake.behaviour.forbidTransitions = false
    const [connectionRow] = await db
      .select({ lastError: jiraConnections.lastError })
      .from(jiraConnections)
      .where(eq(jiraConnections.id, connectionId))
    const outsideMove = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'transition', key: 'CD-12', to: 'Start' },
      actor: 'agent',
    })
    const assignMe = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'assign', key: 'AB-2', assignee: 'me' },
      actor: 'agent',
    })
    const assignMaksym = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'assign', key: 'AB-2', assignee: 'acct-2' },
      actor: 'agent',
    })
    const nobodyKnown = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'assign', key: 'AB-2', assignee: 'acct-404' },
      actor: 'agent',
    })
    const unassign = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'assign', key: 'AB-2', assignee: null },
      actor: 'agent',
    })
    const result = (r: Reply) => r.json.result as Record<string, unknown> | null
    facts.direct = {
      moved: {
        status: moved.status,
        state: moved.json.state,
        from: result(moved)?.fromStatus,
        to: result(moved)?.status,
        turnId: moved.json.turnId,
      },
      fakeStatus: fake.issues.get('AB-1')?.status,
      nowhere: short(nowhere),
      same: short(same),
      needsResolution: short(needsResolution),
      withResolution: { status: withResolution.status, to: result(withResolution)?.status },
      forbidden: short(forbidden),
      connectionLastError: connectionRow?.lastError ?? null,
      outsideMove: short(outsideMove),
      assignMe: { status: assignMe.status, before: result(assignMe)?.assigneeBefore, after: result(assignMe)?.assigneeAfter },
      assignMaksym: {
        status: assignMaksym.status,
        after: result(assignMaksym)?.assigneeAfter,
        context: assignMaksym.json.context,
      },
      nobodyKnown: short(nobodyKnown),
      unassign: { status: unassign.status, after: result(unassign)?.assigneeAfter },
      fakeAssignee: fake.issues.get('AB-2')?.assignee ?? null,
    }

    // --- editing ------------------------------------------------------------------
    const summaryOnly = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'edit', key: 'AB-10', summary: 'Generated task ten, renamed', labels: ['two words'] },
      actor: 'agent',
    })
    const append = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'edit', key: 'AB-10', description: 'Root cause: the cache.' },
      actor: 'agent',
    })
    const appendSent = await call('POST', `/sessions/${session}/jira/actions/${append.json.id}/send`, {
      actor: 'user',
    })
    const appendAgain = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'edit', key: 'AB-10', description: 'Fixed in PR #13.' },
      actor: 'agent',
    })
    await call('POST', `/sessions/${session}/jira/actions/${appendAgain.json.id}/send`, { actor: 'user' })
    const afterAppends = fake.issues.get('AB-10')?.description

    const withMedia = fake.issues.get('AB-11')
    if (withMedia) {
      withMedia.description = {
        type: 'doc',
        version: 1,
        content: [{ type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'm1', type: 'file' } }] }],
      }
    }
    const replaceDraft = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'edit', key: 'AB-11', description: 'All new.', descriptionMode: 'replace' },
      actor: 'agent',
    })
    const replaceSend = await call('POST', `/sessions/${session}/jira/actions/${replaceDraft.json.id}/send`, {
      actor: 'user',
    })
    const replaceRow = await call('GET', `/sessions/${session}/jira/actions`)
    const failedDraft = (replaceRow.json.actions as Record<string, unknown>[]).find(
      (a) => a.id === replaceDraft.json.id,
    )
    const fieldRefused = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'edit', key: 'AB-12', fields: { customfield_99999: 1 } },
      actor: 'agent',
    })
    facts.edit = {
      summaryOnly: {
        status: summaryOnly.status,
        state: summaryOnly.json.state,
        changed: (summaryOnly.json.result as { changed?: string[] } | null)?.changed,
        fakeSummary: fake.issues.get('AB-10')?.summary,
        fakeLabels: fake.issues.get('AB-10')?.labels,
      },
      append: { state: append.json.state, sent: appendSent.status },
      afterAppends: { text: adfText(afterAppends), marks: markCount(afterAppends) },
      replace: {
        draft: replaceDraft.status,
        send: short(replaceSend),
        stillDraft: failedDraft?.state,
        error: failedDraft?.error ?? null,
      },
      fieldRefused: short(fieldRefused),
    }

    // --- two sends of one draft at once: one reaches Jira -----------------------
    const race = await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'create', issueType: 'Task', summary: 'Pressed twice' },
      actor: 'agent',
    })
    const issuesBefore = fake.issues.size
    const [one, two] = await Promise.all([
      call('POST', `/sessions/${session}/jira/actions/${race.json.id}/send`, { actor: 'user' }),
      call('POST', `/sessions/${session}/jira/actions/${race.json.id}/send`, { actor: 'user' }),
    ])
    facts.race = {
      statuses: [one.status, two.status].sort(),
      created: fake.issues.size - issuesBefore,
    }

    // A draft left waiting, for the prompt below to list.
    await call('POST', `/sessions/${session}/jira/actions`, {
      request: { kind: 'comment', key: 'AB-2', body: 'Closed as part of the login fix.' },
      actor: 'agent',
    })
    await endTurn(t2.id)
  }

  // --- what the next turn is told about the person's own sends, edits and discards ----
  {
    const { takeJiraNews, returnJiraNews } = await import('@/features/jira/actions')
    const news = await takeJiraNews(session)
    const again = await takeJiraNews(session)
    await returnJiraNews(news.ids)
    const restored = await takeJiraNews(session)
    facts.news = {
      note: news.note,
      count: news.ids.length,
      again: again.note,
      restored: restored.ids.length,
    }
  }

  // --- a revised draft waits for the user like a new one ------------------------------
  // In a session of its own, with prompts at real times: the main session's
  // turns are stamped ahead of the clock.
  {
    const fresh = await newSession(project.id)
    const first = await startTurn(fresh)
    const made = await call('POST', `/sessions/${fresh}/jira/actions`, {
      request: { kind: 'comment', key: 'AB-1', body: 'First version.' },
      actor: 'agent',
    })
    await endTurn(first.id)
    await Bun.sleep(20)
    const second = await startTurn(fresh)
    await Bun.sleep(20)
    // The user answered; the agent rewrites the draft in this turn, then tries to send it.
    const revised = await call('POST', `/sessions/${fresh}/jira/actions`, {
      request: { kind: 'comment', key: 'AB-1', body: 'Second version.' },
      actor: 'agent',
      draftId: made.json.id,
    })
    const sameTurn = await call('POST', `/sessions/${fresh}/jira/actions/${made.json.id}/send`, {
      actor: 'agent',
    })
    await endTurn(second.id)
    await Bun.sleep(20)
    const third = await startTurn(fresh)
    const nextTurn = await call('POST', `/sessions/${fresh}/jira/actions/${made.json.id}/send`, {
      actor: 'agent',
    })
    facts.revisedWaits = {
      madeTurn: made.json.turnId,
      first: first.id,
      revisedTurn: revised.json.turnId,
      second: second.id,
      sameTurn: short(sameTurn),
      nextTurn: nextTurn.status,
      third: third.id,
    }
  }

  // --- the Telegram bot's cards of the drafts (features/telegram/jira-cards-store.ts) ---
  {
    const store = await import('@/features/telegram/jira-cards-store')
    const cardSession = await newSession(project.id)
    const otherSession = await newSession(project.id)
    const turn = await startTurn(cardSession)
    const draft = await call('POST', `/sessions/${cardSession}/jira/actions`, {
      request: { kind: 'comment', key: 'AB-1', body: 'For the card.' },
      actor: 'agent',
    })
    const draftId = String(draft.json.id)
    const chat = 777_001
    await db.insert(telegramUsers).values({ telegramUserId: chat })
    const [topic] = await db
      .insert(telegramTopics)
      .values({ chatId: chat, messageThreadId: 31, sessionId: cardSession, lastRelayedSeq: 0 })
      .returning({ id: telegramTopics.id })
    const [otherTopic] = await db
      .insert(telegramTopics)
      .values({ chatId: chat, messageThreadId: 32, sessionId: otherSession, lastRelayedSeq: 0 })
      .returning({ id: telegramTopics.id })
    if (!topic || !otherTopic) throw new Error('no topic rows')

    const first = await store.placeCard({
      topicId: topic.id,
      actionId: draftId,
      turnId: turn.id,
      messageId: 500,
      shown: 'v1',
    })
    const listed = await store.cardsForSession(cardSession)
    const elsewhere = await store.cardsForSession(otherSession)
    // Posted again under a later turn: the row moves to the new message.
    const later = await startTurn(cardSession)
    const moved = await store.placeCard({
      topicId: topic.id,
      actionId: draftId,
      turnId: later.id,
      messageId: 600,
      shown: 'v2',
    })
    await store.setCardShown(listed[0]?.id ?? '', 'v3')
    const afterMove = await store.cardsForSession(cardSession)
    await store.dropCard(afterMove[0]?.id ?? '')
    const afterDrop = await store.cardsForSession(cardSession)
    // A draft that goes takes its cards with it.
    await store.placeCard({ topicId: topic.id, actionId: draftId, turnId: later.id, messageId: 700, shown: 'v4' })
    await db.delete(jiraActions).where(eq(jiraActions.id, draftId))
    const afterActionDeleted = await store.cardsForSession(cardSession)
    facts.cards = {
      first,
      listed: listed.map((c) => ({
        chatId: c.chatId,
        thread: c.messageThreadId,
        actionId: c.actionId,
        turnId: c.turnId,
        messageId: c.messageId,
        shown: c.shown,
      })),
      elsewhere: elsewhere.length,
      moved,
      afterMove: afterMove.map((c) => ({ messageId: c.messageId, turnId: c.turnId, shown: c.shown })),
      afterDrop: afterDrop.length,
      afterActionDeleted: afterActionDeleted.length,
      draftId,
      turn: turn.id,
      later: later.id,
    }
  }

  // --- the turn's budget, in a session of its own ----------------------------------
  {
    const busy = await newSession(project.id)
    const turn = await startTurn(busy)
    await db.insert(jiraActions).values(
      Array.from({ length: 30 }, () => ({
        sessionId: busy,
        turnId: turn.id,
        kind: 'assign' as const,
        state: 'done' as const,
        request: { kind: 'assign' as const, key: 'AB-1', assignee: null },
      })),
    )
    const overBudget = await call('POST', `/sessions/${busy}/jira/actions`, {
      request: { kind: 'assign', key: 'AB-1', assignee: null },
      actor: 'agent',
    })
    // Opening tasks is not a change, and a person is not held to it either.
    const openPastBudget = await call('POST', `/sessions/${busy}/jira/open`, { key: 'AB-1' })
    const userPastBudget = await call('POST', `/sessions/${busy}/jira/actions`, {
      request: { kind: 'assign', key: 'AB-1', assignee: null },
      actor: 'user',
    })
    facts.budget = {
      agent: short(overBudget),
      open: openPastBudget.status,
      user: userPastBudget.status,
    }
  }

  // --- permissions on the settings page ----------------------------------------------
  {
    await call('PUT', `/projects/${project.id}/jira`, {
      connectionId,
      projectKeys: ['AB', 'CD', 'ZZ'],
      defaultJql: null,
    })
    const permissions = await call('GET', `/projects/${project.id}/jira/permissions`)
    await call('PUT', `/projects/${project.id}/jira`, { connectionId, projectKeys: [], defaultJql: null })
    const anyProject = await call('GET', `/projects/${project.id}/jira/permissions`)
    await call('PUT', `/projects/${project.id}/jira`, {
      connectionId,
      projectKeys: ['AB'],
      defaultJql: null,
      agentInstructions: 'Write tasks in English. Backend bugs: type Bug, component Backend.',
    })
    facts.permissions = { scoped: permissions.json, any: anyProject.json }
  }

  // --- what a turn is given: the tools and the prompt -----------------------------------
  {
    const { optionsFor } = await import('@/features/sessions/runner-options')
    const { jiraPromptBlock, sessionJira } = await import('@/features/jira/agent-prompt')
    const [sessionRow] = await db.select().from(sessions).where(eq(sessions.id, session))
    if (!sessionRow) throw new Error('no session')
    const code = await optionsFor(sessionRow, project.slug, new AbortController(), null, 'code')
    const qa = await optionsFor(sessionRow, project.slug, new AbortController(), null, 'qa')
    const jira = await sessionJira(project.id)
    const block = jira ? await jiraPromptBlock(session, jira) : ''

    const bare = await newProject('no-jira')
    const bareSession = await newSession(bare.id)
    const [bareRow] = await db.select().from(sessions).where(eq(sessions.id, bareSession))
    const bareOptions = bareRow
      ? await optionsFor(bareRow, bare.slug, new AbortController(), null, 'qa')
      : null

    await call('PUT', `/projects/${project.id}/jira`, {
      connectionId,
      projectKeys: ['AB'],
      defaultJql: null,
      agentChanges: false,
    })
    const offJira = await sessionJira(project.id)
    const offBlock = offJira ? await jiraPromptBlock(session, offJira) : ''

    const server = (code.mcpServers as Record<string, Record<string, unknown>> | undefined)?.['agentoo-jira']
    const qaServer = (qa.mcpServers as Record<string, Record<string, unknown>> | undefined)?.['agentoo-jira']
    facts.turn = {
      server: server && {
        type: server.type,
        command: server.command,
        args: server.args,
        env: server.env,
      },
      qaTools: (qaServer?.env as Record<string, string> | undefined)?.AGENTOO_JIRA_TOOLS,
      qaAllowed: qa.allowedTools,
      codeAllowed: code.allowedTools ?? null,
      bareServers: bareOptions?.mcpServers ? Object.keys(bareOptions.mcpServers) : [],
      bareAllowed: bareOptions?.allowedTools,
      block,
      offBlock,
      execPath: process.execPath,
      sessionId: session,
    }
  }
}

try {
  await main()
  console.log(`__FACTS__${JSON.stringify(facts)}`)
  await closeDb()
  process.exit(0)
} catch (error) {
  console.log(`__ERROR__${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  process.exit(1)
}
