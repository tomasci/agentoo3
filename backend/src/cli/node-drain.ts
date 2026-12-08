// Drive a node drain from a shell: stop a node starting new turns, wait for the
// running ones to finish, resume. This is how the installer and the root
// updater take part in a drain (queue/drain.ts has what it does, and why).
//
//   bun run node:drain begin  --owner <name> --reason update|install|manual
//   bun run node:drain wait   --timeout <seconds> [--json]
//   bun run node:drain end    --owner <name> [--force]
//   bun run node:drain status [--json]
//
// Output is for scripts: one JSON object per line on stdout (`status` without
// --json prints a few readable lines instead); anything for a human goes to
// stderr. Exit codes:
//
//   0  done            1  anything else went wrong      2  usage error
//   3  `wait` timed out with work still running
//   4  not the owner: `end` of somebody else's drain, or `begin` while
//      somebody else holds one (their record is printed, nothing is changed)
//
// Needs only DATABASE_URL and REDIS_URL in its environment — the installer calls
// it with the install's env file, possibly while the worker is still running
// the previous release. `@/env` insists on those two and defaults the rest, so
// nothing else is required of the caller.
//
// LOG_LEVEL is forced to 1 before anything loads: the shared logger writes
// info to stdout, which would put log lines between the JSON a script is
// parsing, and an install's env file may carry a LOG_LEVEL that is not a number
// at all. Warnings and errors still reach stderr. The app modules are imported
// after that line, dynamically, because static imports run first.
//
// The queue module opens a Redis connection per queue and keeps the event loop
// alive, so this exits explicitly, as src/openapi.ts does, once output is out.

import { parseArgs } from 'node:util'

process.env.LOG_LEVEL = '1'

const { closeDb } = await import('@/db/client')
const { withTimeout } = await import('@/lib/with-timeout')
const { beginNodeDrain, endNodeDrain, nodeDrainStatus } = await import('@/queue/drain')
const { NODE_DRAIN_REASONS } = await import('@/node/drain-record')

const EXIT_ERROR = 1
const EXIT_USAGE = 2
const EXIT_TIMEOUT = 3
const EXIT_NOT_OWNER = 4

/** How often `wait` reports, and so also how often it looks. */
const WAIT_POLL_MS = 5_000

/** The longest one Redis/Postgres call may take before this gives up on it.
 * The connections retry forever rather than failing, so without a limit a
 * dead Redis would hang the installer. */
const CALL_TIMEOUT_MS = 15_000

const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

const USAGE = `usage:
  node-drain begin  --owner <name> --reason ${NODE_DRAIN_REASONS.join('|')}
  node-drain wait   --timeout <seconds> [--json]
  node-drain end    --owner <name> [--force]
  node-drain status [--json]
`

class UsageError extends Error {}

type Command = 'begin' | 'wait' | 'end' | 'status'

const isCommand = (word: string | undefined): word is Command =>
  word === 'begin' || word === 'wait' || word === 'end' || word === 'status'

/** Which options each command accepts; anything else is a usage error, so a
 * typo like `--forse` fails loudly instead of quietly not forcing. */
const ACCEPTS: Record<Command, readonly string[]> = {
  begin: ['owner', 'reason'],
  wait: ['timeout', 'json'],
  end: ['owner', 'force'],
  status: ['json'],
}

const OPTIONS = {
  owner: { type: 'string' },
  reason: { type: 'string' },
  timeout: { type: 'string' },
  json: { type: 'boolean' },
  force: { type: 'boolean' },
} as const

function parseOptions(argv: string[]) {
  try {
    return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true })
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
}

function parse(argv: string[]) {
  const parsed = parseOptions(argv)

  const [word, ...extra] = parsed.positionals
  if (!isCommand(word)) {
    throw new UsageError(word ? `unknown command "${word}"` : 'missing command')
  }
  const command: Command = word
  if (extra.length > 0) throw new UsageError(`unexpected argument "${extra[0]}"`)

  const given = Object.keys(parsed.values)
  const stray = given.find((name) => !ACCEPTS[command].includes(name))
  if (stray) throw new UsageError(`--${stray} does not apply to "${command}"`)

  const { owner, reason, timeout } = parsed.values
  if (ACCEPTS[command].includes('owner')) {
    if (owner === undefined) throw new UsageError('--owner is required')
    if (!OWNER_PATTERN.test(owner)) {
      throw new UsageError('--owner may use letters, digits and . _ : - (128 characters at most)')
    }
  }
  if (command === 'begin') {
    if (reason === undefined) throw new UsageError('--reason is required')
    if (!(NODE_DRAIN_REASONS as readonly string[]).includes(reason)) {
      throw new UsageError(`--reason must be one of ${NODE_DRAIN_REASONS.join(', ')}`)
    }
  }
  let timeoutSeconds = 0
  if (command === 'wait') {
    if (timeout === undefined) throw new UsageError('--timeout is required')
    if (!/^\d{1,9}$/.test(timeout)) {
      throw new UsageError('--timeout must be a whole number of seconds')
    }
    timeoutSeconds = Number(timeout)
  }

  return {
    command,
    owner: owner as string,
    reason: reason as 'update' | 'install' | 'manual',
    timeoutSeconds,
    json: parsed.values.json === true,
    force: parsed.values.force === true,
  }
}

const out = (value: unknown) =>
  console.log(typeof value === 'string' ? value : JSON.stringify(value))
const note = (message: string) => console.error(`node-drain: ${message}`)

const bounded = <T>(work: Promise<T>, what: string) => withTimeout(work, CALL_TIMEOUT_MS, what)

async function run(args: ReturnType<typeof parse>): Promise<number> {
  switch (args.command) {
    case 'begin': {
      const record = await bounded(
        beginNodeDrain({ owner: args.owner, reason: args.reason }),
        'begin',
      )
      out(record)
      if (record.owner !== args.owner) {
        note(`a drain is already held by "${record.owner}"; not taking it over`)
        return EXIT_NOT_OWNER
      }
      return 0
    }

    case 'end': {
      const result = await bounded(endNodeDrain(args.owner, { force: args.force }), 'end')
      out({ result })
      if (result === 'not_owner') {
        note(`the drain is held by somebody other than "${args.owner}"; use --force to end it`)
        return EXIT_NOT_OWNER
      }
      return 0
    }

    case 'status': {
      const status = await bounded(nodeDrainStatus(), 'status')
      if (args.json) {
        out(status)
      } else {
        out(
          status.record
            ? `draining: ${status.record.owner} (${status.record.reason}) since ${status.record.startedAt}`
            : 'not draining',
        )
        out(`running: ${status.running}  waiting: ${status.waiting}  ready: ${status.ready}`)
        for (const [queue, active] of Object.entries(status.busy)) out(`busy: ${queue} ${active}`)
      }
      return 0
    }

    case 'wait': {
      const deadline = Date.now() + args.timeoutSeconds * 1000
      let lastFailure: unknown
      for (;;) {
        try {
          const { running, waiting, ready } = await bounded(nodeDrainStatus(), 'status')
          lastFailure = undefined
          out({ running, waiting, ready })
          if (ready) return 0
        } catch (error) {
          // A blip in Redis should not abort a wait that may be half an hour
          // long, but it is not "ready" either; say so and keep trying.
          lastFailure = error
          note(`could not read the drain status: ${error}`)
        }
        const left = deadline - Date.now()
        if (left <= 0) return lastFailure === undefined ? EXIT_TIMEOUT : EXIT_ERROR
        await Bun.sleep(Math.min(WAIT_POLL_MS, left))
      }
    }
  }
}

let code: number
try {
  code = await run(parse(process.argv.slice(2)))
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`node-drain: ${error.message}\n${USAGE}`)
    code = EXIT_USAGE
  } else {
    note(error instanceof Error ? error.message : String(error))
    code = EXIT_ERROR
  }
}

// Bounded: the pool's own shutdown waits for in-flight queries, and a dead
// database must not turn a finished run into a hang.
await closeDb().catch(() => {})
process.exit(code)
