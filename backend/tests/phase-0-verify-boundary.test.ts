// Does tests/foundation-imports.test.ts actually fail when a foundation module
// reaches a forbidden one through modules that are not in its list? Each case
// copies src/ and that test file into a scratch backend, adds one import chain,
// runs the copied test there, and expects it to fail and to name the chain. An
// unmodified copy is the control: it has to pass, or a "failure" below could
// be the copy being broken rather than the chain being caught.

import { afterAll, describe, expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const BACKEND = resolve(import.meta.dir, '..')
const scratch = await mkdtemp(join(tmpdir(), 'agentoo-phase0-boundary-'))
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true })
})

let counter = 0
/** A fresh copy of the backend's src/ and the boundary test, with `edit` applied. */
async function copyWith(edit: (src: string) => Promise<void>): Promise<string> {
  const root = join(scratch, `copy-${counter++}`)
  await mkdir(join(root, 'tests'), { recursive: true })
  await cp(join(BACKEND, 'src'), join(root, 'src'), { recursive: true })
  await cp(join(BACKEND, 'tests', 'foundation-imports.test.ts'), join(root, 'tests', 'foundation-imports.test.ts'))
  await cp(join(BACKEND, 'tsconfig.json'), join(root, 'tsconfig.json'))
  await cp(join(BACKEND, 'package.json'), join(root, 'package.json'))
  await symlink(join(BACKEND, 'node_modules'), join(root, 'node_modules'))
  await edit(join(root, 'src'))
  return root
}

async function runBoundaryTest(root: string): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn(['bun', 'test', 'tests/foundation-imports.test.ts'], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, output: stdout + stderr }
}

async function append(file: string, text: string) {
  await writeFile(file, `${await readFile(file, 'utf8')}\n${text}\n`)
}

describe('foundation-imports.test.ts against injected chains', () => {
  test('control: an unmodified copy passes', async () => {
    const { code, output } = await runBoundaryTest(await copyWith(async () => {}))
    expect({ code, tail: code === 0 ? '' : output.slice(-1500) }).toEqual({ code: 0, tail: '' })
  })

  test('two hops through a new module and an existing one: origin -> hop -> lib/paths -> env', async () => {
    const root = await copyWith(async (src) => {
      await writeFile(join(src, 'lib/phase0-hop.ts'), "import { projectRoot } from '@/lib/paths'\nexport const hop = projectRoot\n")
      await append(join(src, 'lib/origin.ts'), "import { hop } from './phase0-hop'\nexport const phase0Hop = hop")
    })
    const { code, output } = await runBoundaryTest(root)
    expect(code).not.toBe(0)
    expect(output).toContain('lib/origin.ts -> lib/phase0-hop.ts -> lib/paths.ts -> env.ts')
  })

  test('two hops to a package: schedule-schema -> lib/time-zone -> hop -> bullmq', async () => {
    const root = await copyWith(async (src) => {
      await writeFile(join(src, 'lib/phase0-redis.ts'), "import { Queue } from 'bullmq'\nexport const Q = Queue\n")
      await append(join(src, 'lib/time-zone.ts'), "import { Q } from './phase0-redis'\nexport const phase0Q = Q")
    })
    const { code, output } = await runBoundaryTest(root)
    expect(code).not.toBe(0)
    expect(output).toContain('features/learning/schedule-schema.ts -> lib/time-zone.ts -> lib/phase0-redis.ts -> bullmq')
  })

  test('a re-export and a lazy import two hops down: credentials -> hop (export *) -> hop2 (import()) -> queue/index', async () => {
    const root = await copyWith(async (src) => {
      await writeFile(join(src, 'lib/phase0-a.ts'), "export * from './phase0-b'\n")
      await writeFile(join(src, 'lib/phase0-b.ts'), "export const later = () => import('@/queue/index')\n")
      await append(join(src, 'lib/credentials.ts'), "export { later as phase0Later } from './phase0-a'")
    })
    const { code, output } = await runBoundaryTest(root)
    expect(code).not.toBe(0)
    expect(output).toContain('lib/credentials.ts -> lib/phase0-a.ts -> lib/phase0-b.ts -> queue/index.ts')
  })

  test('db/client reached from the backup core through dump.ts', async () => {
    const root = await copyWith(async (src) => {
      await append(join(src, 'features/backups/dump.ts'), "import { db as phase0Db } from '@/db/client'\nexport const phase0 = phase0Db")
    })
    const { code, output } = await runBoundaryTest(root)
    expect(code).not.toBe(0)
    expect(output).toContain('features/backups/core.ts -> features/backups/dump.ts -> db/client.ts')
  })
})
