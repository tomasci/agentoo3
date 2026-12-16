// Messages sent while a turn runs, and files attached while it runs,
// established against a real Postgres through a real `runTurn` (see the child
// for what is faked and why):
//
// - a message in the running turn's mode goes into that turn: the agent reads
//   it after the tool call it is on, and it is recorded as delivered into it;
// - a message in another mode waits for a turn of its own, and so does what was
//   sent after it;
// - Stop stops everything: a message the agent had not read is marked unread,
//   one it had read stays delivered, and nothing runs after the stop;
// - a message the turn ended before reading gets a turn of its own, in the same
//   run, and the turn before it says `drained`;
// - any other ending gives an unread message back, to run after;
// - files attached or removed mid-turn, and messages sent mid-turn, reach the
//   lead agent and every subagent through the relay's hooks.

import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { type Cluster, postgresBinDir, startTempCluster } from './pg-cluster'

const BACKEND = new URL('..', import.meta.url).pathname
const ATTACHMENTS_DIR = `/tmp/agentoo-steering-attachments-${process.pid}`
const PROJECTS_DIR = `/tmp/agentoo-steering-projects-${process.pid}`

type Facts = Record<string, unknown>

let cluster: Cluster | undefined
let facts: Facts = {}
let setupError = ''

const hasPostgres = Boolean(postgresBinDir())

if (hasPostgres) {
  try {
    cluster = await startTempCluster(join(BACKEND, 'src/db/migrations'))
    const child = Bun.spawn(['bun', join(BACKEND, 'tests/turn-steering-db-child.ts')], {
      cwd: BACKEND,
      env: {
        ...process.env,
        DATABASE_URL: cluster.connectionString,
        ATTACHMENTS_DIR,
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

const dbTest = hasPostgres ? test : test.skip

// biome-ignore lint/suspicious/noExplicitAny: facts are JSON the child printed
function fact(name: string): any {
  if (setupError) throw new Error(setupError)
  if (!(name in facts)) throw new Error(`child produced no "${name}" facts`)
  return facts[name]
}

dbTest('a same-mode message goes into the running turn, as the operator’s, read next', () => {
  const f = fact('sameMode')
  expect(f.pushedText).toBe('also the footer')
  expect(f.pushedPriority).toBe('next')
  expect(f.pushedOrigin).toEqual({ kind: 'human' })
})

dbTest('while handed in it is no longer pending, and names the turn it went into', () => {
  const f = fact('sameMode')
  expect(f.whileHandedIn).toEqual({
    pending: false,
    delivery: 'steering',
    steeredIntoId: expect.any(String),
    started: false,
    outcome: null,
  })
  expect(f.steeredIntoIsPrompt).toBe(true)
})

dbTest('once the agent has read it, it is delivered — and it never had a turn of its own', () => {
  const f = fact('sameMode')
  expect(f.steered).toMatchObject({ pending: false, delivery: 'delivered', started: false, outcome: null })
  expect(f.host).toMatchObject({ outcome: 'completed' })
  expect(f.status).toBe('completed')
  // The stream said so as it happened: handed in, then read.
  expect(f.deliveries).toEqual([null, 'steering', 'delivered'])
})

dbTest('a message in another mode waits for a turn of its own, and so does what came after it', () => {
  const f = fact('otherMode')
  expect(f.readAfterSends).toBe('nothing')
  expect(f.talk).toMatchObject({ pending: true, delivery: null, steeredIntoId: null })
  // Same mode as the turn, but sent after the Talk message: it does not overtake it.
  expect(f.code).toMatchObject({ pending: true, delivery: null, steeredIntoId: null })
  expect(f.host.outcome).toBe('drained')
  expect(f.status).toBe('queued')
  expect(f.enqueued).toBe(1)
})

dbTest('an auto message is decided first, recorded, and goes in when it decides the turn’s mode', () => {
  const f = fact('auto')
  expect(f.decided).toBe('code')
  expect(f.steered).toMatchObject({ delivery: 'delivered', pending: false })
  expect(f.pushedText).toBe('make it blue too')
})

dbTest('Stop: what the agent had not read is unread, what waited is unread, nothing runs after', () => {
  const f = fact('stopBeforeRead')
  expect(f.steered).toMatchObject({ pending: false, delivery: 'unread' })
  expect(f.waiting).toMatchObject({ pending: false, delivery: 'unread', steeredIntoId: null })
  expect(f.host.outcome).toBe('interrupted')
  expect(f.status).toBe('interrupted')
  expect(f.enqueued).toBe(0)
  // The SDK is asked which handed-in messages it had read before the stop.
  expect(f.askedForReceipt).toBe(1)
})

dbTest('Stop after the agent read a message: that one stays delivered', () => {
  const f = fact('stopAfterRead')
  expect(f.steered).toMatchObject({ pending: false, delivery: 'delivered' })
  expect(f.waiting).toMatchObject({ pending: false, delivery: 'unread' })
  expect(f.status).toBe('interrupted')
  expect(f.enqueued).toBe(0)
})

dbTest('a message the turn ended before reading gets a turn of its own, in the same run', () => {
  const f = fact('promoted')
  expect(f.first.outcome).toBe('drained')
  expect(f.late).toMatchObject({
    pending: false,
    delivery: null,
    steeredIntoId: null,
    started: true,
    outcome: 'completed',
  })
  // What the agent wrote for it belongs to its turn, not the one before.
  expect(f.lateAnswerTurn).toEqual([true])
  expect(f.status).toBe('completed')
})

dbTest('a turn that fails with a message unread gives it back, to run after', () => {
  const f = fact('failed')
  expect(f.steered).toMatchObject({ pending: true, delivery: null, steeredIntoId: null })
  expect(f.status).toBe('failed')
})

dbTest('a file attached mid-turn is announced to the lead agent at its next tool call, once', () => {
  const f = fact('relay')
  const [first, second, third] = f.notices.main as string[]
  expect(first).toContain('[attachments added] 1 file is now available')
  expect(first).toContain('trace.log')
  expect(second).toBe('')
  // Never the operator's message relayed back: the lead agent got the message itself.
  expect(third).toBe('')
  // Told is told: the next turn does not announce it again.
  expect(f.announcedAfterMain).not.toBeNull()
  expect(f.nextPrompt).toBe('next')
})

dbTest('a subagent hears of the file, and of the message sent to the lead agent, at its next tool call', () => {
  const f = fact('relay')
  const [atStart, afterUpload, afterMessage, afterThat] = f.notices.sub as string[]
  expect(atStart).toBe('')
  expect(afterUpload).toContain('trace.log')
  expect(afterMessage).toContain('[message from the user]')
  expect(afterMessage).toContain('use the staging config')
  expect(afterMessage).not.toContain('trace.log')
  expect(afterThat).toBe('')
})

dbTest('a subagent started later hears of the file, not of a message from before it started', () => {
  const [late] = fact('relay').notices.late as string[]
  expect(late).toContain('trace.log')
  expect(late).not.toContain('staging config')
})

dbTest('a file removed mid-turn is said to be gone to an agent that knew it', () => {
  const f = fact('removed')
  expect(f.firstPrompt).toContain('kept.md')
  expect(f.notice).toContain('[attachments removed]')
  expect(f.notice).toContain('kept.md')
})

dbTest('a message sent mid-turn names the files attached since the agent last heard, before its text', () => {
  const f = fact('messageNamesFiles')
  expect(f.pushedText).toStartWith('[attachments added] 1 file is now available')
  expect(f.pushedText).toContain('crash.log')
  expect(f.pushedText.endsWith('here is the crash log')).toBe(true)
  expect(f.delivery).toBe('delivered')
  // Marked with the message that named it, so it is not announced again.
  expect(f.stampedWithMessage).toBe(true)
})

dbTest('the lead agent is not told twice; a subagent still hears of the file', () => {
  const f = fact('messageNamesFiles')
  expect(f.after.lead).toBe('')
  expect(f.after.sub).toContain('crash.log')
  expect(f.after.sub).toContain('here is the crash log')
})

dbTest('a message Stop left unread gives its files back, and the next message names them', () => {
  const f = fact('stopGivesFilesBack')
  expect(f.announcedAfterStop).toBeNull()
  expect(f.nextPrompt).toContain('spec.md')
  expect(f.nextPrompt.endsWith('try again')).toBe(true)
})
