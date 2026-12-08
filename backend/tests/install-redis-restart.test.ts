// scripts/62-install-redis.sh restarts Redis only when something Redis reads
// changed, and managed_block (scripts/lib/common.sh) reports whether it did.
//
// The step runs for real, with REDIS_CONF pointing at a copy of a shipped
// redis.conf in a temp dir, a fake systemctl/redis-cli/dpkg-query and sudo,
// and every path overridden. A restart drops every connection the API, the
// worker and the job queue hold, mid-turn — so "unchanged means untouched" is
// what these pin down.

import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  BASH,
  cleanupInstallBoxes,
  exec,
  harness,
  type InstallBox,
  makeInstallBox,
  readOr,
  REPO,
  sandboxBlocked,
} from './install-fixtures'

setDefaultTimeout(60_000)
afterAll(cleanupInstallBoxes)

const STEP = join(REPO, 'scripts', '62-install-redis.sh')
const SHIPPED = [
  '# Redis configuration file example.',
  'bind 127.0.0.1 -::1',
  'protected-mode yes',
  'port 6379',
  'supervised no',
  '',
].join('\n')

interface RedisBox extends InstallBox {
  conf: string
}

async function redisBox(): Promise<RedisBox> {
  const b = (await makeInstallBox()) as RedisBox
  b.conf = join(b.root, 'redis.conf')
  await writeFile(b.conf, SHIPPED)
  await chmod(b.conf, 0o640)
  await Bun.$`rm -f ${b.envFile}`.quiet()
  return b
}

const step = (b: RedisBox, env: Record<string, string> = {}) =>
  exec(b, [BASH, STEP], { REDIS_CONF: b.conf, ...env })

const restartsOf = async (b: RedisBox) =>
  (await readOr(join(b.fake, 'calls.log')))
    .split('\n')
    .filter((l) => l.includes('\tsystemctl\trestart redis-server'))

describe('62-install-redis.sh', () => {
  test('a first run writes the block with a new password and restarts Redis', async () => {
    const b = await redisBox()
    const r = await step(b)
    expect(r.code).toBe(0)
    const conf = await readFile(b.conf, 'utf8')
    expect(conf.startsWith(SHIPPED)).toBe(true) // what shipped is untouched
    expect(conf.match(/# >>> agentoo managed >>>/g)).toHaveLength(1)
    expect(conf).toMatch(/^requirepass [A-Za-z0-9]{32}$/m)
    expect(await restartsOf(b)).toHaveLength(1)
    expect(await readFile(b.envFile, 'utf8')).toMatch(/^REDIS_URL=redis:\/\/:[A-Za-z0-9]{32}@127\.0\.0\.1:6379\/0$/m)
  })

  test('an unchanged block, an existing password and a running Redis mean no restart', async () => {
    const b = await redisBox()
    await step(b)
    const before = await readFile(b.conf, 'utf8')
    const inode = (await stat(b.conf)).ino
    await Bun.$`rm -f ${join(b.fake, 'calls.log')}`.quiet()

    const r = await step(b)
    expect(r.code).toBe(0)
    expect(await restartsOf(b)).toEqual([])
    expect(r.stderr).toContain('not restarting it')
    expect(r.stderr).toContain('Reusing the existing Redis password')
    expect(await readFile(b.conf, 'utf8')).toBe(before)
    expect((await stat(b.conf)).ino).toBe(inode) // not even rewritten
    // it still makes sure the service is enabled and verifies it answers
    expect(r.calls.some(([, n, a]) => n === 'systemctl' && a.startsWith('enable --now redis-server'))).toBe(true)
    expect(r.calls.some(([, n]) => n === 'redis-cli')).toBe(true)
  })

  test('a changed block restarts Redis, and the new settings are then the steady state', async () => {
    const b = await redisBox()
    await step(b)
    await Bun.$`rm -f ${join(b.fake, 'calls.log')}`.quiet()

    let r = await step(b, { REDIS_MAXMEMORY: '256mb' })
    expect(r.code).toBe(0)
    expect(await restartsOf(b)).toHaveLength(1)
    const conf = await readFile(b.conf, 'utf8')
    expect(conf).toContain('maxmemory 256mb')
    expect(conf).toContain('maxmemory-policy noeviction')
    expect(conf.match(/# >>> agentoo managed >>>/g)).toHaveLength(1) // replaced, not appended

    await Bun.$`rm -f ${join(b.fake, 'calls.log')}`.quiet()
    r = await step(b, { REDIS_MAXMEMORY: '256mb' })
    expect(await restartsOf(b)).toEqual([])
  })

  test('a different password given by the operator restarts it', async () => {
    const b = await redisBox()
    await step(b)
    await Bun.$`rm -f ${join(b.fake, 'calls.log')}`.quiet()
    const r = await step(b, { REDIS_PASSWORD: 'OperatorChosenPassword0123456789ab' })
    expect(r.code).toBe(0)
    expect(await restartsOf(b)).toHaveLength(1)
    expect(await readFile(b.conf, 'utf8')).toContain('requirepass OperatorChosenPassword0123456789ab')
  })

  test('an unchanged block but a Redis that is not running restarts it', async () => {
    const b = await redisBox()
    await step(b)
    await Bun.$`rm -f ${join(b.fake, 'calls.log')}`.quiet()
    await writeFile(join(b.fake, 'inactive-redis-server'), '')
    const r = await step(b)
    expect(r.code).toBe(0)
    expect(await restartsOf(b)).toHaveLength(1)
    expect(r.stderr).not.toContain('not restarting it')
  })

  test('the mode the package ships (0640) is kept', async () => {
    const b = await redisBox()
    await step(b)
    expect(((await stat(b.conf)).mode & 0o777).toString(8)).toBe('640')
    await chmod(b.conf, 0o600) // drifted
    await step(b)
    expect(((await stat(b.conf)).mode & 0o777).toString(8)).toBe('640')
  })

  test('--dry-run changes nothing and touches no service', async () => {
    const b = await redisBox()
    const r = await step(b, { DRY_RUN: '1' })
    expect(r.code).toBe(0)
    expect(await readFile(b.conf, 'utf8')).toBe(SHIPPED)
    expect(r.calls.filter(([, n]) => n === 'systemctl')).toEqual([])
    expect(await readOr(b.envFile, 'none')).toBe('none')
  })

  test('nothing is aimed at a real system path', async () => {
    const b = await redisBox()
    await step(b)
    expect(await sandboxBlocked(b)).toBe('')
  })
})

describe('managed_block', () => {
  const flag = (out: string) => /CHANGED=(\d)/.exec(out)?.[1]


  test('reports 1 when it creates or changes the block and 0 when the bytes are identical', async () => {
    const b = await makeInstallBox()
    const file = join(b.root, 'thing.conf')
    await writeFile(file, 'before\n')
    let r = await harness(b, `managed_block '${file}' 0644 <<<'one'; echo "CHANGED=$MANAGED_BLOCK_CHANGED"`)
    expect(flag(r.stdout)).toBe('1')
    expect(await readFile(file, 'utf8')).toBe('before\n# >>> agentoo managed >>>\none\n# <<< agentoo managed <<<\n')

    r = await harness(b, `managed_block '${file}' 0644 <<<'one'; echo "CHANGED=$MANAGED_BLOCK_CHANGED"`)
    expect(flag(r.stdout)).toBe('0')

    r = await harness(b, `managed_block '${file}' 0644 <<<'two'; echo "CHANGED=$MANAGED_BLOCK_CHANGED"`)
    expect(flag(r.stdout)).toBe('1')
    expect(await readFile(file, 'utf8')).toBe('before\n# >>> agentoo managed >>>\ntwo\n# <<< agentoo managed <<<\n')
  })

  test('an unchanged file keeps its inode and has its mode enforced', async () => {
    const b = await makeInstallBox()
    const file = join(b.root, 'thing.conf')
    await harness(b, `managed_block '${file}' 0640 <<<'one'`)
    const inode = (await stat(file)).ino
    await chmod(file, 0o600)
    const r = await harness(b, `managed_block '${file}' 0640 <<<'one'; echo "CHANGED=$MANAGED_BLOCK_CHANGED"`)
    expect(flag(r.stdout)).toBe('0')
    expect((await stat(file)).ino).toBe(inode)
    expect(((await stat(file)).mode & 0o777).toString(8)).toBe('640')
  })

  test('a block that had drifted to the middle is moved to the end, which counts as a change', async () => {
    const b = await makeInstallBox()
    const file = join(b.root, 'thing.conf')
    await writeFile(file, '# >>> agentoo managed >>>\none\n# <<< agentoo managed <<<\ntail\n')
    const r = await harness(b, `managed_block '${file}' 0644 <<<'one'; echo "CHANGED=$MANAGED_BLOCK_CHANGED"`)
    expect(flag(r.stdout)).toBe('1')
    expect(await readFile(file, 'utf8')).toBe('tail\n# >>> agentoo managed >>>\none\n# <<< agentoo managed <<<\n')
  })

  test('under --dry-run it reports 0 and writes nothing', async () => {
    const b = await makeInstallBox()
    const file = join(b.root, 'thing.conf')
    await writeFile(file, 'before\n')
    const r = await harness(b, `managed_block '${file}' 0644 <<<'one'; echo "CHANGED=$MANAGED_BLOCK_CHANGED"`, { DRY_RUN: '1' })
    expect(flag(r.stdout)).toBe('0')
    expect(await readFile(file, 'utf8')).toBe('before\n')
    expect(r.stderr).toContain('[dry-run] would update the managed block')
  })
})
