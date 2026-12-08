// `DRY_RUN=1 ./install.sh ...` must change nothing outside a sandbox.
//
// The real install.sh and scripts/ are copied into a temp checkout, so every
// REPO_ROOT-relative default (logs, .state, .env) lands in the sandbox. System
// defaults (/etc/agentoo, /var/lib/agentoo, /etc/redis, /etc/systemd/system,
// /usr/local/libexec) are deliberately NOT overridden: those are what a dry run
// must leave alone. The one override is INSTALL_LOCK_FILE: /run/lock is world-
// writable here, and a lock file created there by this unprivileged user would
// itself break the live updater (fs.protected_regular).
//
// Two tripwires:
//   - PATH starts with stand-ins for every tool that acts on the system
//     (sudo, systemctl, apt-get, redis-cli, curl, docker, ...). Each records its
//     call and fails. A dry run should call none of them.
//   - the whole run is under `strace -f`, so a write made by bash itself (a
//     redirection), or by any real tool, is seen whatever its path or outcome.
//     A write attempt outside the sandbox is a failure even when it fails with
//     EACCES here: as root it would have succeeded.

import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'

setDefaultTimeout(120_000)

const REPO = join(import.meta.dir, '..', '..')
const STRACE = Bun.which('strace')
const BASH = Bun.which('bash') ?? '/usr/bin/bash'

const ACTORS = [
  'sudo', 'su', 'runuser', 'systemctl', 'journalctl', 'apt-get', 'apt', 'apt-key', 'add-apt-repository',
  'dpkg', 'redis-cli', 'redis-server', 'curl', 'wget', 'docker', 'ufw', 'iptables', 'nft', 'tailscale',
  'nginx', 'certbot', 'useradd', 'usermod', 'groupadd', 'gpasswd', 'loginctl', 'timedatectl', 'sysctl',
  'swapon', 'swapoff', 'mkswap', 'fallocate', 'psql', 'pg_ctlcluster', 'createdb', 'createuser',
  'bun', 'bunx', 'npm', 'npx', 'node', 'uv', 'pip', 'pip3', 'claude', 'git', 'gpg', 'ssh-keygen',
  'setfacl', 'crontab', 'reboot', 'shutdown', 'chown',
]

const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true })
})

interface Sandbox {
  root: string
  repo: string
  trip: string
  log: string
  trace: string
}

async function sandbox(): Promise<Sandbox> {
  const root = await mkdtemp(join(tmpdir(), 'agentoo-dryrun-test-'))
  dirs.push(root)
  const sb: Sandbox = {
    root,
    repo: join(root, 'repo'),
    trip: join(root, 'tripwire'),
    log: join(root, 'tripwire.log'),
    trace: join(root, 'strace.log'),
  }
  await mkdir(sb.repo, { recursive: true })
  await mkdir(sb.trip)
  await mkdir(join(root, 'home'))
  await mkdir(join(root, 'tmp'))
  await cp(join(REPO, 'install.sh'), join(sb.repo, 'install.sh'))
  await cp(join(REPO, 'scripts'), join(sb.repo, 'scripts'), { recursive: true })
  await cp(join(REPO, 'version.json'), join(sb.repo, 'version.json'))
  await mkdir(join(sb.repo, 'backend'))
  await cp(join(REPO, 'backend', 'package.json'), join(sb.repo, 'backend', 'package.json'))
  for (const name of ACTORS) {
    const p = join(sb.trip, name)
    await writeFile(p, `#!/bin/sh\nprintf '%s\\t%s\\n' "${name}" "$*" >>'${sb.log}'\nexit 1\n`)
    await chmod(p, 0o755)
  }
  // read-only package query: everything is "installed", so apt_install has nothing to do
  await writeFile(join(sb.trip, 'dpkg-query'), `#!/bin/sh\nprintf 'install ok installed\\n'\n`)
  await chmod(join(sb.trip, 'dpkg-query'), 0o755)
  return sb
}

interface Result {
  code: number | null
  stderr: string
  tripped: string[]
  outside: string[]
}

const WRITE_FLAGS = /O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND/
const MUTATING = /^(?:\d+\s+)?(mkdir|mkdirat|unlink|unlinkat|rmdir|rename|renameat|renameat2|chmod|fchmodat|fchmodat2|chown|fchownat|lchown|symlink|symlinkat|link|linkat|truncate|creat|utimensat|mknod|mknodat)\(/
const ALLOWED = (p: string, root: string) =>
  p.startsWith(root) || p === '/dev/null' || p === '/dev/tty' || p.startsWith('/dev/fd/') ||
  p.startsWith('/proc/self/') || p.startsWith('/dev/pts/')

function outsideWrites(trace: string, root: string): string[] {
  const out: string[] = []
  for (const line of trace.split('\n')) {
    const isOpen = /\b(openat2?|open)\(/.test(line) && WRITE_FLAGS.test(line)
    if (!isOpen && !MUTATING.test(line)) continue
    for (const m of line.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      const p = m[1] as string
      if (!p.startsWith('/')) continue // relative: cwd is the sandbox
      if (!ALLOWED(p, root)) out.push(line.trim())
    }
  }
  return out
}

async function dryRun(sb: Sandbox, args: string[], extra: Record<string, string> = {}): Promise<Result> {
  const env: Record<string, string> = {
    PATH: `${sb.trip}:/usr/local/bin:/usr/bin:/bin`,
    HOME: join(sb.root, 'home'),
    TMPDIR: join(sb.root, 'tmp'),
    LANG: 'C',
    TERM: 'dumb',
    NO_COLOR: '1',
    DRY_RUN: '1',
    INSTALL_LOCK_FILE: join(sb.root, 'install.lock'),
    ...extra,
  }
  const argv = [STRACE as string, '-f', '-qq', '-s', '512', '-o', sb.trace,
    '-e', 'trace=open,openat,openat2,creat,mkdir,mkdirat,unlink,unlinkat,rmdir,rename,renameat,renameat2,chmod,fchmodat,chown,fchownat,lchown,symlink,symlinkat,link,linkat,truncate,utimensat,mknod,mknodat',
    BASH, join(sb.repo, 'install.sh'), ...args]
  const proc = Bun.spawn(argv, { cwd: sb.root, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const timer = setTimeout(() => proc.kill('SIGKILL'), 100_000)
  const [, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)
  // `sudo -n true` is common.sh's can_sudo probe: a question, not an action.
  const tripped = (await readFile(sb.log, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .filter((t) => t !== 'sudo\t-n true')
  const outside = outsideWrites(await readFile(sb.trace, 'utf8'), sb.root)
  return { code, stderr, tripped, outside }
}

describe.skipIf(!STRACE)('DRY_RUN=1 install.sh touches nothing outside its sandbox', () => {
  test('the tripwire itself works: a write to /etc and a sudo are both caught', async () => {
    const sb = await sandbox()
    // control: a step that does what a dry run must not
    await writeFile(
      join(sb.repo, 'scripts', '75-setup-updater.sh'),
      '#!/usr/bin/env bash\nsudo true; echo x >/etc/agentoo-dryrun-tripwire-probe 2>/dev/null; exit 0\n',
    )
    const r = await dryRun(sb, ['--only', 'update'])
    expect(r.tripped).toContain('sudo\ttrue')
    expect(r.outside.some((l) => l.includes('/etc/agentoo-dryrun-tripwire-probe'))).toBe(true)
  })

  test('DRY_RUN=1 ./install.sh --list', async () => {
    const sb = await sandbox()
    const r = await dryRun(sb, ['--list'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('update')
    expect(r.tripped).toEqual([])
    expect(r.outside).toEqual([])
  })

  test('DRY_RUN=1 ./install.sh --dry-run --only update', async () => {
    const sb = await sandbox()
    const r = await dryRun(sb, ['--dry-run', '--only', 'update'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('DRY RUN')
    expect(r.stderr).toContain('[dry-run]')
    expect(r.tripped).toEqual([])
    expect(r.outside).toEqual([])
  })

  test('DRY_RUN=1 ./install.sh --only update with UPDATE_ENABLE=0 (would remove the trigger directory)', async () => {
    const sb = await sandbox()
    const r = await dryRun(sb, ['--only', 'update'], { UPDATE_ENABLE: '0' })
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('would remove')
    expect(r.tripped).toEqual([])
    expect(r.outside).toEqual([])
  })

  test('DRY_RUN=1 ./install.sh --only redis', async () => {
    const sb = await sandbox()
    const r = await dryRun(sb, ['--only', 'redis'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('DRY RUN')
    expect(r.stderr).toContain('[dry-run] would configure /etc/redis/redis.conf')
    expect(r.tripped).toEqual([])
    expect(r.outside).toEqual([])
  })

  test('DRY_RUN=1 ./install.sh --only backend (the drain is not begun)', async () => {
    const sb = await sandbox()
    const r = await dryRun(sb, ['--only', 'backend'])
    expect(r.code).toBe(0)
    expect(r.tripped.filter((t) => t.startsWith('bun'))).toEqual([])
    expect(r.outside).toEqual([])
  })
})
