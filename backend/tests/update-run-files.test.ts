// features/update-run/files.ts: the whole of the API's file access for the
// in-app update run, tested against real files in scratch directories. Pure functions
// (conf parsing, credential stripping, redaction) are table-driven; the rest
// writes what the root updater would and checks what comes back.

import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'bun:test'
import './setup-env'
import {
  checkTriggerDir,
  createTrigger,
  HEARTBEAT_STALE_MS,
  isRunId,
  isRunStale,
  LOG_TAIL_WINDOW_BYTES,
  logPath,
  parseUpdateConf,
  readInstalled,
  readJsonFile,
  readStatus,
  readUpdateConf,
  redactSecrets,
  stripCredentials,
  tailLog,
  triggerExists,
  triggerPath,
  triggerRequestedAt,
  type UpdatePaths,
} from '../src/features/update-run/files'
import { updateRunStatusSchema } from '../src/features/update-run/schema'
import {
  installedJson,
  isoAgo,
  RUN_ID,
  statusJson,
  supportedInstall,
  writeState,
} from './update-run-api-fixtures'

const root = await mkdtemp(join(tmpdir(), 'agentoo-update-run-files-'))
afterAll(() => rm(root, { recursive: true, force: true }))

let counter = 0
/** A fresh, supported layout so no test sees another's files. */
async function layout(): Promise<UpdatePaths> {
  const base = join(root, `case-${++counter}`)
  const paths = {
    stateDir: join(base, 'state'),
    logDir: join(base, 'log'),
    confFile: join(base, 'etc', 'update.conf'),
  }
  await supportedInstall(paths)
  return paths
}

describe('tolerant readers', () => {
  test('a well-formed status and installed file read back', async () => {
    const p = await layout()
    await writeState(p, 'status.json', statusJson())
    await writeState(p, 'installed.json', installedJson())
    expect((await readStatus(p))?.runId).toBe(RUN_ID)
    expect((await readInstalled(p))?.version).toBe('1.5.187')
  })

  test('a missing file is null, and "missing" to a caller that asks why', async () => {
    const p = await layout()
    expect(await readStatus(p)).toBeNull()
    expect((await readJsonFile(join(p.stateDir, 'status.json'), updateRunStatusSchema)).kind).toBe(
      'missing',
    )
  })

  test('malformed JSON, a truncated write and an empty file are null, never a throw', async () => {
    const p = await layout()
    for (const body of ['{not json', '{"schema":1,"runId":"2026', '', 'null', '[]', '"x"']) {
      await writeState(p, 'status.json', body)
      expect(await readStatus(p)).toBeNull()
      const result = await readJsonFile(join(p.stateDir, 'status.json'), updateRunStatusSchema)
      expect(result.kind).toBe('malformed')
    }
  })

  test('a partial object (a field missing) is null, and the reason names the field', async () => {
    const p = await layout()
    const { heartbeatAt: _dropped, ...partial } = statusJson()
    await writeState(p, 'status.json', partial)
    expect(await readStatus(p)).toBeNull()
    const result = await readJsonFile(join(p.stateDir, 'status.json'), updateRunStatusSchema)
    expect(result).toMatchObject({ kind: 'malformed' })
    expect((result as { reason: string }).reason).toContain('heartbeatAt')
  })

  test('a different schema version, a bad sha and an out-of-format runId are all null', async () => {
    const p = await layout()
    for (const bad of [
      statusJson({ schema: 2 }),
      statusJson({ from: { sha: 'abc', version: '1' } }),
      statusJson({ runId: '../../etc/passwd' }),
      statusJson({ state: 'exploded' }),
      statusJson({ heartbeatAt: 'yesterday' }),
    ]) {
      await writeState(p, 'status.json', bad)
      expect(await readStatus(p)).toBeNull()
    }
  })

  test('unknown phase and error.code strings are accepted: a newer updater must not break this API', async () => {
    const p = await layout()
    await writeState(
      p,
      'status.json',
      statusJson({
        state: 'failed',
        phase: 'a_phase_from_the_future',
        error: { code: 'a_code_from_the_future', message: 'nope' },
      }),
    )
    const status = await readStatus(p)
    expect(status?.phase).toBe('a_phase_from_the_future')
    expect(status?.error?.code).toBe('a_code_from_the_future')
  })

  test('unknown extra keys are dropped rather than rejected', async () => {
    const p = await layout()
    await writeState(p, 'status.json', statusJson({ addedLater: { x: 1 } }))
    const status = await readStatus(p)
    expect(status).not.toBeNull()
    expect(status).not.toHaveProperty('addedLater')
  })

  test('a file that is a directory, or far too large, is null', async () => {
    const p = await layout()
    await mkdir(join(p.stateDir, 'status.json'))
    expect(await readStatus(p)).toBeNull()
    await rm(join(p.stateDir, 'status.json'), { recursive: true })
    await writeFile(join(p.stateDir, 'status.json'), 'x'.repeat(300 * 1024))
    expect(await readStatus(p)).toBeNull()
  })
})

describe('staleness', () => {
  const beat = (ms: number) => ({ state: 'running' as const, heartbeatAt: isoAgo(ms, 1_000_000) })

  test('running with a heartbeat older than five minutes is stale; on the boundary it is not', () => {
    expect(isRunStale(beat(HEARTBEAT_STALE_MS + 1), 1_000_000)).toBe(true)
    expect(isRunStale(beat(HEARTBEAT_STALE_MS), 1_000_000)).toBe(false)
    expect(isRunStale(beat(1_000), 1_000_000)).toBe(false)
  })

  test('only a running run can be stale, however old it is', () => {
    expect(isRunStale({ state: 'succeeded', heartbeatAt: isoAgo(86_400_000, 1_000_000) }, 1_000_000)).toBe(
      false,
    )
  })

  test('a heartbeat that does not parse counts as silence', () => {
    expect(isRunStale({ state: 'running', heartbeatAt: 'garbage' }, 1_000_000)).toBe(true)
  })
})

describe('update.conf', () => {
  test('reads the four keys', () => {
    expect(
      parseUpdateConf(
        'REPO_URL=https://github.com/o/r.git\nBRANCH=main\nCHECKOUT=/opt/app\nAPP_USER=agentoo\n',
      ),
    ).toEqual({
      repoUrl: 'https://github.com/o/r.git',
      branch: 'main',
      checkout: '/opt/app',
      appUser: 'agentoo',
    })
  })

  test('skips comments, blanks, unknown keys and junk; the last assignment wins', () => {
    const conf = parseUpdateConf(
      ['# c', '', 'BRANCH=old', 'NOT_A_KEY=1', 'this is not an assignment', 'BRANCH=new'].join('\n'),
    )
    expect(conf).toEqual({ branch: 'new' })
  })

  test('understands export, quotes and a trailing comment, and expands nothing', () => {
    const conf = parseUpdateConf(
      [
        'export REPO_URL="https://h/o/r.git"',
        "BRANCH='feature/x y'",
        'CHECKOUT=/opt/app   # where it lives',
        'APP_USER=$(whoami)',
      ].join('\n'),
    )
    expect(conf).toEqual({
      repoUrl: 'https://h/o/r.git',
      branch: 'feature/x y',
      checkout: '/opt/app',
      appUser: '$(whoami)',
    })
  })

  test('tolerates CRLF line endings and an unterminated quote', () => {
    expect(parseUpdateConf('BRANCH=main\r\nAPP_USER="agentoo')).toEqual({
      branch: 'main',
      appUser: 'agentoo',
    })
  })

  test('readUpdateConf tells missing from unreadable from ok', async () => {
    const p = await layout()
    expect((await readUpdateConf(p)).kind).toBe('ok')
    expect((await readUpdateConf({ ...p, confFile: join(p.stateDir, 'nope.conf') })).kind).toBe(
      'missing',
    )
    // A directory where a file should be.
    expect((await readUpdateConf({ ...p, confFile: p.stateDir })).kind).toBe('unreadable')
  })
})

describe('stripCredentials', () => {
  const cases: [string, string][] = [
    ['https://user:pass@github.com/o/r.git', 'https://github.com/o/r.git'],
    ['https://ghp_abcdef0123456789@github.com/o/r.git', 'https://github.com/o/r.git'],
    ['https://x-access-token:tok@github.com/o/r.git', 'https://github.com/o/r.git'],
    ['http://u:p@host:8080/r.git', 'http://host:8080/r.git'],
    // A password containing an @ is still all removed.
    ['https://user:p@ss@github.com/o/r.git', 'https://github.com/o/r.git'],
    ['ssh://user:pw@host/r.git', 'ssh://host/r.git'],
    // No secret in these: left exactly as written.
    ['https://github.com/o/r.git', 'https://github.com/o/r.git'],
    ['ssh://git@github.com/o/r.git', 'ssh://git@github.com/o/r.git'],
    ['git@github.com:o/r.git', 'git@github.com:o/r.git'],
    // An @ after the host is path, not credentials.
    ['https://github.com/o/r@v1.git', 'https://github.com/o/r@v1.git'],
  ]
  for (const [input, expected] of cases) {
    test(input, () => expect(stripCredentials(input)).toBe(expected))
  }
})

describe('redactSecrets', () => {
  const secrets: [string, string][] = [
    ['clone https://deploy:hunter2@github.com/o/r.git failed', 'hunter2'],
    ['remote: https://ghp_0123456789abcdefABCDEF@github.com/o/r', 'ghp_0123456789abcdefABCDEF'],
    ['token ghp_0123456789abcdefABCDEF0123456789abcd', '0123456789abcdefABCDEF0123'],
    ['gho_0123456789abcdefABCDEF', '0123456789abcdef'],
    ['ghu_0123456789abcdefABCDEF', '0123456789abcdef'],
    ['ghs_0123456789abcdefABCDEF', '0123456789abcdef'],
    ['ghr_0123456789abcdefABCDEF', '0123456789abcdef'],
    ['GITHUB_TOKEN is github_pat_11ABCDEFG0abcdefghij_KLMNOPQRSTuvwxyz0123456789', 'KLMNOPQRST'],
    ['key sk-ant-api03-AbCdEf_0123456789-xyz', 'AbCdEf_0123456789'],
    ['oauth sk-ant-oat01-ZZZZZZZZZZZZZZZZZZZZ', 'ZZZZZZZZZZZZZZZZ'],
    ['Authorization: Basic eC1hY2Nlc3MtdG9rZW46Z2hwXzAxMjM0', 'eC1hY2Nlc3MtdG9rZW46'],
    ['authorization: Bearer abc.def.ghi', 'abc.def.ghi'],
    ['AUTHORIZATION:token plainsecret', 'plainsecret'],
    ['-c http.extraheader=Authorization: Basic Zm9vOmJhcg==', 'Zm9vOmJhcg'],
    ['Proxy-Authorization: Basic cHJveHk6cHc=', 'cHJveHk6cHc'],
    ['{"Authorization": "Bearer jsonsecret"}', 'jsonsecret'],
    ['GITHUB_TOKEN=thisisasecretvalue123', 'thisisasecretvalue123'],
    ['export DB_PASSWORD="correct horse battery"', 'correct horse'],
    ['redis://:redispw@127.0.0.1:6379', 'redispw'],
    ['postgres://agentoo:dbpw@127.0.0.1/agentoo', 'dbpw'],
    ['tskey-auth-kABCDEF1234CNTRL-abcdefghijklmnop', 'abcdefghijklmnop'],
  ]
  for (const [line, secret] of secrets) {
    test(`masks: ${line.slice(0, 48)}`, () => {
      const out = redactSecrets(line)
      expect(out).not.toContain(secret)
      expect(out).toMatch(/\*\*\*|\[redacted\]/)
    })
  }

  test('keeps enough shape to read the line: prefixes and header names survive', () => {
    expect(redactSecrets('https://u:p@github.com/o/r.git')).toBe('https://***@github.com/o/r.git')
    expect(redactSecrets('token ghp_AAAAAAAAAAAAAAAAAAAA')).toBe('token ghp_***')
    expect(redactSecrets('sk-ant-api03-abc')).toBe('sk-ant-***')
    expect(redactSecrets('Authorization: Bearer abc')).toBe('Authorization: [redacted]')
  })

  test('ordinary log lines come through byte for byte', () => {
    for (const line of [
      '[10:15:00] fetching origin',
      'Already up to date.',
      'From https://github.com/tomasci/agentoo3',
      '   a1b2c3d..e4f5a6b  main       -> origin/main',
      'building frontend (vite v6.0.0)',
      'TOKEN_COUNT is not a secret here: 5',
      'see https://example.com/docs#authorization-section',
      '',
    ]) {
      expect(redactSecrets(line)).toBe(line)
    }
  })

  test('a long line of junk is handled quickly', () => {
    const started = performance.now()
    redactSecrets(`${'a'.repeat(200_000)}://${'b'.repeat(200_000)}`)
    redactSecrets('A'.repeat(200_000))
    redactSecrets(`authorization${' '.repeat(100_000)}`)
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})

describe('run ids and log paths', () => {
  test('accepts the documented shape', () => {
    expect(isRunId('20261207T101500Z-a1b2c3')).toBe(true)
    expect(isRunId('19990101T000000Z-000000')).toBe(true)
  })

  const rejected = [
    '',
    '..',
    '../../etc/passwd',
    '20261207T101500Z-a1b2c3/../x',
    '20261207T101500Z-a1b2c3/',
    '/20261207T101500Z-a1b2c3',
    '20261207T101500Z-a1b2c3.log',
    '20261207T101500Z-a1b2c3\n',
    '20261207T101500Z-a1b2c3\n../../etc/passwd',
    '20261207T101500Z-A1B2C3',
    '20261207T101500Z-a1b2c',
    '20261207T101500Z-a1b2c33',
    '20261207T101500-a1b2c3',
    '20261207T101500Z-a1b2c3\0',
    '%2e%2e%2f',
    ' 20261207T101500Z-a1b2c3',
  ]
  for (const id of rejected) {
    test(`rejects ${JSON.stringify(id)}`, () => {
      expect(isRunId(id)).toBe(false)
      expect(() => logPath({ stateDir: '/s', logDir: '/l', confFile: '/c' }, id)).toThrow()
    })
  }

  test('the log path is the log dir plus <runId>.log, nothing else', () => {
    expect(logPath({ stateDir: '/s', logDir: '/var/log/x', confFile: '/c' }, RUN_ID)).toBe(
      `/var/log/x/${RUN_ID}.log`,
    )
  })
})

describe('tailLog', () => {
  const numbered = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`)

  test('a small file comes back whole, and is not truncated', async () => {
    const p = await layout()
    const file = join(p.logDir, 'small.log')
    await writeFile(file, `${numbered(1, 5).join('\n')}\n`)
    expect(await tailLog(file, 200)).toEqual({ lines: numbered(1, 5), truncated: false })
  })

  test('asking for fewer lines than there are returns the last ones and says there is more', async () => {
    const p = await layout()
    const file = join(p.logDir, 'some.log')
    await writeFile(file, `${numbered(1, 50).join('\n')}\n`)
    expect(await tailLog(file, 3)).toEqual({ lines: numbered(48, 50), truncated: true })
    // Exactly as many as there are: nothing before them.
    expect(await tailLog(file, 50)).toEqual({ lines: numbered(1, 50), truncated: false })
  })

  test('a missing final newline, CRLF endings, a blank line and an empty file', async () => {
    const p = await layout()
    const file = join(p.logDir, 'odd.log')
    await writeFile(file, 'a\r\n\r\nb')
    expect(await tailLog(file, 10)).toEqual({ lines: ['a', '', 'b'], truncated: false })
    await writeFile(file, '')
    expect(await tailLog(file, 10)).toEqual({ lines: [], truncated: false })
  })

  test('a file that does not exist, or is a directory, is null', async () => {
    const p = await layout()
    expect(await tailLog(join(p.logDir, 'nope.log'), 10)).toBeNull()
    expect(await tailLog(p.logDir, 10)).toBeNull()
  })

  test('a large file: only the end is read, and the answer is the true last lines', async () => {
    const p = await layout()
    const file = join(p.logDir, 'big.log')
    // ~39 MB: over a hundred times the window. Written in chunks to keep memory flat.
    const chunk = `${numbered(1, 1_000_000).join('\n')}\n`
    const writer = Bun.file(file).writer()
    for (let i = 0; i < 3; i++) writer.write(chunk)
    writer.write(`${numbered(900_001, 900_020).join('\n')}\n`)
    await writer.end()
    expect((await stat(file)).size).toBeGreaterThan(LOG_TAIL_WINDOW_BYTES * 100)

    const started = performance.now()
    const tail = await tailLog(file, 20)
    expect(performance.now() - started).toBeLessThan(1_000)
    expect(tail).toEqual({ lines: numbered(900_001, 900_020), truncated: true })
  })

  test('lines wider than the window can hold come back as fewer lines, flagged truncated', async () => {
    const p = await layout()
    const file = join(p.logDir, 'wide.log')
    // 1000 lines of ~1 KiB is ~1 MiB, four times the window.
    const wide = Array.from({ length: 1000 }, (_, i) => `${i} ${'x'.repeat(1000)}`)
    await writeFile(file, `${wide.join('\n')}\n`)
    const tail = await tailLog(file, 1000)
    expect(tail?.truncated).toBe(true)
    expect(tail?.lines.length).toBeLessThan(1000)
    expect(tail?.lines.length).toBeGreaterThan(100)
    // The newest line is intact, and the first returned is a whole line, not half of one.
    expect(tail?.lines.at(-1)).toBe(wide[999] as string)
    const first = tail?.lines[0] as string
    expect(first).toBe(wide[999 - ((tail?.lines.length ?? 1) - 1)] as string)
  })

  test('one enormous line with no newline yields no half line', async () => {
    const p = await layout()
    const file = join(p.logDir, 'one.log')
    await writeFile(file, 'y'.repeat(LOG_TAIL_WINDOW_BYTES * 3))
    expect(await tailLog(file, 10)).toEqual({ lines: [], truncated: true })
  })

  test('a single line over the per-line cap is cut', async () => {
    const p = await layout()
    const file = join(p.logDir, 'long.log')
    await writeFile(file, `${'z'.repeat(10_000)}\nafter\n`)
    const tail = await tailLog(file, 10)
    expect(tail?.lines[1]).toBe('after')
    expect((tail?.lines[0] as string).length).toBeLessThan(4_100)
    expect(tail?.lines[0]).toEndWith('…')
  })
})

describe('triggers', () => {
  test('the trigger is trigger/update, and nothing else', async () => {
    const p = await layout()
    expect(triggerPath(p)).toBe(join(p.stateDir, 'trigger', 'update'))
  })

  test('a trigger is created once, empty, and the second attempt is told it exists', async () => {
    const p = await layout()
    expect(await triggerExists(p)).toBe(false)
    expect(await createTrigger(p)).toBe('created')
    const first = await stat(triggerPath(p))
    expect(first.size).toBe(0)
    expect(await triggerExists(p)).toBe(true)

    expect(await createTrigger(p)).toBe('exists')
    const second = await stat(triggerPath(p))
    expect(second.ino).toBe(first.ino)
    expect(second.size).toBe(0)
    expect(await readdir(join(p.stateDir, 'trigger'))).toEqual(['update'])
  })

  test('a leftover trigger/check from a pre-release build is not this feature\'s trigger', async () => {
    const p = await layout()
    await writeFile(join(p.stateDir, 'trigger', 'check'), '')
    expect(await triggerExists(p)).toBe(false)
    expect(await triggerRequestedAt(p)).toBeNull()
    expect(await createTrigger(p)).toBe('created')
  })

  test('concurrent creates: exactly one wins', async () => {
    const p = await layout()
    const results = await Promise.all(Array.from({ length: 20 }, () => createTrigger(p)))
    expect(results.filter((r) => r === 'created')).toHaveLength(1)
    expect(results.filter((r) => r === 'exists')).toHaveLength(19)
  })

  test('triggerRequestedAt: null without a file, the file\'s mtime with one', async () => {
    const p = await layout()
    expect(await triggerRequestedAt(p)).toBeNull()

    const at = new Date(Math.floor((Date.now() - 120_000) / 1000) * 1000)
    await createTrigger(p)
    await utimes(triggerPath(p), at, at)
    expect(await triggerRequestedAt(p)).toBe(at.toISOString())

    await rm(triggerPath(p))
    expect(await triggerRequestedAt(p)).toBeNull()
  })

  test('triggerRequestedAt is null when the trigger directory is gone', async () => {
    const p = await layout()
    await rm(join(p.stateDir, 'trigger'), { recursive: true })
    expect(await triggerRequestedAt(p)).toBeNull()
  })

  test('a symlink planted at the trigger name is not followed', async () => {
    const p = await layout()
    const target = join(p.logDir, 'victim')
    await symlink(target, triggerPath(p))
    expect(await createTrigger(p)).toBe('exists')
    expect(await Bun.file(target).exists()).toBe(false)
  })

  test('the trigger directory: ok, missing, not a directory', async () => {
    const p = await layout()
    expect(await checkTriggerDir(p)).toBe('ok')
    await rm(join(p.stateDir, 'trigger'), { recursive: true })
    expect(await checkTriggerDir(p)).toBe('missing')
    await writeFile(join(p.stateDir, 'trigger'), '')
    expect(await checkTriggerDir(p)).toBe('not_a_directory')
  })

  // As root, access() succeeds whatever the mode, so there is nothing to observe.
  const unprivileged = process.getuid?.() === 0 ? test.skip : test
  unprivileged('a trigger directory this user cannot write is not_writable', async () => {
    const p = await layout()
    await chmod(join(p.stateDir, 'trigger'), 0o500)
    try {
      expect(await checkTriggerDir(p)).toBe('not_writable')
    } finally {
      await chmod(join(p.stateDir, 'trigger'), 0o700)
    }
  })
})
