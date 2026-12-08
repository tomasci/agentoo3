// The Redis counterpart of disposable-db-guard.ts, for children that pause
// queues and flush keys.
//
// A node-drain child calls Queue.pause() on the real queue names and, in one
// scenario, FLUSHALL. Spawned by its parent test it talks to a redis-server
// from redis-server.ts, in a temp directory, on a port the kernel handed out.
// Run directly (`bun tests/x-child.ts`) it would inherit whatever REDIS_URL the
// shell has — on an installed box, the live one, whose queues carry real
// sessions. The parent therefore also passes the URL it started in a second
// variable, and the child refuses unless the two agree and the host is loopback.
// A shell has no reason to set the second variable, so a direct run is refused
// without ever opening a connection to find out what is on the other end.
//
// Call it right after assertDisposableTestDb (which has to come first:
// disposable-db-guard.test.ts runs every DB child against an unmarked database
// and expects that guard's own refusal), before any import that reads REDIS_URL.

export const TEMP_REDIS_URL_ENV = 'AGENTOO_TEMP_REDIS_URL'

export const REDIS_REFUSAL_EXIT_CODE = 78

export async function assertDisposableTestRedis(): Promise<void> {
  const url = process.env.REDIS_URL
  const declared = process.env[TEMP_REDIS_URL_ENV]
  const loopback = (() => {
    try {
      const { hostname } = new URL(url ?? '')
      return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]'
    } catch {
      return false
    }
  })()
  if (url && declared && url === declared && loopback) return

  const message =
    'refusing to run: REDIS_URL is not the throwaway redis-server its parent test started ' +
    `(${TEMP_REDIS_URL_ENV} must equal REDIS_URL, on loopback). ` +
    'Run the parent test (bun test tests/<name>.test.ts) instead.\n'
  await new Promise<void>((resolve) => process.stderr.write(message, () => resolve()))
  process.exit(REDIS_REFUSAL_EXIT_CODE)
}
