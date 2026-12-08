// The installer's node-drain helpers (scripts/lib/common.sh): svc_restart_drained
// and the begin/wait/end it is built from, update_status, version_string.
//
// Run through a harness that sources the real common.sh and config.sh, with a
// fake bun standing in for `bun run node:drain` and a fake sudo/systemctl, so
// the helpers' own shell settings (set -Eeuo pipefail, the ERR trap) apply.
// The fake bun records what it was asked, and whether DATABASE_URL and
// REDIS_URL arrived in its environment; a test asserts the secrets themselves
// are on no command line and in no log.

import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  cleanupInstallBoxes,
  harness,
  type InstallBox,
  makeInstallBox,
  readOr,
  sandboxBlocked,
} from './install-fixtures'
import { DB_SECRET, REDIS_SECRET } from './update-fixtures'

setDefaultTimeout(60_000)
afterAll(cleanupInstallBoxes)

const drainCalls = (calls: [string, string, string][]) =>
  calls
    .filter(([, name, args]) => name === 'bun' && args.startsWith('node:drain run node:drain'))
    .map(([, , args]) => args.replace('node:drain run node:drain ', ''))

const restarts = (calls: [string, string, string][]) =>
  calls.filter(([, name, args]) => name === 'systemctl' && args.startsWith('restart'))

/** The order of the interesting calls: drain verbs and restarts. */
const sequence = (calls: [string, string, string][]) =>
  calls
    .filter(([, name]) => name === 'bun' || name === 'systemctl')
    .map(([, name, args]) =>
      name === 'bun' ? `drain-${args.match(/run node:drain (\w+)/)?.[1]}` : `systemctl-${args.split(' ')[0]}`,
    )

describe('svc_restart_drained', () => {
  test('begins the drain, waits until it is ready, then restarts — in that order', async () => {
    const b = await makeInstallBox()
    await writeFile(
      join(b.fake, 'wait-lines'),
      [
        '{"running":2,"waiting":1,"ready":false}',
        '{"running":2,"waiting":1,"ready":false}',
        '{"running":1,"waiting":1,"ready":false}',
        '{"running":0,"waiting":1,"ready":true}',
      ].join('\n'),
    )
    const r = await harness(b, 'svc_restart_drained agentoo-worker')
    expect(r.code).toBe(0)
    expect(sequence(r.calls)).toEqual(['drain-begin', 'drain-wait', 'systemctl-restart'])
    expect(drainCalls(r.calls)[0]).toMatch(/^begin --owner install-4242 --reason install cwd=/)
    expect(drainCalls(r.calls)[1]).toMatch(/^wait --timeout 1800 --json cwd=/)
    // run in the backend, with the database settings in the environment
    for (const d of drainCalls(r.calls)) {
      expect(d).toContain(`cwd=${b.backend}`)
      expect(d).toContain('db=set redis=set')
    }
    // progress is shown as it changes, not every five seconds
    expect(r.stderr).toContain('Waiting for turns to finish: 2 running, 1 waiting')
    expect(r.stderr).toContain('1 running, 1 waiting')
    expect(r.stderr.match(/2 running, 1 waiting/g)).toHaveLength(1)
    expect(r.stderr).toContain('No turn is running; safe to restart')
    expect(restarts(r.calls)[0]?.[2]).toBe('restart agentoo-worker')
  })

  test('the database settings are on no command line and in no log', async () => {
    const b = await makeInstallBox()
    const r = await harness(b, 'svc_restart_drained agentoo-worker', { VERBOSE: '1' })
    expect(r.code).toBe(0)
    const everything = [
      r.stdout,
      r.stderr,
      await readOr(join(b.fake, 'calls.log')),
      await readOr(join(b.logDir, 'install.log')),
    ].join('\n')
    expect(everything).not.toContain(DB_SECRET)
    expect(everything).not.toContain(REDIS_SECRET)
    // control: they did arrive, which is what the db=set marker says
    expect(everything).toContain('db=set redis=set')
  })

  test('on timeout it warns and restarts anyway', async () => {
    const b = await makeInstallBox()
    await writeFile(join(b.fake, 'wait-lines'), '{"running":1,"waiting":0,"ready":false}\n')
    await writeFile(join(b.fake, 'rc-wait'), '3')
    const r = await harness(b, 'svc_restart_drained agentoo-worker', { NODE_DRAIN_TIMEOUT: '7' })
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/WARN\s+Turns were still running after 7s; restarting anyway/)
    expect(drainCalls(r.calls)[1]).toMatch(/^wait --timeout 7 --json/)
    expect(sequence(r.calls)).toEqual(['drain-begin', 'drain-wait', 'systemctl-restart'])
  })

  test('a wait that fails outright warns and restarts anyway', async () => {
    const b = await makeInstallBox()
    await writeFile(join(b.fake, 'rc-wait'), '1')
    const r = await harness(b, 'svc_restart_drained agentoo-worker')
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/WARN\s+node:drain wait failed \(exit 1\); continuing without waiting/)
    expect(restarts(r.calls)).toHaveLength(1)
  })

  test('a drain that cannot begin warns; the restart still happens', async () => {
    const b = await makeInstallBox()
    await writeFile(join(b.fake, 'rc-begin'), '4')
    const r = await harness(b, 'svc_restart_drained agentoo-worker')
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/WARN\s+Could not begin the node drain \(exit 4\)/)
    expect(restarts(r.calls)).toHaveLength(1)
  })

  test('NODE_DRAIN=0 skips the wait and restarts at once', async () => {
    const b = await makeInstallBox()
    const r = await harness(b, 'svc_restart_drained agentoo-worker', { NODE_DRAIN: '0' })
    expect(r.code).toBe(0)
    expect(drainCalls(r.calls)).toEqual([])
    expect(restarts(r.calls)).toHaveLength(1)
    expect(r.stderr).not.toMatch(/WARN/)
  })

  test('DRY_RUN=1 calls nothing at all', async () => {
    const b = await makeInstallBox()
    const r = await harness(b, 'svc_restart_drained agentoo-worker; node_drain_begin; node_drain_wait; node_drain_end', {
      DRY_RUN: '1',
    })
    expect(r.code).toBe(0)
    expect(r.calls).toEqual([])
    // the restart is printed, as any dry-run step would; the drain is not even attempted
    expect(r.stderr).toContain('[dry-run]')
    expect(r.stderr).toContain('systemctl restart agentoo-worker')
    expect(r.stderr).not.toMatch(/Draining the node|Waiting up to|node:drain/)
    expect(await readOr(join(b.stateDir, 'node-drain.owner'), 'none')).toBe('none')
  })

  test('a checkout without the drain command warns once, then restarts', async () => {
    const b = await makeInstallBox({ cli: false })
    const r = await harness(b, 'svc_restart_drained agentoo-worker; svc_restart_drained agentoo-worker')
    expect(r.code).toBe(0)
    expect(drainCalls(r.calls)).toEqual([])
    expect(r.stderr.match(/No node:drain command/g)).toHaveLength(1)
    expect(restarts(r.calls)).toHaveLength(2)
  })

  test('a missing package.json counts as a missing CLI', async () => {
    const b = await makeInstallBox()
    await Bun.$`rm ${join(b.backend, 'package.json')}`.quiet()
    const r = await harness(b, 'svc_restart_drained agentoo-worker')
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/WARN\s+No node:drain command/)
    expect(restarts(r.calls)).toHaveLength(1)
  })

  test('with no worker unit installed (a first install) it is silent and just restarts', async () => {
    const b = await makeInstallBox({ worker: false })
    const r = await harness(b, 'svc_restart_drained agentoo-worker')
    expect(r.code).toBe(0)
    expect(drainCalls(r.calls)).toEqual([])
    expect(r.stderr).not.toMatch(/WARN/)
    expect(restarts(r.calls)).toHaveLength(1)
  })

  test('without systemd it does not drain', async () => {
    const b = await makeInstallBox()
    await Bun.$`rmdir ${b.probe}`.quiet()
    const r = await harness(b, 'svc_restart_drained agentoo-worker')
    expect(r.code).toBe(0)
    expect(drainCalls(r.calls)).toEqual([])
  })

  test('begins once even when called twice in one process', async () => {
    const b = await makeInstallBox()
    const r = await harness(b, 'svc_restart_drained agentoo-worker; svc_restart_drained agentoo-telegram')
    expect(r.code).toBe(0)
    expect(drainCalls(r.calls).filter((d) => d.startsWith('begin'))).toHaveLength(1)
    expect(restarts(r.calls)).toHaveLength(2)
  })

  test('nothing it does is aimed at a real system path', async () => {
    const b = await makeInstallBox()
    await harness(b, 'svc_restart_drained agentoo-worker; node_drain_end')
    expect(await sandboxBlocked(b)).toBe('')
  })
})

describe('node_drain_begin / node_drain_end', () => {
  test('a manual run releases its own drain, by the same owner, and forgets it', async () => {
    const b = await makeInstallBox()
    const r = await harness(b, 'node_drain_begin; test -f "$STATE_DIR/node-drain.owner" && echo MARKED; node_drain_end; test -f "$STATE_DIR/node-drain.owner" || echo CLEARED')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('MARKED')
    expect(r.stdout).toContain('CLEARED')
    expect(drainCalls(r.calls).map((d) => d.replace(/ cwd=.*/, ''))).toEqual([
      'begin --owner install-4242 --reason install',
      'end --owner install-4242',
    ])
  })

  test('another process of the same run (a step) can release what the first began', async () => {
    const b = await makeInstallBox()
    await harness(b, 'node_drain_begin')
    const r = await harness(b, 'node_drain_end')
    expect(r.code).toBe(0)
    expect(drainCalls(r.calls).map((d) => d.replace(/ cwd=.*/, ''))).toEqual([
      'begin --owner install-4242 --reason install',
      'end --owner install-4242',
    ])
  })

  test('with nothing begun, ending calls nothing (so install.sh can always call it on exit)', async () => {
    const b = await makeInstallBox()
    const r = await harness(b, 'node_drain_end')
    expect(r.code).toBe(0)
    expect(r.calls).toEqual([])
  })

  test('a marker from an earlier run is dropped without touching the CLI', async () => {
    const b = await makeInstallBox()
    await writeFile(join(b.stateDir, 'node-drain.owner'), 'install-9999\n')
    const r = await harness(b, 'node_drain_end; test -f "$STATE_DIR/node-drain.owner" || echo GONE')
    expect(r.stdout).toContain('GONE')
    expect(r.calls).toEqual([])
  })

  test('the updater\'s owner is used as given, with reason update, and left for the updater to end', async () => {
    const b = await makeInstallBox()
    const r = await harness(b, 'node_drain_begin; node_drain_end; test -f "$STATE_DIR/node-drain.owner" || echo NO_MARKER', {
      AGENTOO_DRAIN_OWNER: 'update-20261207T101500Z-a1b2c3',
      AGENTOO_UPDATE_RUN: '1',
    })
    expect(r.code).toBe(0)
    expect(drainCalls(r.calls).map((d) => d.replace(/ cwd=.*/, ''))).toEqual([
      'begin --owner update-20261207T101500Z-a1b2c3 --reason update',
    ])
    expect(r.stdout).toContain('NO_MARKER')
  })

  test('a drain whose owner was handed down is never ended here, even if a marker names it', async () => {
    const b = await makeInstallBox()
    const owner = 'update-20261207T101500Z-a1b2c3'
    await writeFile(join(b.stateDir, 'node-drain.owner'), `${owner}\n`)
    const r = await harness(b, 'node_drain_end', { AGENTOO_DRAIN_OWNER: owner })
    expect(r.code).toBe(0)
    expect(r.calls).toEqual([])
    expect(await readOr(join(b.stateDir, 'node-drain.owner'))).toBe(`${owner}\n`)
  })

  test('"not the owner" (exit 4) on release is the outcome we wanted', async () => {
    const b = await makeInstallBox()
    await writeFile(join(b.fake, 'rc-end'), '4')
    const r = await harness(b, 'node_drain_begin; node_drain_end; test -f "$STATE_DIR/node-drain.owner" || echo CLEARED')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('CLEARED')
    expect(r.stderr).not.toMatch(/WARN/)
  })

  test('a release that fails is reported and the marker stays, so the exit trap can try again', async () => {
    const b = await makeInstallBox()
    await writeFile(join(b.fake, 'rc-end'), '1')
    const r = await harness(b, 'node_drain_begin; node_drain_end; test -f "$STATE_DIR/node-drain.owner" && echo STILL_MARKED')
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/WARN\s+Could not release the node drain \(exit 1\)/)
    expect(r.stdout).toContain('STILL_MARKED')
  })
})

describe('update_status', () => {
  const initial = { schema: 1, runId: 'r1', phase: 'installing', step: null, drain: null, pastMigration: false, heartbeatAt: '2026-01-01T00:00:00Z', other: { keep: 'me' } }

  test('does nothing unless the updater asked for it', async () => {
    const b = await makeInstallBox()
    await writeFile(b.status, JSON.stringify(initial))
    const r = await harness(b, `update_status '.phase = "migrating"'`)
    expect(r.code).toBe(0)
    expect(JSON.parse(await readFile(b.status, 'utf8'))).toEqual(initial)
  })

  test('patches fields, keeps the rest, refreshes heartbeatAt, leaves no temp files', async () => {
    const b = await makeInstallBox()
    await writeFile(b.status, JSON.stringify(initial))
    const r = await harness(
      b,
      `update_status '.phase = $p | .pastMigration = true' --arg p migrating`,
      { AGENTOO_UPDATE_STATUS: b.status },
    )
    expect(r.code).toBe(0)
    const s = JSON.parse(await readFile(b.status, 'utf8'))
    expect(s).toMatchObject({ phase: 'migrating', pastMigration: true, runId: 'r1', other: { keep: 'me' } })
    expect(s.heartbeatAt).not.toBe(initial.heartbeatAt)
    expect(s.heartbeatAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
    expect((await readdir(b.updateState)).sort()).toEqual(['status.json', 'status.json.lock'])
    expect(((await Bun.file(b.status).stat()).mode & 0o777).toString(8)).toBe('644')
  })

  test('is not run under --dry-run', async () => {
    const b = await makeInstallBox()
    await writeFile(b.status, JSON.stringify(initial))
    await harness(b, `update_status '.phase = "migrating"'`, { AGENTOO_UPDATE_STATUS: b.status, DRY_RUN: '1' })
    expect(JSON.parse(await readFile(b.status, 'utf8'))).toEqual(initial)
  })

  test('a bad filter or a missing file is a warning, never a failed install', async () => {
    const b = await makeInstallBox()
    await writeFile(b.status, JSON.stringify(initial))
    let r = await harness(b, `update_status '.phase = ('`, { AGENTOO_UPDATE_STATUS: b.status })
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/WARN\s+Could not update/)
    expect(JSON.parse(await readFile(b.status, 'utf8'))).toEqual(initial)
    expect((await readdir(b.updateState)).filter((f) => /^status\.json\.\w{6}$/.test(f))).toEqual([])

    r = await harness(b, `update_status '.phase = "x"'`, { AGENTOO_UPDATE_STATUS: join(b.updateState, 'absent.json') })
    expect(r.code).toBe(0)
    expect(r.stderr).not.toMatch(/WARN/)
  })

  test('concurrent writers do not lose each other\'s changes', async () => {
    const b = await makeInstallBox()
    await writeFile(b.status, JSON.stringify({ ...initial, counter: 0 }))
    const body = Array.from({ length: 12 }, (_, i) => `update_status '.counter += 1 | .k${i} = true' &`).join('\n') + '\nwait'
    const r = await harness(b, body, { AGENTOO_UPDATE_STATUS: b.status })
    expect(r.code).toBe(0)
    const s = JSON.parse(await readFile(b.status, 'utf8'))
    expect(s.counter).toBe(12)
    for (let i = 0; i < 12; i++) expect(s[`k${i}`]).toBe(true)
  })

  test('the drain counts reach status.json while a wait is in progress, and are cleared after', async () => {
    const b = await makeInstallBox()
    await writeFile(b.status, JSON.stringify(initial))
    await writeFile(
      join(b.fake, 'wait-lines'),
      ['{"running":3,"waiting":2,"ready":false}', '{"running":0,"waiting":2,"ready":true}'].join('\n'),
    )
    const running = harness(b, 'node_drain_begin; node_drain_wait', {
      AGENTOO_UPDATE_STATUS: b.status,
      FAKE_WAIT_PAUSE: '2',
    })
    let seen: Record<string, unknown> | undefined
    for (let i = 0; i < 60 && !seen; i++) {
      await Bun.sleep(100)
      const s = JSON.parse(await readOr(b.status, '{}'))
      if (s.drain) seen = s
    }
    expect(seen).toBeDefined()
    expect(seen?.phase).toBe('waiting_for_turns')
    expect(seen?.drain).toMatchObject({ running: 3, waiting: 2 })
    expect((seen?.drain as { deadline: string }).deadline).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
    await running
    expect(JSON.parse(await readFile(b.status, 'utf8')).drain).toBeNull()
  })
})

describe('version_string', () => {
  const run = async (b: InstallBox, json: string) =>
    harness(b, `printf '%s' '${json}' | version_string && echo OK || echo REJECTED`)

  test('major.minor.build from version.json', async () => {
    const b = await makeInstallBox()
    const r = await run(b, '{"major":1,"minor":5,"build":190}')
    expect(r.stdout.trim()).toBe('1.5.190\nOK')
  })

  test.each([
    ['a string part', '{"major":1,"minor":"5","build":190}'],
    ['a negative part', '{"major":1,"minor":-5,"build":190}'],
    ['a fractional part', '{"major":1,"minor":5.5,"build":190}'],
    ['a missing part', '{"major":1,"minor":5}'],
    ['null', 'null'],
    ['not json', 'not json'],
  ])('rejects %s', async (_label, json) => {
    const b = await makeInstallBox()
    const r = await run(b, json)
    expect(r.stdout.trim()).toBe('REJECTED')
  })
})

