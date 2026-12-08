// What bootstrap.sh puts on the terminal about the arguments it forwards to
// install.sh and about the repository it clones: option names and a redacted
// repository, never a value. A `--hub http://user:password@host` is something
// install.sh refuses, but only after bootstrap has already printed the line
// "Handing off to install.sh <arguments>", so the password has to be kept out
// of that line (and out of the banner, for a --repo URL that carries one).
//
// Driven the way install-bootstrap-handoff.test.ts drives bootstrap: a real run
// against a sandbox in which git is a stand-in, the "existing clone" is an empty
// directory with a .git folder, and its install.sh only writes down what it was
// started with. PATH is the sandbox's bin and nothing else, and bootstrap.sh is
// never run against the machine it is tested on.

import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'

setDefaultTimeout(30_000)

const REPO = join(import.meta.dir, '..', '..')
const BOOTSTRAP = join(REPO, 'bootstrap.sh')
const BASH = Bun.which('bash') ?? '/usr/bin/bash'
const TOOLS = ['bash', 'env', 'sed', 'awk', 'grep', 'dirname', 'ls', 'stat', 'id', 'chmod', 'mkdir', 'cat', 'tr', 'base64', 'date', 'true', 'false', 'printf']

const SECRET = 'pw-4e1b9d02c7'

const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true })
})

async function sandbox() {
  const root = await mkdtemp(join(tmpdir(), 'agentoo-bootstrap-secrets-'))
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
  // Succeeds at everything; a fetch says whatever FAKE_GIT_SAYS holds, the way a
  // failing one repeats the URL it could not reach.
  await writeFile(
    join(bin, 'git'),
    `#!${BASH}\ncase "$*" in\n  *--version*) echo "git version 2.40.0" ;;\n  *"rev-parse --abbrev-ref"*) echo main ;;\n  *rev-parse*) echo abc1234 ;;\n  *fetch*) [ -z "\${FAKE_GIT_SAYS-}" ] || echo "\${FAKE_GIT_SAYS}" ;;\nesac\nexit 0\n`,
  )
  await writeFile(join(bin, 'curl'), '#!/bin/sh\nexit 0\n')
  await chmod(join(bin, 'git'), 0o755)
  await chmod(join(bin, 'curl'), 0o755)
  await writeFile(
    join(target, 'install.sh'),
    `#!${BASH}\n{ echo "UPDATE_REPO_URL=\${UPDATE_REPO_URL-unset}"; echo "args=$*"; } >'${seen}'\n`,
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
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  let seen = ''
  try {
    seen = await readFile(sb.seen, 'utf8')
  } catch {}
  return { code, stdout, stderr, seen }
}

const handoff = (stderr: string) => stderr.split('\n').find((l) => l.includes('Handing off to install.sh')) ?? ''

const HUBS = [
  `http://user:${SECRET}@hub.example`,
  `https://user:${SECRET}@hub.example:8101`,
  `user:${SECRET}@hub.example`,
  `${SECRET}@hub.example`,
  `https://hub.example/?token=${SECRET}`,
  `https://hub.example#${SECRET}`,
]

describe('the "Handing off to install.sh" line names options, never values', () => {
  for (const value of HUBS) {
    test(`--hub=${value}`, async () => {
      const r = await bootstrap(['--dry-run', '--role', 'node', `--hub=${value}`])
      expect(r.code).toBe(0)
      expect(r.stdout + r.stderr).not.toContain(SECRET)
      expect(handoff(r.stderr)).toContain('Handing off to install.sh (options: --dry-run --role --hub; their values are not shown)')
      // Hidden from the terminal, not from install.sh: it gets exactly what was typed.
      expect(r.seen).toContain(`args=--dry-run --role node --hub=${value}\n`)
    })

    test(`--hub ${value}`, async () => {
      const r = await bootstrap(['--role', 'node', '--hub', value, '--dry-run'])
      expect(r.code).toBe(0)
      expect(r.stdout + r.stderr).not.toContain(SECRET)
      expect(handoff(r.stderr)).toContain('(options: --role --hub --dry-run; their values are not shown)')
      expect(r.seen).toContain(`args=--role node --hub ${value} --dry-run\n`)
    })
  }

  test('--role=node and a --name value pair print only the names', async () => {
    const r = await bootstrap(['--role=node', '--skip', 'upgrade', '--only=utils', '-v', '-y'])
    expect(r.code).toBe(0)
    const line = handoff(r.stderr)
    expect(line).toContain('(options: --role --skip --only -v -y; their values are not shown)')
    expect(line).not.toMatch(/node|upgrade|utils|=/)
    expect(r.seen).toContain('args=--role=node --skip upgrade --only=utils -v -y\n')
  })

  test('a word that is not an option is not printed at all', async () => {
    const r = await bootstrap([`http://user:${SECRET}@hub.example`, `${SECRET}`])
    expect(r.code).toBe(0)
    expect(r.stdout + r.stderr).not.toContain(SECRET)
    expect(handoff(r.stderr).trim().endsWith('Handing off to install.sh')).toBe(true)
  })

  test('with nothing to forward the line is just the hand-off', async () => {
    const r = await bootstrap([])
    expect(r.code).toBe(0)
    expect(handoff(r.stderr)).toMatch(/Handing off to install\.sh$/)
  })

  test('an option name with an escape sequence in it is printed quoted, and cut short', async () => {
    const r = await bootstrap(['--\u001b[31mred=x', `--${'n'.repeat(100)}`])
    expect(r.code).toBe(0)
    expect(r.stderr).not.toContain('\u001b')
    expect(r.stderr).not.toContain('n'.repeat(60))
  })

  test('the options bootstrap takes for itself (--repo, --branch, --dir) are not forwarded or listed', async () => {
    const r = await bootstrap(['--branch', 'dev', '--dry-run'])
    expect(r.code).toBe(0)
    expect(handoff(r.stderr)).toContain('(options: --dry-run; their values are not shown)')
    expect(r.seen).toContain('args=--dry-run\n')
  })
})

describe('a --repo URL with credentials is redacted wherever bootstrap prints it', () => {
  const REPO_WITH_PW = `https://user:${SECRET}@git.example/team/agentoo3.git`

  test('in the banner, and in what git says about it; install.sh still gets it to take the credentials out', async () => {
    const r = await bootstrap(['--repo', REPO_WITH_PW], { FAKE_GIT_SAYS: `fatal: unable to access '${REPO_WITH_PW}': could not resolve host` })
    expect(r.code).toBe(0)
    expect(r.stdout + r.stderr).not.toContain(SECRET)
    expect(r.stderr).toContain('https://***@git.example/team/agentoo3.git (main)')
    // git's own output goes to stdout, through bootstrap's redact filter
    expect(r.stdout).toContain("unable to access 'https://***@git.example/team/agentoo3.git'")
    expect(r.seen).toContain(`UPDATE_REPO_URL=${REPO_WITH_PW}\n`)
  })

  test('a bare token as the user name is redacted too', async () => {
    const r = await bootstrap(['--repo', 'https://ghp_ABCDEF0123456789@github.com/team/agentoo3.git'])
    expect(r.code).toBe(0)
    expect(r.stderr).not.toContain('ghp_ABCDEF0123456789')
    expect(r.stderr).toContain('https://***@github.com/team/agentoo3.git')
  })

  test('a password with an unencoded @ in it is redacted up to the last one: no tail is left', async () => {
    const url = `https://user:p@ss${SECRET}@git.example/team/agentoo3.git`
    const r = await bootstrap(['--repo', url], { FAKE_GIT_SAYS: `fatal: unable to access '${url}': could not resolve host` })
    expect(r.code).toBe(0)
    expect(r.stdout + r.stderr).not.toContain(SECRET)
    expect(r.stdout + r.stderr).not.toContain('p@ss')
    expect(r.stderr).toContain('https://***@git.example/team/agentoo3.git (main)')
  })

  test('REPO_URL from the environment is redacted the same way', async () => {
    const r = await bootstrap([], { REPO_URL: REPO_WITH_PW })
    expect(r.code).toBe(0)
    expect(r.stdout + r.stderr).not.toContain(SECRET)
  })

  test('a repository without credentials is shown as typed', async () => {
    const r = await bootstrap(['--repo', 'https://github.com/example/agentoo3.git', '--branch', 'dev'])
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('https://github.com/example/agentoo3.git (dev)')
  })
})

test('GITHUB_TOKEN is still kept off the terminal: not the token, and not its Basic-auth form', async () => {
  const token = 'ghp_BOOTSTRAPONLY123456'
  const r = await bootstrap(['--dry-run'], { GITHUB_TOKEN: token })
  expect(r.code).toBe(0)
  expect(r.stderr).toContain('Using GITHUB_TOKEN for authentication')
  expect(r.stdout + r.stderr).not.toContain(token)
  expect(r.stdout + r.stderr).not.toContain(Buffer.from(`x-access-token:${token}`).toString('base64'))
})
