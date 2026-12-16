// What agents are told when files or messages arrive while a turn runs
// (features/sessions/turn-relay.ts), driven with an in-memory file list.
// turn-steering-db.test.ts covers the same through a real turn and Postgres;
// this pins the bookkeeping: who is told what, once, and what is never said.

import { expect, test } from 'bun:test'
import './setup-env'
import type { ManifestFile } from '../src/features/attachments/manifest'
import {
  composeNotice,
  MAX_NOTICE_CHARS,
  type RelayFile,
  TurnRelay,
} from '../src/features/sessions/turn-relay'

const UPLOADS = '/tmp/attachments/sessions/ab/cd/s1/uploads'

const file = (id: string, name = `${id}.log`, origin: ManifestFile['origin'] = null): ManifestFile => ({
  id,
  originalFilename: name,
  storedName: `${id}-${name}`,
  mimeType: 'text/plain',
  sizeBytes: 100,
  checksum: '0'.repeat(64),
  lineCount: 3,
  pageCount: null,
  createdAt: new Date('2026-12-15T10:00:00Z'),
  origin,
})

function setup(initial: RelayFile[] = []) {
  let files: RelayFile[] = [...initial]
  let loads = 0
  let failNext = false
  const announced: string[][] = []
  let uploadsDirReads = 0
  const relay = new TurnRelay({
    sessionId: 's1',
    uploadsDir: () => {
      uploadsDirReads++
      return UPLOADS
    },
    loadFiles: async () => {
      loads++
      if (failNext) {
        failNext = false
        throw new Error('database is down')
      }
      return files.map((f) => ({ ...f }))
    },
    markAnnounced: async (ids) => {
      announced.push(ids)
      for (const f of files) if (ids.includes(f.file.id)) f.announcedSeq = 9
    },
  })
  relay.start(initial)
  return {
    relay,
    announced,
    add: (f: RelayFile) => files.push(f),
    remove: (id: string) => {
      files = files.filter((f) => f.file.id !== id)
    },
    loads: () => loads,
    uploadsDirReads: () => uploadsDirReads,
    failNextLoad: () => {
      failNext = true
    },
  }
}

const userFile = (id: string, name?: string): RelayFile => ({ file: file(id, name), announcedSeq: null })

test('nothing new: nothing said, and the uploads path is never even built', async () => {
  const s = setup([{ file: file('a'), announcedSeq: 3 }])
  expect(await s.relay.noticeFor('main')).toBe('')
  expect(await s.relay.noticeFor('agent-1')).toBe('')
  expect(s.uploadsDirReads()).toBe(0)
})

test('a file attached mid-turn is told to the lead agent once, and marked announced', async () => {
  const s = setup([{ file: file('a'), announcedSeq: 3 }])
  s.add(userFile('b', 'trace.log'))

  const first = await s.relay.noticeFor('main')
  expect(first).toContain('[attachments added] 1 file is now available')
  expect(first).toContain(`${UPLOADS}/b-trace.log`)
  expect(first).not.toContain('a.log')
  expect(s.announced).toEqual([['b']])

  expect(await s.relay.noticeFor('main')).toBe('')
})

test('each subagent is told on its own, and its telling does not mark anything announced', async () => {
  const s = setup()
  s.add(userFile('b'))

  expect(await s.relay.noticeFor('agent-1')).toContain('b.log')
  expect(await s.relay.noticeFor('agent-2')).toContain('b.log')
  expect(await s.relay.noticeFor('agent-1')).toBe('')
  expect(s.announced).toEqual([])
  // The lead agent still has to hear it itself.
  expect(await s.relay.noticeFor('main')).toContain('b.log')
})

test('a copy the agent made itself (announced on arrival) is not news to anyone', async () => {
  const s = setup()
  s.add({ file: file('j', 'AB-1.md'), announcedSeq: 4 })

  expect(await s.relay.noticeFor('main')).toBe('')
  expect(await s.relay.noticeFor('agent-1')).toBe('')
})

test('a file the lead agent was told about stays news to a subagent that was not', async () => {
  const s = setup()
  s.add(userFile('b'))
  await s.relay.noticeFor('main')
  // Its announcedSeq is set now; that must not make it look agent-made.
  expect(await s.relay.noticeFor('agent-1')).toContain('b.log')
})

test('a removed file is said to be gone to an agent that knew it, once', async () => {
  const s = setup([{ file: file('a', 'brief.md'), announcedSeq: 3 }])
  s.remove('a')

  const notice = await s.relay.noticeFor('main')
  expect(notice).toContain('[attachments removed]')
  expect(notice).toContain('brief.md')
  expect(await s.relay.noticeFor('main')).toBe('')
})

test('added then removed before an agent heard of it: that agent hears nothing about it', async () => {
  const s = setup()
  s.add(userFile('b'))
  await s.relay.noticeFor('main')
  s.remove('b')

  // agent-1 never knew b: neither added nor removed is news to it.
  expect(await s.relay.noticeFor('agent-1')).toBe('')
  // The lead agent knew: it is told b went.
  expect(await s.relay.noticeFor('main')).toContain('[attachments removed]')
})

test('messages to the lead agent are relayed to subagents, never back to the lead agent', async () => {
  const s = setup()
  const start = s.relay.hooks().SubagentStart?.[0]?.hooks[0]
  if (!start) throw new Error('no SubagentStart hook')
  await start(
    { hook_event_name: 'SubagentStart', agent_id: 'agent-1', agent_type: 'x', session_id: 'sdk', transcript_path: '', cwd: '' },
    undefined,
    { signal: new AbortController().signal },
  )

  s.relay.relay('use the staging config')

  const sub = await s.relay.noticeFor('agent-1')
  expect(sub).toContain('[message from the user]')
  expect(sub).toContain('use the staging config')
  expect(await s.relay.noticeFor('agent-1')).toBe('')
  expect(await s.relay.noticeFor('main')).toBe('')
})

test('a subagent that starts after a message does not get that message, but does get the files', async () => {
  const s = setup()
  s.add(userFile('b'))
  s.relay.relay('an older message')
  const start = s.relay.hooks().SubagentStart?.[0]?.hooks[0]
  if (!start) throw new Error('no SubagentStart hook')

  const out = (await start(
    { hook_event_name: 'SubagentStart', agent_id: 'agent-9', agent_type: 'x', session_id: 'sdk', transcript_path: '', cwd: '' },
    undefined,
    { signal: new AbortController().signal },
  )) as { hookSpecificOutput?: { hookEventName: string; additionalContext?: string } }

  expect(out.hookSpecificOutput?.hookEventName).toBe('SubagentStart')
  expect(out.hookSpecificOutput?.additionalContext).toContain('b.log')
  expect(out.hookSpecificOutput?.additionalContext).not.toContain('older message')
})

test('the hooks answer in the shape the SDK reads, and with nothing to say, nothing at all', async () => {
  const s = setup()
  const post = s.relay.hooks().PostToolUse?.[0]?.hooks[0]
  const failure = s.relay.hooks().PostToolUseFailure?.[0]?.hooks[0]
  if (!post || !failure) throw new Error('no PostToolUse hooks')
  const input = {
    hook_event_name: 'PostToolUse',
    session_id: 'sdk',
    transcript_path: '',
    cwd: '',
    tool_name: 'Read',
    tool_input: {},
    tool_response: {},
    tool_use_id: 't',
  } as never
  const signal = { signal: new AbortController().signal }

  expect(await post(input, 't', signal)).toEqual({})
  s.add(userFile('b'))
  expect(await post(input, 't', signal)).toEqual({
    hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: expect.stringContaining('b.log') },
  })
  s.add(userFile('c'))
  expect(await failure(input, 't', signal)).toEqual({
    hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: expect.stringContaining('c.log') },
  })
})

test('a read that fails says nothing and fails nothing; the next tool call tries again', async () => {
  const s = setup()
  s.add(userFile('b'))
  s.failNextLoad()

  expect(await s.relay.noticeFor('main')).toBe('')
  expect(await s.relay.noticeFor('main')).toContain('b.log')
})

test('parallel tool calls of one agent are told once between them', async () => {
  const s = setup()
  s.add(userFile('b'))

  const notices = await Promise.all([
    s.relay.noticeFor('agent-1'),
    s.relay.noticeFor('agent-1'),
    s.relay.noticeFor('agent-1'),
  ])

  expect(notices.filter((n) => n.includes('b.log'))).toHaveLength(1)
})

test('a burst of hooks shares one read of the files', async () => {
  const s = setup()
  s.add(userFile('b'))
  const before = s.loads()

  await Promise.all(['a1', 'a2', 'a3', 'a4'].map((agent) => s.relay.noticeFor(agent)))

  expect(s.loads() - before).toBe(1)
})

test('a notice is kept under the hook output cap, a long message cut short', () => {
  const many = Array.from({ length: 400 }, (_, i) => file(`f${i}`, `${'x'.repeat(60)}-${i}.log`))
  const capped = composeNotice(UPLOADS, many, [], [])
  expect(capped.length).toBeLessThanOrEqual(MAX_NOTICE_CHARS + 200)
  expect(capped).toContain('ATTACHMENTS.md')

  const long = composeNotice(UPLOADS, [], [], ['y'.repeat(10_000)])
  expect(long).toContain('[cut short]')
  expect(long.length).toBeLessThan(MAX_NOTICE_CHARS)
})

test('a Jira copy that arrives mid-turn is named as the task', async () => {
  const s = setup()
  s.add({
    file: file('j', 'AB-7.md', {
      kind: 'jira',
      key: 'AB-7',
      summary: 'Login fails',
      status: 'In Progress',
      statusCategory: 'indeterminate',
      issueType: 'Bug',
      url: 'https://acme.atlassian.net/browse/AB-7',
      issueUpdatedAt: null,
      fetchedAt: '2026-12-15T10:00:00Z',
    }),
    announcedSeq: null,
  })

  const notice = await s.relay.noticeFor('main')
  expect(notice).toContain('Jira task AB-7 "Login fails"')
  expect(notice).toContain('Jira task files are copies of issues the user attached')
})

test('a file a message named is not told to the lead agent again, but subagents still hear of it', async () => {
  const s = setup()
  const crash = file('b', 'crash.log')
  // The worker claimed it with the message, stamping it before this relay ever
  // read it: the stamp must not make it look like the agent's own work.
  s.add({ file: crash, announcedSeq: 12 })
  s.relay.toldLead([crash])

  expect(await s.relay.noticeFor('main')).toBe('')
  expect(await s.relay.noticeFor('agent-1')).toContain('crash.log')
  expect(s.announced).toEqual([])
})
