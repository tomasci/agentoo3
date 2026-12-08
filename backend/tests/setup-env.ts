// Environment for the whole test run, not per file.
//
// `@/env` parses process.env once, at first import, and bun shares the module
// registry across test files — so whichever file happens to load first decides
// the configuration every other file then sees. Setting REDIS_URL inside a
// single test file looked like it worked only while that file happened to load
// first; adding one earlier in the alphabet silently pointed the event bus at a
// Redis that was not there, and six tests began timing out.
//
// Import this first, before anything that reaches `@/env`.

import { listen } from 'bun'

/**
 * A free port, obtained by binding 0 and reading back what the kernel assigned.
 *
 * This was hardcoded to 6399, which made two overlapping backend test runs
 * fight over one port — and they do overlap: `pre-push` runs the suite while a
 * developer, or another session pushing at the same time, may be running it
 * too. The loser cannot bind, and because that happens while the test file is
 * still loading it surfaces as a non-zero exit with `0 fail` and no failing
 * test named. Two of three pushes failed that way, which reads as an unrelated
 * flake rather than a port conflict.
 *
 * Reserved here rather than by the test that starts the server because
 * REDIS_URL has to be final before anything parses `@/env` — see the note
 * above. That leaves a short window between this probe closing and the fake
 * server binding, which is why startFakeRedis retries.
 */
function reserveFreePort(): number {
  const probe = listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const { port } = probe
  probe.stop(true)
  return port
}

/** The fake RESP server's port. Shared, because the parsed env is shared. */
export const FAKE_REDIS_PORT = reserveFreePort()

process.env.REDIS_URL = `redis://127.0.0.1:${FAKE_REDIS_PORT}`

// A port nothing listens on, not Postgres's well-known 5432. This used to be
// 'postgres://u:p@127.0.0.1:5432/db', which on a box that runs agentoo IS the
// live database's address: harmless while no test in the shared process queried
// it, but the node drain gate (node/drain-gate.ts) now reads the database from
// the docker, editor and compaction services, whose tests mostly run with no
// database of their own. Pointed at a dead port, that read fails at once
// instead of knocking on a real server with a made-up login.
export const FAKE_DATABASE_PORT = reserveFreePort()
process.env.DATABASE_URL = `postgres://u:p@127.0.0.1:${FAKE_DATABASE_PORT}/db`

// Deliberately a path that does not exist: it exercises the disk fallback in
// the system stats, which is the state of a freshly installed box.
export const MISSING_PROJECTS_DIR = '/nonexistent-agentoo-projects-dir'
process.env.PROJECTS_DIR = MISSING_PROJECTS_DIR

// A credential, so `hasClaudeCredential` is true and a turn under test gets as
// far as the SDK instead of stopping at the guard before it. Nothing here ever
// reaches Anthropic: the SDK is mocked wherever a turn is actually run.
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'test-not-a-real-token'

// A scratch attachments root, per process.
//
// `@/env` defaults ATTACHMENTS_DIR to /opt/agentoo/attachments — the real
// store, holding real uploads on a deployed box. Anything that calls
// storage.put(), writeManifest() or the GC walk builds its paths from that
// value at call time, so a test that touches disk without this line writes
// into (and, for the GC, deletes out of) production data. Set here rather than
// per file for the same reason REDIS_URL is: the parsed env is shared across
// the whole run, so the first file to reach `@/env` decides it for everyone.
export const TEST_ATTACHMENTS_DIR = `/tmp/agentoo-test-attachments-${process.pid}`
process.env.ATTACHMENTS_DIR = TEST_ATTACHMENTS_DIR

// A scratch backups directory, per process, for the same reason as
// ATTACHMENTS_DIR above: `@/env` defaults BACKUPS_DIR to
// /opt/agentoo/backups, the live install's database backups, and a backup
// run deletes old files out of it (retention). Nothing in the shared process
// should ever reach that default, so this makes sure it cannot.
export const TEST_BACKUPS_DIR = `/tmp/agentoo-test-backups-${process.pid}`
process.env.BACKUPS_DIR = TEST_BACKUPS_DIR

// Scratch update directories, per process, for the same reason as BACKUPS_DIR:
// `@/env` defaults these to /var/lib/agentoo/update, /var/log/agentoo/update and
// /etc/agentoo/update.conf, which on a deployed box are the live updater's state.
// The update-run API creates files in the first (its trigger directory), and a trigger
// created there would start a real update. Nothing in the shared process should
// ever reach those defaults, so this makes sure it cannot. The directories are
// not created here: a test that wants a supported install lays one out, and every
// other test sees an unsupported one, which is what a fresh checkout is.
export const TEST_UPDATE_ROOT = `/tmp/agentoo-test-update-${process.pid}`
export const TEST_UPDATE_STATE_DIR = `${TEST_UPDATE_ROOT}/state`
export const TEST_UPDATE_LOG_DIR = `${TEST_UPDATE_ROOT}/log`
export const TEST_UPDATE_CONF_FILE = `${TEST_UPDATE_ROOT}/etc/update.conf`
process.env.UPDATE_STATE_DIR = TEST_UPDATE_STATE_DIR
process.env.UPDATE_LOG_DIR = TEST_UPDATE_LOG_DIR
process.env.UPDATE_CONF_FILE = TEST_UPDATE_CONF_FILE

// Scratch library, sources and SSH key directories, per process, for the same
// reason as BACKUPS_DIR. On a deployed box the shell a test run starts from
// carries the live install's LIBRARY_DIR, SOURCES_DIR and SSH_KEYS_DIR, and
// without these lines `@/env` would hand those to every test in the shared
// process: the library routes and the prompts API write and delete under
// LIBRARY_DIR, the sources route lists SOURCES_DIR, and lib/ssh creates keys in
// SSH_KEYS_DIR. Reads matter too: idea-prompt-worker.test.ts asserts the
// built-in idea instruction, which only holds while no idea-to-prompt.md
// exists under LIBRARY_DIR — true for a scratch directory, not for an operator
// who edited theirs. Not created here: the library loaders treat a missing
// directory as an empty library, which is what a fresh install has, and a test
// that needs files lays them out in a directory of its own.
//
// A test that needs a specific directory still has to set it before `@/env` is
// first parsed (a child process) or mutate the parsed `env` field, exactly as
// before; these only change what the shared default is.
export const TEST_LIBRARY_DIR = `/tmp/agentoo-test-library-${process.pid}`
export const TEST_SOURCES_DIR = `/tmp/agentoo-test-sources-${process.pid}`
export const TEST_SSH_KEYS_DIR = `/tmp/agentoo-test-ssh-keys-${process.pid}`
process.env.LIBRARY_DIR = TEST_LIBRARY_DIR
process.env.SOURCES_DIR = TEST_SOURCES_DIR
process.env.SSH_KEYS_DIR = TEST_SSH_KEYS_DIR

// Somewhere nothing answers, so no test — and no child spawned with this
// process's environment — can ever fetch the real version.json from GitHub.
// `@/env` turns a blank UPDATE_CHECK_URL into the GitHub default, so blank
// counts as unset here too (a `.env` line `UPDATE_CHECK_URL=` would otherwise
// slip through). Port 1 on loopback refuses at once rather than hanging.
if (!process.env.UPDATE_CHECK_URL) {
  process.env.UPDATE_CHECK_URL = 'http://127.0.0.1:1/version.json'
}
