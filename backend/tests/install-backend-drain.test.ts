// The drain's place in scripts/68-setup-backend.sh, run for real through
// install.sh --only backend: begin and wait after `bun install` and before the
// migrations, the status markers the updater reads (phase, pastMigration), the
// worker restarted only after the node is idle, and the drain released after
// the API answers — by the run that began it, and not by one that was handed
// the updater's owner.
//
// A fake bun/systemctl/curl/sudo/install/chown stand in for everything that
// would touch the machine, and APP_RUN_PATH (a test seam in the step) puts them
// in front of the real bun and git for the commands the step runs as the
// service account.

import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  BASH,
  cleanupInstallBoxes,
  COMMON,
  CONFIG,
  exec,
  type InstallBox,
  makeInstallBox,
  type Out,
  readOr,
  REPO,
  sandboxBlocked,
} from './install-fixtures'

setDefaultTimeout(60_000)
afterAll(cleanupInstallBoxes)

const INSTALL = join(REPO, 'install.sh')
const OWNER = 'update-20261207T101500Z-a1b2c3'

/** The sandbox as an installed checkout: the real libraries and backend step, a backend with a lockfile. */
async function backendBox(): Promise<InstallBox> {
  const b = await makeInstallBox()
  await mkdir(join(b.repoRoot, 'scripts', 'lib'), { recursive: true })
  await copyFile(COMMON, join(b.repoRoot, 'scripts', 'lib', 'common.sh'))
  await copyFile(CONFIG, join(b.repoRoot, 'scripts', 'lib', 'config.sh'))
  await copyFile(join(REPO, 'scripts', '68-setup-backend.sh'), join(b.repoRoot, 'scripts', '68-setup-backend.sh'))
  await chmod(join(b.repoRoot, 'scripts', '68-setup-backend.sh'), 0o755)
  await writeFile(join(b.backend, 'bun.lock'), '')
  await writeFile(
    join(b.backend, 'package.json'),
    JSON.stringify({ name: 'b', version: '1.0.2', scripts: { 'node:drain': 'bun src/cli/node-drain.ts' } }),
  )
  await writeFile(join(b.fake, 'health.json'), JSON.stringify({ status: 'ok', claudeCredential: true, version: '1.0.2' }))
  return b
}

const backend = (b: InstallBox, env: Record<string, string> = {}, args: string[] = []): Promise<Out> =>
  exec(
    b,
    [BASH, INSTALL, '--yes', '--only', 'backend', ...args],
    { AGENTOO_REPO_ROOT: b.repoRoot, APP_RUN_PATH: `${b.bin}:${b.tools}`, ...env },
    { omitEnv: ['REPO_ROOT', 'AGENTOO_INSTALL_PID', 'BACKEND_DIR', 'ENV_FILE'] },
  )

/** The calls that matter to this step, in order, with repeated curls collapsed. */
function sequence(r: Out): string[] {
  const out: string[] = []
  for (const [, name, args] of r.calls) {
    let label: string | undefined
    if (name === 'bun') {
      const drain = /run node:drain (\w+)/.exec(args)?.[1]
      if (drain) label = `drain-${drain}`
      else if (/^install /.test(args)) label = 'bun-install'
      else if (/^run (openapi|db:migrate|mark-install)/.test(args)) label = `bun-${args.split(' ')[1]}`
    } else if (name === 'systemctl' && args.startsWith('restart')) label = args
    else if (name === 'curl') label = 'curl'
    if (label && out.at(-1) !== label) out.push(label)
  }
  return out
}

const trace = async (b: InstallBox): Promise<Record<string, { phase: string; pastMigration: boolean; step: string | null }[]>> => {
  const by: Record<string, { phase: string; pastMigration: boolean; step: string | null }[]> = {}
  for (const l of (await readOr(join(b.fake, 'status-trace.log'))).split('\n').filter(Boolean)) {
    const [label = '', json = 'null'] = l.split('\t')
    ;(by[label] ??= []).push(JSON.parse(json))
  }
  return by
}

const drainArgs = (r: Out) =>
  r.calls
    .filter(([, n, a]) => n === 'bun' && a.includes('run node:drain'))
    .map(([, , a]) => a.replace(/^node:drain run node:drain /, '').replace(/ cwd=.*/, ''))

const MANUAL_ORDER = [
  'bun-install',
  'bun-openapi',
  'drain-begin',
  'drain-wait',
  'bun-db:migrate',
  'bun-mark-install',
  'restart agentoo-api',
  'drain-wait', // the worker restart waits again, but does not begin again
  'restart agentoo-worker',
  'restart agentoo-telegram',
  'curl',
  'drain-end',
]

describe('a manual install of the backend', () => {
  test('drains after bun install and before the migrations, restarts the worker once idle, releases it after the API answers', async () => {
    const b = await backendBox()
    const r = await backend(b)
    expect(r.code).toBe(0)
    expect(sequence(r)).toEqual(MANUAL_ORDER)
    const args = drainArgs(r)
    const begin = /^begin --owner (install-\d+) --reason install$/.exec(args[0] ?? '')
    expect(begin).not.toBeNull()
    expect(args.at(-1)).toBe(`end --owner ${begin?.[1]}`)
    expect(args.filter((a) => a.startsWith('begin'))).toHaveLength(1)
    expect(args[1]).toMatch(/^wait --timeout 1800 --json/)
    // it ran as the step's owner was set by install.sh, not by the step's own pid
    expect(await readOr(join(b.stateDir, 'node-drain.owner'), 'none')).toBe('none')
    expect(await sandboxBlocked(b)).toBe('')
  })

  test('a timeout waiting for turns restarts anyway, with a warning, and still migrates', async () => {
    const b = await backendBox()
    await writeFile(join(b.fake, 'rc-wait'), '3')
    const r = await backend(b, { NODE_DRAIN_TIMEOUT: '5' })
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/WARN\s+Turns were still running after 5s; restarting anyway/)
    expect(sequence(r)).toEqual(MANUAL_ORDER)
  })

  test('NODE_DRAIN=0 never touches the drain', async () => {
    const b = await backendBox()
    const r = await backend(b, { NODE_DRAIN: '0' })
    expect(r.code).toBe(0)
    expect(sequence(r)).toEqual(MANUAL_ORDER.filter((l) => !l.startsWith('drain-')))
  })

  test('a checkout with no drain command warns and carries on as before', async () => {
    const b = await backendBox()
    await writeFile(join(b.backend, 'package.json'), JSON.stringify({ name: 'b', version: '1.0.2', scripts: {} }))
    const r = await backend(b)
    expect(r.code).toBe(0)
    expect(r.stderr).toMatch(/WARN\s+No node:drain command/)
    expect(sequence(r)).toEqual(MANUAL_ORDER.filter((l) => !l.startsWith('drain-')))
  })

  test('the first install has no worker to protect when the migrations run: nothing is drained before them', async () => {
    const b = await backendBox()
    await Bun.$`rm ${join(b.units, 'agentoo-worker.service')}`.quiet()
    const r = await backend(b)
    expect(r.code).toBe(0)
    const seq = sequence(r)
    expect(seq.indexOf('bun-db:migrate')).toBeGreaterThan(-1)
    expect(seq.slice(0, seq.indexOf('bun-db:migrate')).filter((l) => l.startsWith('drain-'))).toEqual([])
  })

  test('the step releases the drain itself once the API answers (no install.sh around it to do it on exit)', async () => {
    const b = await backendBox()
    const r = await exec(
      b,
      [BASH, join(b.repoRoot, 'scripts', '68-setup-backend.sh')],
      { APP_RUN_PATH: `${b.bin}:${b.tools}` },
      { omitEnv: ['AGENTOO_INSTALL_PID'] },
    )
    expect(r.code).toBe(0)
    expect(sequence(r)).toEqual(MANUAL_ORDER)
    const args = drainArgs(r)
    const owner = /--owner (install-\d+)/.exec(args[0] ?? '')?.[1]
    expect(args.at(-1)).toBe(`end --owner ${owner}`)
    expect(r.calls.filter(([, n, a]) => n === 'bun' && a.includes('node:drain end'))).toHaveLength(1)
  })

  test('--dry-run drains nothing and runs no bun', async () => {
    const b = await backendBox()
    const r = await backend(b, {}, ['--dry-run'])
    expect(r.code).toBe(0)
    expect(r.calls.filter(([, n]) => n === 'bun')).toEqual([])
    expect(r.stderr).toContain('[dry-run] would restart the worker only once running turns have finished')
  })

  test('a migration that fails still releases the drain, through install.sh\'s exit trap', async () => {
    const b = await backendBox()
    await writeFile(join(b.fake, 'rc-bun-db:migrate'), '1')
    const r = await backend(b)
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('Migrations failed')
    const args = drainArgs(r)
    expect(args.map((a) => a.split(' ')[0])).toEqual(['begin', 'wait', 'end'])
    expect(args[2]).toBe(`end --owner ${/--owner (install-\d+)/.exec(args[0] ?? '')?.[1]}`)
    expect(sequence(r)).not.toContain('restart agentoo-worker')
  })

  test('a failure before the drain (bun install) never drains', async () => {
    const b = await backendBox()
    await writeFile(join(b.fake, 'rc-bun-install'), '1')
    const r = await backend(b)
    expect(r.code).not.toBe(0)
    expect(drainArgs(r)).toEqual([])
  })
})

describe('under the updater', () => {
  const initial = {
    schema: 1, runId: '20261207T101500Z-a1b2c3', state: 'running', phase: 'installing', step: null,
    detail: null, drain: null, pastMigration: false, heartbeatAt: '2026-12-07T10:15:00Z',
  }
  const env = (b: InstallBox) => ({
    AGENTOO_UPDATE_RUN: '1',
    AGENTOO_UPDATE_PROTOCOL: '1',
    AGENTOO_UPDATE_STATUS: b.status,
    AGENTOO_DRAIN_OWNER: OWNER,
  })

  test('uses the updater\'s owner and reason, reports its progress, and leaves ending the drain to the updater', async () => {
    const b = await backendBox()
    await writeFile(b.status, JSON.stringify(initial))
    const r = await backend(b, env(b))
    expect(r.code).toBe(0)
    expect(sequence(r)).toEqual(MANUAL_ORDER.filter((l) => l !== 'drain-end'))
    expect(drainArgs(r)[0]).toBe(`begin --owner ${OWNER} --reason update`)
    expect(drainArgs(r).filter((a) => a.startsWith('end'))).toEqual([])

    const t = await trace(b)
    // waiting for turns: announced before the drain begins, and nothing is past the point of no return yet
    expect(t['drain-begin']?.[0]).toMatchObject({ phase: 'waiting_for_turns', pastMigration: false, step: 'backend' })
    expect(t['drain-wait']?.[0]).toMatchObject({ phase: 'waiting_for_turns', pastMigration: false })
    // the migration is announced, and pastMigration is already true when it starts
    expect(t['bun-db:migrate']?.[0]).toMatchObject({ phase: 'migrating', pastMigration: true })
    // the services restart under "restarting"; the worker restart's second wait happens there too
    expect(t['drain-wait']?.[1]).toMatchObject({ phase: 'restarting', pastMigration: true })

    const s = JSON.parse(await readFile(b.status, 'utf8'))
    expect(s).toMatchObject({ phase: 'verifying', pastMigration: true, drain: null, step: 'backend', runId: initial.runId })
    expect(s.heartbeatAt).not.toBe(initial.heartbeatAt)
  })

  test('a failing migration leaves pastMigration true and the drain for the updater to end', async () => {
    const b = await backendBox()
    await writeFile(b.status, JSON.stringify(initial))
    await writeFile(join(b.fake, 'rc-bun-db:migrate'), '1')
    const r = await backend(b, env(b))
    expect(r.code).not.toBe(0)
    expect(JSON.parse(await readFile(b.status, 'utf8'))).toMatchObject({ phase: 'migrating', pastMigration: true })
    expect(drainArgs(r).filter((a) => a.startsWith('end'))).toEqual([]) // install.sh must not end the updater's drain
  })

  test('a failure before the migration leaves pastMigration false', async () => {
    const b = await backendBox()
    await writeFile(b.status, JSON.stringify(initial))
    await writeFile(join(b.fake, 'rc-bun-install'), '1')
    const r = await backend(b, env(b))
    expect(r.code).not.toBe(0)
    expect(JSON.parse(await readFile(b.status, 'utf8'))).toMatchObject({ pastMigration: false, step: 'backend' })
  })

  test('the waiting counts reach the status while the node drains', async () => {
    const b = await backendBox()
    await writeFile(b.status, JSON.stringify(initial))
    await writeFile(
      join(b.fake, 'wait-lines'),
      ['{"running":2,"waiting":4,"ready":false}', '{"running":0,"waiting":4,"ready":true}'].join('\n'),
    )
    const running = backend(b, { ...env(b), FAKE_WAIT_PAUSE: '2' })
    let seen: { drain?: { running: number; waiting: number } } | undefined
    for (let i = 0; i < 100 && !seen; i++) {
      await Bun.sleep(100)
      const s = JSON.parse(await readOr(b.status, '{}'))
      if (s.drain) seen = s
    }
    await running
    expect(seen?.drain).toMatchObject({ running: 2, waiting: 4 })
  })
})
