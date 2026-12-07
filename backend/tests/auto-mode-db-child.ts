// Runs auto mode's database-backed scenarios once, against the throwaway
// cluster its parent (auto-mode-db.test.ts) started, and prints what happened
// as JSON — the child gathers facts, every assertion lives in the parent, as
// in idea-files-db-child.ts. The router itself is replaced through
// resolveAutoMode's own `classify` parameter, so nothing here starts the CLI.

import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { closeDb, db } from '@/db/client'
import { messages, projects, sessions } from '@/db/schema'
import {
  type classifyTurn,
  lastAgentReply,
  type ModeDecision,
  resolveAutoMode,
} from '@/features/sessions/auto-mode'
import { assertDisposableTestDb } from './disposable-db-guard'

// Before anything below can reach DATABASE_URL: refuse to run unless it is a
// throwaway cluster from pg-cluster.ts (see disposable-db-guard.ts).
await assertDisposableTestDb()

const facts: Record<string, unknown> = {}
const PROJECT_ID = randomUUID()

async function newSession(): Promise<string> {
  const [row] = await db
    .insert(sessions)
    .values({ projectId: PROJECT_ID, status: 'idle' })
    .returning()
  if (!row) throw new Error('no session row')
  return row.id
}

async function put(
  sessionId: string,
  seq: number,
  type: string,
  payload: Record<string, unknown>,
  parentToolUseId: string | null = null,
): Promise<string> {
  const [row] = await db
    .insert(messages)
    .values({ sessionId, seq, type, payload, parentToolUseId })
    .returning()
  if (!row) throw new Error('no message row')
  return row.id
}

const said = (...texts: string[]) => ({
  type: 'assistant',
  message: { role: 'assistant', content: texts.map((text) => ({ type: 'text', text })) },
})

/** A stand-in router: records what it was handed, answers `decision`. */
function fakeClassify(decision: ModeDecision) {
  const asked: Parameters<typeof classifyTurn>[0][] = []
  const classify = (async (args: Parameters<typeof classifyTurn>[0]) => {
    asked.push(args)
    return decision
  }) as typeof classifyTurn
  return { asked, classify }
}

async function payloadOf(id: string) {
  const [row] = await db.select().from(messages).where(eq(messages.id, id)).limit(1)
  return row?.payload
}

async function costOf(sessionId: string) {
  const [row] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1)
  return row?.totalCostUsd
}

async function main() {
  await db
    .insert(projects)
    .values({ id: PROJECT_ID, name: 'demo', slug: 'demo', source: 'empty', status: 'ready' })

  // --- lastAgentReply ---------------------------------------------------------
  {
    const empty = await newSession()

    const session = await newSession()
    await put(session, 0, 'prompt', { text: 'why is the job slow?' })
    await put(session, 1, 'assistant', said('Found it: the timeout is 5s.', 'Want me to raise it?'))
    // Later, but not addressed to the operator: a subagent's text, an
    // assistant message that only called a tool, a result row, and an
    // assistant payload whose content is not even an array.
    await put(session, 2, 'assistant', said('subagent chatter'), 'toolu_sub')
    await put(session, 3, 'assistant', {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: {} }] },
    })
    await put(session, 4, 'result', { type: 'result', subtype: 'success', result: 'from result' })
    await put(session, 5, 'assistant', { type: 'assistant', message: { content: 'not an array' } })
    await put(session, 6, 'assistant', said(''))
    const plain = await lastAgentReply(session)

    // A message sent while a turn was running sits inside that turn's seqs;
    // when its own turn starts, the turn it was sent during has finished, and
    // its final reply (a higher seq than the prompt) is the one that counts.
    const interleaved = await newSession()
    await put(interleaved, 0, 'prompt', { text: 'fix the loader' })
    await put(interleaved, 1, 'assistant', said('Looking at the loader.'))
    await put(interleaved, 2, 'prompt', { text: 'yep', mode: 'auto' })
    await put(interleaved, 3, 'assistant', said('Done. Should I also update the docs?'))

    facts.lastReply = {
      empty: await lastAgentReply(empty),
      plain,
      interleaved: await lastAgentReply(interleaved),
    }
  }

  // --- resolveAutoMode records the decision -----------------------------------
  {
    const session = await newSession()
    await put(session, 0, 'assistant', said('Want me to raise it to 15s?'))
    const prompt = await put(session, 1, 'prompt', { text: 'yep', mode: 'auto', note: 'kept' })
    const { asked, classify } = fakeClassify({
      mode: 'code',
      verdict: 'make_changes',
      reason: 'approves\u0000 the offered change',
      costUsd: 0.002,
    })

    const decision = await resolveAutoMode({ sessionId: session, promptId: prompt, text: 'yep' }, classify)

    facts.recorded = {
      returned: decision.mode,
      askedWith: asked,
      payload: await payloadOf(prompt),
      cost: await costOf(session),
    }
  }

  // --- a free decision leaves the session's cost alone --------------------------
  {
    const session = await newSession()
    const prompt = await put(session, 0, 'prompt', { text: 'hi', mode: 'auto' })
    const { classify } = fakeClassify({ mode: 'qa', verdict: 'read_only', reason: 'a greeting', costUsd: 0 })
    await resolveAutoMode({ sessionId: session, promptId: prompt, text: 'hi' }, classify)
    facts.free = { payload: await payloadOf(prompt), cost: await costOf(session) }
  }

  // --- Stop while deciding: nothing is recorded --------------------------------
  {
    const session = await newSession()
    const prompt = await put(session, 0, 'prompt', { text: 'deploy it', mode: 'auto' })
    const controller = new AbortController()
    const classify = (async () => {
      controller.abort()
      return { mode: 'qa', verdict: 'failed', reason: 'Call was cancelled by its caller', costUsd: 0.001 }
    }) as typeof classifyTurn
    const decision = await resolveAutoMode(
      { sessionId: session, promptId: prompt, text: 'deploy it', signal: controller.signal },
      classify,
    )
    facts.aborted = {
      returned: decision.verdict,
      payload: await payloadOf(prompt),
      cost: await costOf(session),
    }
  }

  console.log(`__FACTS__${JSON.stringify(facts)}`)
}

main()
  .then(async () => {
    await closeDb()
    process.exit(0)
  })
  .catch(async (error) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    console.log(`__ERROR__${detail}`)
    await closeDb().catch(() => {})
    process.exit(1)
  })
