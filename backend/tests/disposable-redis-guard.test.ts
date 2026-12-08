// disposable-redis-guard.ts: a node-drain child pauses queues and flushes keys,
// so it must refuse to run against any Redis its parent test did not start —
// above all the live one on a box that runs agentoo. Run the way someone would
// by hand: a shell has REDIS_URL and no reason to have the marker.

import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { REDIS_REFUSAL_EXIT_CODE, TEMP_REDIS_URL_ENV } from './disposable-redis-guard'

const GUARD = join(new URL('.', import.meta.url).pathname, 'disposable-redis-guard.ts')

async function probe(env: Record<string, string>) {
  const proc = Bun.spawn(
    [
      process.execPath,
      '-e',
      `const { assertDisposableTestRedis } = await import(${JSON.stringify(GUARD)}); ` +
        "await assertDisposableTestRedis(); console.log('guard passed')",
    ],
    { env: { PATH: process.env.PATH ?? '', ...env }, stdout: 'pipe', stderr: 'pipe' },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, code }
}

const refused = (run: { stdout: string; stderr: string; code: number | null }) => {
  expect(run.code).toBe(REDIS_REFUSAL_EXIT_CODE)
  expect(run.stdout).not.toContain('guard passed')
  expect(run.stderr).toContain('refusing to run')
}

test('a REDIS_URL from the shell, with no marker, is refused', async () => {
  refused(await probe({ REDIS_URL: 'redis://127.0.0.1:6379' }))
})

test('no REDIS_URL at all is refused', async () => {
  refused(await probe({}))
})

test('a marker that names a different Redis is refused', async () => {
  refused(
    await probe({ REDIS_URL: 'redis://127.0.0.1:6379', [TEMP_REDIS_URL_ENV]: 'redis://127.0.0.1:6380' }),
  )
})

test('a marker that matches but is not loopback is refused', async () => {
  const url = 'redis://203.0.113.9:6379'
  refused(await probe({ REDIS_URL: url, [TEMP_REDIS_URL_ENV]: url }))
})

test('a marker that matches, on loopback, passes', async () => {
  const url = 'redis://127.0.0.1:41999'
  const run = await probe({ REDIS_URL: url, [TEMP_REDIS_URL_ENV]: url })
  expect(run.code).toBe(0)
  expect(run.stdout).toContain('guard passed')
})
