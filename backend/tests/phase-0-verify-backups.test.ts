// The node's backup wrapper after Phase 0 split the routine into
// features/backups/core.ts (dependencies passed in) and service.ts (the node's
// binding). It must keep the same directory, file naming, lock key and
// retention. The existing db-backup*.test.ts cover dump.ts's naming, retention
// and directory rules, and the real runDbBackup against a disposable Postgres;
// none pins the lock key's value or compares the wrapper with what it
// replaced. This runs old (3d76365e) and new runDbBackup in one child with the
// same fakes and compares everything they did.

import { afterAll, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import './setup-env'
import { BACKEND, OLD_COMMIT, oldSourceAvailable } from './phase-0-verify-old-code'

const AVAILABLE = oldSourceAvailable()
const scratch = await mkdtemp(join(tmpdir(), 'agentoo-phase0-backups-'))
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true })
})

type Side = { results: unknown[]; files: string[]; override: string[]; locks: string[] }
type Facts = {
  old: Side
  new: Side
  lockKeyExport: { old: string; new: string }
  constants: { old: unknown; new: unknown }
  dir: string
  exportNames: { old: string[]; new: string[] }
}

async function run(): Promise<Facts> {
  const bin = join(scratch, 'pg_dump')
  await writeFile(
    bin,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) 17.2"; exit 0; fi
for a in "$@"; do case "$a" in --file=*) out="\${a#--file=}";; esac; done
printf 'PGDMP fake archive' > "$out"
`,
  )
  await chmod(bin, 0o755)
  const proc = Bun.spawn(['bun', join(BACKEND, 'tests', 'phase-0-verify-backups-child.ts')], {
    cwd: BACKEND,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      PHASE0_OUT_DIR: scratch,
      PHASE0_FAKE_PG_DUMP: bin,
      BACKUPS_DIR: join(scratch, 'backups'),
      BACKUP_RETENTION_COUNT: '2',
      LOG_LEVEL: '0',
    },
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const match = stdout.match(/__FACTS__(.*)__FACTS__/s)
  if (code !== 0 || !match?.[1]) throw new Error(`child exited ${code}\n${stderr.slice(-3000)}`)
  return JSON.parse(match[1]) as Facts
}

const facts = AVAILABLE ? await run() : (null as unknown as Facts)

describe.skipIf(!AVAILABLE)(`backups: old (${OLD_COMMIT}) runDbBackup vs the new wrapper`, () => {
  test('every result is identical, run for run', () => {
    expect(facts.new.results).toEqual(facts.old.results)
  })

  test('the same files are left in BACKUPS_DIR and in an explicit dir', () => {
    expect(facts.new.files).toEqual(facts.old.files)
    expect(facts.new.override).toEqual(facts.old.override)
  })

  test('the same lock key, taken once per run', () => {
    expect(facts.new.locks).toEqual(facts.old.locks)
    expect(facts.lockKeyExport).toEqual({ old: 'agentoo:db-backup', new: 'agentoo:db-backup' })
    expect(new Set(facts.new.locks)).toEqual(new Set(['agentoo:db-backup']))
    expect(facts.new.locks).toHaveLength(6)
  })

  test('absolute: BACKUPS_DIR from the env, UTC names, retention 2 from BACKUP_RETENTION_COUNT', () => {
    expect(facts.dir).toBe(join(scratch, 'backups'))
    expect(facts.new.files).toEqual(['agentoo-20261015T023200Z.dump', 'agentoo-20261015T023300Z.dump'])
    expect(facts.new.override).toEqual(['agentoo-20261015T023500Z.dump'])
    const statuses = (facts.new.results as Array<{ status: string }>).map((r) => r.status)
    expect(statuses).toEqual(['created', 'created', 'created', 'created', 'skipped', 'created'])
  })

  test('the same constants and the same exported names', () => {
    expect(facts.constants.new).toEqual(facts.constants.old)
    expect(facts.exportNames.new).toEqual(facts.exportNames.old)
  })
})

test.skipIf(AVAILABLE)(`backups: SKIPPED, commit ${OLD_COMMIT} is not in this clone`, () => {})
