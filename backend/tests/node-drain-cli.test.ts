// The node drain CLI (src/cli/node-drain.ts), run the way the installer and the
// root updater run it: as a subprocess, with nothing in its environment but
// PATH, DATABASE_URL and REDIS_URL, against a throwaway Postgres and a
// throwaway redis-server. What is checked is the contract those scripts parse:
// exit codes, and one JSON object per line on stdout.
//
// "Active" jobs are made with redis-cli, pushing an id onto a queue's `active`
// list. That is exactly what BullMQ's own job counts read, so it is a real
// state to the CLI without needing a Worker (the shared test process has
// bullmq mocked by other files, and only a fresh process gets the real one).
//
// Skipped, loudly, when a server binary or redis-cli is missing from the box.

import { afterAll, expect, test } from 'bun:test'
import './setup-env'
import { join } from 'node:path'
import { canRun, runDrainChild, skipNote } from './node-drain-harness'

const BACKEND = new URL('..', import.meta.url).pathname
const CLI = join(BACKEND, 'src/cli/node-drain.ts')

const h = await runDrainChild('unused', { spawnChild: false })
afterAll(() => h.stop())

const hasRedisCli = Boolean(Bun.which('redis-cli'))
const runnable = canRun && hasRedisCli
const realTest = runnable ? test : test.skip

interface Run {
  code: number
  stdout: string
  stderr: string
  lines: string[]
  elapsedMs: number
}

/** Exactly what the installer's environment gives it: no more. */
const minimalEnv = (): Record<string, string> => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  DATABASE_URL: h.cluster?.connectionString ?? '',
  REDIS_URL: h.redis?.url ?? '',
})

async function cli(args: string[], env: Record<string, string> = minimalEnv()): Promise<Run> {
  const started = performance.now()
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: BACKEND,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const killer = setTimeout(() => proc.kill('SIGKILL'), 60_000)
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(killer)
  return {
    code,
    stdout,
    stderr,
    lines: stdout.split('\n').filter(Boolean),
    elapsedMs: performance.now() - started,
  }
}

async function redisCli(...args: string[]) {
  const proc = Bun.spawn(['redis-cli', '-h', '127.0.0.1', '-p', String(h.redis?.port), ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  if (code !== 0) throw new Error(`redis-cli ${args.join(' ')} failed`)
  return out.trim()
}

const parseLines = (run: Run) => run.lines.map((l) => JSON.parse(l) as Record<string, unknown>)

test('the servers started', () => {
  if (!runnable) {
    console.warn(
      `${skipNote('Node drain CLI scenarios')}${hasRedisCli ? '' : ' (no redis-cli on PATH)'}`,
    )
    return
  }
  expect(h.setupError).toBe('')
})

// --- usage errors ---------------------------------------------------------------------------

const usageErrors: [string, string[]][] = [
  ['no command', []],
  ['an unknown command', ['bogus']],
  ['begin without --owner', ['begin', '--reason', 'manual']],
  ['begin without --reason', ['begin', '--owner', 'x']],
  ['begin with an unknown reason', ['begin', '--owner', 'x', '--reason', 'nope']],
  ['an owner with a space and punctuation', ['begin', '--owner', 'bad owner!', '--reason', 'manual']],
  ['an owner that is too long', ['begin', '--owner', 'a'.repeat(129), '--reason', 'manual']],
  ['wait without --timeout', ['wait']],
  ['a non-numeric --timeout', ['wait', '--timeout', 'abc']],
  ['a negative --timeout', ['wait', '--timeout', '-1']],
  ['a fractional --timeout', ['wait', '--timeout', '1.5']],
  ['end without --owner', ['end']],
  ['an option that does not apply (end --reason)', ['end', '--owner', 'x', '--reason', 'manual']],
  ['an option that does not apply (status --owner)', ['status', '--owner', 'x']],
  ['an option that does not apply (wait --force)', ['wait', '--timeout', '5', '--force']],
  ['a misspelt option', ['begin', '--owner', 'x', '--reason', 'manual', '--forse']],
  ['an extra argument', ['status', 'extra']],
  ['a missing option value', ['begin', '--owner']],
]

for (const [label, args] of usageErrors) {
  realTest(`usage error, exit 2, nothing on stdout: ${label}`, async () => {
    const run = await cli(args)
    expect([run.code, run.stdout]).toEqual([2, ''])
    expect(run.stderr).toContain('usage:')
  })
}

realTest('usage errors changed nothing', async () => {
  const run = await cli(['status', '--json'])
  expect(run.code).toBe(0)
  expect(JSON.parse(run.stdout).record).toBeNull()
})

// --- begin / status / end ----------------------------------------------------------------------

realTest('status --json with nothing going on: no record, nothing running, ready', async () => {
  const run = await cli(['status', '--json'])
  expect(run.code).toBe(0)
  expect(run.lines).toHaveLength(1)
  expect(JSON.parse(run.stdout)).toEqual({
    record: null,
    running: 0,
    waiting: 0,
    busy: {},
    ready: true,
  })
})

realTest('begin: exit 0 and one JSON line, the record', async () => {
  const run = await cli(['begin', '--owner', 'update-20261207T101500Z-a1b2c3', '--reason', 'update'])
  expect(run.code).toBe(0)
  expect(run.lines).toHaveLength(1)
  const record = JSON.parse(run.stdout)
  expect(Object.keys(record).sort()).toEqual(['owner', 'reason', 'startedAt'])
  expect(record).toMatchObject({ owner: 'update-20261207T101500Z-a1b2c3', reason: 'update' })
  expect(Number.isNaN(Date.parse(record.startedAt))).toBe(false)
  // Nothing on stdout but the record: the shared logger's lines would break a script's parse.
  expect(run.stdout.trim()).toBe(JSON.stringify(record))
})

realTest('begin again, same owner: exit 0, the same record', async () => {
  const first = JSON.parse((await cli(['status', '--json'])).stdout).record
  const run = await cli(['begin', '--owner', 'update-20261207T101500Z-a1b2c3', '--reason', 'update'])
  expect(run.code).toBe(0)
  expect(JSON.parse(run.stdout)).toEqual(first)
})

realTest('begin by someone else: exit 4, the existing record on stdout, nothing taken over', async () => {
  const run = await cli(['begin', '--owner', 'install-1234', '--reason', 'install'])
  expect(run.code).toBe(4)
  expect(JSON.parse(run.stdout)).toMatchObject({ owner: 'update-20261207T101500Z-a1b2c3' })
  expect(run.stderr).toContain('already held')
  const status = JSON.parse((await cli(['status', '--json'])).stdout)
  expect(status.record.owner).toBe('update-20261207T101500Z-a1b2c3')
})

realTest('status without --json is readable, not JSON', async () => {
  const run = await cli(['status'])
  expect(run.code).toBe(0)
  expect(run.stdout).toContain('draining: update-20261207T101500Z-a1b2c3 (update)')
  expect(run.stdout).toContain('ready: true')
})

// --- wait --------------------------------------------------------------------------------------------

realTest('wait when nothing is active: exit 0 at once, one line, exactly the documented shape', async () => {
  const run = await cli(['wait', '--timeout', '30', '--json'])
  expect(run.code).toBe(0)
  expect(run.stdout).toBe('{"running":0,"waiting":0,"ready":true}\n')
  expect(run.elapsedMs).toBeLessThan(5_000)
})

realTest('--json is accepted or omitted: wait prints the same JSON lines either way', async () => {
  const run = await cli(['wait', '--timeout', '30'])
  expect(run.code).toBe(0)
  expect(run.stdout).toBe('{"running":0,"waiting":0,"ready":true}\n')
})

realTest('with a turn running and two waiting, wait reports every 5 s and exits 3 at the timeout', async () => {
  await redisCli('LPUSH', 'bull:session-run:active', 'job-1')
  await redisCli('LPUSH', 'bull:session-run:wait', 'job-2', 'job-3')
  try {
    const run = await cli(['wait', '--timeout', '6', '--json'])
    expect(run.code).toBe(3)
    // t=0, t=5, and the last look at the deadline, t=6.
    const lines = parseLines(run)
    expect(lines).toHaveLength(3)
    for (const line of lines) {
      expect(line).toEqual({ running: 1, waiting: 2, ready: false })
    }
    expect(run.stdout.split('\n')[0]).toBe('{"running":1,"waiting":2,"ready":false}')
    expect(run.elapsedMs).toBeGreaterThan(5_800)
    expect(run.elapsedMs).toBeLessThan(15_000)
  } finally {
    await redisCli('DEL', 'bull:session-run:active', 'bull:session-run:wait')
  }
}, 40_000)

realTest('wait --timeout 0 looks once: exit 3 if busy, 0 if not', async () => {
  await redisCli('LPUSH', 'bull:session-run:active', 'job-1')
  try {
    const busy = await cli(['wait', '--timeout', '0'])
    expect([busy.code, busy.lines.length]).toEqual([3, 1])
  } finally {
    await redisCli('DEL', 'bull:session-run:active')
  }
  expect((await cli(['wait', '--timeout', '0'])).code).toBe(0)
})

realTest('wait exits 0 as soon as the last running turn finishes, and says so on its last line', async () => {
  await redisCli('LPUSH', 'bull:session-run:active', 'job-1')
  const waiting = cli(['wait', '--timeout', '60', '--json'])
  await Bun.sleep(1_500)
  await redisCli('DEL', 'bull:session-run:active')
  const run = await waiting
  expect(run.code).toBe(0)
  const lines = parseLines(run)
  expect(lines.length).toBeGreaterThanOrEqual(2)
  expect(lines[0]).toEqual({ running: 1, waiting: 0, ready: false })
  expect(lines.at(-1)).toEqual({ running: 0, waiting: 0, ready: true })
  // Noticed at the next 5 s look, not at the timeout.
  expect(run.elapsedMs).toBeLessThan(20_000)
}, 40_000)

realTest('the node is not ready while a queue the drain only refuses (docker-op) has work active', async () => {
  await redisCli('LPUSH', 'bull:docker-op:active', 'op-1')
  try {
    const status = JSON.parse((await cli(['status', '--json'])).stdout)
    expect(status).toMatchObject({ running: 0, ready: false, busy: { 'docker-op': 1 } })
    expect((await cli(['wait', '--timeout', '0'])).code).toBe(3)
  } finally {
    await redisCli('DEL', 'bull:docker-op:active')
  }
})

// --- end -----------------------------------------------------------------------------------------------

realTest('end by someone else: exit 4, and the drain is still on', async () => {
  const run = await cli(['end', '--owner', 'install-1234'])
  expect(run.code).toBe(4)
  expect(JSON.parse(run.stdout)).toEqual({ result: 'not_owner' })
  expect(JSON.parse((await cli(['status', '--json'])).stdout).record).not.toBeNull()
})

realTest('end by the owner: exit 0, {"result":"ended"}, and the node is no longer draining', async () => {
  const run = await cli(['end', '--owner', 'update-20261207T101500Z-a1b2c3'])
  expect(run.code).toBe(0)
  expect(run.stdout).toBe('{"result":"ended"}\n')
  expect(JSON.parse((await cli(['status', '--json'])).stdout).record).toBeNull()
})

realTest('end when there is none: exit 0, {"result":"none"}', async () => {
  const run = await cli(['end', '--owner', 'anyone'])
  expect(run.code).toBe(0)
  expect(run.stdout).toBe('{"result":"none"}\n')
})

realTest('end --force ends somebody else\'s drain', async () => {
  expect((await cli(['begin', '--owner', 'install-77', '--reason', 'install'])).code).toBe(0)
  const run = await cli(['end', '--owner', 'update-whoever', '--force'])
  expect(run.code).toBe(0)
  expect(run.stdout).toBe('{"result":"ended"}\n')
  expect(JSON.parse((await cli(['status', '--json'])).stdout).record).toBeNull()
})

// --- the installer's environment ------------------------------------------------------------------------

realTest('works when the install\'s env file carries a LOG_LEVEL the app would not parse', async () => {
  // .env.example ships LOG_LEVEL=info; `@/env` wants a number. The CLI forces its own.
  const run = await cli(['status', '--json'], { ...minimalEnv(), LOG_LEVEL: 'info' })
  expect(run.code).toBe(0)
  expect(JSON.parse(run.stdout).ready).toBe(true)
})

realTest('works through the package.json script', async () => {
  const proc = Bun.spawn([process.execPath, 'run', 'node:drain', 'status', '--json'], {
    cwd: BACKEND,
    env: minimalEnv(),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  expect(code).toBe(0)
  expect(stdout).toContain('"ready":true')
})

realTest('the lines of a whole begin / wait / end sequence are all valid JSON, nothing else', async () => {
  const all: Run[] = [
    await cli(['begin', '--owner', 'install-5', '--reason', 'install']),
    await cli(['wait', '--timeout', '5', '--json']),
    await cli(['status', '--json']),
    await cli(['end', '--owner', 'install-5']),
  ]
  for (const run of all) {
    expect(run.code).toBe(0)
    for (const line of run.lines) expect(() => JSON.parse(line)).not.toThrow()
  }
})

// --- other errors -----------------------------------------------------------------------------------------

realTest('an unreachable database is exit 1 with the reason on stderr and nothing on stdout', async () => {
  const run = await cli(['status', '--json'], {
    ...minimalEnv(),
    DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none',
  })
  expect(run.code).toBe(1)
  expect(run.stdout).toBe('')
  expect(run.stderr).toContain('node-drain:')
}, 40_000)

realTest('an unreachable Redis is exit 1 after the call limit, not a hang', async () => {
  // The queue connections retry forever instead of failing, so without the CLI's
  // own limit on each call this would never return and the installer would sit
  // on it for good.
  const run = await cli(['status', '--json'], { ...minimalEnv(), REDIS_URL: 'redis://127.0.0.1:1' })
  expect(run.code).toBe(1)
  expect(run.stdout).toBe('')
  expect(run.stderr).toContain('timed out')
  expect(run.elapsedMs).toBeLessThan(30_000)
}, 45_000)

realTest('wait keeps trying through an unreachable Redis, and ends in exit 1, not 3', async () => {
  // Never having learned the state is not the same as "turns still running".
  const run = await cli(['wait', '--timeout', '1'], { ...minimalEnv(), REDIS_URL: 'redis://127.0.0.1:1' })
  expect(run.code).toBe(1)
  expect(run.stdout).toBe('')
}, 45_000)

realTest('a missing DATABASE_URL is exit 1', async () => {
  const { DATABASE_URL: _omitted, ...withoutDatabase } = minimalEnv()
  const run = await cli(['status', '--json'], withoutDatabase)
  expect(run.code).toBe(1)
  expect(run.stderr).toContain('DATABASE_URL')
})

realTest('a missing REDIS_URL is exit 1', async () => {
  const { REDIS_URL: _omitted, ...withoutRedis } = minimalEnv()
  const run = await cli(['status', '--json'], withoutRedis)
  expect(run.code).toBe(1)
  expect(run.stderr).toContain('REDIS_URL')
})
