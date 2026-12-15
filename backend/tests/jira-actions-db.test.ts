// The agent's Jira work against a real Postgres, a real filesystem and the real
// routes, with the fake Jira (tests/jira-fake.ts) in place of the network: the
// tasks it opens, the drafts it makes and who may send them, the changes it
// makes at once, the project's rules around all of them, and what a turn is
// given (the MCP server, the Talk-mode allow list, the prompt).
//
// The scenarios run once, in a child process (jira-actions-db-child.ts), against
// a cluster this file initdb's into /tmp and throws away afterwards — see
// attachments-db.test.ts and pg-cluster.ts for why a child. The child gathers
// facts; every assertion lives here.

import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { type Cluster, postgresBinDir, startTempCluster } from './pg-cluster'

const BACKEND = new URL('..', import.meta.url).pathname
const ATTACHMENTS_DIR = `/tmp/agentoo-db-test-jira-actions-attachments-${process.pid}`
const PROJECTS_DIR = `/tmp/agentoo-db-test-jira-actions-projects-${process.pid}`

// biome-ignore lint/suspicious/noExplicitAny: facts are whatever the child printed
type Facts = Record<string, any>

let cluster: Cluster | undefined
let facts: Facts = {}
let setupError = ''

const hasPostgres = Boolean(postgresBinDir())

if (hasPostgres) {
  try {
    cluster = await startTempCluster(join(BACKEND, 'src/db/migrations'))
    const child = Bun.spawn(['bun', join(BACKEND, 'tests/jira-actions-db-child.ts')], {
      cwd: BACKEND,
      env: {
        ...process.env,
        DATABASE_URL: cluster.connectionString,
        ATTACHMENTS_DIR,
        REDIS_URL: 'redis://127.0.0.1:1',
        PROJECTS_DIR,
        API_BASE_URL: 'http://127.0.0.1:8000/api',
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
  if (process.env.DUMP_FACTS) console.log(JSON.stringify(facts, null, 2))
})

// --- settings ----------------------------------------------------------------------

dbTest('the agent settings default to changes on, are saved, and survive a client that does not send them', () => {
  const f = fact('settings')
  expect(f.defaults).toEqual({ agentChanges: true, agentInstructions: null })
  expect(f.withAgent).toEqual({
    agentChanges: false,
    agentInstructions: 'Backend bugs: type Bug, component Backend.',
  })
  expect(f.olderClient).toEqual(f.withAgent)
  expect(f.tooLong).toBe(400)
})

dbTest('with changes turned off the agent still reads, and every change is refused before Jira sees it', () => {
  const f = fact('changesOff')
  expect(f.open).toBe(200)
  expect(f.change.status).toBe(409)
  expect(f.change.error).toContain('turned off')
  expect(f.status).toBe('In Progress')
})

// --- opening a task --------------------------------------------------------------------

dbTest('opening a task returns its text and keeps a copy that is already announced', () => {
  const f = fact('open')
  expect(f.status).toBe(200)
  expect(f.body).toEqual({
    key: 'AB-1',
    summary: 'Login fails with a plus sign',
    status: 'In Progress',
    url: 'https://acme.atlassian.net/browse/AB-1',
    truncated: false,
    startsWith: '# AB-1: Login fails with a plus sign\n\n- ',
  })
  // The path handed to the agent is the copy, byte for byte.
  expect(f.pathMatchesFile).toBe(true)
  // Stored at the running turn's seq, so neither the next turn nor the mid-turn
  // relay announces it back to the agent as news. AB-1 was first opened in an
  // earlier turn (changes off, above), and the same copy is the one it still is.
  expect(f.files).toEqual([
    { name: 'AB-1.md', announcedSeq: f.t1.seq - 1, origin: 'AB-1' },
    { name: 'CD-12.md', announcedSeq: f.t1.seq, origin: 'CD-12' },
  ])
  // And they are the session's, listed with its other files.
  expect(f.listed).toEqual(['AB-1.md', 'CD-12.md'])
  expect(f.missing).toBe(404)
})

dbTest('each task opened is one card under its turn, however often it is opened; reading is not held to the keys', () => {
  const f = fact('open')
  expect(f.again).toBe(200)
  // Reads are not changes: a task outside the keys can be read.
  expect(f.outside).toBe(200)
  expect(f.actions.map((a: Facts) => [a.kind, a.state, a.key, a.turnId])).toEqual([
    ['open', 'done', 'AB-1', f.t1.id],
    ['open', 'done', 'CD-12', f.t1.id],
  ])
  expect(f.actions.every((a: Facts) => a.valid && typeof a.fileId === 'string')).toBe(true)
  expect(f.events).toBe(3)
})

// --- reads -----------------------------------------------------------------------------

dbTest('people: assignable humans matching the name, by project or by issue', () => {
  const f = fact('reads')
  expect(f.people).toEqual({
    status: 200,
    body: {
      people: [
        { accountId: 'acct-2', displayName: 'Maksym Shmalii', email: null },
        { accountId: 'acct-3', displayName: 'Maksym Petrenko', email: null },
      ],
    },
  })
  expect(f.peopleByIssue).toEqual(['acct-1'])
})

dbTest('create options: the types, then a type’s fields with the required ones first and what agentoo sets left out', () => {
  const f = fact('reads')
  expect(f.types.project).toBe('AB')
  expect(f.types.issueTypes.map((t: Facts) => t.name)).toEqual(['Bug', 'Task', 'Story'])
  expect(f.types.fields).toBeNull()
  expect(f.bugFields.issueType).toEqual({ id: '1', name: 'Bug' })
  expect(f.bugFields.fields).toEqual([
    ['summary', true, null],
    ['priority', true, ['High', 'Medium', 'Low']],
    ['description', false, null],
    ['components', false, ['Backend', 'Frontend']],
    ['customfield_10050', false, ['S1', 'S2']],
  ])
  expect(f.noType).toEqual({ status: 400, error: 'AB has no issue type "Epic". It has: Bug, Task, Story' })
  expect(f.outsideTypes.status).toBe(403)
})

dbTest('transitions list where a task can go and what each needs', () => {
  const t = fact('reads').transitions
  expect(t.status).toBe('In Progress')
  expect(t.transitions.map((x: Facts) => [x.name, x.to, x.requiredFields.map((r: Facts) => r.fieldId)])).toEqual([
    ['Ready for QA', 'Ready for QA', []],
    ['Done', 'Done', ['resolution']],
    ['Reopen', 'To Do', []],
  ])
})

dbTest('the agent’s JQL is ANDed inside the scope, and cannot break out of it or reorder it', () => {
  const f = fact('reads')
  expect(f.jql.status).toBe(200)
  expect(f.jql.sent).toBe('project in ("AB") AND (labels = auth) ORDER BY updated DESC')
  expect(f.orderBy).toBe(400)
  expect(f.escape).toBe(400)
  expect(f.words.status).toBe(200)
})

// --- creating a task ---------------------------------------------------------------------

dbTest('a new task is a draft first: checked against Jira, its project filled in, nothing created', () => {
  const f = fact('create')
  expect(f.draft).toMatchObject({ status: 201, state: 'draft', kind: 'create', project: 'AB', sentBy: null, valid: true })
  expect(f.draft.turnId).toBe(fact('open').t1.id)
  expect(f.draft.note).toContain('nothing is in Jira yet')
  // The card names the assignee, not their accountId.
  expect(f.draft.context).toEqual({ target: null, assigneeName: 'Maksym Shmalii' })
  expect(f.createdBeforeSend).toBe(0)
  expect(f.badType.status).toBe(400)
  expect(f.outside.status).toBe(403)
  expect(f.outside.error).toContain('outside this project')
})

dbTest('the agent cannot send a draft in the turn that made it; a person can, once', () => {
  const f = fact('create')
  expect(f.agentSameTurn.status).toBe(403)
  expect(f.agentSameTurn.error).toContain('has not seen it yet')
  expect(f.sent).toMatchObject({ status: 200, state: 'done', sentBy: 'user', error: null })
  expect(f.sent.result).toMatchObject({
    key: 'AB-101',
    url: 'https://acme.atlassian.net/browse/AB-101',
    summary: 'Saving a profile crashes',
    status: 'To Do',
    statusCategory: 'new',
  })
  expect(f.sentAgain.status).toBe(409)
})

dbTest('what reaches Jira: the fields, labels made Jira-safe, the mention, and one Agentoo mark', () => {
  const f = fact('create')
  expect(f.issue).toEqual({
    summary: 'Saving a profile crashes',
    issueType: 'Bug',
    assignee: 'Maksym Shmalii',
    priority: 'High',
    labels: ['be-bug', 'crash'],
    components: ['Backend'],
    text: 'Steps\nOpen the profileSave\nAsk <@acct-4>.\n— Agentoo',
    marks: 1,
  })
  // The new task's copy is in the session, announced, and the result points at it.
  expect(f.copy).toEqual([{ announcedSeq: fact('open').t1.seq, origin: 'AB-101' }])
  expect(typeof f.sent.result.fileId).toBe('string')
})

dbTest('two presses of Send reach Jira once', () => {
  const f = fact('race')
  expect(f.statuses).toEqual([200, 409])
  expect(f.created).toBe(1)
})

// --- comments ----------------------------------------------------------------------------

dbTest('a draft is revised in place, by the agent or on its card, and a discarded one cannot be sent', () => {
  const f = fact('comment')
  expect(f.first).toEqual({
    status: 201,
    state: 'draft',
    context: {
      target: {
        key: 'AB-1',
        summary: 'Login fails with a plus sign',
        status: 'In Progress',
        statusCategory: 'indeterminate',
      },
    },
  })
  expect(f.revised.status).toBe(201)
  expect(f.revised.body).toBe('Fixed in the encoder; see PR #12.')
  expect(f.wrongKind.status).toBe(400)
  expect(f.edited).toEqual({ status: 200, body: 'Fixed in the encoder; see PR #12. Thanks Bo!' })
  expect(f.discarded).toEqual({ status: 200, state: 'discarded' })
  expect(f.sendDiscarded.status).toBe(409)
})

dbTest('after the user writes again, the agent may send the draft: the edited text, marked, posted once', () => {
  const f = fact('comment')
  expect(f.agentSends).toEqual({
    status: 200,
    state: 'done',
    sentBy: 'agent',
    commentUrl: 'https://acme.atlassian.net/browse/AB-1?focusedCommentId=1001',
  })
  expect(f.added).toBe(1)
  expect(f.postedText).toBe('Fixed in the encoder; see PR #12. Thanks Bo!\n— Agentoo')
  expect(f.postedMarks).toBe(1)
})

// --- moving and assigning ------------------------------------------------------------------

dbTest('moving happens at once, matched by status name whatever its case', () => {
  const f = fact('direct')
  expect(f.moved).toMatchObject({ status: 201, state: 'done', from: 'In Progress', to: 'Ready for QA' })
  expect(f.moved.turnId).toBe(fact('comment').t2)
  expect(f.fakeStatus).toBe('Ready for QA')
})

dbTest('a move that does not fit changes nothing and says what would', () => {
  const f = fact('direct')
  expect(f.nowhere.status).toBe(400)
  expect(f.nowhere.error).toContain('Available: "Start" (id 11) → In Progress')
  expect(f.same).toEqual({ status: 400, error: 'AB-1 is already in Ready for QA' })
  expect(f.needsResolution.status).toBe(400)
  expect(f.needsResolution.error).toContain('resolution (Resolution: one of Done, Won\'t Do)')
  expect(f.withResolution).toEqual({ status: 201, to: 'Done' })
})

dbTest('Jira refusing a change is a 403 in its words, and does not mark the token bad', () => {
  const f = fact('direct')
  expect(f.forbidden).toEqual({
    status: 403,
    error: 'Jira did not allow this: You do not have permission to transition this issue.',
  })
  expect(f.connectionLastError).toBeNull()
  expect(f.outsideMove.status).toBe(403)
})

dbTest('assigning: to me, to someone by accountId, and to nobody', () => {
  const f = fact('direct')
  expect(f.assignMe).toEqual({ status: 201, before: null, after: 'Ann Lee' })
  expect(f.assignMaksym).toMatchObject({ status: 201, after: 'Maksym Shmalii' })
  expect(f.assignMaksym.context.assigneeName).toBe('Maksym Shmalii')
  expect(f.nobodyKnown.status).toBe(400)
  expect(f.nobodyKnown.error).toContain('find_people')
  expect(f.unassign).toEqual({ status: 201, after: null })
  expect(f.fakeAssignee).toBeNull()
})

// --- editing ---------------------------------------------------------------------------------

dbTest('fields change at once; a description waits as a draft and is appended with one mark however often', () => {
  const f = fact('edit')
  expect(f.summaryOnly).toEqual({
    status: 201,
    state: 'done',
    changed: ['labels', 'summary'],
    fakeSummary: 'Generated task ten, renamed',
    fakeLabels: ['two-words'],
  })
  expect(f.append).toEqual({ state: 'draft', sent: 200 })
  expect(f.afterAppends).toEqual({
    text: 'Task number 10.\nRoot cause: the cache.\nFixed in PR #13.\n— Agentoo',
    marks: 1,
  })
})

dbTest('replacing a description with images is refused at send, and the draft stays with the reason', () => {
  const f = fact('edit')
  expect(f.replace.draft).toBe(201)
  expect(f.replace.send.status).toBe(400)
  expect(f.replace.stillDraft).toBe('draft')
  expect(f.replace.error).toContain('images, attachments or macros')
  expect(f.fieldRefused).toEqual({
    status: 400,
    error: 'Jira refused the change: customfield_99999: Field cannot be set.',
  })
})

dbTest('the next turn hears what the person did in the app: sent, edited, discarded; once', () => {
  const f = fact('news')
  const lines = f.note.split('\n')
  expect(lines[0]).toBe('[Jira] Since your last reply, the user acted on your Jira drafts in the app:')
  expect(f.note).toMatch(/- Sent draft [0-9a-f-]+ \(create a bug in AB: "Saving a profile crashes"\): created AB-101 \(https:\/\/acme\.atlassian\.net\/browse\/AB-101\)\./)
  expect(f.note).toMatch(/- Discarded draft [0-9a-f-]+ \(comment on AB-2\)\./)
  // The comment the person edited and the agent then sent itself: the agent
  // knows how that ended, so it is not news.
  expect(f.note).not.toContain('comment on AB-1')
  // Every send pressed in the app is there; what the agent did itself is not.
  expect(f.note).not.toContain('move AB-1')
  expect(f.count).toBe(5)
  expect(f.again).toBe('')
  expect(f.restored).toBe(f.count)
})

dbTest('a draft the agent revised moves under the turn that revised it, and waits for the user again', () => {
  const f = fact('revisedWaits')
  expect(f.madeTurn).toBe(f.first)
  expect(f.revisedTurn).toBe(f.second)
  expect(f.sameTurn.status).toBe(403)
  expect(f.nextTurn).toBe(200)
})

dbTest('one turn may ask for so many changes and no more; reading and a person are not limited', () => {
  const f = fact('budget')
  expect(f.agent.status).toBe(429)
  expect(f.open).toBe(200)
  expect(f.user).toBe(201)
})

// --- the Telegram bot's cards ---------------------------------------------------------------------

dbTest('a draft’s Telegram card is stored per topic, moves to a newer message, and goes with its draft', () => {
  const f = fact('cards')
  expect(f.first).toEqual({ previousMessageId: null })
  expect(f.listed).toEqual([
    { chatId: 777_001, thread: 31, actionId: f.draftId, turnId: f.turn, messageId: 500, shown: 'v1' },
  ])
  expect(f.elsewhere).toBe(0)
  expect(f.moved).toEqual({ previousMessageId: 500 })
  expect(f.afterMove).toEqual([{ messageId: 600, turnId: f.later, shown: 'v3' }])
  expect(f.afterDrop).toBe(0)
  expect(f.afterActionDeleted).toBe(0)
})

// --- permissions -------------------------------------------------------------------------------

dbTest('the permission check answers per Jira project, or across all when the project has no keys', () => {
  const f = fact('permissions')
  expect(f.scoped.checks).toEqual([
    { projectKey: 'AB', browse: true, create: true, edit: true, transition: true, assign: true, comment: true },
    { projectKey: 'CD', browse: true, create: false, edit: false, transition: false, assign: false, comment: false },
    // A key Jira does not know: nothing, rather than an error for the whole list.
    { projectKey: 'ZZ', browse: false, create: false, edit: false, transition: false, assign: false, comment: false },
  ])
  expect(f.any.checks).toEqual([
    { projectKey: null, browse: true, create: true, edit: true, transition: true, assign: true, comment: true },
  ])
})

// --- a turn ----------------------------------------------------------------------------------------

dbTest('a turn of a project with Jira gets the agentoo-jira server, run by this Bun, for this session', () => {
  const f = fact('turn')
  expect(f.server).toEqual({
    type: 'stdio',
    command: f.execPath,
    args: [expect.stringMatching(/\/src\/features\/jira\/agent-mcp\.ts$/)],
    env: {
      AGENTOO_API_BASE: expect.stringMatching(/\/api$/),
      AGENTOO_SESSION_ID: f.sessionId,
      AGENTOO_JIRA_TOOLS: 'all',
    },
  })
  expect(f.bareServers).toEqual([])
})

dbTest('in Talk the server only reads, and only its read tools join the allow list', () => {
  const f = fact('turn')
  expect(f.qaTools).toBe('read')
  const jiraTools = f.qaAllowed.filter((t: string) => t.startsWith('mcp__'))
  expect(jiraTools).toEqual([
    'mcp__agentoo-jira__search',
    'mcp__agentoo-jira__open_task',
    'mcp__agentoo-jira__find_people',
    'mcp__agentoo-jira__create_options',
    'mcp__agentoo-jira__transitions',
    'mcp__agentoo-jira__drafts',
  ])
  expect(f.bareAllowed.some((t: string) => t.startsWith('mcp__'))).toBe(false)
  expect(f.codeAllowed).toBeNull()
})

dbTest('the prompt says where Jira is, the rules, the team’s instructions, and the session’s drafts', () => {
  const { block, offBlock } = fact('turn')
  expect(block.startsWith('<jira>\nThis project works with Jira at https://acme.atlassian.net, in Jira projects AB.')).toBe(true)
  expect(block).toContain('Change Jira only when the user asks for it')
  expect(block).toContain('make drafts. Do not ask before drafting')
  expect(block).toContain('Changes stay within AB')
  expect(block).toContain('The team’s instructions for Jira work:\nWrite tasks in English. Backend bugs: type Bug, component Backend.')
  expect(block).toMatch(/- Draft [0-9a-f-]+, waiting for the user: comment on AB-2\n/)
  expect(block).toContain('- Sent by the user: created AB-102 "Pressed twice"')
  expect(block).toContain('- Done: moved AB-1 to Ready for QA')
  expect(block).toContain('(the last send failed: AB-11')
  expect(block.endsWith('</jira>')).toBe(true)

  expect(offBlock).toContain('Changes to Jira are turned off for this project')
  expect(offBlock).not.toContain('make drafts')
})
