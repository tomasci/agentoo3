// The modules the hub will share with the node must not reach the node's
// environment, its database client, its queues or Redis, however far down.
//
// `@/env` exits the process when REDIS_URL is missing, `db/client.ts` reads the
// node's DATABASE_URL, and `queue/index.ts` opens a Redis connection per queue
// at import. A hub process has none of those, so a single import of one of them
// anywhere beneath a shared module would crash it at boot, and nothing about a
// working node would show it. See docs/hub-and-nodes-plan.md, Phase 0.
//
// A static walk over the import specifiers, not a run: Bun's own scanner reads
// them, so a comment or a string that happens to say `from '@/env'` is not an
// import, a type-only import is not a dependency (it is erased), and a dynamic
// `import()` is. The walk resolves the `@/` alias and relative paths and does
// not enter node_modules: a package is a leaf, except the two that are
// forbidden by name.
//
// The walker is checked against a fixture and against the real tree below, so
// "no violations" cannot mean "found nothing to look at".

import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'

const SRC = resolve(import.meta.dir, '../src')

/** The shared, hub-importable modules, relative to src/. */
const FOUNDATION = [
  'env/base.ts',
  'lib/logger.ts',
  'library/files.ts',
  'db/factory.ts',
  'lib/credentials.ts',
  'lib/origin.ts',
  'features/learning/schedule-schema.ts',
  // Not in the original list, but the hub's backup is built on it (see
  // features/backups/core.ts), so it is held to the same rule.
  'features/backups/core.ts',
]

/** Node-only files, relative to src/. */
const FORBIDDEN_FILES = ['env.ts', 'db/client.ts', 'queue/index.ts']

/** Packages that mean a Redis connection. bullmq is ioredis underneath. */
const FORBIDDEN_PACKAGES = ['ioredis', 'bullmq']

const scanner = new Bun.Transpiler({ loader: 'ts' })

interface Walk {
  srcRoot: string
  roots: string[]
  forbiddenFiles: string[]
  forbiddenPackages: string[]
}

/** The file a specifier names, or null for a package or a builtin. Throws for
 * a path of ours that does not resolve, so a typo cannot pass as "no import". */
function resolveSpecifier(srcRoot: string, from: string, specifier: string): string | null {
  let base: string
  if (specifier.startsWith('@/')) base = join(srcRoot, specifier.slice(2))
  else if (specifier.startsWith('.')) base = resolve(dirname(from), specifier)
  else return null

  for (const candidate of [base, `${base}.ts`, join(base, 'index.ts')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  throw new Error(`${from} imports '${specifier}', which resolves to no file`)
}

/** Every violation, each as the chain of files from a root to what it must not
 * reach. */
async function violations(walk: Walk): Promise<string[]> {
  const forbidden = new Set(walk.forbiddenFiles.map((f) => join(walk.srcRoot, f)))
  const found: string[] = []
  const show = (file: string) => relative(walk.srcRoot, file)

  for (const rootRel of walk.roots) {
    const root = join(walk.srcRoot, rootRel)
    if (!existsSync(root)) throw new Error(`${root} does not exist`)
    // file -> the file that first reached it, for the chain.
    const via = new Map<string, string | null>([[root, null]])
    const queue = [root]

    while (queue.length > 0) {
      const file = queue.shift() as string
      const chain = (last: string) => {
        const parts = [last]
        for (let at: string | null | undefined = file; at; at = via.get(at)) parts.unshift(show(at))
        return parts.join(' -> ')
      }
      const imports = scanner.scanImports(await Bun.file(file).text())

      for (const { path: specifier } of imports) {
        const pkg = walk.forbiddenPackages.find(
          (p) => specifier === p || specifier.startsWith(`${p}/`),
        )
        if (pkg) {
          found.push(chain(pkg))
          continue
        }
        const target = resolveSpecifier(walk.srcRoot, file, specifier)
        if (!target || via.has(target)) continue
        via.set(target, file)
        if (forbidden.has(target)) {
          found.push(chain(show(target)))
          continue
        }
        queue.push(target)
      }
    }
  }
  return found
}

const real: Omit<Walk, 'roots'> = {
  srcRoot: SRC,
  forbiddenFiles: FORBIDDEN_FILES,
  forbiddenPackages: FORBIDDEN_PACKAGES,
}

describe('foundation modules stay free of node-only imports', () => {
  for (const root of FOUNDATION) {
    test(`${root} reaches none of ${FORBIDDEN_FILES.join(', ')}, ${FORBIDDEN_PACKAGES.join(', ')}`, async () => {
      expect(await violations({ ...real, roots: [root] })).toEqual([])
    })
  }
})

describe('the walker itself', () => {
  const dirs: string[] = []
  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true })
  })

  async function fixture(files: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'agentoo-foundation-imports-'))
    dirs.push(dir)
    for (const [name, text] of Object.entries(files)) {
      await mkdir(dirname(join(dir, name)), { recursive: true })
      await writeFile(join(dir, name), text)
    }
    return dir
  }

  const walkOf = (srcRoot: string): Walk => ({
    srcRoot,
    roots: ['root.ts'],
    forbiddenFiles: ['env.ts', 'db/client.ts'],
    forbiddenPackages: ['ioredis'],
  })

  test('finds a forbidden file several imports down, and names the chain', async () => {
    const srcRoot = await fixture({
      'root.ts': "import { a } from './mid/a'\nexport const r = a\n",
      'mid/a.ts': "import { b } from '@/mid/b'\nexport const a = b\n",
      'mid/b.ts': "import { env } from '@/env'\nexport const b = env\n",
      'env.ts': 'export const env = {}\n',
    })
    expect(await violations(walkOf(srcRoot))).toEqual(['root.ts -> mid/a.ts -> mid/b.ts -> env.ts'])
  })

  test('finds a forbidden package, a re-export and a dynamic import', async () => {
    const srcRoot = await fixture({
      'root.ts':
        "export { x } from './x'\nexport const lazy = () => import('./y')\n",
      'x.ts': "import Redis from 'ioredis'\nexport const x = Redis\n",
      'y/index.ts': "import '@/db/client'\n",
      'db/client.ts': 'export const db = {}\n',
    })
    expect((await violations(walkOf(srcRoot))).sort()).toEqual([
      'root.ts -> x.ts -> ioredis',
      'root.ts -> y/index.ts -> db/client.ts',
    ])
  })

  test('is not fooled by comments, strings or type-only imports', async () => {
    const srcRoot = await fixture({
      'root.ts': [
        "// import { env } from '@/env'",
        "/* import { db } from '@/db/client' */",
        "import type { Env } from '@/env'",
        "import { type Db } from '@/db/client'",
        'const note = "import Redis from \'ioredis\'"',
        'export const glob = \'**/*.ts\'',
        '',
      ].join('\n'),
      'env.ts': 'export type Env = {}\n',
      'db/client.ts': 'export type Db = {}\n',
    })
    expect(await violations(walkOf(srcRoot))).toEqual([])
  })

  test('a path of ours that resolves to nothing is an error, not a pass', async () => {
    const srcRoot = await fixture({ 'root.ts': "import { gone } from '@/not/there'\n" })
    await expect(violations(walkOf(srcRoot))).rejects.toThrow("resolves to no file")
  })

  test('sees the real edges: the node-bound library reaches @/env through library/index.ts', async () => {
    // The control for the whole file: if this walker could not follow the
    // alias, every foundation test above would pass by finding nothing.
    expect(await violations({ ...real, roots: ['library/index.ts'] })).toContain(
      'library/index.ts -> env.ts',
    )
  })

  test('sees the real edges: a feature that reads the database reaches db/client.ts', async () => {
    expect(await violations({ ...real, roots: ['features/learning/schedule.ts'] })).toContain(
      'features/learning/schedule.ts -> db/client.ts',
    )
  })
})
