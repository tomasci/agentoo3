// Runs every database-backed Jira scenario once, against the throwaway cluster
// its parent started, and prints what happened as JSON. The assertions live in
// jira-db.test.ts; see attachments-db-child.ts for why this is a child process.
//
// Jira is a fake (tests/jira-fake.ts) behind the client's fetch hook, so nothing
// here leaves the process, except one scenario that serves the same fake on a
// local port to run the real `fetch` through the real client.

import { mock } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { createApp } from '@/app'
import { closeDb, db } from '@/db/client'
import {
  jiraConnections,
  messageFiles,
  messages,
  projectJira,
  projects,
  sessionFiles,
  sessions,
} from '@/db/schema'
import { jiraStatusCategorySchema, sessionFileSchema } from '@/features/attachments/schema'
import { getFileText } from '@/features/attachments/service'
import { setJiraFetchForTests } from '@/features/jira/client'
import {
  jiraConnectionListSchema,
  jiraConnectionSchema,
  jiraIssueDetailSchema,
  jiraIssueListSchema,
  projectJiraSchema,
} from '@/features/jira/schema'
import { listMessages, requireSomethingToSend } from '@/features/sessions/service'
import { attachmentsManifestPath, sessionUploadsDir } from '@/lib/paths'
import { assertDisposableTestDb } from './disposable-db-guard'
import { createFakeJira, FAKE_CLOUD_ID, FAKE_EMAIL, FAKE_SITE, FAKE_TOKEN } from './jira-fake'

// Before anything below can reach DATABASE_URL: refuse to run unless it is a
// throwaway cluster from pg-cluster.ts (see disposable-db-guard.ts).
await assertDisposableTestDb()

// Nothing here listens to the event bus, and this child runs against a Redis that
// is not there: each publish a file operation makes (`files`, see
// attachments/service.ts) would wait out the connection's retries, seconds apiece.
// Registered after the static imports, which bun's mock.module covers (it updates
// an already-imported module in place).
const realEvents = await import('@/lib/events')
mock.module(`${new URL('../src', import.meta.url).pathname}/lib/events.ts`, () => ({
  ...realEvents,
  publishSessionEvent: async () => {},
}))

const app = createApp()
const fake = createFakeJira()
setJiraFetchForTests(fake.fetch)
const facts: Record<string, unknown> = {}

// --- plumbing --------------------------------------------------------------------

interface Reply {
  status: number
  text: string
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
  let json: Reply['json'] = {}
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    // Not JSON (a 204, say): `text` is what there is.
  }
  return { status: res.status, text, json }
}

const leaksToken = (...replies: Reply[]) =>
  replies.some(
    (r) =>
      r.text.includes(FAKE_TOKEN) ||
      r.text.toLowerCase().includes('apitoken') ||
      r.text.includes('api_token'),
  )

async function newProject(name: string): Promise<string> {
  const [row] = await db
    .insert(projects)
    .values({ name, slug: `${name}-${randomUUID().slice(0, 8)}`, source: 'empty', status: 'ready' })
    .returning({ id: projects.id })
  if (!row) throw new Error('no project row')
  return row.id
}

async function newSession(projectId: string): Promise<string> {
  const [row] = await db
    .insert(sessions)
    .values({ projectId, status: 'idle' })
    .returning({ id: sessions.id })
  if (!row) throw new Error('no session row')
  return row.id
}

const rowsFor = (sessionId: string) =>
  db.select().from(sessionFiles).where(eq(sessionFiles.sessionId, sessionId))

const blobsIn = async (sessionId: string) =>
  (await readdir(sessionUploadsDir(sessionId)).catch(() => [] as string[])).filter(
    (n) => !n.startsWith('.tmp-') && n !== 'ATTACHMENTS.md',
  )

const upload = async (sessionId: string, filename: string, body: string | Uint8Array) => {
  const form = new FormData()
  form.set('file', new File([body], filename))
  const res = await app.request(`/api/sessions/${sessionId}/files`, { method: 'POST', body: form })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

const keysOf = (value: unknown) => Object.keys(value as object).sort()

/** The per-session file limit the parent starts this process with. */
const FILE_LIMIT = Number(process.env.ATTACHMENTS_SESSION_MAX_FILES)

async function main() {
  const projectId = await newProject('jira-demo')
  const bareProjectId = await newProject('no-jira')

  // --- connections ---------------------------------------------------------------
  {
    const emptyList = await call('GET', '/jira/connections')

    // A token Jira refuses: nothing is stored, and the refusal is in our words.
    fake.behaviour.acceptedToken = 'some-other-token'
    const refused = await call('POST', '/jira/connections', {
      baseUrl: 'acme.atlassian.net',
      email: FAKE_EMAIL,
      apiToken: FAKE_TOKEN,
    })
    const listAfterRefusal = await call('GET', '/jira/connections')
    fake.reset()

    // Jira unreachable.
    fake.behaviour.down = true
    const unreachable = await call('POST', '/jira/connections', {
      baseUrl: FAKE_SITE,
      email: FAKE_EMAIL,
      apiToken: FAKE_TOKEN,
    })
    fake.reset()

    const badUrl = await call('POST', '/jira/connections', {
      baseUrl: 'ftp://acme.atlassian.net',
      email: FAKE_EMAIL,
      apiToken: FAKE_TOKEN,
    })
    const credsInUrl = await call('POST', '/jira/connections', {
      baseUrl: 'https://u:p@acme.atlassian.net',
      email: FAKE_EMAIL,
      apiToken: FAKE_TOKEN,
    })
    const missingToken = await call('POST', '/jira/connections', {
      baseUrl: FAKE_SITE,
      email: FAKE_EMAIL,
    })

    // The ordinary case: a classic token on the site, with a path pasted after it.
    fake.requests.length = 0
    const created = await call('POST', '/jira/connections', {
      baseUrl: 'acme.atlassian.net/jira/software/projects/AB/boards/1',
      email: FAKE_EMAIL,
      apiToken: FAKE_TOKEN,
    })
    const createdId = String(created.json.id)
    const [createdRow] = await db
      .select()
      .from(jiraConnections)
      .where(eq(jiraConnections.id, createdId))

    // A scoped token: refused by the site, accepted by the gateway.
    fake.behaviour.tokenWorksOn = 'scoped'
    fake.requests.length = 0
    const scoped = await call('POST', '/jira/connections', {
      name: 'Scoped',
      baseUrl: FAKE_SITE,
      email: FAKE_EMAIL,
      apiToken: FAKE_TOKEN,
    })
    const scopedRequests = fake.requests.map((r) => ({
      url: r.url,
      hasAuth: r.authorization !== null,
    }))
    const [scopedRow] = await db
      .select()
      .from(jiraConnections)
      .where(eq(jiraConnections.id, String(scoped.json.id)))
    fake.reset()

    const list = await call('GET', '/jira/connections')

    // Renaming alone never contacts Jira.
    fake.requests.length = 0
    const renamed = await call('PATCH', `/jira/connections/${createdId}`, { name: 'Acme prod' })
    const renameRequests = fake.requests.length

    // A new token is checked before it is saved.
    fake.behaviour.acceptedToken = 'brand-new-token'
    const badChange = await call('PATCH', `/jira/connections/${createdId}`, {
      apiToken: 'wrong-new-token',
    })
    const [afterBadChange] = await db
      .select()
      .from(jiraConnections)
      .where(eq(jiraConnections.id, createdId))
    const goodChange = await call('PATCH', `/jira/connections/${createdId}`, {
      apiToken: 'brand-new-token',
    })
    const [afterGoodChange] = await db
      .select()
      .from(jiraConnections)
      .where(eq(jiraConnections.id, createdId))
    fake.reset()
    fake.behaviour.acceptedToken = FAKE_TOKEN
    // Put the original token back so the rest of the scenarios use it.
    const restored = await call('PATCH', `/jira/connections/${createdId}`, {
      apiToken: FAKE_TOKEN,
    })
    const emptyPatch = await call('PATCH', `/jira/connections/${createdId}`, {})
    const patchUnknown = await call('PATCH', `/jira/connections/${randomUUID()}`, { name: 'x' })
    const sameAgain = await call('PATCH', `/jira/connections/${createdId}`, { email: FAKE_EMAIL })

    // verify: 200 whatever Jira says.
    const verifiedOk = await call('POST', `/jira/connections/${createdId}/verify`)
    fake.behaviour.acceptedToken = 'rotated-away'
    const verifiedBad = await call('POST', `/jira/connections/${createdId}/verify`)
    const listWithError = await call('GET', '/jira/connections')
    fake.behaviour.down = true
    const verifiedDown = await call('POST', `/jira/connections/${createdId}/verify`)
    fake.reset()
    const verifiedAgain = await call('POST', `/jira/connections/${createdId}/verify`)
    const verifyUnknown = await call('POST', `/jira/connections/${randomUUID()}/verify`)

    facts.connections = {
      emptyList: { status: emptyList.status, body: emptyList.json },
      refused: { status: refused.status, error: refused.json.error },
      refusedLeaksToken: leaksToken(refused),
      listAfterRefusalCount: (listAfterRefusal.json.connections as unknown[]).length,
      unreachable: { status: unreachable.status, error: unreachable.json.error },
      badUrl: { status: badUrl.status, error: badUrl.json.error },
      credsInUrl: credsInUrl.status,
      missingToken: missingToken.status,
      created: {
        status: created.status,
        keys: keysOf(created.json),
        valid: jiraConnectionSchema.safeParse(created.json).success,
        body: created.json,
        leaksToken: leaksToken(created),
        row: {
          baseUrl: createdRow?.baseUrl,
          useGateway: createdRow?.useGateway,
          cloudId: createdRow?.cloudId,
          accountId: createdRow?.accountId,
          tokenStored: createdRow?.apiToken === FAKE_TOKEN,
        },
      },
      scoped: {
        status: scoped.status,
        body: scoped.json,
        leaksToken: leaksToken(scoped),
        row: { useGateway: scopedRow?.useGateway, cloudId: scopedRow?.cloudId },
        requests: scopedRequests,
        cloudId: FAKE_CLOUD_ID,
      },
      list: {
        status: list.status,
        valid: jiraConnectionListSchema.safeParse(list.json).success,
        names: (list.json.connections as { name: string }[]).map((c) => c.name),
        leaksToken: leaksToken(list),
        rawHasCloudId: list.text.includes(FAKE_CLOUD_ID) || list.text.includes('cloudId'),
        rawHasGateway: list.text.includes('useGateway'),
      },
      renamed: { status: renamed.status, name: renamed.json.name, requests: renameRequests },
      badChange: {
        status: badChange.status,
        error: badChange.json.error,
        tokenUnchanged: afterBadChange?.apiToken === FAKE_TOKEN,
        leaksToken: leaksToken(badChange),
      },
      goodChange: {
        status: goodChange.status,
        tokenReplaced: afterGoodChange?.apiToken === 'brand-new-token',
        leaksToken: leaksToken(goodChange),
      },
      restored: restored.status,
      emptyPatch: emptyPatch.status,
      patchUnknown: patchUnknown.status,
      sameAgain: sameAgain.status,
      verifiedOk: { status: verifiedOk.status, lastError: verifiedOk.json.lastError },
      verifiedBad: {
        status: verifiedBad.status,
        lastError: verifiedBad.json.lastError,
        lastVerifiedAt: verifiedBad.json.lastVerifiedAt,
        previousVerifiedAt: verifiedOk.json.lastVerifiedAt,
        leaksToken: leaksToken(verifiedBad),
      },
      listWithError: (listWithError.json.connections as { id: string; lastError: string | null }[]).find(
        (c) => c.id === createdId,
      )?.lastError,
      verifiedDown: { status: verifiedDown.status, lastError: verifiedDown.json.lastError },
      verifiedAgain: { status: verifiedAgain.status, lastError: verifiedAgain.json.lastError },
      verifyUnknown: verifyUnknown.status,
    }

    // --- per project settings ------------------------------------------------------
    const getMissing = await call('GET', `/projects/${randomUUID()}/jira`)
    const getEmpty = await call('GET', `/projects/${projectId}/jira`)
    const putUnknownProject = await call('PUT', `/projects/${randomUUID()}/jira`, {
      connectionId: createdId,
      projectKeys: [],
      defaultJql: null,
    })
    const putUnknownConnection = await call('PUT', `/projects/${projectId}/jira`, {
      connectionId: randomUUID(),
      projectKeys: ['AB'],
      defaultJql: null,
    })
    const putOrderBy = await call('PUT', `/projects/${projectId}/jira`, {
      connectionId: createdId,
      projectKeys: ['AB'],
      defaultJql: 'labels = x order   by created',
    })
    const putBadKey = await call('PUT', `/projects/${projectId}/jira`, {
      connectionId: createdId,
      projectKeys: ['not a key'],
      defaultJql: null,
    })
    const putBadConnectionId = await call('PUT', `/projects/${projectId}/jira`, {
      connectionId: 'nope',
      projectKeys: [],
      defaultJql: null,
    })
    const [unchangedRow] = await db
      .select()
      .from(projectJira)
      .where(eq(projectJira.projectId, projectId))

    const put = await call('PUT', `/projects/${projectId}/jira`, {
      connectionId: createdId,
      projectKeys: ['ab', 'AB', ' cd ', 'CD', 'ab'],
      defaultJql: '  labels = backend  ',
    })
    const getAfterPut = await call('GET', `/projects/${projectId}/jira`)
    const putBlankJql = await call('PUT', `/projects/${projectId}/jira`, {
      connectionId: createdId,
      projectKeys: ['AB', 'CD'],
      defaultJql: '   ',
    })
    // The shortest body: defaults fill the rest.
    const putMinimal = await call('PUT', `/projects/${bareProjectId}/jira`, { connectionId: null })
    const getAfterMinimal = await call('GET', `/projects/${bareProjectId}/jira`)
    const putAgain = await call('PUT', `/projects/${projectId}/jira`, {
      connectionId: createdId,
      projectKeys: ['AB', 'CD'],
      defaultJql: 'labels = backend',
    })
    const listCounted = await call('GET', '/jira/connections')

    // Deleting a connection leaves the project with no Jira, and its scope.
    const doomed = await call('POST', '/jira/connections', {
      name: 'Doomed',
      baseUrl: FAKE_SITE,
      email: FAKE_EMAIL,
      apiToken: FAKE_TOKEN,
    })
    const doomedId = String(doomed.json.id)
    const otherProject = await newProject('uses-doomed')
    await call('PUT', `/projects/${otherProject}/jira`, {
      connectionId: doomedId,
      projectKeys: ['ZZ'],
      defaultJql: null,
    })
    const delDoomed = await call('DELETE', `/jira/connections/${doomedId}`)
    const delDoomedAgain = await call('DELETE', `/jira/connections/${doomedId}`)
    const afterDelete = await call('GET', `/projects/${otherProject}/jira`)
    const issuesAfterDelete = await call('GET', `/projects/${otherProject}/jira/issues`)

    const delSettings = await call('DELETE', `/projects/${otherProject}/jira`)
    const delSettingsAgain = await call('DELETE', `/projects/${otherProject}/jira`)
    const delSettingsMissing = await call('DELETE', `/projects/${randomUUID()}/jira`)
    const getAfterDelete = await call('GET', `/projects/${otherProject}/jira`)

    // Deleting the project takes its settings with it.
    const gone = await newProject('gone')
    await call('PUT', `/projects/${gone}/jira`, {
      connectionId: createdId,
      projectKeys: ['AB'],
      defaultJql: null,
    })
    await db.delete(projects).where(eq(projects.id, gone))
    const orphanRows = await db.select().from(projectJira).where(eq(projectJira.projectId, gone))

    facts.projectSettings = {
      getMissing: getMissing.status,
      getEmpty: { status: getEmpty.status, body: getEmpty.json },
      putUnknownProject: putUnknownProject.status,
      putUnknownConnection: { status: putUnknownConnection.status, error: putUnknownConnection.json.error },
      putOrderBy: { status: putOrderBy.status, error: putOrderBy.json.error },
      putBadKey: putBadKey.status,
      putBadConnectionId: putBadConnectionId.status,
      nothingSavedByRefusals: unchangedRow === undefined,
      put: {
        status: put.status,
        body: put.json,
        valid: projectJiraSchema.safeParse(put.json).success,
        leaksToken: leaksToken(put, getAfterPut),
      },
      getAfterPut: getAfterPut.json,
      putBlankJql: { status: putBlankJql.status, defaultJql: putBlankJql.json.defaultJql },
      putMinimal: { status: putMinimal.status, body: putMinimal.json },
      getAfterMinimal: getAfterMinimal.json,
      putAgain: putAgain.status,
      projectCount: (listCounted.json.connections as { id: string; projectCount: number }[]).find(
        (c) => c.id === createdId,
      )?.projectCount,
      delDoomed: delDoomed.status,
      delDoomedAgain: delDoomedAgain.status,
      afterDelete: afterDelete.json,
      issuesAfterDelete: { status: issuesAfterDelete.status, error: issuesAfterDelete.json.error },
      delSettings: delSettings.status,
      delSettingsAgain: delSettingsAgain.status,
      delSettingsMissing: delSettingsMissing.status,
      getAfterDelete: getAfterDelete.json,
      orphanRows: orphanRows.length,
    }

    // --- issues: listing, searching, viewing ---------------------------------------
    // The project's Jira, as the project settings above left it: AB and CD, a filter.
    const noJiraList = await call('GET', `/projects/${bareProjectId}/jira/issues`)
    const noJiraDetail = await call('GET', `/projects/${bareProjectId}/jira/issues/AB-1`)
    const unknownProjectList = await call('GET', `/projects/${randomUUID()}/jira/issues`)

    const jqlOf = (index = -1) => {
      const searches = fake.requests.filter((r) => r.url.endsWith('/search/jql'))
      return searches.at(index)?.body as {
        jql: string
        fields: string[]
        maxResults: number
        nextPageToken?: string
      } | null
    }
    const searchCount = () => fake.requests.filter((r) => r.url.endsWith('/search/jql')).length
    const issueGets = () =>
      fake.requests.filter((r) => /\/rest\/api\/3\/issue\/[^/?]+(\?|$)/.test(r.url)).map((r) =>
        decodeURIComponent(/issue\/([^/?]+)/.exec(r.url)?.[1] ?? ''),
      )

    fake.requests.length = 0
    const mine = await call('GET', `/projects/${projectId}/jira/issues`)
    const mineJql = jqlOf()
    const page2 = await call(
      'GET',
      `/projects/${projectId}/jira/issues?cursor=${encodeURIComponent(String(mine.json.nextCursor))}&limit=1`,
    )
    const page2Body = jqlOf()
    fake.requests.length = 0
    await call('GET', `/projects/${projectId}/jira/issues?tab=recent`)
    const recentJql = jqlOf()?.jql
    await call('GET', `/projects/${projectId}/jira/issues?tab=all&limit=50`)
    const allBody = jqlOf()

    // search by key
    fake.requests.length = 0
    const byKey = await call('GET', `/projects/${projectId}/jira/issues?q=ab-1`)
    const byKeyGets = issueGets()
    const byKeySearches = searchCount()
    // a key that is not there falls through to a text search
    fake.requests.length = 0
    const missingKey = await call('GET', `/projects/${projectId}/jira/issues?q=AB-9999`)
    const missingKeyJql = jqlOf()?.jql
    const missingKeyGets = issueGets()
    // a bare number tries each project key
    fake.requests.length = 0
    const byNumber = await call('GET', `/projects/${projectId}/jira/issues?q=12`)
    const byNumberGets = issueGets().sort()
    const byNumberSearches = searchCount()
    // one of the two keys is not there
    fake.requests.length = 0
    const byNumberPartial = await call('GET', `/projects/${projectId}/jira/issues?q=1`)
    const byNumberPartialGets = issueGets().sort()
    // text
    fake.requests.length = 0
    const byText = await call('GET', `/projects/${projectId}/jira/issues?q=${encodeURIComponent('login: bug!')}&tab=recent`)
    const byTextJql = jqlOf()?.jql
    // only punctuation: nothing to search for
    fake.requests.length = 0
    const punctuation = await call('GET', `/projects/${projectId}/jira/issues?q=${encodeURIComponent('+-*?')}`)
    const punctuationRequests = fake.requests.length
    // a page after the first is the text search again, not the key lookup again
    fake.requests.length = 0
    await call('GET', `/projects/${projectId}/jira/issues?q=ab-1&cursor=page-2`)
    const keyWithCursorGets = issueGets()
    const keyWithCursorSearches = searchCount()

    const badLimit = await call('GET', `/projects/${projectId}/jira/issues?limit=0`)
    const badTab = await call('GET', `/projects/${projectId}/jira/issues?tab=everything`)
    const badKeyPath = await call('GET', `/projects/${projectId}/jira/issues/not-a-key`)

    fake.behaviour.badJqlContaining = 'labels = backend'
    const badJql = await call('GET', `/projects/${projectId}/jira/issues`)
    fake.reset()

    // refused token: 502, says which connection, recorded on it, token not in the body
    fake.behaviour.acceptedToken = 'rotated-away'
    const refusedList = await call('GET', `/projects/${projectId}/jira/issues`)
    const refusedDetail = await call('GET', `/projects/${projectId}/jira/issues/AB-1`)
    const afterRefusal = await call('GET', '/jira/connections')
    fake.reset()
    await call('POST', `/jira/connections/${createdId}/verify`)

    fake.behaviour.forceStatus = { status: 429, headers: { 'retry-after': '30' } }
    const limited = await call('GET', `/projects/${projectId}/jira/issues`)
    fake.behaviour.forceStatus = { status: 500 }
    const serverError = await call('GET', `/projects/${projectId}/jira/issues`)
    fake.behaviour.forceStatus = { status: 400, body: { errorMessages: ['odd'] } }
    const oddBadRequest = await call('GET', `/projects/${projectId}/jira/issues/AB-1`)
    fake.reset()
    fake.behaviour.down = true
    const unreachableList = await call('GET', `/projects/${projectId}/jira/issues`)
    const unreachableDetail = await call('GET', `/projects/${projectId}/jira/issues/AB-1`)
    fake.reset()

    const detail = await call('GET', `/projects/${projectId}/jira/issues/ab-1`)
    const detailMissing = await call('GET', `/projects/${projectId}/jira/issues/AB-4040`)

    facts.issues = {
      noJiraList: { status: noJiraList.status, error: noJiraList.json.error },
      noJiraDetail: noJiraDetail.status,
      unknownProjectList: unknownProjectList.status,
      mine: {
        status: mine.status,
        valid: jiraIssueListSchema.safeParse(mine.json).success,
        body: mine.json,
        jql: mineJql,
      },
      page2: { body: page2.json, request: page2Body },
      recentJql,
      allBody,
      byKey: { status: byKey.status, body: byKey.json, gets: byKeyGets, searches: byKeySearches },
      missingKey: { status: missingKey.status, jql: missingKeyJql, gets: missingKeyGets },
      byNumber: {
        status: byNumber.status,
        keys: (byNumber.json.issues as { key: string }[]).map((i) => i.key),
        gets: byNumberGets,
        searches: byNumberSearches,
      },
      byNumberPartial: {
        status: byNumberPartial.status,
        keys: (byNumberPartial.json.issues as { key: string }[]).map((i) => i.key),
        gets: byNumberPartialGets,
      },
      byText: { status: byText.status, jql: byTextJql },
      punctuation: { status: punctuation.status, body: punctuation.json, requests: punctuationRequests },
      keyWithCursor: { gets: keyWithCursorGets, searches: keyWithCursorSearches },
      badLimit: badLimit.status,
      badTab: badTab.status,
      badKeyPath: badKeyPath.status,
      badJql: { status: badJql.status, error: badJql.json.error },
      refusedList: { status: refusedList.status, error: refusedList.json.error, leaksToken: leaksToken(refusedList) },
      refusedDetail: refusedDetail.status,
      lastErrorAfterRefusal: (afterRefusal.json.connections as { id: string; lastError: string | null }[]).find(
        (c) => c.id === createdId,
      )?.lastError,
      limited: { status: limited.status, error: limited.json.error },
      serverError: { status: serverError.status, error: serverError.json.error },
      oddBadRequest: oddBadRequest.status,
      unreachableList: { status: unreachableList.status, error: unreachableList.json.error },
      unreachableDetail: unreachableDetail.status,
      detail: {
        status: detail.status,
        valid: jiraIssueDetailSchema.safeParse(detail.json).success,
        keys: keysOf(detail.json),
        key: detail.json.key,
        url: detail.json.url,
        issueUpdatedAt: detail.json.issueUpdatedAt,
        statusCategory: detail.json.statusCategory,
        markdown: detail.json.markdown,
      },
      detailMissing: { status: detailMissing.status, error: detailMissing.json.error },
    }

    // --- attaching a task to a session ----------------------------------------------
    const markdownOfAb1 = String(detail.json.markdown)

    const noJiraSession = await newSession(bareProjectId)
    const attachNoJira = await call('POST', `/sessions/${noJiraSession}/jira-issues`, { key: 'AB-1' })
    const attachUnknownSession = await call('POST', `/sessions/${randomUUID()}/jira-issues`, { key: 'AB-1' })

    const s = await newSession(projectId)
    const attachBadKey = await call('POST', `/sessions/${s}/jira-issues`, { key: 'nope' })
    const attachNoBody = await call('POST', `/sessions/${s}/jira-issues`, {})
    const attachMissing = await call('POST', `/sessions/${s}/jira-issues`, { key: 'AB-4040' })
    const afterMissing = await rowsFor(s)

    const first = await call('POST', `/sessions/${s}/jira-issues`, { key: 'ab-1' })
    const firstFile = first.json.file as Record<string, unknown>
    const [firstRow] = await rowsFor(s)
    const onDisk = firstRow
      ? await readFile(join(sessionUploadsDir(s), firstRow.storedName), 'utf8')
      : ''
    const manifest = await readFile(attachmentsManifestPath(s), 'utf8').catch(() => '')
    const listed = await call('GET', `/sessions/${s}/files`)

    // The same task again while the first copy is still waiting for a message.
    const again = await call('POST', `/sessions/${s}/jira-issues`, { key: 'AB-1' })
    const rowsAfterAgain = await rowsFor(s)
    const blobsAfterAgain = await blobsIn(s)

    // Once a turn has announced it, attaching it again is "already in the session".
    await db.update(sessionFiles).set({ announcedSeq: 1 }).where(eq(sessionFiles.sessionId, s))
    const announcedAgain = await call('POST', `/sessions/${s}/jira-issues`, { key: 'AB-1' })

    // The task changes in Jira: a new copy.
    const issue = fake.issues.get('AB-1')
    if (issue) issue.status = 'Done'
    if (issue) issue.statusCategory = 'done'
    const changed = await call('POST', `/sessions/${s}/jira-issues`, { key: 'AB-1' })
    const changedFile = changed.json.file as Record<string, unknown>
    const rowsAfterChange = await rowsFor(s)
    const detailAfterChange = await call('GET', `/projects/${projectId}/jira/issues/AB-1`)
    const newRow = rowsAfterChange.find((r) => r.id === changedFile.id)
    const newOnDisk = newRow
      ? await readFile(join(sessionUploadsDir(s), newRow.storedName), 'utf8')
      : ''
    if (issue) issue.status = 'In Progress'
    if (issue) issue.statusCategory = 'indeterminate'

    // Identical bytes uploaded by hand: the attach is that file, left with no origin.
    const s2 = await newSession(projectId)
    const byHand = await upload(s2, 'my-copy.md', markdownOfAb1)
    const attachedOverHand = await call('POST', `/sessions/${s2}/jira-issues`, { key: 'AB-1' })
    const attachedOverHandFile = attachedOverHand.json.file as Record<string, unknown>

    // Two clicks at once: one file.
    const s3 = await newSession(projectId)
    const [race1, race2] = await Promise.all([
      call('POST', `/sessions/${s3}/jira-issues`, { key: 'AB-1' }),
      call('POST', `/sessions/${s3}/jira-issues`, { key: 'AB-1' }),
    ])
    const raceRows = await rowsFor(s3)
    const raceBlobs = await blobsIn(s3)

    // A task in Cyrillic, longer than the sniffer's head.
    const s4 = await newSession(projectId)
    const cyrillic = await call('POST', `/sessions/${s4}/jira-issues`, { key: 'AB-2' })
    const cyrillicFile = cyrillic.json.file as Record<string, unknown>
    const cyrillicText = cyrillicFile.id
      ? await call('GET', `/sessions/${s4}/files/${cyrillicFile.id}/text`)
      : undefined

    // Refused token during an attach: nothing is stored.
    const s5 = await newSession(projectId)
    fake.behaviour.acceptedToken = 'rotated-away'
    const attachRefused = await call('POST', `/sessions/${s5}/jira-issues`, { key: 'AB-1' })
    fake.reset()
    const s5Rows = await rowsFor(s5)

    // A session at its file limit.
    const s6 = await newSession(projectId)
    const quotaStatuses: number[] = []
    for (let n = 10; n < 10 + FILE_LIMIT; n += 1) {
      quotaStatuses.push((await call('POST', `/sessions/${s6}/jira-issues`, { key: `AB-${n}` })).status)
    }
    const quotaRefusal = await call('POST', `/sessions/${s6}/jira-issues`, {
      key: `AB-${10 + FILE_LIMIT}`,
    })
    const quotaRows = await rowsFor(s6)
    const quotaBlobs = await blobsIn(s6)

    facts.attach = {
      attachNoJira: { status: attachNoJira.status, error: attachNoJira.json.error },
      attachUnknownSession: attachUnknownSession.status,
      attachBadKey: attachBadKey.status,
      attachNoBody: attachNoBody.status,
      attachMissing: { status: attachMissing.status, error: attachMissing.json.error, rows: afterMissing.length },
      first: {
        status: first.status,
        keys: keysOf(first.json),
        fileValid: sessionFileSchema.safeParse(first.json.file).success,
        file: firstFile,
        alreadyInSession: first.json.alreadyInSession,
        waiting: firstFile.waiting,
        rowOrigin: firstRow?.origin,
        rowName: firstRow?.originalFilename,
        rowMime: firstRow?.mimeType,
        onDiskIsDetailMarkdown: onDisk === markdownOfAb1,
        onDiskStartsWith: onDisk.slice(0, 60),
        manifestMentionsTask: manifest.includes('Jira AB-1 — Login fails with a plus sign'),
        listedOrigin: ((listed.json.files as { origin: unknown }[]) ?? [])[0]?.origin,
        statusCategoryValid: jiraStatusCategorySchema.safeParse(
          (firstFile.origin as { statusCategory: string }).statusCategory,
        ).success,
      },
      again: {
        status: again.status,
        sameFile: (again.json.file as { id: string }).id === firstFile.id,
        alreadyInSession: again.json.alreadyInSession,
        waiting: (again.json.file as { waiting: boolean }).waiting,
        rows: rowsAfterAgain.length,
        blobs: blobsAfterAgain.length,
      },
      announcedAgain: {
        status: announcedAgain.status,
        sameFile: (announcedAgain.json.file as { id: string }).id === firstFile.id,
        alreadyInSession: announcedAgain.json.alreadyInSession,
        waiting: (announcedAgain.json.file as { waiting: boolean }).waiting,
      },
      changed: {
        status: changed.status,
        newFile: changedFile.id !== firstFile.id,
        alreadyInSession: changed.json.alreadyInSession,
        rows: rowsAfterChange.length,
        origin: changedFile.origin,
        detailMarkdownMatchesNewFile: newOnDisk === detailAfterChange.json.markdown,
        detailStatus: detailAfterChange.json.status,
      },
      overHand: {
        uploadStatus: byHand.status,
        status: attachedOverHand.status,
        sameFile: attachedOverHandFile.id === byHand.body.id,
        origin: attachedOverHandFile.origin,
        alreadyInSession: attachedOverHand.json.alreadyInSession,
        waiting: (attachedOverHand.json.file as { waiting: boolean }).waiting,
        rows: (await rowsFor(s2)).length,
      },
      race: {
        statuses: [race1.status, race2.status],
        sameFile: (race1.json.file as { id: string }).id === (race2.json.file as { id: string }).id,
        rows: raceRows.length,
        blobs: raceBlobs.length,
      },
      cyrillic: {
        status: cyrillic.status,
        mime: cyrillicFile.mimeType,
        textStatus: cyrillicText?.status,
        textHasTitle: String(cyrillicText?.json.text).startsWith('# AB-2: Ошибка при входе'),
        truncated: cyrillicText?.json.truncated,
      },
      attachRefused: { status: attachRefused.status, error: attachRefused.json.error, rows: s5Rows.length, leaksToken: leaksToken(attachRefused) },
      quota: {
        limit: FILE_LIMIT,
        statuses: quotaStatuses,
        refusal: { status: quotaRefusal.status, error: quotaRefusal.json.error },
        rows: quotaRows.length,
        blobs: quotaBlobs.length,
      },
    }

    // --- the transcript's view of a file ------------------------------------------
    const ms = await newSession(projectId)
    const origin = (key: string) => ({
      kind: 'jira',
      key,
      summary: `Summary of ${key}`,
      status: 'Open',
      statusCategory: 'new',
      issueType: 'Task',
      url: `${FAKE_SITE}/browse/${key}`,
      issueUpdatedAt: null,
      fetchedAt: '2026-03-05T08:00:00.000Z',
    })
    const mkFile = async (name: string, fileOrigin: unknown) => {
      const [row] = await db
        .insert(sessionFiles)
        .values({
          sessionId: ms,
          originalFilename: name,
          storedName: `${randomUUID()}-${name}`,
          mimeType: 'text/markdown',
          sizeBytes: 10,
          checksum: randomUUID(),
          origin: fileOrigin as never,
        })
        .returning({ id: sessionFiles.id })
      return String(row?.id)
    }
    const msgFor = async (seq: number) => {
      const [row] = await db
        .insert(messages)
        .values({ sessionId: ms, seq, type: 'prompt', payload: { text: '' } })
        .returning({ id: messages.id })
      return String(row?.id)
    }
    const m1 = await msgFor(1)
    const m2 = await msgFor(2)
    const m3 = await msgFor(3)
    const m4 = await msgFor(4)
    const f1 = await mkFile('AB-1.md', origin('AB-1'))
    const f2 = await mkFile('AB-2.md', origin('AB-2'))
    const f4 = await mkFile('plain.md', null)
    // 1: the link has its own copy. 2: only the live file knows. 3: the file is
    // gone and only the link knows. 4: a link whose stored origin is malformed,
    // over a plain file.
    await db.insert(messageFiles).values([
      { messageId: m1, fileId: f1, originalFilename: 'AB-1.md', origin: origin('AB-1') as never },
      { messageId: m2, fileId: f2, originalFilename: 'AB-2.md' },
      { messageId: m3, fileId: null, originalFilename: 'AB-3.md', origin: origin('AB-3') as never },
      { messageId: m4, fileId: f4, originalFilename: 'plain.md', origin: { kind: 'jira' } as never },
    ])
    const transcript = await listMessages(ms)
    const viaRoute = await call('GET', `/sessions/${ms}/messages`)
    facts.transcript = {
      files: transcript.map((m) => m.files),
      routeStatus: viaRoute.status,
      routeFirstOrigin: (viaRoute.json.messages as { files: { origin: { key: string } | null }[] }[])?.[0]?.files[0]
        ?.origin?.key,
    }

    // --- previewing a text file ----------------------------------------------------
    const ts = await newSession(projectId)
    const md = await upload(ts, 'notes.md', '# Title\n\nПривет, мир.\n')
    const json = await upload(ts, 'data.json', '{"a":1}\n')
    const csv = await upload(ts, 'rows.csv', 'a,b\n1,2\n')
    const yaml = await upload(ts, 'conf.yaml', 'a: 1\n')
    const log = await upload(ts, 'run.log', 'line one\nline two\n')
    const pdf = await upload(ts, 'doc.pdf', '%PDF-1.7\n/Type /Page\n%%EOF\n')
    const png = await upload(
      ts,
      'pic.png',
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
    )
    const textOf = (u: { body: Record<string, unknown> }) =>
      call('GET', `/sessions/${ts}/files/${u.body.id}/text`)
    const mdText = await textOf(md)
    const jsonText = await textOf(json)
    const csvText = await textOf(csv)
    const yamlText = await textOf(yaml)
    const logText = await textOf(log)
    const pdfText = await textOf(pdf)
    const pngText = await textOf(png)

    // Larger than the 1 MiB served: 'a' then two-byte characters, so the cut at
    // 1 MiB falls between the two bytes of one.
    const bigBody = `a${'я'.repeat(524_400)}`
    const big = await upload(ts, 'big.md', bigBody)
    const bigText = await textOf(big)
    const bigChars = String(bigText.json.text)
    // Exactly at the cap: not truncated.
    const exactBody = 'x'.repeat(1024 * 1024)
    const exact = await upload(ts, 'exact.md', exactBody)
    const exactText = await textOf(exact)

    const otherSession = await newSession(projectId)
    const crossSession = await call('GET', `/sessions/${otherSession}/files/${md.body.id}/text`)
    const unknownFile = await call('GET', `/sessions/${ts}/files/${randomUUID()}/text`)
    const malformed = await call('GET', `/sessions/${ts}/files/not-a-uuid/text`)

    // Bytes gone from disk while the row says ready.
    const vanished = await upload(ts, 'vanish.md', 'soon gone\n')
    const vanishedDir = sessionUploadsDir(ts)
    for (const name of await readdir(vanishedDir)) {
      if (name.startsWith(String(vanished.body.id))) await rm(join(vanishedDir, name))
    }
    const vanishedText = await textOf(vanished)

    // Deleted: the file is gone for this too.
    const deleted = await upload(ts, 'deleted.md', 'deleted\n')
    await call('DELETE', `/sessions/${ts}/files/${deleted.body.id}`)
    const deletedText = await textOf(deleted)

    // The service function directly, for what the route's schema would hide.
    const direct = await getFileText(ts, String(md.body.id))

    facts.fileText = {
      uploads: [md, json, csv, yaml, log, pdf, png].map((u) => u.status),
      md: { status: mdText.status, body: mdText.json },
      json: { status: jsonText.status, body: jsonText.json },
      csv: { status: csvText.status, body: csvText.json },
      yaml: { status: yamlText.status, body: yamlText.json },
      log: { status: logText.status, body: logText.json },
      pdf: { status: pdfText.status, error: pdfText.json.error },
      png: { status: pngText.status, error: pngText.json.error },
      big: {
        status: bigText.status,
        truncated: bigText.json.truncated,
        replacement: bigChars.includes('�'),
        startsWith: bigChars.slice(0, 3),
        // 1 MiB less the dangling lead byte, as characters: 'a' + 524_287 of the rest.
        length: bigChars.length,
        bytes: new TextEncoder().encode(bigChars).length,
      },
      exact: { status: exactText.status, truncated: exactText.json.truncated, length: String(exactText.json.text).length },
      crossSession: crossSession.status,
      unknownFile: unknownFile.status,
      malformed: malformed.status,
      vanished: vanishedText.status,
      deleted: deletedText.status,
      direct,
    }

    // --- sending with no text --------------------------------------------------------
    const es = await newSession(projectId)
    const refuse = async (text: string) => {
      try {
        await requireSomethingToSend(es, text)
        return 'allowed'
      } catch (error) {
        return error instanceof Error ? error.message : 'threw'
      }
    }
    const noFiles = await refuse('')
    const whitespace = await refuse('  \n\t ')
    const withText = await refuse('hello')

    const pendingFile = await mkFileIn(es, 'pending.md', {})
    const withPending = await refuse('')
    await db.update(sessionFiles).set({ announcedSeq: 3 }).where(eq(sessionFiles.id, pendingFile))
    const onlyAnnounced = await refuse('')
    await db.update(sessionFiles).set({ announcedSeq: null, status: 'missing' }).where(eq(sessionFiles.id, pendingFile))
    const onlyMissing = await refuse('')
    await db.update(sessionFiles).set({ status: 'ready', deletedAt: new Date() }).where(eq(sessionFiles.id, pendingFile))
    const onlyDeleted = await refuse('')
    const otherHasFile = await newSession(projectId)
    await mkFileIn(otherHasFile, 'elsewhere.md', {})
    const filesOnlyElsewhere = await refuse('')

    // Over the route: the same 400, in the usual envelope, before anything else.
    const emptyViaRoute = await call('POST', `/sessions/${es}/messages`, { text: '' })
    const spacesViaRoute = await call('POST', `/sessions/${es}/messages`, { text: '   ' })
    const tooLong = await call('POST', `/sessions/${es}/messages`, { text: 'x'.repeat(100_001) })

    facts.emptySend = {
      noFiles,
      whitespace,
      withText,
      withPending,
      onlyAnnounced,
      onlyMissing,
      onlyDeleted,
      filesOnlyElsewhere,
      emptyViaRoute: { status: emptyViaRoute.status, error: emptyViaRoute.json.error },
      spacesViaRoute: { status: spacesViaRoute.status, error: spacesViaRoute.json.error },
      tooLong: tooLong.status,
    }

    // --- real HTTP, an http:// site on a port -------------------------------------------
    // The real `fetch`, but only to the fake on this machine: a request to anywhere
    // else (the Atlassian gateway, say) is a bug in the test, not something to send.
    setJiraFetchForTests((input, init) => {
      if (!String(input).startsWith('http://127.0.0.1:')) {
        throw new Error('this test does not leave the machine')
      }
      return fetch(input, init)
    })
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: fake.handle })
    try {
      const site = `http://127.0.0.1:${server.port}`
      const viaHttp = await call('POST', '/jira/connections', {
        name: 'Local fake',
        baseUrl: `${site}/some/path/`,
        email: FAKE_EMAIL,
        apiToken: FAKE_TOKEN,
      })
      const httpProject = await newProject('http-project')
      await call('PUT', `/projects/${httpProject}/jira`, {
        connectionId: viaHttp.json.id,
        projectKeys: ['AB'],
        defaultJql: null,
      })
      const listed = await call('GET', `/projects/${httpProject}/jira/issues?tab=all`)
      const httpSession = await newSession(httpProject)
      const attached = await call('POST', `/sessions/${httpSession}/jira-issues`, { key: 'AB-1' })
      // Wrong token where the site does name a gateway, but the gateway cannot be
      // reached (this test's fetch refuses to leave the machine): the site's own
      // refusal is the answer, not an outage.
      fake.behaviour.tenantInfo = 'found'
      const gatewayUnreachable = await call('POST', '/jira/connections', {
        baseUrl: site,
        email: FAKE_EMAIL,
        apiToken: 'wrong-token-value',
      })
      // Wrong token over real HTTP, with the fake echoing it back in its 401. Its
      // site has no gateway to try, so the refusal is final.
      fake.behaviour.tenantInfo = 'missing'
      const wrong = await call('POST', '/jira/connections', {
        baseUrl: site,
        email: FAKE_EMAIL,
        apiToken: 'wrong-token-value',
      })
      facts.realHttp = {
        created: { status: viaHttp.status, baseUrl: viaHttp.json.baseUrl },
        listed: {
          status: listed.status,
          keys: (listed.json.issues as { key: string; url: string }[]).map((i) => i.key),
          url: (listed.json.issues as { url: string }[])[0]?.url,
          site,
        },
        attached: { status: attached.status, filename: (attached.json.file as { originalFilename: string })?.originalFilename },
        wrong: { status: wrong.status, error: wrong.json.error, echoed: wrong.text.includes('wrong-token-value') },
        gatewayUnreachable: { status: gatewayUnreachable.status, error: gatewayUnreachable.json.error },
      }
    } finally {
      server.stop(true)
    }
  }

  async function mkFileIn(sessionId: string, name: string, fileOrigin: object) {
    const [row] = await db
      .insert(sessionFiles)
      .values({
        sessionId,
        originalFilename: name,
        storedName: `${randomUUID()}-${name}`,
        mimeType: 'text/markdown',
        sizeBytes: 10,
        checksum: randomUUID(),
        origin: Object.keys(fileOrigin).length > 0 ? (fileOrigin as never) : null,
      })
      .returning({ id: sessionFiles.id })
    return String(row?.id)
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
