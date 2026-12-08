import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { baseEnvShape, exitOnInvalidEnv } from '@/env/base'

/** An absolute path with a default; a blank value (what `NAME=` in .env parses
 * to) means the default rather than the empty path. */
const absolutePathOr = (fallback: string, name: string) =>
  z
    .string()
    .default(fallback)
    .transform((v) => (v === '' ? fallback : v))
    .refine((v) => isAbsolute(v), `${name} must be an absolute path`)

const DEFAULT_UPDATE_CHECK_URL =
  'https://raw.githubusercontent.com/tomasci/agentoo3/refs/heads/main/version.json'

// Parsed once at boot: a missing DATABASE_URL should stop the process here with
// a clear message, not surface as `undefined` on the first query.
const schema = z.object({
  NODE_ENV: baseEnvShape.NODE_ENV,

  BACKEND_HOST: z.string().default('127.0.0.1'),
  BACKEND_PORT: z.coerce.number().int().positive().default(8000),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),

  // Where projects are cloned and where the shared agent/skill library lives.
  PROJECTS_DIR: z.string().default('/opt/agentoo/projects'),
  LIBRARY_DIR: z.string().default('/opt/agentoo/library'),
  // Where session attachments live, sharded by session id so no single
  // directory accumulates tens of thousands of entries. See lib/paths.ts.
  ATTACHMENTS_DIR: z.string().default('/opt/agentoo/attachments'),
  // Drop a folder here to adopt it as a project. Kept separate from
  // PROJECTS_DIR, which holds our own managed project roots — mixing the two
  // would mean listing our own scaffolding as adoptable.
  SOURCES_DIR: z.string().default('/opt/agentoo/sources'),
  // Scheduled Postgres backups (features/backups/, and the top-level README's
  // "Backups" section). Defaults beside the other data directories, and the
  // installer pins it in .env the same way it does them; created 0700 by
  // whichever of the installer or the first backup gets there first.
  BACKUPS_DIR: z.string().default('/opt/agentoo/backups'),
  // Keep the newest N dumps. Older ones are deleted only after a new one has
  // been written, so a run of failed backups never eats into the ones
  // already on disk.
  BACKUP_RETENTION_COUNT: z.coerce.number().int().positive().default(5),
  // The daily backup job and the worker's start-up catch-up. `bun run backup`
  // by hand works either way. Parsed like DOCKER_ENABLED below.
  BACKUPS_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v.toLowerCase() !== 'false' && v !== '0'),

  // One of these is needed to run agents. Neither is required to boot, so the
  // API still starts and can tell you what is missing. Declared so the shape of
  // `env` is unchanged, but never read from here: lib/credentials.ts is the one
  // place Claude credentials are resolved, and the only reader of these two.
  ANTHROPIC_API_KEY: z.string().optional(),
  CLAUDE_CODE_OAUTH_TOKEN: z.string().optional(),

  // The *default* for max_concurrent_sessions (features/system/settings.ts),
  // the admin-configurable cap on how many session turns may run at once —
  // not a per-session rule; per-session serialization is enforced
  // separately, by the conditional claim in session-run.worker.ts's runTurn
  // (a turn is only ever taken out of 'queued'), and stays enforced
  // regardless of what this number is. An admin can override the effective
  // value on the Settings page without touching this var or restarting
  // anything — queue/session-concurrency.ts polls the override and applies
  // it to the live worker — so this is only what a deployment falls back to
  // when nothing has been saved there yet. The installer still derives this
  // value from host RAM (each Claude Code instance wants ~4GB) and pins it
  // in .env; re-running the installer only ever changes this default, never
  // a saved override.
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),

  // Where generated ssh keys live. Empty falls back to ~/.ssh/agentoo.
  SSH_KEYS_DIR: z.string().default(''),

  // Per-file cap. Must stay under nginx's client_max_body_size (50m today) —
  // otherwise nginx 413s the request before our own, more specific error can
  // ever be produced.
  ATTACHMENT_MAX_BYTES: z.coerce.number().int().positive().default(26_214_400),
  ATTACHMENTS_SESSION_MAX_BYTES: z.coerce.number().int().positive().default(209_715_200),
  ATTACHMENTS_SESSION_MAX_FILES: z.coerce.number().int().positive().default(50),
  ATTACHMENTS_TOTAL_MAX_BYTES: z.coerce.number().int().positive().default(5_368_709_120),
  // Idea-owned assets get their own pair of caps rather than sharing the
  // session ones: an idea has no session yet, so there is no session row to
  // scope a limit to. A straight clone of ATTACHMENTS_SESSION_MAX_BYTES/
  // ATTACHMENTS_SESSION_MAX_FILES otherwise — see features/ideas/files.ts.
  ATTACHMENTS_IDEA_MAX_BYTES: z.coerce.number().int().positive().default(209_715_200),
  ATTACHMENTS_IDEA_MAX_FILES: z.coerce.number().int().positive().default(50),
  // How often the attachments-gc queue runs its scheduled reconciliation pass.
  ATTACHMENTS_GC_INTERVAL_MS: z.coerce.number().int().positive().default(3_600_000),
  // An orphan blob younger than this is left alone: it may be an upload still
  // in flight rather than something abandoned.
  ATTACHMENTS_GC_GRACE_MS: z.coerce.number().int().positive().default(86_400_000),
  // 0 disables retention purging. Shipped off: nobody asked for attachments to
  // vanish on a timer, and turning it on is a per-deployment decision.
  ATTACHMENTS_RETENTION_DAYS: z.coerce.number().int().min(0).default(0),

  // Idea Manager: converting one idea's canvas into a development prompt is a
  // single, short, tool-less model call — nothing like a session turn — so it
  // gets its own concurrency knob rather than sharing WORKER_CONCURRENCY (see
  // queue/index.ts for why every queue whose work looks nothing like a
  // session turn gets its own). Tying it to session concurrency would starve
  // idea prompts behind long-running turns, or let a burst of idea prompts
  // crowd out sessions — neither shares a resource with the other, so neither
  // should share a knob.
  IDEA_PROMPT_CONCURRENCY: z.coerce.number().int().positive().default(4),
  // Passed to the SDK's own maxTurns. `tools: []` on this call means there is
  // no tool-use fan-out that could loop turn after turn, so this is not what
  // stands between an ordinary run and a runaway one — maxBudgetUsd and the
  // timeout below are the real bounds, and this used to be pinned at 1, which
  // is a single API round-trip: no room for the model to retry a structured-
  // output attempt the CLI itself rejected (see error_max_structured_output_
  // retries in the SDK's SDKResultMessage) or to continue a longer answer,
  // so every generation failed with "Reached maximum number of turns (1)"
  // before it could produce one. 6 is a handful of round-trips — enough to
  // absorb a retry or two — while staying far short of a real multi-tool
  // agentic session.
  IDEA_PROMPT_MAX_TURNS: z.coerce.number().int().positive().default(6),
  // Per-generation ceiling passed to the SDK's own maxBudgetUsd. An ordinary
  // one-shot, tool-less structured-output call over one idea's canvas costs a
  // small fraction of this; it exists to bound the ordinary case, not to be
  // brushed against.
  IDEA_PROMPT_MAX_BUDGET_USD: z.coerce.number().positive().default(1),
  // The only timeout the SDK offers is an AbortController — see
  // features/ideas/prompt-service.ts — so this is what stops a generation
  // that never produces a result (a hung connection, a model stuck retrying
  // structured output) from tying up a worker slot indefinitely. A killed
  // *worker process* mid-generation is a separate, known gap that module
  // documents; this only covers a live process that never gets an answer.
  IDEA_PROMPT_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  // How long a claimed run may sit `generating` with no promptId linked yet
  // before the sweep gives up on it — see features/ideas/handoff.ts's
  // progressOpenRuns. claimIdeaForHandoff's own two writes (insert the run,
  // then link the prompt it just generated) cannot be one transaction —
  // createIdeaPrompt's own enqueue must run only after ITS transaction
  // commits (see that function's own comment) — so a worker killed in
  // between is, for one tick, indistinguishable from a claim still in
  // flight. Comfortably above how long that gap ordinarily takes (a couple
  // of database round trips), never brushed against in the ordinary case.
  IDEA_HANDOFF_CLAIM_GRACE_MS: z.coerce.number().int().positive().default(120_000),

  // Comma-separated origin allowlist. Empty by default: nginx and the Vite dev
  // proxy both make the frontend same-origin, so nothing legitimate needs CORS.
  CORS_ORIGINS: z
    .string()
    .default('')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),

  LOG_LEVEL: baseEnvShape.LOG_LEVEL,

  // Where the Telegram bot process dials the Bot API. Blank (the default, and
  // what a blank line in .env parses to) means api.telegram.org. Exists so a
  // developer or a test can point the bot at a fake server; production never
  // sets it. The bot token travels in the request path, so whatever this names
  // receives it: it must never be set to a host you do not control.
  TELEGRAM_API_BASE_URL: z
    .string()
    .default('')
    .refine((v) => v === '' || /^https?:\/\/[^\s/]+/i.test(v), {
      message: 'TELEGRAM_API_BASE_URL must be an http(s) URL',
    })
    .transform((v) => (v === '' ? undefined : v)),

  // The version.json the worker's hourly update check reads (features/updates/,
  // and backend/README.md's "Updates" section). Blank (the default, and what a
  // blank line in .env parses to) means the project's own file on GitHub, so
  // nothing needs setting in production and scripts/gen-api-client.sh needs no
  // placeholder. Exists so a developer can point it at a mocked version.json to
  // watch the bell notification appear; whatever it names is only ever fetched
  // with a plain GET, nothing is sent to it. The installer's update step
  // (scripts/75-setup-updater.sh) also writes it, for an install whose
  // update.conf names a GitHub repository, so a fork or a --branch install reads
  // its own version.json rather than the project's.
  UPDATE_CHECK_URL: z
    .string()
    .default('')
    .refine((v) => v === '' || /^https?:\/\/[^\s/]+/i.test(v), {
      message: 'UPDATE_CHECK_URL must be an http(s) URL',
    })
    .transform((v) => (v === '' ? DEFAULT_UPDATE_CHECK_URL : v)),

  // Docker feature: running a project's Dockerfile/compose IS arbitrary code
  // execution on the host (see backend/README.md's own paragraph on this),
  // so a kill switch exists independent of anything per-project. Default true
  // — the feature is opt-out, not opt-in, matching every other capability
  // this app already grants with no per-app auth of its own.
  DOCKER_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v.toLowerCase() !== 'false' && v !== '0'),
  // Ceiling for one queued docker-op job (compose up --build, most often).
  // 30 minutes is generous headroom for a cold image pull plus a build on a
  // small box, not a value anyone should expect to brush against.
  DOCKER_OP_TIMEOUT_MS: z.coerce.number().int().positive().default(1_800_000),

  // Editor feature (per-session code-server): a second, independent kill
  // switch layered on top of DOCKER_ENABLED (see `editorEnabled` below) —
  // an operator who wants docker controls but not a code-server container
  // per session (or vice versa) can turn off just one.
  EDITOR_ENABLED: z
    .string()
    .default('true')
    .transform((v) => v.toLowerCase() !== 'false' && v !== '0'),
  // Pinned, not `:latest`: the design doc verifies this exact tag's digest
  // (Debian, not the Fedora `-39` variant) against what `--entrypoint
  // /usr/bin/code-server` and every `--disable-*`/`--socket` flag below were
  // checked against in that image's own cli.ts. The regex is the same shape
  // `docker` itself accepts for a reference (registry/name:tag or @digest),
  // case-insensitive because a registry host may not be.
  EDITOR_IMAGE: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._/:@-]*$/i, 'EDITOR_IMAGE must look like a docker image reference')
    .default('codercom/code-server:4.138.0'),
  // Route-side fast-path only; the worker's own count under `editor-op`'s
  // concurrency 1 is the real limit (see reaper.ts/lifecycle.ts) — this just
  // saves a doomed start from ever reaching the queue.
  EDITOR_MAX_RUNNING: z.coerce.number().int().min(1).default(2),
  // `docker run --memory`. Kept a string (not a byte count) because that is
  // the exact form `--memory` itself accepts and this value is passed straight
  // through to it in container.ts — parsing it to a number here would only
  // have to be un-parsed right back into one of docker's own suffixed forms.
  EDITOR_MEMORY_LIMIT: z
    .string()
    .regex(/^[0-9]+[bkmg]?$/i, 'EDITOR_MEMORY_LIMIT must look like a docker --memory value')
    .default('1g'),
  // `docker run --cpus`. A float, not an int: docker itself accepts fractional
  // cpu shares (e.g. 0.5), and there is no reason this knob should be coarser
  // than the flag it feeds.
  EDITOR_CPUS: z.coerce.number().positive().default(1),
  // `code-server --idle-timeout-seconds`: alive while requests arrive or a
  // connection is open at each 60s tick; on expiry the process exits 0 and the
  // reaper (reaper.ts) removes the now-stopped container on its next sweep.
  // Floored at 60 — anything shorter is indistinguishable from "never stays up
  // long enough to be useful" given that same 60s tick.
  EDITOR_IDLE_TIMEOUT_SECONDS: z.coerce.number().int().min(60).default(1800),
  // Both the start lock's TTL (features/editor/operations.ts) and the worker's
  // own deadline for one start job (lifecycle.ts) — the same value serves
  // both because the lock exists to bound exactly this: a start job that never
  // finishes must not hold the per-session lock forever.
  EDITOR_START_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
  // Optional override for the installation-wide default VS Code settings
  // every editor seeds on start (see config/editor-settings.json, the shipped
  // file this replaces entirely when set, and backend/README.md's "Editor"
  // section). Exists so an operator can customise the defaults without
  // hand-editing a tracked file, which `git pull` would then conflict with.
  // Absolute only, and left unresolved against this process's own cwd:
  // systemd gives the worker a fixed WorkingDirectory, but a developer's
  // shell does not, so a relative value would name a different file
  // depending on who — or what — started this process. Blank (the default,
  // and what a blank line in .env parses to) means "no override", the same
  // convention SSH_KEYS_DIR already uses above.
  EDITOR_SETTINGS_FILE: z
    .string()
    .default('')
    .refine((v) => v === '' || isAbsolute(v), 'EDITOR_SETTINGS_FILE must be an absolute path')
    .transform((v) => (v === '' ? undefined : v)),

  // Session learning (backend/README.md's "Session learning" section): a
  // daily background review of every session in a rolling 24h window,
  // proposing library changes as suggestions a human still has to approve.
  // Nothing about this knob set controls *whether* a run happens or *when* —
  // that is features/learning/schedule.ts's own admin-configurable setting —
  // only how one run's model calls are bounded, mirroring IDEA_PROMPT_* above
  // for the identical reason: a tool-less, structured-output SDK call with its
  // own budget and timeout, nothing like a session turn.
  //
  // Unset by default: a one-shot call with no `model` option takes the SDK's
  // own default, same as every agent in the library that omits its own
  // `model:` frontmatter.
  LEARNING_MODEL: z.string().optional(),
  // Passed to the SDK's own maxTurns for both the per-batch review call and
  // the dedupe judge call. `tools: []` on both means there is no tool-use
  // fan-out that could loop turn after turn — see IDEA_PROMPT_MAX_TURNS's own
  // comment for why this still needs to be more than 1: room for the model to
  // retry a structured-output attempt the CLI itself rejected, or continue a
  // longer answer. A review call's input (the whole library plus a batch of
  // session digests) runs larger than an idea's canvas, so this is a little
  // more generous than that knob's 6.
  LEARNING_MAX_TURNS: z.coerce.number().int().positive().default(10),
  // Per-call ceiling (SDK's own maxBudgetUsd), for one review call OR one
  // judge call — not the whole run, which LEARNING_RUN_BUDGET_USD bounds
  // separately below. Exists to bound the ordinary case, not to be brushed
  // against.
  LEARNING_CALL_BUDGET_USD: z.coerce.number().positive().default(2),
  // The only timeout the SDK offers is an AbortController — see
  // features/ideas/prompt-service.ts's identical reasoning for
  // IDEA_PROMPT_TIMEOUT_MS. Longer than that knob's 120s: a review call reads
  // the whole library plus a batch of session digests, which is a larger
  // prompt than one idea's canvas.
  LEARNING_CALL_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  // A run-level ceiling, summed across every call it makes (review calls plus
  // judge calls) — distinct from the per-call knob above, which bounds one
  // call in isolation but says nothing about how many calls a run with many
  // batches ends up making. Once a run's summed cost reaches this, it stops
  // *starting new calls* — whatever it already produced stays, the run still
  // completes rather than failing outright, and the cutoff is recorded in its
  // `error` as an advisory note. A run this box is not expecting to run daily
  // against a large fleet of sessions is exactly the shape a ceiling like this
  // protects: without it, a backlog of unreviewed sessions turns one run's
  // bill into the sum of every batch, uncapped.
  LEARNING_RUN_BUDGET_USD: z.coerce.number().positive().default(10),
  // The char budget features/learning/batching.ts packs session digests
  // against, greedily, before each batch becomes one review call. Sized well
  // under typical context limits so a batch (library contents + pending/
  // rejected suggestions + digests) still leaves headroom for the model's own
  // reasoning and answer; a single oversized session digest still gets its own
  // batch regardless; see digest.ts's own per-item/per-session truncation
  // caps for where an oversized digest's size is actually bounded in the first
  // place.
  LEARNING_BATCH_CHARS: z.coerce.number().int().positive().default(60_000),

  // Compact session (backend/README.md's "Compacting a session"): condensing
  // one session's whole conversation into the summary a new session starts
  // from. A model call over a long conversation, nothing like an idea prompt or
  // a learning batch, so it has its own knobs rather than borrowing theirs.
  //
  // How many may run at once. Each one is a Claude Code subprocess reading a
  // whole conversation, so this is deliberately small, and independent of
  // WORKER_CONCURRENCY for the reason IDEA_PROMPT_CONCURRENCY is: neither
  // shares a resource with a session turn.
  SESSION_COMPACTION_CONCURRENCY: z.coerce.number().int().positive().default(2),
  // The abort deadline for one compaction. The SDK's only timeout is an
  // AbortController (see IDEA_PROMPT_TIMEOUT_MS), and the call has to read and
  // summarize an entire conversation, so this is far longer than the others.
  // It is also what the API uses to decide a pending/running row's worker died
  // (the row's age past this plus a margin): see features/sessions/compaction.ts.
  SESSION_COMPACTION_TIMEOUT_MS: z.coerce.number().int().positive().default(900_000),
  // Ceiling for a compaction's model spend, in USD. Sized for a very long
  // conversation, not the ordinary one: unlike IDEA_PROMPT_MAX_BUDGET_USD this
  // reads the whole transcript, and exists to stop a runaway rather than to be
  // brushed against.
  SESSION_COMPACTION_MAX_BUDGET_USD: z.coerce.number().positive().default(25),

  // In-app update runs (features/update-run/): "Update now" is a root systemd oneshot
  // that this API only asks, by creating an empty file in <state>/trigger/ —
  // it has no sudo (NoNewPrivileges=true) and never starts a process itself.
  // The three paths are where the two meet, and the installer writes them; the
  // defaults are what it uses. Absolute only, for the reason EDITOR_SETTINGS_FILE
  // gives: a relative path would name a different place depending on where the
  // process was started. Blank means the default, as a blank line in .env parses.
  //
  // status.json, installed.json (root writes, anyone reads) and trigger/ (the
  // app user owns it).
  UPDATE_STATE_DIR: absolutePathOr('/var/lib/agentoo/update', 'UPDATE_STATE_DIR'),
  // <runId>.log, one per run.
  UPDATE_LOG_DIR: absolutePathOr('/var/log/agentoo/update', 'UPDATE_LOG_DIR'),
  // Root-owned shell KEY=VALUE lines (REPO_URL, BRANCH, CHECKOUT, APP_USER). Read
  // only to decide whether updates are supported here and to show where from.
  UPDATE_CONF_FILE: absolutePathOr('/etc/agentoo/update.conf', 'UPDATE_CONF_FILE'),

  // Auto mode (backend/README.md's "Agent modes"): the one-shot call that
  // decides whether a message sent as 'auto' runs as Code or Talk, made when
  // its turn starts (features/sessions/auto-mode.ts). It reads one message and
  // the end of the agent's previous reply, so it is small and quick next to the
  // calls above, and a slow or failed one only means the turn runs as Talk.
  //
  // The model it runs on. Any name the Claude Code CLI accepts; the router
  // prompt was written and tested against Haiku.
  AUTO_MODE_MODEL: z.string().min(1).default('haiku'),
  // How long the decision may take before the turn gives up on it and runs as
  // Talk. Most of it is the Claude Code subprocess starting, not the model.
  AUTO_MODE_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  // Ceiling for one decision's model spend, in USD. A runaway guard only: an
  // ordinary decision costs a small fraction of a cent.
  AUTO_MODE_MAX_BUDGET_USD: z.coerce.number().positive().default(0.5),
})

const parsed = schema.safeParse(process.env)

if (!parsed.success) exitOnInvalidEnv(parsed.error)

export const env = parsed.data

// The editor feature's own kill switch is meaningless without a docker daemon
// underneath it — a code-server container is still a docker container — so
// this is the one flag every editor route/worker/reaper actually checks,
// never EDITOR_ENABLED alone.
export const editorEnabled = env.DOCKER_ENABLED && env.EDITOR_ENABLED

/**
 * How a process on this box dials our own API — the docker skill shells out
 * to this over HTTP rather than reaching into the database or the compose
 * CLI's own state directly, and runner-options.ts hands the same value to
 * every session as AGENTOO_API_BASE so a session's own shell-outs agree with
 * it. Route prefix is `/api` (`app.route('/api', dockerRouter)` in app.ts).
 *
 * BACKEND_HOST is a *bind* address, not a dial one: `0.0.0.0` (every IPv4
 * interface), `::` (every IPv6 interface) and `''` all mean "listen on
 * everything", and none of them is a host a client socket can connect *to* —
 * dialing the literal string back would fail or connect to the wrong thing.
 * 127.0.0.1 is what every one of those binds also accepts, and is the only
 * host any of this app's own processes ever need: they run on the same box
 * they are dialing.
 */
export const apiBaseUrl = (): string => {
  const host = env.BACKEND_HOST
  const rewritten = host === '' || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
  // RFC 3986's authority grammar only permits a bare ':' inside "[" IPv6address
  // "]" — an unbracketed literal (this app is tailnet-first, so a `fd7a:...`
  // bind is ordinary, not exotic) makes `new URL(...)` misparse the first ':'
  // as the port separator and throw. Guard against double-bracketing an
  // already-bracketed value; anything without a ':' (hostname or IPv4) is
  // untouched.
  const dialHost =
    rewritten.includes(':') && !rewritten.startsWith('[') ? `[${rewritten}]` : rewritten
  return `http://${dialHost}:${env.BACKEND_PORT}/api`
}
