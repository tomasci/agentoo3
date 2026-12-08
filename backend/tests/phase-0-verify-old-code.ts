// The code as it was before the Phase 0 groundwork (commit 3d76365e), loaded
// next to the code as it is now, so "no behaviour change" is checked against
// the real old implementation rather than a paraphrase of it.
//
// `materializeOld` writes one old source file into a scratch directory with
// every import pinned to an absolute path: `@/...` and relative specifiers to
// the *current* tree, packages to what this backend resolves them to. The old
// file therefore shares every dependency with the new one except itself, and
// the only difference a comparison can see is the change under test.
//
// Needs the commit in the local object store. A shallow clone may not have
// it; `oldSourceAvailable()` says so, and the tests that need it skip with
// that reason in their name rather than fail on a machine that cannot run
// them.

import { existsSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

export const OLD_COMMIT = '3d76365e'
const scanner = new Bun.Transpiler({ loader: 'ts' })
export const BACKEND = resolve(import.meta.dir, '..')
export const SRC = join(BACKEND, 'src')
const REPO = resolve(BACKEND, '..')

export function oldSourceAvailable(): boolean {
  const probe = Bun.spawnSync(['git', 'cat-file', '-e', `${OLD_COMMIT}^{commit}`], {
    cwd: REPO,
    stdout: 'ignore',
    stderr: 'ignore',
  })
  return probe.exitCode === 0
}

export function oldSource(relToSrc: string): string {
  const show = Bun.spawnSync(['git', 'show', `${OLD_COMMIT}:backend/src/${relToSrc}`], {
    cwd: REPO,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (show.exitCode !== 0) {
    throw new Error(`git show ${OLD_COMMIT}:backend/src/${relToSrc} failed: ${show.stderr.toString()}`)
  }
  return show.stdout.toString()
}

function resolveOurs(base: string): string {
  for (const candidate of [`${base}.ts`, join(base, 'index.ts'), base]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  throw new Error(`cannot resolve ${base} in the current tree`)
}

function pin(spec: string, originalFile: string): string {
  if (spec.startsWith('node:') || spec.startsWith('bun:') || spec === 'bun') return spec
  if (spec.startsWith('@/')) return resolveOurs(join(SRC, spec.slice(2)))
  if (spec.startsWith('.')) return resolveOurs(resolve(dirname(originalFile), spec))
  return Bun.resolveSync(spec, BACKEND)
}

/**
 * Write the old version of `relToSrc` (e.g. 'features/system/models.ts') into
 * `outDir`, imports pinned, and return the path to import it from.
 */
export async function materializeOld(relToSrc: string, outDir: string): Promise<string> {
  const originalFile = join(SRC, relToSrc)
  const source = oldSource(relToSrc)
  // Only what Bun itself sees as an import; a comment that happens to contain
  // the word "from" followed by a quote is not one.
  const specifiers = new Set(scanner.scanImports(source).map((i) => i.path))
  const text = source.replace(
    /(\bfrom\s+|\bimport\s+|\bimport\(\s*)(['"])([^'"\n]+)\2/g,
    (whole, lead: string, quote: string, spec: string) =>
      specifiers.has(spec) ? `${lead}${quote}${pin(spec, originalFile)}${quote}` : whole,
  )
  const out = join(outDir, 'old', relToSrc)
  await mkdir(dirname(out), { recursive: true })
  await writeFile(out, text)
  return out
}
