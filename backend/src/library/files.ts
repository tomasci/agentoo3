// Reading and writing the library's markdown, for a library root the caller
// names. `library/index.ts` binds these to this node's `LIBRARY_DIR`; anything
// that has no node environment (the hub, which keeps the canonical library) or
// no reason to want one imports from here instead.
//
// Imports no `@/env`, and must keep it that way — tests/foundation-imports.test.ts
// fails if it reaches it.

import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import { logger } from '@/lib/logger'
import { parseFrontmatter, stringifyFrontmatter } from './frontmatter'
import { agentFrontmatterSchema, type LibraryAgent, type LibrarySkill } from './types'

/** Where each kind of library content lives under a library root. */
export function libraryPaths(root: string) {
  return {
    agentsDir: join(root, 'agents'),
    skillsDir: join(root, 'skills'),
    promptsDir: join(root, 'prompts'),
  }
}

/**
 * Build a path inside a library directory, refusing anything that escapes it.
 *
 * The check lives here rather than only at the API boundary because this is the
 * one place every caller passes through. Validation on create alone was not
 * enough: the routes that take a name as a *path parameter* skipped it, which
 * made `PUT /library/agents/../../../../etc/cron.d/x` an arbitrary file write
 * and the skill delete an `rm -rf` of an arbitrary directory. Callers still
 * validate the name for a good error message; this makes the unsafe operation
 * impossible regardless of who forgets.
 */
function insideLibrary(dir: string, child: string): string {
  const root = resolve(dir)
  const target = resolve(join(root, child))
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`Refusing to touch ${target}, which is outside ${root}`)
  }
  return target
}

export const agentPath = (root: string, name: string) =>
  insideLibrary(libraryPaths(root).agentsDir, `${name}.md`)
export const skillDir = (root: string, name: string) =>
  insideLibrary(libraryPaths(root).skillsDir, name)
export const promptPath = (root: string, name: string) =>
  insideLibrary(libraryPaths(root).promptsDir, `${name}.md`)

/** A one-line reason, rather than a wall of Zod issue JSON in the log. */
function describeError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
  }
  return error instanceof Error ? error.message : String(error)
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Every agent in a directory of agent markdown. A malformed file is reported and
 * skipped, not fatal.
 *
 * Takes the directory itself, not a library root, because a project's plugin
 * folder holds the same file format and is the only honest answer to "which
 * agents does this session actually have" — it is the copy the SDK loads, so
 * reading it cannot disagree with what runs.
 */
export async function listAgentsIn(dir: string): Promise<LibraryAgent[]> {
  if (!(await exists(dir))) return []

  const entries = await readdir(dir, { withFileTypes: true })
  const agents: LibraryAgent[] = []

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const path = join(dir, entry.name)
    try {
      const raw = await readFile(path, 'utf8')
      const { data, content } = parseFrontmatter(raw)
      const fm = agentFrontmatterSchema.parse(data)
      agents.push({
        ...fm,
        // The filename is the identity, always. It is what agentPath(), the
        // per-project symlink and the plugin loader all key on, so letting a
        // frontmatter `name` override it would let the two disagree — and then
        // agentPath(reportedName) points at a file that is not there.
        name: basename(entry.name, '.md'),
        prompt: content.trim(),
        path,
      })
    } catch (error) {
      logger.warn(`Skipping ${path} — ${describeError(error)}`)
    }
  }

  return agents.sort((a, b) => a.name.localeCompare(b.name))
}

/** Every agent in the library at `root`. */
export const listAgents = (root: string): Promise<LibraryAgent[]> =>
  listAgentsIn(libraryPaths(root).agentsDir)

/** Every skill in the library at `root`. A skill is a directory containing SKILL.md. */
export async function listSkills(root: string): Promise<LibrarySkill[]> {
  const dir = libraryPaths(root).skillsDir
  if (!(await exists(dir))) return []

  const entries = await readdir(dir, { withFileTypes: true })
  const skills: LibrarySkill[] = []

  for (const entry of entries) {
    // A symlinked skill reports as a symlink, not a directory.
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const path = join(dir, entry.name)
    const skillFile = join(path, 'SKILL.md')
    if (!(await exists(skillFile))) continue
    try {
      const { data, content } = parseFrontmatter(await readFile(skillFile, 'utf8'))
      // Same rule as agents: the directory name is the identity. SKILL.md also
      // carries a `name` because Claude Code's skill format expects one, but it
      // is written from the directory name, never read back as identity.
      const siblings = (await readdir(path, { withFileTypes: true }))
        .filter((f) => f.isFile() && f.name !== 'SKILL.md')
        .map((f) => f.name)
        .sort()
      skills.push({
        name: entry.name,
        description: typeof data.description === 'string' ? data.description : '',
        body: content.trim(),
        path,
        extraFiles: siblings,
      })
    } catch (error) {
      logger.warn(
        `Skipping ${skillFile}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  return skills.sort((a, b) => a.name.localeCompare(b.name))
}

export async function getAgent(root: string, name: string): Promise<LibraryAgent | undefined> {
  const agents = await listAgents(root)
  return agents.find((a) => a.name === name)
}

export const orchestrators = (agents: LibraryAgent[]) =>
  agents.filter((a) => a.role === 'orchestrator')
export const subagents = (agents: LibraryAgent[]) => agents.filter((a) => a.role === 'subagent')

// --- writing ------------------------------------------------------------------

/**
 * Serialise an agent back to markdown.
 *
 * gray-matter's stringify is used rather than hand-rolled YAML so a description
 * containing a colon, or a prompt containing `---`, cannot corrupt the file.
 * `name` is deliberately not written: the filename is the name, and storing it
 * twice invites the two to disagree.
 */
export function agentToMarkdown(agent: Omit<LibraryAgent, 'path' | 'name'>): string {
  const { prompt, ...frontmatter } = agent
  // Drop empty optionals so the file stays readable rather than accumulating
  // `tools: null` noise.
  const data = Object.fromEntries(
    Object.entries(frontmatter).filter(
      ([k, v]) =>
        v !== undefined &&
        v !== null &&
        // `team: true` is the default and says nothing. Writing only the opt-out
        // keeps subagent files, where the field means nothing at all, clean.
        !(k === 'team' && v === true),
    ),
  )
  return stringifyFrontmatter(`\n${prompt.trim()}\n`, data)
}

export function skillToMarkdown(name: string, description: string, body: string): string {
  return stringifyFrontmatter(`\n${body.trim()}\n`, { name, description })
}
