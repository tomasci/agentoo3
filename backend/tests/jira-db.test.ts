// The Jira integration against a real Postgres, a real filesystem and the real
// routes, with a fake Jira (tests/jira-fake.ts) in place of the network.
//
// The scenarios run once, in a child process (jira-db-child.ts) with its own
// DATABASE_URL and ATTACHMENTS_DIR, against a cluster this file initdb's into
// /tmp and throws away afterwards — see attachments-db.test.ts and pg-cluster.ts
// for why a child. The child gathers facts; every assertion lives here.

import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { type Cluster, postgresBinDir, startTempCluster } from './pg-cluster'

const BACKEND = new URL('..', import.meta.url).pathname
const ATTACHMENTS_DIR = `/tmp/agentoo-db-test-jira-attachments-${process.pid}`
const PROJECTS_DIR = `/tmp/agentoo-db-test-jira-projects-${process.pid}`
/** The child's per-session file limit, small enough to fill in a scenario. */
const FILE_LIMIT = 12

// biome-ignore lint/suspicious/noExplicitAny: facts are whatever the child printed
type Facts = Record<string, any>

let cluster: Cluster | undefined
let facts: Facts = {}
let setupError = ''

const hasPostgres = Boolean(postgresBinDir())

if (hasPostgres) {
  try {
    cluster = await startTempCluster(join(BACKEND, 'src/db/migrations'))
    const child = Bun.spawn(['bun', join(BACKEND, 'tests/jira-db-child.ts')], {
      cwd: BACKEND,
      env: {
        ...process.env,
        DATABASE_URL: cluster.connectionString,
        ATTACHMENTS_DIR,
        ATTACHMENTS_SESSION_MAX_FILES: String(FILE_LIMIT),
        // Deliberately dead: the child never uses the queue, and this keeps a
        // stray BullMQ connection off the fake Redis the rest of the run uses.
        REDIS_URL: 'redis://127.0.0.1:1',
        PROJECTS_DIR,
        LOG_LEVEL: '1',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const marker = stdout.indexOf('__FACTS__')
    if (code !== 0 || marker === -1) {
      const failure = stdout.slice(stdout.indexOf('__ERROR__')) || stderr.slice(-2000)
      setupError = `child exited ${code}: ${failure}`
    } else {
      facts = JSON.parse(stdout.slice(marker + '__FACTS__'.length).trim()) as Facts
    }
  } catch (error) {
    setupError = error instanceof Error ? (error.stack ?? error.message) : String(error)
  }
}

afterAll(async () => {
  await cluster?.stop()
  await rm(ATTACHMENTS_DIR, { recursive: true, force: true })
  await rm(PROJECTS_DIR, { recursive: true, force: true })
})

/** Skipped, loudly, only when the box has no Postgres server installed at all. */
const dbTest = hasPostgres ? test : test.skip

const fact = (key: string): Facts => {
  const value = facts[key]
  if (!value) throw new Error(`child produced no "${key}" facts (setupError: ${setupError})`)
  return value
}

test('the scenarios ran at all', () => {
  if (!hasPostgres) {
    console.warn('No Postgres server binaries on this box; the DB-backed scenarios did not run.')
    return
  }
  expect(setupError).toBe('')
  expect(Object.keys(facts).length).toBeGreaterThanOrEqual(8)
})

const CONNECTION_KEYS = [
  'accountName',
  'baseUrl',
  'createdAt',
  'email',
  'id',
  'kind',
  'lastError',
  'lastVerifiedAt',
  'name',
  'projectCount',
  'updatedAt',
]

// --- connections -----------------------------------------------------------------

dbTest('a connection is verified, stored with a normalised address, and answered field by field', () => {
  const f = fact('connections')
  expect(f.emptyList).toEqual({ status: 200, body: { connections: [] } })
  expect(f.created.status).toBe(201)
  expect(f.created.keys).toEqual(CONNECTION_KEYS)
  expect(f.created.valid).toBe(true)
  expect(f.created.body).toMatchObject({
    name: 'acme.atlassian.net',
    kind: 'cloud',
    baseUrl: 'https://acme.atlassian.net',
    email: 'ann@example.com',
    accountName: 'Ann Lee',
    lastError: null,
    projectCount: 0,
  })
  expect(typeof f.created.body.lastVerifiedAt).toBe('string')
  expect(f.created.row).toEqual({
    baseUrl: 'https://acme.atlassian.net',
    useGateway: false,
    cloudId: null,
    accountId: 'acct-1',
    tokenStored: true,
  })
})

dbTest('the token is in no response body: not on create, change, verify, list or any error', () => {
  const f = fact('connections')
  expect(f.created.leaksToken).toBe(false)
  expect(f.scoped.leaksToken).toBe(false)
  expect(f.list.leaksToken).toBe(false)
  expect(f.refusedLeaksToken).toBe(false)
  expect(f.badChange.leaksToken).toBe(false)
  expect(f.goodChange.leaksToken).toBe(false)
  expect(f.verifiedBad.leaksToken).toBe(false)
  expect(fact('projectSettings').put.leaksToken).toBe(false)
  expect(fact('issues').refusedList.leaksToken).toBe(false)
  expect(fact('attach').attachRefused.leaksToken).toBe(false)
  expect(fact('realHttp').wrong.echoed).toBe(false)
})

dbTest("neither the gateway details nor the account id are exposed", () => {
  const f = fact('connections')
  expect(f.list.rawHasCloudId).toBe(false)
  expect(f.list.rawHasGateway).toBe(false)
  expect(f.created.keys).not.toContain('cloudId')
  expect(f.created.keys).not.toContain('accountId')
})

dbTest('a token Jira refuses is a 400 in our words, and nothing is stored', () => {
  const f = fact('connections')
  expect(f.refused).toEqual({ status: 400, error: 'Jira rejected this email and token' })
  expect(f.listAfterRefusalCount).toBe(0)
})

dbTest('Jira being unreachable is a 503', () => {
  expect(fact('connections').unreachable.status).toBe(503)
  expect(fact('connections').unreachable.error).toContain('could not be reached')
})

dbTest('a bad site address, one with credentials in it, and a missing token are 400s', () => {
  const f = fact('connections')
  expect(f.badUrl.status).toBe(400)
  expect(f.badUrl.error).toContain('Not a valid Jira site address')
  expect(f.credsInUrl).toBe(400)
  expect(f.missingToken).toBe(400)
})

dbTest('a scoped token is found by the site refusing it, then accepted through the gateway', () => {
  const f = fact('connections').scoped
  expect(f.status).toBe(201)
  expect(f.body.name).toBe('Scoped')
  expect(f.row).toEqual({ useGateway: true, cloudId: f.cloudId })
  expect(f.requests).toEqual([
    { url: 'https://acme.atlassian.net/rest/api/3/myself', hasAuth: true },
    // The lookup that finds the gateway carries no credential.
    { url: 'https://acme.atlassian.net/_edge/tenant_info', hasAuth: false },
    { url: `https://api.atlassian.com/ex/jira/${f.cloudId}/rest/api/3/myself`, hasAuth: true },
  ])
})

dbTest('connections are listed oldest first', () => {
  const f = fact('connections').list
  expect(f.status).toBe(200)
  expect(f.valid).toBe(true)
  expect(f.names.slice(0, 2)).toEqual(['acme.atlassian.net', 'Scoped'])
})

dbTest('renaming does not contact Jira', () => {
  const f = fact('connections').renamed
  expect(f).toEqual({ status: 200, name: 'Acme prod', requests: 0 })
})

dbTest('a changed token is checked before it is saved: a bad one saves nothing, a good one replaces', () => {
  const f = fact('connections')
  expect(f.badChange.status).toBe(400)
  expect(f.badChange.tokenUnchanged).toBe(true)
  expect(f.goodChange.status).toBe(200)
  expect(f.goodChange.tokenReplaced).toBe(true)
  expect(f.restored).toBe(200)
})

dbTest('an empty change is a 400 and an unknown connection a 404', () => {
  const f = fact('connections')
  expect(f.emptyPatch).toBe(400)
  expect(f.patchUnknown).toBe(404)
  expect(f.verifyUnknown).toBe(404)
  // The same value again is not a change.
  expect(f.sameAgain).toBe(200)
})

dbTest('verify is always 200: a failure is recorded and returned, a success clears it', () => {
  const f = fact('connections')
  expect(f.verifiedOk).toEqual({ status: 200, lastError: null })
  expect(f.verifiedBad.status).toBe(200)
  expect(f.verifiedBad.lastError).toBe('Jira rejected this email and token')
  // The last time it worked is kept.
  expect(f.verifiedBad.lastVerifiedAt).toBe(f.verifiedBad.previousVerifiedAt)
  expect(f.listWithError).toBe('Jira rejected this email and token')
  expect(f.verifiedDown.status).toBe(200)
  expect(f.verifiedDown.lastError).toContain('could not be reached')
  expect(f.verifiedAgain).toEqual({ status: 200, lastError: null })
})

// --- a project's settings --------------------------------------------------------

dbTest('a project with no Jira answers 200 with nothing set; an unknown project is a 404', () => {
  const f = fact('projectSettings')
  expect(f.getMissing).toBe(404)
  expect(f.getEmpty).toEqual({
    status: 200,
    body: {
      connectionId: null,
      connection: null,
      projectKeys: [],
      defaultJql: null,
      agentChanges: true,
      agentInstructions: null,
    },
  })
})

dbTest('settings are refused for an unknown project or connection, an ORDER BY, or a malformed key or id', () => {
  const f = fact('projectSettings')
  expect(f.putUnknownProject).toBe(404)
  expect(f.putUnknownConnection.status).toBe(400)
  expect(f.putUnknownConnection.error).toContain('does not exist')
  expect(f.putOrderBy.status).toBe(400)
  expect(f.putOrderBy.error).toContain('ORDER BY')
  expect(f.putBadKey).toBe(400)
  expect(f.putBadConnectionId).toBe(400)
  expect(f.nothingSavedByRefusals).toBe(true)
})

dbTest('saving settings uppercases and dedupes keys, trims the filter, and shows the connection', () => {
  const f = fact('projectSettings')
  expect(f.put.status).toBe(200)
  expect(f.put.valid).toBe(true)
  expect(f.put.body.projectKeys).toEqual(['AB', 'CD'])
  expect(f.put.body.defaultJql).toBe('labels = backend')
  expect(f.put.body.connection).toMatchObject({
    name: 'Acme prod',
    baseUrl: 'https://acme.atlassian.net',
    accountName: 'Ann Lee',
    lastError: null,
  })
  expect(Object.keys(f.put.body.connection).sort()).toEqual([
    'accountName',
    'baseUrl',
    'id',
    'lastError',
    'name',
  ])
  expect(f.getAfterPut).toEqual(f.put.body)
})

dbTest('a blank filter is stored as none, and the shortest body is accepted', () => {
  const f = fact('projectSettings')
  expect(f.putBlankJql).toEqual({ status: 200, defaultJql: null })
  expect(f.putMinimal.status).toBe(200)
  expect(f.putMinimal.body).toEqual({
    connectionId: null,
    connection: null,
    projectKeys: [],
    defaultJql: null,
    agentChanges: true,
    agentInstructions: null,
  })
  expect(f.getAfterMinimal).toEqual(f.putMinimal.body)
})

dbTest('a connection counts the projects that use it', () => {
  expect(fact('projectSettings').projectCount).toBeGreaterThanOrEqual(1)
})

dbTest('deleting a connection leaves its projects with no Jira, and their scope', () => {
  const f = fact('projectSettings')
  expect(f.delDoomed).toBe(204)
  expect(f.delDoomedAgain).toBe(404)
  expect(f.afterDelete).toEqual({
    connectionId: null,
    connection: null,
    projectKeys: ['ZZ'],
    defaultJql: null,
    agentChanges: true,
    agentInstructions: null,
  })
  expect(f.issuesAfterDelete).toEqual({
    status: 409,
    error: 'This project has no Jira connection',
  })
})

dbTest('removing a project\'s settings is idempotent, and a missing project is a 404', () => {
  const f = fact('projectSettings')
  expect(f.delSettings).toBe(204)
  expect(f.delSettingsAgain).toBe(204)
  expect(f.delSettingsMissing).toBe(404)
  expect(f.getAfterDelete).toEqual({
    connectionId: null,
    connection: null,
    projectKeys: [],
    defaultJql: null,
    agentChanges: true,
    agentInstructions: null,
  })
})

dbTest('deleting a project deletes its Jira settings', () => {
  expect(fact('projectSettings').orphanRows).toBe(0)
})

// --- listing, searching, viewing ---------------------------------------------------

dbTest('without a Jira connection the issue routes are a 409, and an unknown project a 404', () => {
  const f = fact('issues')
  expect(f.noJiraList).toEqual({ status: 409, error: 'This project has no Jira connection' })
  expect(f.noJiraDetail).toBe(409)
  expect(f.unknownProjectList).toBe(404)
})

dbTest("the default list is the person's open issues in scope, mapped to summaries", () => {
  const f = fact('issues').mine
  expect(f.status).toBe(200)
  expect(f.valid).toBe(true)
  expect(f.jql).toEqual({
    jql: 'project in ("AB", "CD") AND (labels = backend) AND assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC',
    fields: ['summary', 'status', 'issuetype', 'priority', 'assignee', 'updated'],
    maxResults: 25,
  })
  expect(f.body.nextCursor).toBe('page-2')
  expect(f.body.issues).toHaveLength(1)
  expect(f.body.issues[0]).toEqual({
    key: 'AB-1',
    id: '10001',
    summary: 'Login fails with a plus sign',
    status: 'In Progress',
    statusCategory: 'indeterminate',
    issueType: 'Bug',
    priority: 'High',
    assignee: 'Ann Lee',
    updatedAt: '2026-03-04T12:30:00.000Z',
    url: 'https://acme.atlassian.net/browse/AB-1',
  })
})

dbTest("paging passes Jira's token through, and the last page has no cursor", () => {
  const f = fact('issues').page2
  expect(f.request).toMatchObject({ maxResults: 1, nextPageToken: 'page-2' })
  expect(f.body.nextCursor).toBeNull()
  expect(f.body.issues[0].key).toBe('AB-2')
})

dbTest('the tabs and the page size become the JQL', () => {
  const f = fact('issues')
  expect(f.recentJql).toBe(
    'project in ("AB", "CD") AND (labels = backend) AND issue in issueHistory() ORDER BY lastViewed DESC',
  )
  expect(f.allBody.jql).toBe(
    'project in ("AB", "CD") AND (labels = backend) ORDER BY updated DESC',
  )
  expect(f.allBody.maxResults).toBe(50)
})

dbTest('an issue key is fetched directly, not searched for', () => {
  const f = fact('issues').byKey
  expect(f.status).toBe(200)
  expect(f.gets).toEqual(['AB-1'])
  expect(f.searches).toBe(0)
  expect(f.body.issues.map((i: { key: string }) => i.key)).toEqual(['AB-1'])
  expect(f.body.nextCursor).toBeNull()
})

dbTest('a key that does not exist falls through to a text search', () => {
  const f = fact('issues').missingKey
  expect(f.status).toBe(200)
  expect(f.gets).toEqual(['AB-9999'])
  expect(f.jql).toBe(
    'project in ("AB", "CD") AND (labels = backend) AND summary ~ "AB 9999*" ORDER BY updated DESC',
  )
})

dbTest('a bare number is tried against each Jira project key, and the ones found are returned', () => {
  const f = fact('issues')
  expect(f.byNumber).toEqual({
    status: 200,
    keys: ['AB-12', 'CD-12'],
    gets: ['AB-12', 'CD-12'],
    searches: 0,
  })
  expect(f.byNumberPartial).toEqual({ status: 200, keys: ['AB-1'], gets: ['AB-1', 'CD-1'] })
})

dbTest('words are a text search, whatever tab was asked for, with reserved characters removed', () => {
  expect(fact('issues').byText).toEqual({
    status: 200,
    jql: 'project in ("AB", "CD") AND (labels = backend) AND summary ~ "login bug*" ORDER BY updated DESC',
  })
})

dbTest('a search of nothing but punctuation is an empty list without asking Jira', () => {
  expect(fact('issues').punctuation).toEqual({
    status: 200,
    body: { issues: [], nextCursor: null },
    requests: 0,
  })
})

dbTest('a later page of a key search does not look the key up again', () => {
  expect(fact('issues').keyWithCursor).toEqual({ gets: [], searches: 1 })
})

dbTest('a bad query is a 400 before Jira is asked', () => {
  const f = fact('issues')
  expect(f.badLimit).toBe(400)
  expect(f.badTab).toBe(400)
  expect(f.badKeyPath).toBe(400)
})

dbTest("a filter Jira cannot parse is a 400 with Jira's own words", () => {
  const f = fact('issues').badJql
  expect(f.status).toBe(400)
  expect(f.error).toContain('Jira rejected the search')
  expect(f.error).toContain("Error in the JQL Query: Expecting ')'.")
})

dbTest('a refused token is a 502 that names the connection, is recorded on it, and shows no token', () => {
  const f = fact('issues')
  expect(f.refusedList.status).toBe(502)
  expect(f.refusedList.error).toBe(
    'Jira refused the token for Acme prod; check it in Settings → Jira',
  )
  expect(f.refusedDetail).toBe(502)
  expect(f.lastErrorAfterRefusal).toContain('refused the token')
})

dbTest('rate limiting is a 503, a Jira error a 502, an odd 400 outside a search a 502, an outage a 503', () => {
  const f = fact('issues')
  expect(f.limited.status).toBe(503)
  expect(f.limited.error).toContain('rate limiting')
  expect(f.limited.error).toContain('30 s')
  expect(f.serverError.status).toBe(502)
  expect(f.oddBadRequest).toBe(502)
  expect(f.unreachableList.status).toBe(503)
  expect(f.unreachableDetail).toBe(503)
})

dbTest('the detail is the issue plus the exact Markdown an attach would save', () => {
  const f = fact('issues').detail
  expect(f.status).toBe(200)
  expect(f.valid).toBe(true)
  expect(f.keys).toEqual(
    [
      'assignee',
      'id',
      'issueType',
      'issueUpdatedAt',
      'key',
      'markdown',
      'priority',
      'status',
      'statusCategory',
      'summary',
      'updatedAt',
      'url',
    ].sort(),
  )
  expect(f.key).toBe('AB-1')
  expect(f.issueUpdatedAt).toBe('2026-03-04T12:30:00.000Z')
  expect(f.markdown).toContain('# AB-1234'.replace('1234', '1: Login fails with a plus sign'))
  expect(f.markdown).toContain('### Problem')
  expect(f.markdown).toContain('- open /login')
  expect(f.markdown).toContain('## Comments (2)')
  expect(f.markdown.indexOf('Reproduced on staging.')).toBeLessThan(
    f.markdown.indexOf('Looking into the encoder.'),
  )
  expect(f.markdown).toContain('**Link:** https://acme.atlassian.net/browse/AB-1')
})

dbTest('an issue Jira does not have is a 404', () => {
  expect(fact('issues').detailMissing).toEqual({ status: 404, error: 'Jira issue not found' })
})

// --- attaching a task ------------------------------------------------------------

dbTest('attaching needs a project with Jira, a real session, a valid key and an issue that exists', () => {
  const f = fact('attach')
  expect(f.attachNoJira).toEqual({ status: 409, error: 'This project has no Jira connection' })
  expect(f.attachUnknownSession).toBe(404)
  expect(f.attachBadKey).toBe(400)
  expect(f.attachNoBody).toBe(400)
  expect(f.attachMissing).toEqual({ status: 404, error: 'Jira issue not found', rows: 0 })
})

dbTest('attaching saves the task as AB-1.md with its origin, through the upload path', () => {
  const f = fact('attach').first
  expect(f.status).toBe(201)
  expect(f.keys).toEqual(['alreadyInSession', 'file'])
  expect(f.fileValid).toBe(true)
  expect(f.alreadyInSession).toBe(false)
  // Nothing has taken it yet: it waits for the next message.
  expect(f.waiting).toBe(true)
  expect(f.file).toMatchObject({
    originalFilename: 'AB-1.md',
    mimeType: 'text/markdown',
    status: 'ready',
    origin: {
      kind: 'jira',
      key: 'AB-1',
      summary: 'Login fails with a plus sign',
      status: 'In Progress',
      statusCategory: 'indeterminate',
      issueType: 'Bug',
      url: 'https://acme.atlassian.net/browse/AB-1',
      issueUpdatedAt: '2026-03-04T12:30:00.000Z',
    },
  })
  expect(typeof f.file.origin.fetchedAt).toBe('string')
  expect(f.statusCategoryValid).toBe(true)
  // The row, the listing and the manifest all carry it.
  expect(f.rowOrigin).toEqual(f.file.origin)
  expect(f.listedOrigin).toEqual(f.file.origin)
  expect(f.manifestMentionsTask).toBe(true)
})

dbTest('what is saved is byte for byte what the preview showed', () => {
  const f = fact('attach').first
  expect(f.onDiskIsDetailMarkdown).toBe(true)
  expect(f.onDiskStartsWith).toStartWith('# AB-1: Login fails with a plus sign')
})

dbTest('attaching an unchanged task again returns the same pending file and adds nothing', () => {
  expect(fact('attach').again).toEqual({
    status: 201,
    sameFile: true,
    alreadyInSession: false,
    waiting: true,
    rows: 1,
    blobs: 1,
  })
})

dbTest('once a turn has announced it, attaching it again says it is already in the session', () => {
  expect(fact('attach').announcedAgain).toEqual({
    status: 201,
    sameFile: true,
    alreadyInSession: true,
    waiting: false,
  })
})

dbTest('a task that changed in Jira is a new file, with the new state in its origin', () => {
  const f = fact('attach').changed
  expect(f.status).toBe(201)
  expect(f.newFile).toBe(true)
  expect(f.alreadyInSession).toBe(false)
  expect(f.rows).toBe(2)
  expect(f.origin).toMatchObject({ key: 'AB-1', status: 'Done', statusCategory: 'done' })
  expect(f.detailMarkdownMatchesNewFile).toBe(true)
})

dbTest('identical bytes uploaded by hand are kept as they are: the attach finds that file, with no origin', () => {
  expect(fact('attach').overHand).toEqual({
    uploadStatus: 201,
    status: 201,
    sameFile: true,
    origin: null,
    alreadyInSession: false,
    waiting: true,
    rows: 1,
  })
})

dbTest('two attaches of the same task at once end with one file', () => {
  expect(fact('attach').race).toEqual({
    statuses: [201, 201],
    sameFile: true,
    rows: 1,
    blobs: 1,
  })
})

dbTest('a task in Cyrillic longer than the sniffer reads is accepted and readable', () => {
  expect(fact('attach').cyrillic).toEqual({
    status: 201,
    mime: 'text/markdown',
    textStatus: 200,
    textHasTitle: true,
    truncated: false,
  })
})

dbTest('a token Jira refuses during an attach stores nothing', () => {
  const f = fact('attach').attachRefused
  expect(f.status).toBe(502)
  expect(f.error).toContain('Jira refused the token')
  expect(f.rows).toBe(0)
})

dbTest('a session at its file limit refuses another task, and leaves nothing behind', () => {
  const f = fact('attach').quota
  expect(f.statuses).toEqual(Array.from({ length: f.limit }, () => 201))
  expect(f.refusal.status).toBe(400)
  expect(f.refusal.error).toContain(`limit (${f.limit})`)
  expect(f.rows).toBe(f.limit)
  expect(f.blobs).toBe(f.limit)
})

// --- the transcript's view -------------------------------------------------------

dbTest('a message file carries its origin: from the link, else the live file, else none', () => {
  const f = fact('transcript')
  const origin = (key: string) => ({
    kind: 'jira',
    key,
    summary: `Summary of ${key}`,
    status: 'Open',
    statusCategory: 'new',
    issueType: 'Task',
    url: `https://acme.atlassian.net/browse/${key}`,
    issueUpdatedAt: null,
    fetchedAt: '2026-03-05T08:00:00.000Z',
  })
  const [one, two, three, four] = f.files
  expect(one[0]).toMatchObject({ originalFilename: 'AB-1.md', origin: origin('AB-1') })
  // The link had none; the file still does.
  expect(two[0]).toMatchObject({ originalFilename: 'AB-2.md', origin: origin('AB-2') })
  // The file is gone; the link remembers the task.
  expect(three[0]).toEqual({
    id: null,
    originalFilename: 'AB-3.md',
    mimeType: null,
    sizeBytes: null,
    status: null,
    origin: origin('AB-3'),
  })
  // A malformed stored origin reads as none, over a file that has none.
  expect(four[0]).toMatchObject({ originalFilename: 'plain.md', origin: null })
  expect(f.routeStatus).toBe(200)
  expect(f.routeFirstOrigin).toBe('AB-1')
})

// --- previewing a text file ------------------------------------------------------

dbTest('text, markdown, json, csv, yaml and log files are served as text', () => {
  const f = fact('fileText')
  expect(f.uploads).toEqual([201, 201, 201, 201, 201, 201, 201])
  expect(f.md).toEqual({
    status: 200,
    body: { text: '# Title\n\nПривет, мир.\n', truncated: false },
  })
  expect(f.json.body).toEqual({ text: '{"a":1}\n', truncated: false })
  expect(f.csv.body).toEqual({ text: 'a,b\n1,2\n', truncated: false })
  expect(f.yaml.body).toEqual({ text: 'a: 1\n', truncated: false })
  expect(f.log.body).toEqual({ text: 'line one\nline two\n', truncated: false })
  expect(f.direct).toEqual(f.md.body)
})

dbTest('a PDF or an image is a 400, not a dump of bytes', () => {
  const f = fact('fileText')
  expect(f.pdf).toEqual({ status: 400, error: 'Not a text file' })
  expect(f.png).toEqual({ status: 400, error: 'Not a text file' })
})

dbTest('a file over 1 MiB is cut at 1 MiB, between characters, and says so', () => {
  const f = fact('fileText').big
  expect(f.status).toBe(200)
  expect(f.truncated).toBe(true)
  expect(f.replacement).toBe(false)
  expect(f.startsWith).toBe('aяя')
  // 1 MiB less the half of a character the cut fell inside.
  expect(f.bytes).toBe(1024 * 1024 - 1)
  expect(f.length).toBe(1 + (1024 * 1024 - 2) / 2)
})

dbTest('a file of exactly 1 MiB is not truncated', () => {
  expect(fact('fileText').exact).toEqual({ status: 200, truncated: false, length: 1024 * 1024 })
})

dbTest('a file of another session, an unknown id, a deleted file and vanished bytes are 404s; a malformed id a 400', () => {
  const f = fact('fileText')
  expect(f.crossSession).toBe(404)
  expect(f.unknownFile).toBe(404)
  expect(f.deleted).toBe(404)
  expect(f.vanished).toBe(404)
  expect(f.malformed).toBe(400)
})

// --- sending with no text --------------------------------------------------------

dbTest('an empty message needs something waiting to go with it', () => {
  const f = fact('emptySend')
  const refusal = 'Write a message or attach a file or task'
  expect(f.noFiles).toBe(refusal)
  expect(f.whitespace).toBe(refusal)
  expect(f.withPending).toBe('allowed')
})

dbTest('what is already announced, missing, deleted, or in another session does not count', () => {
  const f = fact('emptySend')
  const refusal = 'Write a message or attach a file or task'
  expect(f.onlyAnnounced).toBe(refusal)
  expect(f.onlyMissing).toBe(refusal)
  expect(f.onlyDeleted).toBe(refusal)
  expect(f.filesOnlyElsewhere).toBe(refusal)
})

dbTest('a message with text is always allowed', () => {
  expect(fact('emptySend').withText).toBe('allowed')
})

dbTest('over the route the refusal is a 400 in the usual envelope, and the cap on length stands', () => {
  const f = fact('emptySend')
  expect(f.emptyViaRoute).toEqual({
    status: 400,
    error: 'Write a message or attach a file or task',
  })
  expect(f.spacesViaRoute.status).toBe(400)
  expect(f.tooLong).toBe(400)
})

// --- over real HTTP --------------------------------------------------------------

dbTest('an http:// site on a port works end to end: connect, list, attach', () => {
  const f = fact('realHttp')
  expect(f.created).toEqual({ status: 201, baseUrl: f.listed.site })
  expect(f.listed.status).toBe(200)
  expect(f.listed.keys).toEqual(['AB-1'])
  expect(f.listed.url).toBe(`${f.listed.site}/browse/AB-1`)
  expect(f.attached).toEqual({ status: 201, filename: 'AB-1.md' })
})

dbTest('a token the site refuses is reported as refused even when the gateway cannot be reached', () => {
  expect(fact('realHttp').gatewayUnreachable).toEqual({
    status: 400,
    error: 'Jira rejected this email and token',
  })
})

dbTest("a wrong token over real HTTP is a 400 and the server's echo of it does not reach the answer", () => {
  const f = fact('realHttp').wrong
  expect(f.status).toBe(400)
  expect(f.error).toBe('Jira rejected this email and token')
  expect(f.echoed).toBe(false)
})
