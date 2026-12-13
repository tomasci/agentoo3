// The facts the web transcript's work blocks are built from, established
// against a real Postgres through a real `runTurn` (see the child for what is
// faked and why):
//
// - every message a turn writes carries that turn's prompt as `turnId`, on
//   the row and on the DTO the stream publishes — including a turn that a
//   message sent mid-turn interleaves with, which is the case `seq` alone
//   gets wrong;
// - every page lists the turns it touches, a turn whose prompt is older than
//   the page included;
// - the stream announces a turn's start and its end (`turns` events), and
//   `recentTurns` is what a reconnecting stream gets sent.

import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { type Cluster, postgresBinDir, startTempCluster } from './pg-cluster'

const BACKEND = new URL('..', import.meta.url).pathname
const ATTACHMENTS_DIR = `/tmp/agentoo-turn-records-attachments-${process.pid}`
const PROJECTS_DIR = `/tmp/agentoo-turn-records-projects-${process.pid}`

type Facts = Record<string, unknown>

let cluster: Cluster | undefined
let facts: Facts = {}
let setupError = ''

const hasPostgres = Boolean(postgresBinDir())

if (hasPostgres) {
  try {
    cluster = await startTempCluster(join(BACKEND, 'src/db/migrations'))
    const child = Bun.spawn(['bun', join(BACKEND, 'tests/turn-records-db-child.ts')], {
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

const fact = <T>(key: string): T => {
  if (!(key in facts)) throw new Error(`child produced no "${key}" (setupError: ${setupError})`)
  return facts[key] as T
}

type Row = { type: string; seq: number; turnId: string | null; id?: string }
type Turn = {
  id: string
  promptSeq: number
  startedAt: string | null
  endedAt: string | null
  outcome: string | null
  detail: string | null
}

test('the turn-record scenarios ran at all', () => {
  if (!hasPostgres) {
    console.warn('No Postgres server binaries on this box; the turn-record scenarios did not run.')
    return
  }
  expect(setupError).toBe('')
})

// --- turnId on every row a turn writes ----------------------------------------------

dbTest("every message a turn writes names that turn's prompt; the prompt names none", () => {
  const promptId = fact<string>('promptId')
  const rows = fact<Row[]>('stamped')
  expect(rows.map((r) => r.type)).toEqual(['prompt', 'assistant', 'user', 'assistant', 'result'])
  expect(rows.map((r) => r.turnId)).toEqual([null, promptId, promptId, promptId, promptId])
})

dbTest('the stream publishes the same turnId the row holds, on every message', () => {
  const promptId = fact<string>('promptId')
  const published = fact<{ type: string; turnId: unknown }[]>('publishedTurnIds')
  // The prompt itself (published at send time, and again when its turn claims
  // it with attachments or a mode — not here) carries none.
  expect(published.filter((m) => m.type !== 'prompt').map((m) => m.turnId)).toEqual([
    promptId,
    promptId,
    promptId,
    promptId,
  ])
  expect(published.filter((m) => m.type === 'prompt').map((m) => m.turnId)).toEqual([null])
})

dbTest("a message sent mid-turn does not take over the running turn's events", () => {
  const { first, second, rows, outcomes } = fact<{
    first: string
    second: string
    rows: Row[]
    outcomes: { id: string; outcome: string }[]
  }>('midTurn')
  const secondSeq = rows.find((r) => r.id === second)?.seq ?? -1
  // The second prompt sits between the first turn's events…
  const firstTurn = rows.filter((r) => r.turnId === first)
  expect(firstTurn.some((r) => r.seq < secondSeq)).toBe(true)
  expect(firstTurn.some((r) => r.seq > secondSeq)).toBe(true)
  // …and every event before the second turn started still names the first.
  expect(firstTurn.map((r) => r.type)).toEqual(['assistant', 'user', 'assistant', 'result'])
  const secondTurn = rows.filter((r) => r.turnId === second)
  expect(secondTurn.map((r) => r.type)).toEqual(['assistant', 'user', 'assistant', 'result'])
  // Nothing written by a turn is left unstamped.
  expect(rows.filter((r) => r.type !== 'prompt' && r.turnId === null)).toEqual([])
  // The first turn drained into the second, which completed.
  expect(outcomes).toEqual([
    { id: first, outcome: 'drained' },
    { id: second, outcome: 'completed' },
  ])
})

dbTest("a failing turn's error row names the turn too, and its end is announced as failed", () => {
  const { promptId, rows, lastTurns } = fact<{
    promptId: string
    rows: { type: string; turnId: string | null }[]
    lastTurns?: { id: string; outcome: string; endedAt: string | null }[]
  }>('failed')
  expect(rows).toEqual([
    { type: 'prompt', turnId: null },
    { type: 'assistant', turnId: promptId },
    { type: 'error', turnId: promptId },
  ])
  expect(lastTurns?.map((t) => [t.id, t.outcome, typeof t.endedAt])).toEqual([
    [promptId, 'failed', 'string'],
  ])
})

// --- turns on the page ----------------------------------------------------------------

dbTest('a page holding the prompt lists its turn, with start, end and outcome', () => {
  const promptId = fact<string>('promptId')
  const turns = fact<Turn[]>('fullPageTurns')
  expect(turns.map((t) => t.id)).toEqual([promptId])
  const [turn] = turns
  expect(turn?.promptSeq).toBe(0)
  expect(turn?.outcome).toBe('completed')
  expect(typeof turn?.startedAt).toBe('string')
  expect(typeof turn?.endedAt).toBe('string')
  expect(Date.parse(turn?.endedAt ?? '') >= Date.parse(turn?.startedAt ?? '')).toBe(true)
})

dbTest("a page asked for only a turn's tail grows down to the turn's prompt", () => {
  const promptId = fact<string>('promptId')
  const tail = fact<{ seqs: number[]; hasOlder: boolean; turns: Turn[] }>('tailPage')
  expect(tail.seqs).toEqual([0, 1, 2, 3, 4])
  expect(tail.hasOlder).toBe(false)
  expect(tail.turns.map((t) => [t.id, t.outcome])).toEqual([[promptId, 'completed']])
})

dbTest('a page starting on a prompt sent mid-turn grows to the turn it interrupted', () => {
  const { first, second } = fact<{ first: string; second: string }>('midTurn')
  const page = fact<{ secondSeq: number; seqs: number[]; hasOlder: boolean; turns: string[] }>(
    'midTurnPage',
  )
  // Asked for exactly the rows from the second prompt on…
  expect(page.secondSeq).toBeGreaterThan(0)
  // …and got the first turn as well, which some of those rows belong to.
  expect(page.seqs[0]).toBe(0)
  expect(page.seqs).toEqual(page.seqs.map((_, i) => i))
  expect(page.hasOlder).toBe(false)
  expect(page.turns).toEqual([first, second])
})

dbTest('a turn longer than MAX_PAGE_ROWS comes back in pieces that fit, then whole turns again', () => {
  const { max, lastSeq, shortId, longId, pages } = fact<{
    max: number
    lastSeq: number
    shortId: string
    longId: string
    pages: { seqs: number[]; hasOlder: boolean; turns: string[] }[]
  }>('longTurn')
  // The newest MAX_PAGE_ROWS rows: the long turn, cut — its prompt is not in
  // the page, but the page still lists the turn.
  const firstStart = lastSeq - max + 1
  expect(pages[0]?.seqs).toHaveLength(max)
  expect(pages[0]?.seqs[0]).toBe(firstStart)
  expect(pages[0]?.seqs.at(-1)).toBe(lastSeq)
  expect(pages[0]?.hasOlder).toBe(true)
  expect(pages[0]?.turns).toEqual([longId])
  // The rest of it, down to its prompt, and not into the turn before it.
  expect(pages[1]?.seqs[0]).toBe(2)
  expect(pages[1]?.seqs.at(-1)).toBe(firstStart - 1)
  expect(pages[1]?.hasOlder).toBe(true)
  expect(pages[1]?.turns).toEqual([longId])
  expect(pages[2]).toEqual({ seqs: [0, 1], hasOlder: false, turns: [shortId] })
  expect(pages).toHaveLength(3)
})

dbTest('rows from before turnId existed grow to the nearest prompt below them', () => {
  expect(fact<{ seqs: number[]; hasOlder: boolean }>('legacyPage')).toEqual({
    seqs: [3, 4, 5, 6, 7],
    hasOlder: true,
  })
})

dbTest('an after-mode page lists its turns as well', () => {
  expect(fact<string[]>('afterModeTurns')).toEqual([fact<string>('promptId')])
})

dbTest('turnDto answers for a prompt, and for nothing else', () => {
  expect(fact<Turn>('turnDtoOfPrompt').id).toBe(fact<string>('promptId'))
  expect(fact<Turn | null>('turnDtoOfNonPrompt')).toBeNull()
})

dbTest('a prompt still waiting is listed as a turn that has not started', () => {
  expect(fact<{ started: boolean; ended: boolean }[]>('unclaimedPageTurns')).toEqual([
    { started: false, ended: false },
  ])
})

// --- what the stream says ---------------------------------------------------------------

dbTest('the stream announces the turn starting, then the same turn ending', () => {
  const promptId = fact<string>('promptId')
  const events = fact<{ id: string; started: boolean; ended: boolean; outcome: string | null }[][]>(
    'turnsEvents',
  )
  expect(events).toEqual([
    [{ id: promptId, started: true, ended: false, outcome: null }],
    [{ id: promptId, started: true, ended: true, outcome: 'completed' }],
  ])
})

dbTest('recentTurns is the newest started turns, oldest first, and skips unstarted ones', () => {
  const { first, second } = fact<{ first: string; second: string }>('midTurn')
  expect(fact<{ id: string; outcome: string }[]>('recent').map((t) => [t.id, t.outcome])).toEqual([
    [first, 'drained'],
    [second, 'completed'],
  ])
  expect(fact<string[]>('recentLimited')).toEqual([second])
  expect(fact<Turn[]>('unclaimedRecent')).toEqual([])
})
