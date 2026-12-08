// What bootstrap.sh hands to install.sh when it execs it: the repository and
// branch it just installed from, as UPDATE_REPO_URL / UPDATE_BRANCH, because
// those are where one-click updates will come from. (install-bootstrap.test.ts
// only ever runs bootstrap through --help.)
//
// A real run, against a sandbox: git is a stand-in that succeeds at everything,
// the "existing clone" is an empty directory with a .git folder, and its
// install.sh just writes down the environment and arguments it was started with.

import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'

setDefaultTimeout(30_000)

const REPO = join(import.meta.dir, '..', '..')
const BOOTSTRAP = join(REPO, 'bootstrap.sh')
const BASH = Bun.which('bash') ?? '/usr/bin/bash'
const TOOLS = ['bash', 'env', 'sed', 'grep', 'dirname', 'ls', 'stat', 'id', 'chmod', 'mkdir', 'cat', 'tr', 'base64', 'date', 'true', 'false', 'printf']

const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true })
})

async function sandbox() {
  const root = await mkdtemp(join(tmpdir(), 'agentoo-bootstrap-handoff-'))
  dirs.push(root)
  const bin = join(root, 'bin')
  const target = join(root, 'agentoo')
  const seen = join(root, 'seen')
  await mkdir(bin)
  await mkdir(join(target, '.git'), { recursive: true })
  for (const t of TOOLS) {
    const p = Bun.which(t)
    if (!p) throw new Error(`test prerequisite missing: ${t}`)
    await symlink(p, join(bin, t))
  }
  await writeFile(
    join(bin, 'git'),
    `#!${BASH}\ncase "$*" in\n  *--version*) echo "git version 2.40.0" ;;\n  *"rev-parse --abbrev-ref"*) echo dev ;;\n  *rev-parse*) echo abc1234 ;;\nesac\nexit 0\n`,
  )
  await writeFile(join(bin, 'curl'), '#!/bin/sh\nexit 0\n')
  await chmod(join(bin, 'git'), 0o755)
  await chmod(join(bin, 'curl'), 0o755)
  await writeFile(
    join(target, 'install.sh'),
    `#!${BASH}\n{ echo "UPDATE_REPO_URL=\${UPDATE_REPO_URL-unset}"; echo "UPDATE_BRANCH=\${UPDATE_BRANCH-unset}"; echo "args=$*"; } >'${seen}'\n`,
  )
  await chmod(join(target, 'install.sh'), 0o755)
  return { root, bin, target, seen }
}

async function bootstrap(args: string[], env: Record<string, string> = {}) {
  const sb = await sandbox()
  const proc = Bun.spawn([BASH, BOOTSTRAP, '--dir', sb.target, ...args], {
    cwd: sb.root,
    env: { PATH: sb.bin, HOME: sb.root, LANG: 'C', TERM: 'dumb', ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
  let seen = ''
  try {
    seen = await readFile(sb.seen, 'utf8')
  } catch {}
  return { code, stderr, seen }
}

test('the repository and branch passed on the command line become UPDATE_REPO_URL and UPDATE_BRANCH', async () => {
  const r = await bootstrap(['--repo', 'https://github.com/example/agentoo3.git', '--branch', 'dev', '--skip', 'upgrade'])
  expect(r.code).toBe(0)
  expect(r.seen).toContain('UPDATE_REPO_URL=https://github.com/example/agentoo3.git\n')
  expect(r.seen).toContain('UPDATE_BRANCH=dev\n')
  expect(r.seen).toContain('args=--skip upgrade\n') // the rest is still passed through untouched
})

test('without options it hands over the defaults it actually used', async () => {
  const r = await bootstrap([])
  expect(r.code).toBe(0)
  expect(r.seen).toContain('UPDATE_REPO_URL=https://github.com/tomasci/agentoo3.git\n')
  expect(r.seen).toContain('UPDATE_BRANCH=main\n')
})

test('REPO_URL and BRANCH from the environment count the same as the options', async () => {
  const r = await bootstrap([], { REPO_URL: 'https://github.com/fork/agentoo3.git', BRANCH: 'release' })
  expect(r.code).toBe(0)
  expect(r.seen).toContain('UPDATE_REPO_URL=https://github.com/fork/agentoo3.git\n')
  expect(r.seen).toContain('UPDATE_BRANCH=release\n')
})

test('the clone token is not handed over: a token for updates is a separate, deliberate step', async () => {
  const r = await bootstrap([], { GITHUB_TOKEN: 'ghp_BOOTSTRAPONLY123' })
  expect(r.code).toBe(0)
  expect(r.seen).not.toContain('ghp_BOOTSTRAPONLY123')
  expect(r.stderr).not.toContain('ghp_BOOTSTRAPONLY123')
})
