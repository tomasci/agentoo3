// One rule for "this URL without what must not be shown or stored", written down
// three times because three programs need it and two of them are shell: the API
// (features/update-run/files.ts, what GET /updates/run shows), the installer
// (scripts/lib/common.sh, what update.conf, the terminal and the install log get)
// and the updater (scripts/update/agentoo-update, what status.json and its log
// get). The same table goes through all three, so one cannot be fixed without the
// others: an `ssh://git@host` that one of them turned into `ssh://host` would
// connect as whoever runs ssh, and a password with an `@` in it that one of them
// cut at the first `@` would leave its tail in a world-readable file.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'bun:test'
import './setup-env'
import { stripCredentials } from '../src/features/update-run/files'
import { BASH, COMMON, REPO } from './install-fixtures'

const UPDATER = join(REPO, 'scripts', 'update', 'agentoo-update')

/** [input, what every implementation must give back] */
const TABLE: [string, string][] = [
  // http(s): the whole user part goes, up to the LAST @ before the host
  ['https://user:pass@github.com/o/r.git', 'https://github.com/o/r.git'],
  ['https://ghp_0123456789abcdef@github.com/o/r.git', 'https://github.com/o/r.git'],
  ['https://x-access-token:tok@github.com/o/r.git', 'https://github.com/o/r.git'],
  ['http://u:p@host:8080/r.git', 'http://host:8080/r.git'],
  ['HTTPS://u:p@github.com/o/r.git', 'HTTPS://github.com/o/r.git'],
  ['https://me:p@ssSECRET@github.com/o/r.git', 'https://github.com/o/r.git'],
  ['https://me:a@b@c@github.com/o/r.git', 'https://github.com/o/r.git'],
  ['https://me:pa#ss@github.com/o/r', 'https://github.com/o/r'],
  ['https://me:pa?ss@github.com/o/r', 'https://github.com/o/r'],
  // other schemes: a user name is not a secret, a password is
  ['ssh://git@github.com/o/r.git', 'ssh://git@github.com/o/r.git'],
  ['ssh://git@github.com:22/o/r.git', 'ssh://git@github.com:22/o/r.git'],
  ['ssh://user:pw@host/r.git', 'ssh://host/r.git'],
  ['ssh://user:p@ss@host/r.git', 'ssh://host/r.git'],
  ['git://anon@host/r.git', 'git://anon@host/r.git'],
  ['git://u:p@host/r.git', 'git://host/r.git'],
  // no scheme://, or nothing to strip: byte for byte
  ['git@github.com:o/r.git', 'git@github.com:o/r.git'],
  ['https://github.com/o/r.git', 'https://github.com/o/r.git'],
  ['ssh://github.com/o/r.git', 'ssh://github.com/o/r.git'],
  ['https://github.com/o/r@v1.git', 'https://github.com/o/r@v1.git'],
  ['file:///srv/agentoo3.git', 'file:///srv/agentoo3.git'],
  ['/srv/agentoo3.git', '/srv/agentoo3.git'],
  ['', ''],
]

const dir = await mkdtemp(join(tmpdir(), 'agentoo-strip-credentials-'))
afterAll(() => rm(dir, { recursive: true, force: true }))

/** Runs `fn` over every input in bash, one output line each. */
function viaBash(prelude: string, fn: string): string[] {
  const script = `${prelude}\nfor u in "$@"; do ${fn} "$u"; done`
  const r = Bun.spawnSync([BASH, '-c', script, 'probe', ...TABLE.map(([input]) => input)], {
    env: { PATH: process.env.PATH ?? '', NO_COLOR: '1' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (r.exitCode !== 0) throw new Error(`${fn} failed: ${r.stderr.toString()}`)
  // every call ends in a newline, so the trailing empty element is not an answer
  return r.stdout.toString().split('\n').slice(0, -1)
}

describe('stripCredentials: the API, the installer and the updater give one answer', () => {
  test('the API', () => {
    expect(TABLE.map(([input]) => stripCredentials(input))).toEqual(TABLE.map(([, expected]) => expected))
  })

  test('the installer (scripts/lib/common.sh: strip_url_credentials)', () => {
    expect(viaBash(`. '${COMMON}'`, 'strip_url_credentials')).toEqual(TABLE.map(([, expected]) => expected))
  })

  test('the updater (scripts/update/agentoo-update: strip_credentials)', async () => {
    // The updater is one script that runs `main` on its last line, so its function
    // is lifted out of it, not sourced.
    const { readFile } = await import('node:fs/promises')
    const text = await readFile(UPDATER, 'utf8')
    const start = text.indexOf('\nstrip_credentials() {')
    const end = text.indexOf('\n}\n', start)
    expect(start).toBeGreaterThan(-1)
    const file = join(dir, 'strip.sh')
    await writeFile(file, `${text.slice(start, end + 3)}\n`)
    expect(viaBash(`. '${file}'`, 'strip_credentials')).toEqual(TABLE.map(([, expected]) => expected))
  })

  test('and none of them keeps a fragment of a secret from the table', () => {
    for (const [input] of TABLE) {
      for (const secret of ['pass', 'ssSECRET', 'ghp_0123', 'x-access-token', 'tok@', 'pa#ss', 'pa?ss', 'a@b']) {
        if (!input.includes(secret) || input.startsWith('ssh://git@') || input.startsWith('git://anon')) continue
        expect(stripCredentials(input)).not.toContain(secret)
      }
    }
  })
})

describe('loggable_url (the installer): credentials and the query string never print', () => {
  test.each([
    ['https://raw.githubusercontent.com/o/p/refs/heads/main/version.json?token=GHSATSECRET', 'https://raw.githubusercontent.com/o/p/refs/heads/main/version.json'],
    ['https://u:pw@raw.githubusercontent.com/o/p/main/version.json#frag', 'https://raw.githubusercontent.com/o/p/main/version.json'],
    ['https://me:p@ssSECRET@host/x?y=z', 'https://host/x'],
    ['http://127.0.0.1:9000/mock/version.json', 'http://127.0.0.1:9000/mock/version.json'],
  ])('%s', (input, expected) => {
    const r = Bun.spawnSync([BASH, '-c', `. '${COMMON}'; loggable_url "$1"`, 'probe', input], {
      env: { PATH: process.env.PATH ?? '', NO_COLOR: '1' },
      stdout: 'pipe',
    })
    expect(r.stdout.toString().trim()).toBe(expected)
  })
})
