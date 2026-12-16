// Messages sent while a turn runs, and files attached while it runs — gathered
// against a real Postgres, through a real `runTurn` and a real `sendMessage`.
//
// Faked, as in turn-records-db-child.ts and for the same reasons: the SDK's
// `query` (nothing may reach Anthropic), `runner-options` (it shells out to
// git), BullMQ and Redis (not running). The fake `query` reads the turn's input
// stream the way the CLI does, and reports what it read back in
// `user_message_uuids`, the way the CLI does. The control channel is wired
// straight through: `publishControl` (what `sendMessage` and Stop call) reaches
// the handler the running turn subscribed, as Redis would deliver it.
//
// The child gathers facts; every assertion lives in turn-steering-db.test.ts.

import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { mock } from 'bun:test'
import type {
  HookCallbackMatcher,
  HookEvent,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import { assertDisposableTestDb } from './disposable-db-guard'

await assertDisposableTestDb()

type Input = AsyncIterator<SDKUserMessage>
type Hooks = Partial<Record<HookEvent, HookCallbackMatcher[]>>
interface Turn {
  input: Input
  hooks: Hooks
  aborted: () => Promise<void>
}

/** What the next `query()` does. */
let behaviour: (turn: Turn) => AsyncGenerator<SDKMessage> = async function* () {}
/** What `interrupt()` answers. */
let receipt: { still_queued: string[] } | undefined
let interruptCalls = 0
let lastHooks: Hooks = {}
let lastAbort: AbortController | undefined

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ prompt }: { prompt: AsyncIterable<SDKUserMessage> }) => {
    const input = prompt[Symbol.asyncIterator]()
    const abort = lastAbort
    const aborted = () =>
      new Promise<void>((resolve) => {
        if (!abort || abort.signal.aborted) resolve()
        else abort.signal.addEventListener('abort', () => resolve(), { once: true })
      })
    const stream = behaviour({ input, hooks: lastHooks, aborted })
    return Object.assign(stream, {
      interrupt: async () => {
        interruptCalls++
        return receipt
      },
    })
  },
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY: '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__',
}))

/** Session turns queued to run (job name 'turn'); other queues' jobs — the
 * turn-ended notice every endTurn sends — are not what these tests count. */
const enqueued: unknown[] = []
mock.module('bullmq', () => ({
  Queue: class {
    async add(name: string, data: unknown) {
      if (name === 'turn') enqueued.push(data)
      return { id: `job-${enqueued.length}` }
    }
    async upsertJobScheduler() {}
    async close() {}
  },
  Worker: class {
    on() {
      return this
    }
    async close() {}
  },
}))

mock.module('ioredis', () => {
  class FakeRedis {
    on() {
      return this
    }
    async quit() {}
    disconnect() {}
  }
  return { default: FakeRedis, Redis: FakeRedis }
})

const B = new URL('../src', import.meta.url).pathname

type Published = { kind: string; sessionId: string; [key: string]: unknown }
const published: Published[] = []
const controls = new Map<string, (event: { kind: string }) => void>()

const realEvents = await import(`${B}/lib/events.ts`)
mock.module(`${B}/lib/events.ts`, () => ({
  ...realEvents,
  publishSessionEvent: async (event: Published) => {
    published.push(JSON.parse(JSON.stringify(event)) as Published)
  },
  publishControl: async (sessionId: string, event: { kind: string }) => {
    controls.get(sessionId)?.(event)
  },
  subscribeControl: (sessionId: string, onEvent: (event: { kind: string }) => void) => {
    controls.set(sessionId, onEvent)
    return () => controls.delete(sessionId)
  },
}))

mock.module(`${B}/features/sessions/runner-options.ts`, () => ({
  optionsFor: async (
    _session: unknown,
    _slug: string,
    abortController: AbortController,
    _key: unknown,
    _mode: unknown,
    turnHooks: Hooks = {},
  ) => {
    lastHooks = turnHooks
    lastAbort = abortController
    return { cwd: tmpdir() }
  },
}))

// The router is real but for its one model call: every auto message reads as
// a change request, so it is decided as Code.
// Taken eagerly: mock.module rebinds the live namespace, so reading
// `realAutoMode.resolveAutoMode` at call time would find this replacement.
const realAutoMode = await import(`${B}/features/sessions/auto-mode.ts`)
const realResolveAutoMode = realAutoMode.resolveAutoMode
mock.module(`${B}/features/sessions/auto-mode.ts`, () => ({
  ...realAutoMode,
  resolveAutoMode: (args: Parameters<typeof realResolveAutoMode>[0]) =>
    realResolveAutoMode(args, async () => ({
      mode: 'code' as const,
      verdict: 'make_changes' as const,
      reason: 'asks for a change',
      costUsd: 0,
    })),
}))

const { asc, eq } = await import('drizzle-orm')
const { closeDb, db } = await import('@/db/client')
const { messages, projects, sessionFiles, sessions } = await import('@/db/schema')
const { sendMessage, interruptSession } = await import('@/features/sessions/service')
const { uploadFile, deleteFile } = await import('@/features/attachments/service')
const { runTurn } = await import('@/queue/session-run.worker')

const facts: Record<string, unknown> = {}
const PROJECT_ID = randomUUID()

const sdk = (m: Record<string, unknown>) =>
  ({ uuid: randomUUID(), session_id: 'sdk-1', parent_tool_use_id: null, ...m }) as unknown as SDKMessage
const toolCall = (id: string) =>
  sdk({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: '/tmp/a.ts' } }],
    },
  })
const toolAnswer = (id: string) =>
  sdk({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x' }] },
  })
const reply = (text: string, read: string[] = []) =>
  sdk({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    ...(read.length > 0 && { user_message_uuid: read.at(-1), user_message_uuids: read }),
  })
const done = (read: string[] = []) =>
  sdk({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'done',
    num_turns: 1,
    duration_ms: 1,
    duration_api_ms: 1,
    total_cost_usd: 0,
    usage: {},
    modelUsage: {},
    permission_denials: [],
    ...(read.length > 0 && { user_message_uuid: read.at(-1), user_message_uuids: read }),
  })

async function newSession(): Promise<string> {
  const [row] = await db
    .insert(sessions)
    .values({
      projectId: PROJECT_ID,
      status: 'idle',
      orchestrator: 'orchestrator',
      worktreePath: `/tmp/agentoo-steering-wt-${randomUUID()}`,
    })
    .returning()
  if (!row) throw new Error('no session row')
  return row.id
}

/** A session with a turn about to run on `text`, sent in `mode`. */
async function queuedTurn(text = 'do the thing', mode: 'code' | 'qa' | 'auto' = 'code') {
  const sessionId = await newSession()
  const prompt = await sendMessage(sessionId, text, mode)
  return { sessionId, promptId: prompt.id }
}

const rowOf = async (id: string) => {
  const [row] = await db.select().from(messages).where(eq(messages.id, id))
  if (!row) throw new Error(`no message ${id}`)
  return row
}
const promptRow = async (id: string) => {
  const r = await rowOf(id)
  return {
    pending: r.pending,
    delivery: r.delivery,
    steeredIntoId: r.steeredIntoId,
    started: r.turnStartedAt !== null,
    outcome: r.turnOutcome,
  }
}
const statusOf = async (sessionId: string) => {
  const [row] = await db.select().from(sessions).where(eq(sessions.id, sessionId))
  return row?.status
}
const rowsOf = (sessionId: string) =>
  db.select().from(messages).where(eq(messages.sessionId, sessionId)).orderBy(asc(messages.seq))
const textOf = (m: SDKUserMessage) =>
  typeof m.message.content === 'string' ? m.message.content : JSON.stringify(m.message.content)

const body = (text: string) => new Response(text).body as ReadableStream<Uint8Array>

/** Run one of the turn's hooks the way the SDK would, for the lead agent or,
 * with `agent`, for that subagent; what it adds to the agent's context. */
async function fireHook(hooks: Hooks, event: HookEvent, agent?: string): Promise<string> {
  const hook = hooks[event]?.[0]?.hooks[0]
  if (!hook) return ''
  const out = (await hook(
    {
      hook_event_name: event,
      session_id: 'sdk-1',
      transcript_path: '/tmp/t',
      cwd: '/tmp',
      ...(agent && { agent_id: agent, agent_type: 'agentoo:backend-dev' }),
      tool_name: 'Read',
      tool_input: {},
      tool_response: {},
      tool_use_id: 'toolu_1',
    } as never,
    'toolu_1',
    { signal: new AbortController().signal },
  )) as { hookSpecificOutput?: { additionalContext?: string } }
  return out.hookSpecificOutput?.additionalContext ?? ''
}

/** The deliveries the stream announced for one prompt, in order. */
const deliveriesOf = (id: string) =>
  published
    .filter((e) => e.kind === 'message' && (e.message as { id?: string })?.id === id)
    .map((e) => (e.message as { delivery?: unknown }).delivery ?? null)

async function main() {
  await db
    .insert(projects)
    .values({ id: PROJECT_ID, name: 'demo', slug: 'demo', source: 'empty', status: 'ready' })

  // --- a same-mode message goes into the running turn --------------------------------
  {
    const { sessionId, promptId } = await queuedTurn('fix the header')
    let steeredId = ''
    let pushed: SDKUserMessage | undefined
    let stateWhileHandedIn: unknown
    behaviour = async function* ({ input }) {
      const first = (await input.next()).value as SDKUserMessage
      yield toolCall('t1')
      steeredId = (await sendMessage(sessionId, 'also the footer')).id
      pushed = (await input.next()).value as SDKUserMessage
      stateWhileHandedIn = await promptRow(steeredId)
      yield toolAnswer('t1')
      yield reply('Both fixed.', [first.uuid as string, pushed.uuid as string])
      yield done([first.uuid as string, pushed.uuid as string])
    }
    await runTurn({ sessionId })
    facts.sameMode = {
      pushedText: pushed ? textOf(pushed) : null,
      pushedPriority: pushed?.priority,
      pushedOrigin: pushed?.origin,
      whileHandedIn: stateWhileHandedIn,
      steered: await promptRow(steeredId),
      steeredIntoIsPrompt: (await rowOf(steeredId)).steeredIntoId === promptId,
      host: await promptRow(promptId),
      status: await statusOf(sessionId),
      deliveries: deliveriesOf(steeredId),
      enqueuedAfter: enqueued.length,
    }
  }

  // --- a Talk message sent into a Code turn waits, and so does what follows it ----------
  {
    const { sessionId, promptId } = await queuedTurn('refactor it')
    const before = enqueued.length
    let talkId = ''
    let codeId = ''
    let readAfterSends: IteratorResult<SDKUserMessage> | 'nothing' = 'nothing'
    behaviour = async function* ({ input }) {
      await input.next()
      yield toolCall('t1')
      talkId = (await sendMessage(sessionId, 'why this way?', 'qa')).id
      codeId = (await sendMessage(sessionId, 'and rename it', 'code')).id
      // Give the turn every chance to take something in: it must not.
      await Bun.sleep(100)
      readAfterSends = await Promise.race([
        input.next(),
        Bun.sleep(100).then(() => 'nothing' as const),
      ])
      yield toolAnswer('t1')
      yield done()
    }
    await runTurn({ sessionId })
    facts.otherMode = {
      talk: await promptRow(talkId),
      code: await promptRow(codeId),
      readAfterSends: readAfterSends === 'nothing' ? 'nothing' : 'something',
      host: await promptRow(promptId),
      status: await statusOf(sessionId),
      enqueued: enqueued.length - before,
    }
  }

  // --- an auto message is decided first, and goes in when it decides the turn's mode ----
  {
    const { sessionId } = await queuedTurn('build it')
    let autoId = ''
    let pushed: SDKUserMessage | undefined
    behaviour = async function* ({ input }) {
      const first = (await input.next()).value as SDKUserMessage
      yield toolCall('t1')
      autoId = (await sendMessage(sessionId, 'make it blue too', 'auto')).id
      pushed = (await input.next()).value as SDKUserMessage
      yield toolAnswer('t1')
      yield done([first.uuid as string, pushed.uuid as string])
    }
    await runTurn({ sessionId })
    const row = await rowOf(autoId)
    facts.auto = {
      steered: await promptRow(autoId),
      decided: (row.payload as { mode?: unknown }).mode,
      pushedText: pushed ? textOf(pushed) : null,
    }
  }

  // --- Stop: what the agent had not read is unread, and nothing runs after it ----------
  for (const read of [false, true]) {
    const { sessionId, promptId } = await queuedTurn('long job')
    const before = enqueued.length
    const callsBefore = interruptCalls
    let steeredId = ''
    let waitingId = ''
    behaviour = async function* ({ input, aborted }) {
      await input.next()
      yield toolCall('t1')
      steeredId = (await sendMessage(sessionId, 'stop after the tests')).id
      const pushed = (await input.next()).value as SDKUserMessage
      waitingId = (await sendMessage(sessionId, 'is it safe?', 'qa')).id
      receipt = { still_queued: read ? [] : [pushed.uuid as string] }
      await interruptSession(sessionId)
      await aborted()
      throw new Error('Claude Code process aborted by user')
    }
    await runTurn({ sessionId })
    facts[read ? 'stopAfterRead' : 'stopBeforeRead'] = {
      steered: await promptRow(steeredId),
      waiting: await promptRow(waitingId),
      host: await promptRow(promptId),
      status: await statusOf(sessionId),
      enqueued: enqueued.length - before,
      askedForReceipt: interruptCalls - callsBefore,
    }
    receipt = undefined
  }

  // --- a message the turn ended before reading gets a turn of its own, in the same run ---
  {
    const { sessionId, promptId } = await queuedTurn('first job')
    let lateId = ''
    behaviour = async function* ({ input }) {
      const first = (await input.next()).value as SDKUserMessage
      yield toolCall('t1')
      lateId = (await sendMessage(sessionId, 'then this')).id
      const pushed = (await input.next()).value as SDKUserMessage
      yield toolAnswer('t1')
      // The turn ends having read only its own prompt...
      yield done([first.uuid as string])
      // ...and the CLI starts a turn for the message still queued.
      yield reply('Doing the second thing.', [pushed.uuid as string])
      yield done([pushed.uuid as string])
    }
    await runTurn({ sessionId })
    const rows = await rowsOf(sessionId)
    const late = rows.find((r) => r.id === lateId)
    const answeredLate = rows.filter(
      (r) => r.type === 'assistant' && JSON.stringify(r.payload).includes('Doing the second thing'),
    )
    facts.promoted = {
      first: await promptRow(promptId),
      late: await promptRow(lateId),
      lateAnswerTurn: answeredLate.map((r) => r.turnId === late?.id),
      status: await statusOf(sessionId),
    }
  }

  // --- a turn that dies with a message unread gives it back, to run after ---------------
  {
    const { sessionId } = await queuedTurn('risky job')
    let steeredId = ''
    behaviour = async function* ({ input }) {
      await input.next()
      yield toolCall('t1')
      steeredId = (await sendMessage(sessionId, 'careful with prod')).id
      await input.next()
      throw new Error('Claude Code returned an error result: something went wrong')
    }
    await runTurn({ sessionId })
    facts.failed = {
      steered: await promptRow(steeredId),
      status: await statusOf(sessionId),
    }
  }

  // --- files and messages that arrive mid-turn reach every agent -------------------------
  {
    const { sessionId } = await queuedTurn('look into it')
    const notices: Record<string, string[]> = { main: [], sub: [], late: [] }
    let fileId = ''
    let announcedAfterMain: number | null | undefined
    const fire = async (hooks: Hooks, event: HookEvent, agent?: string) => {
      const matcher = hooks[event]?.[0]
      const hook = matcher?.hooks[0]
      if (!hook) return ''
      const out = (await hook(
        {
          hook_event_name: event,
          session_id: 'sdk-1',
          transcript_path: '/tmp/t',
          cwd: '/tmp',
          ...(agent && { agent_id: agent, agent_type: 'agentoo:backend-dev' }),
          tool_name: 'Read',
          tool_input: {},
          tool_response: {},
          tool_use_id: 'toolu_1',
        } as never,
        'toolu_1',
        { signal: new AbortController().signal },
      )) as { hookSpecificOutput?: { additionalContext?: string } }
      return out.hookSpecificOutput?.additionalContext ?? ''
    }
    behaviour = async function* ({ input, hooks }) {
      const first = (await input.next()).value as SDKUserMessage
      yield toolCall('t1')
      // A subagent is already at work when the file arrives.
      notices.sub?.push(await fire(hooks, 'SubagentStart', 'sub-1'))
      const uploaded = await uploadFile(
        sessionId,
        'trace.log',
        new Response('line one\nline two\n').body as ReadableStream<Uint8Array>,
        'text/plain',
        undefined,
      )
      fileId = uploaded.id
      notices.main?.push(await fire(hooks, 'PostToolUse'))
      notices.main?.push(await fire(hooks, 'PostToolUse'))
      const [file] = await db.select().from(sessionFiles).where(eq(sessionFiles.id, fileId))
      announcedAfterMain = file?.announcedSeq
      notices.sub?.push(await fire(hooks, 'PostToolUse', 'sub-1'))
      // The operator says something to the running turn.
      await sendMessage(sessionId, 'use the staging config')
      const told = (await input.next()).value as SDKUserMessage
      notices.sub?.push(await fire(hooks, 'PostToolUseFailure', 'sub-1'))
      notices.sub?.push(await fire(hooks, 'PostToolUse', 'sub-1'))
      notices.main?.push(await fire(hooks, 'PostToolUse'))
      // A subagent started after all that hears of the file, not the old message.
      notices.late?.push(await fire(hooks, 'SubagentStart', 'sub-2'))
      yield toolAnswer('t1')
      yield done([first.uuid as string, told.uuid as string])
    }
    await runTurn({ sessionId })
    // The next turn does not announce the file again: the lead agent was told.
    let nextPrompt = ''
    await sendMessage(sessionId, 'next')
    behaviour = async function* ({ input }) {
      nextPrompt = textOf((await input.next()).value as SDKUserMessage)
      yield done()
    }
    await runTurn({ sessionId })
    facts.relay = {
      notices,
      announcedAfterMain,
      nextPrompt,
      fileNamed: 'trace.log',
    }
  }

  // --- a message sent mid-turn names the files attached since the agent last heard -------
  {
    const { sessionId } = await queuedTurn('look at the logs')
    let pushedText = ''
    let messageId = ''
    let fileId = ''
    const after: Record<string, string> = {}
    behaviour = async function* ({ input, hooks }) {
      const first = (await input.next()).value as SDKUserMessage
      yield toolCall('t1')
      await fireHook(hooks, 'SubagentStart', 'sub-1')
      // Attached, and then the message about it — before any tool call ends.
      fileId = (await uploadFile(sessionId, 'crash.log', body('boom\n'), 'text/plain', undefined)).id
      messageId = (await sendMessage(sessionId, 'here is the crash log')).id
      const pushed = (await input.next()).value as SDKUserMessage
      pushedText = textOf(pushed)
      after.lead = await fireHook(hooks, 'PostToolUse')
      after.sub = await fireHook(hooks, 'PostToolUse', 'sub-1')
      yield toolAnswer('t1')
      yield done([first.uuid as string, pushed.uuid as string])
    }
    await runTurn({ sessionId })
    const [file] = await db.select().from(sessionFiles).where(eq(sessionFiles.id, fileId))
    const message = await rowOf(messageId)
    facts.messageNamesFiles = {
      pushedText,
      stampedWithMessage: file?.announcedSeq === message.seq,
      after,
      delivery: message.delivery,
    }
  }

  // --- a message Stop left unread gives its files back, for the next message to name -----
  {
    const { sessionId } = await queuedTurn('long job')
    let fileId = ''
    behaviour = async function* ({ input, aborted }) {
      await input.next()
      yield toolCall('t1')
      fileId = (await uploadFile(sessionId, 'spec.md', body('# spec\n'), 'text/markdown', undefined)).id
      await sendMessage(sessionId, 'follow the spec')
      const pushed = (await input.next()).value as SDKUserMessage
      receipt = { still_queued: [pushed.uuid as string] }
      await interruptSession(sessionId)
      await aborted()
      throw new Error('Claude Code process aborted by user')
    }
    await runTurn({ sessionId })
    receipt = undefined
    const [file] = await db.select().from(sessionFiles).where(eq(sessionFiles.id, fileId))
    let nextPrompt = ''
    await sendMessage(sessionId, 'try again')
    behaviour = async function* ({ input }) {
      nextPrompt = textOf((await input.next()).value as SDKUserMessage)
      yield done()
    }
    await runTurn({ sessionId })
    facts.stopGivesFilesBack = { announcedAfterStop: file?.announcedSeq ?? null, nextPrompt }
  }

  // --- a file removed mid-turn is said to be gone ------------------------------------------
  {
    const sessionId = await newSession()
    const kept = await uploadFile(
      sessionId,
      'kept.md',
      new Response('# kept\n').body as ReadableStream<Uint8Array>,
      'text/markdown',
      undefined,
    )
    await sendMessage(sessionId, 'read kept.md')
    let firstPrompt = ''
    let notice = ''
    behaviour = async function* ({ input, hooks }) {
      firstPrompt = textOf((await input.next()).value as SDKUserMessage)
      yield toolCall('t1')
      await deleteFile(sessionId, kept.id)
      const hook = hooks.PostToolUse?.[0]?.hooks[0]
      const out = hook
        ? ((await hook(
            {
              hook_event_name: 'PostToolUse',
              session_id: 'sdk-1',
              transcript_path: '/tmp/t',
              cwd: '/tmp',
              tool_name: 'Read',
              tool_input: {},
              tool_response: {},
              tool_use_id: 'toolu_1',
            } as never,
            'toolu_1',
            { signal: new AbortController().signal },
          )) as { hookSpecificOutput?: { additionalContext?: string } })
        : {}
      notice = out.hookSpecificOutput?.additionalContext ?? ''
      yield toolAnswer('t1')
      yield done()
    }
    await runTurn({ sessionId })
    facts.removed = { firstPrompt, notice }
  }
}

try {
  await main()
  console.log(`__FACTS__${JSON.stringify(facts)}`)
} catch (error) {
  console.log(`__ERROR__${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  process.exitCode = 1
} finally {
  await closeDb()
}
