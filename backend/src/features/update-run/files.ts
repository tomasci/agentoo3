// Everything the in-app update run reads from, or drops into, the file system.
//
// The update itself is done by a root-owned script that this API never runs
// and never spawns; the two meet in a handful of files (see
// service.ts's header for the whole picture). This module is the whole of the
// API's file access, which keeps one promise easy to check: the only thing the
// API ever writes is one empty file, `<state>/trigger/update`.
//
//   update.conf              root-owned shell KEY=VALUE lines
//   <state>/status.json      the latest run                  (root writes)
//   <state>/installed.json   what is installed               (root writes)
//   <state>/trigger/update   the app user's mailbox          (we create, root deletes)
//   <log>/<runId>.log        one run's log                   (root writes)
//
// Everything root writes is parsed with a schema and read as `null` when it is
// missing, unreadable or malformed — logged once, never a 500. The updater is
// a separate program on its own release schedule; a half-written or newer-shaped
// file is a fact about it, not a reason for this page to stop working.

import { constants } from 'node:fs'
import { access, lstat, open, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { z } from 'zod'
import { env } from '@/env'
import { logger } from '@/lib/logger'
import {
  installedSchema,
  RUN_ID_PATTERN,
  type UpdateInstalled,
  type UpdateRunStatus,
  updateRunStatusSchema,
} from './schema'

// --- paths ---------------------------------------------------------------------

export interface UpdatePaths {
  stateDir: string
  logDir: string
  confFile: string
}

/** Read from env on every call, not captured at import, so a test that
 * points the three variables at a scratch directory is believed. */
export const updatePaths = (): UpdatePaths => ({
  stateDir: env.UPDATE_STATE_DIR,
  logDir: env.UPDATE_LOG_DIR,
  confFile: env.UPDATE_CONF_FILE,
})

export const statusPath = (p: UpdatePaths) => join(p.stateDir, 'status.json')
export const installedPath = (p: UpdatePaths) => join(p.stateDir, 'installed.json')
export const triggerDir = (p: UpdatePaths) => join(p.stateDir, 'trigger')
export const triggerPath = (p: UpdatePaths) => join(triggerDir(p), 'update')

export const isRunId = (value: string): boolean => RUN_ID_PATTERN.test(value)

/**
 * The log file for `runId`. Throws for anything that is not a run id — the id
 * becomes a path component, so this check, not the caller's good manners, is
 * what rules out `../../etc/passwd`. Callers still validate at the HTTP
 * boundary so the client gets a 400; this is the second lock on the same door.
 */
export function logPath(p: UpdatePaths, runId: string): string {
  if (!isRunId(runId)) throw new Error('Not a valid run id')
  return join(p.logDir, `${runId}.log`)
}

// --- tolerant JSON files -------------------------------------------------------

/** Far larger than anything the updater writes; here so a wrong file (or a
 * hostile one) cannot make a status poll read a gigabyte. */
const MAX_STATE_FILE_BYTES = 256 * 1024

export type FileRead<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'missing' }
  | { kind: 'unreadable'; reason: string }
  | { kind: 'malformed'; reason: string }

const errnoOf = (error: unknown): string | undefined =>
  error && typeof error === 'object' ? (error as { code?: string }).code : undefined

/**
 * Reads and parses one JSON file, saying *why* when it cannot. Nothing here
 * throws: callers that only want "the value or nothing" use `readOrNull`, and
 * the few that must tell "no file" from "a file I cannot make sense of" (the
 * drain watch, deciding whether a run is really gone) use this directly.
 */
export async function readJsonFile<S extends z.ZodType>(
  path: string,
  schema: S,
): Promise<FileRead<z.output<S>>> {
  let text: string
  try {
    const info = await stat(path)
    if (!info.isFile()) return { kind: 'unreadable', reason: 'not a regular file' }
    if (info.size > MAX_STATE_FILE_BYTES) return { kind: 'malformed', reason: 'file is too large' }
    text = await readFile(path, 'utf8')
  } catch (error) {
    const code = errnoOf(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' }
    return { kind: 'unreadable', reason: code ?? String(error) }
  }

  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return { kind: 'malformed', reason: 'not valid JSON' }
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    const where = first?.path.join('.') || '(root)'
    return { kind: 'malformed', reason: `${where}: ${first?.message ?? 'does not match'}` }
  }
  return { kind: 'ok', value: parsed.data }
}

// A status page polls these every couple of seconds while an update runs, so a
// persistent problem would log on every poll. Remember what was last said per
// file and repeat it only when it changes.
const lastWarning = new Map<string, string>()

function reportRead(path: string, result: FileRead<unknown>): void {
  if (result.kind === 'ok' || result.kind === 'missing') {
    lastWarning.delete(path)
    return
  }
  const message = `${path} ${result.kind === 'malformed' ? 'is malformed' : 'is unreadable'} (${result.reason}); treating it as absent`
  if (lastWarning.get(path) === message) return
  lastWarning.set(path, message)
  logger.warn(message)
}

async function readOrNull<S extends z.ZodType>(
  path: string,
  schema: S,
): Promise<z.output<S> | null> {
  const result = await readJsonFile(path, schema)
  reportRead(path, result)
  return result.kind === 'ok' ? result.value : null
}

export const readStatus = (p: UpdatePaths): Promise<UpdateRunStatus | null> =>
  readOrNull(statusPath(p), updateRunStatusSchema)

export const readInstalled = (p: UpdatePaths): Promise<UpdateInstalled | null> =>
  readOrNull(installedPath(p), installedSchema)

/** status.json with the reason it is absent, for the drain watch. */
export async function readStatusDetailed(p: UpdatePaths): Promise<FileRead<UpdateRunStatus>> {
  const result = await readJsonFile(statusPath(p), updateRunStatusSchema)
  reportRead(statusPath(p), result)
  return result
}

/** A run is stale when it says it is running but its heartbeat stopped. */
export const HEARTBEAT_STALE_MS = 5 * 60_000

/** True when the run claims to be running and has not been heard from for
 * HEARTBEAT_STALE_MS. A heartbeat that does not parse counts as silence: the
 * updater is not demonstrably alive. */
export function isRunStale(status: Pick<UpdateRunStatus, 'state' | 'heartbeatAt'>, now: number) {
  if (status.state !== 'running') return false
  const beat = Date.parse(status.heartbeatAt)
  return Number.isNaN(beat) || now - beat > HEARTBEAT_STALE_MS
}

// --- update.conf ---------------------------------------------------------------

export interface UpdateConf {
  repoUrl?: string
  branch?: string
  checkout?: string
  appUser?: string
}

const CONF_KEYS: Record<string, keyof UpdateConf> = {
  REPO_URL: 'repoUrl',
  BRANCH: 'branch',
  CHECKOUT: 'checkout',
  APP_USER: 'appUser',
}

/** Far more than four short lines ever need. */
const MAX_CONF_BYTES = 64 * 1024

/**
 * Pulls the four known keys out of shell-style `KEY=VALUE` lines.
 *
 * It is a parser, not a shell: nothing is expanded or executed, `$(...)` is
 * just text, and a key it does not know is ignored. The file is root-owned and
 * the API reads it only to say where updates come from, so a line it
 * misreads costs a wrong label on a page, never a wrong action. Like a shell,
 * the last assignment of a key wins.
 */
export function parseUpdateConf(text: string): UpdateConf {
  const conf: UpdateConf = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (!match) continue
    const key = CONF_KEYS[match[1] as string]
    if (!key) continue
    conf[key] = unquote((match[2] as string).trim())
  }
  return conf
}

/** One shell word: a quoted string, or text up to the first space or comment. */
function unquote(value: string): string {
  const quote = value[0]
  if (quote === "'") {
    const end = value.indexOf("'", 1)
    return end === -1 ? value.slice(1) : value.slice(1, end)
  }
  if (quote === '"') {
    let out = ''
    for (let i = 1; i < value.length; i++) {
      const ch = value[i] as string
      if (ch === '"') return out
      if (ch === '\\' && i + 1 < value.length && '"\\$`'.includes(value[i + 1] as string)) {
        out += value[++i]
      } else out += ch
    }
    return out
  }
  const end = value.search(/\s/)
  return end === -1 ? value : value.slice(0, end)
}

export type ConfRead =
  | { kind: 'ok'; conf: UpdateConf }
  | { kind: 'missing' }
  | { kind: 'unreadable'; reason: string }

export async function readUpdateConf(p: UpdatePaths): Promise<ConfRead> {
  try {
    const info = await stat(p.confFile)
    if (!info.isFile()) return { kind: 'unreadable', reason: 'not a regular file' }
    if (info.size > MAX_CONF_BYTES) return { kind: 'unreadable', reason: 'file is too large' }
    return { kind: 'ok', conf: parseUpdateConf(await readFile(p.confFile, 'utf8')) }
  } catch (error) {
    const code = errnoOf(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' }
    return { kind: 'unreadable', reason: code ?? String(error) }
  }
}

// --- credentials ---------------------------------------------------------------

/**
 * A repository URL that is safe to show.
 *
 * `https://user:pass@host/…` and `https://<token>@host/…` lose everything
 * before the LAST `@` ahead of the first `/`: a token is as often the whole
 * user part as the password half, so for http(s) the user part goes whether or
 * not there is a colon, and a password that holds an unencoded `@` (or a `?` or
 * `#`, which an authority-only match would stop at) does not leave its tail
 * behind. For other schemes only a `user:pass@` is removed — `ssh://git@host/…`
 * has no secret in it and is how the address is conventionally written, and the
 * only user GitHub answers over ssh. The scp-style `git@host:path` has no
 * `scheme://` and passes through unchanged. A URL without credentials is
 * returned byte for byte.
 *
 * The installer (scripts/lib/common.sh's strip_url_credentials) and the updater
 * (strip_credentials in scripts/update/agentoo-update) apply the same rule;
 * tests/update-strip-credentials.test.ts runs one table through all three.
 */
export function stripCredentials(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/]*)@/i, (whole, scheme: string, user) => {
    const web = /^https?:\/\//i.test(scheme)
    return web || (user as string).includes(':') ? scheme : whole
  })
}

/**
 * Masks credentials in a line of log output. Each rule is something that has
 * been seen leaking through git or the installer, or is cheap to cover next to
 * it; this is a net, not a proof, so the log is also only ever served to a
 * client that can already reach this API.
 *
 * Patterns are anchored on a literal and use bounded repeats so a long line of
 * junk cannot make them slow.
 */
export function redactSecrets(text: string): string {
  return (
    text
      // https://user:pass@host, https://token@host, redis://:pw@host
      .replace(/:\/\/[^\s/?#]*@/g, '://***@')
      // GitHub: ghp_ gho_ ghu_ ghs_ ghr_, and fine-grained github_pat_
      .replace(/\b(gh[pousr])_[A-Za-z0-9_]+/g, '$1_***')
      .replace(/\bgithub_pat_[A-Za-z0-9_]+/g, 'github_pat_***')
      // Anthropic API keys and OAuth tokens
      .replace(/\bsk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-***')
      // Tailscale auth keys
      .replace(/\btskey[-_][A-Za-z0-9_-]+/g, 'tskey-***')
      // An Authorization header's whole value, scheme included: `Basic <b64>`,
      // `Bearer <token>`, or a bare token. Case-insensitive, and also catches
      // Proxy-Authorization and a JSON `"authorization": "..."`.
      .replace(/(authorization["']?\s*[:=]\s*)[^\r\n]*/gi, '$1[redacted]')
      // NAME_TOKEN=..., SOME_API_KEY=..., DB_PASSWORD=... lines
      .replace(
        /\b([A-Z0-9_]{0,40}(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY)[A-Z0-9_]{0,40})=("[^"]*"|'[^']*'|\S+)/g,
        '$1=***',
      )
  )
}

// --- triggers ------------------------------------------------------------------

/** Whether the trigger file exists. Anything that stops us looking (permissions,
 * a missing directory) reads as "no": the create that follows will say why. */
export async function triggerExists(p: UpdatePaths): Promise<boolean> {
  try {
    await lstat(triggerPath(p))
    return true
  } catch {
    return false
  }
}

/**
 * When `trigger/update` was created, as an ISO string; null when there is no
 * such file, or its time cannot be read.
 *
 * The file is created empty and never rewritten, so its mtime is the moment the
 * request was made. lstat, like triggerExists: a symlink planted at the name is
 * itself the thing being asked about, not whatever it points at. How long a
 * request has been sitting here is the only sign that nothing is listening for
 * it, since the updater deletes the file the moment it starts.
 */
export async function triggerRequestedAt(p: UpdatePaths): Promise<string | null> {
  try {
    return (await lstat(triggerPath(p))).mtime.toISOString()
  } catch {
    // ENOENT, or an mtime a Date cannot hold (toISOString throws).
    return null
  }
}

/**
 * Creates `trigger/update`, empty, with O_CREAT|O_EXCL.
 *
 * The file's existence is the whole message; the root updater's path unit
 * fires on it and the updater deletes it as it starts. O_EXCL is what makes
 * "ask for an update" safe to call twice at once — exactly one caller creates
 * the file and the other is told it already exists — and it also refuses to
 * follow a symlink planted at that name. No data is ever written.
 */
export async function createTrigger(p: UpdatePaths): Promise<'created' | 'exists'> {
  try {
    const handle = await open(
      triggerPath(p),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    )
    await handle.close()
    return 'created'
  } catch (error) {
    if (errnoOf(error) === 'EEXIST') return 'exists'
    throw error
  }
}

export type TriggerDirState = 'ok' | 'missing' | 'not_a_directory' | 'not_writable'

/** Whether this process can drop a file into the trigger directory. Asks the
 * kernel rather than inspecting modes, so ACLs and read-only mounts count. */
export async function checkTriggerDir(p: UpdatePaths): Promise<TriggerDirState> {
  const dir = triggerDir(p)
  try {
    const info = await stat(dir)
    if (!info.isDirectory()) return 'not_a_directory'
  } catch {
    return 'missing'
  }
  try {
    // W_OK|X_OK: creating a name in a directory needs both.
    await access(dir, constants.W_OK | constants.X_OK)
    return 'ok'
  } catch {
    return 'not_writable'
  }
}

// --- the log tail --------------------------------------------------------------

/** The most of a log ever read: enough for a thousand ordinary lines, and a
 * ceiling on what a runaway one can cost. */
export const LOG_TAIL_WINDOW_BYTES = 256 * 1024

/** A single line is cut here. A progress bar rewritten with carriage returns
 * can be one enormous "line", and nobody reads past this. */
const MAX_LINE_CHARS = 4000

export interface LogTail {
  lines: string[]
  /** There is log before the first line returned. */
  truncated: boolean
}

/**
 * The last `count` lines of a file, reading only its end.
 *
 * Never loads the whole file: at most LOG_TAIL_WINDOW_BYTES are read from the
 * end. When that window starts mid-file its first line is discarded, since it
 * is probably half a line, and `truncated` says there is more before. Returns
 * null when there is no such readable file; any other failure is thrown.
 */
export async function tailLog(path: string, count: number): Promise<LogTail | null> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(path, 'r')
  } catch (error) {
    const code = errnoOf(error)
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM') {
      if (code === 'EACCES' || code === 'EPERM') logger.warn(`Update log ${path} is not readable`)
      return null
    }
    throw error
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) return null

    const start = Math.max(0, info.size - LOG_TAIL_WINDOW_BYTES)
    const length = info.size - start
    const buffer = Buffer.alloc(length)
    let filled = 0
    while (filled < length) {
      const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled)
      if (bytesRead === 0) break
      filled += bytesRead
    }

    const lines = buffer.subarray(0, filled).toString('utf8').split('\n')
    // A file that ends in a newline splits into a final empty string.
    if (lines.at(-1) === '') lines.pop()
    const cutAtStart = start > 0
    if (cutAtStart) lines.shift()

    const tail = lines.slice(-count).map((line) => {
      const clean = line.endsWith('\r') ? line.slice(0, -1) : line
      return clean.length > MAX_LINE_CHARS ? `${clean.slice(0, MAX_LINE_CHARS)}…` : clean
    })
    return { lines: tail, truncated: cutAtStart || lines.length > count }
  } finally {
    await handle.close()
  }
}
