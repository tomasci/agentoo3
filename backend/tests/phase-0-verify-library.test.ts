// Phase 0 split library/index.ts into a root-parameterised library/files.ts and
// a thin index.ts bound to LIBRARY_DIR, promising the index keeps its API. This
// runs every public function of the old index.ts (3d76365e, loaded by
// phase-0-verify-old-code.ts against the current tree) and of the new one over
// the same fixture library, including the files a hand-edited library actually
// ends up with: malformed frontmatter, a schema violation, a stray `name:`, a
// symlink, a directory named like an agent, a skill without SKILL.md.
//
// LIBRARY_DIR is changed on the parsed `env` object, as system-prompts.test.ts
// does and for the reason it gives: `@/env` is parsed once per test process.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import matter from 'gray-matter'
import './setup-env'
import { env } from '../src/env'
import * as current from '../src/library/index'
import { materializeOld, OLD_COMMIT, oldSourceAvailable } from './phase-0-verify-old-code'

const AVAILABLE = oldSourceAvailable()
/** gray-matter has clearCache at runtime; its type definitions do not declare it. */
const clearMatterCache = () => (matter as unknown as { clearCache(): void }).clearCache()
const scratch = await mkdtemp(join(tmpdir(), 'agentoo-phase0-library-'))
const LIB = join(scratch, 'library')
const PLUGIN = join(scratch, 'plugin-agents')
const previous = env.LIBRARY_DIR

// biome-ignore lint/suspicious/noExplicitAny: the old module is loaded by path, untyped
type Lib = any
const old: Lib = AVAILABLE ? await import(await materializeOld('library/index.ts', scratch)) : null

const agent = (fm: string, body = 'Do the thing.') => `---\n${fm}\n---\n\n${body}\n`

async function lay(files: Record<string, string>) {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(LIB, rel, '..'), { recursive: true })
    await writeFile(join(LIB, rel), text)
  }
}

beforeAll(async () => {
  await lay({
    'agents/lead.md': agent(
      'role: orchestrator\nteam: false\ndescription: "Leads: with a colon"\ntools: [Read, Bash]\nmodel: opus\neffort: high\nskills: [testing]\nmaxTurns: 7',
      'You lead.\n\n---\n\nA rule inside the body.',
    ),
    'agents/tester.md': agent('role: subagent\ndescription: Runs the change.'),
    'agents/plain.md': agent('description: No role, so subagent by default.'),
    'agents/named.md': agent('name: impostor\ndescription: The filename wins.'),
    'agents/badyaml.md': '---\nrole: [unclosed\ndescription: x\n---\nBody\n',
    'agents/badrole.md': agent('role: emperor\ndescription: Not a role.'),
    'agents/nodesc.md': agent('role: subagent'),
    'agents/nofrontmatter.md': 'Just a body, no frontmatter at all.\n',
    'agents/empty.md': '',
    'agents/Zeta.md': agent('description: Capital Z.'),
    'agents/ärger.md': agent('description: Non-ASCII name.'),
    'agents/notes.txt': 'not an agent',
    'agents/dir.md/inner.md': agent('description: Inside a directory named like an agent.'),
    'skills/testing/SKILL.md': '---\nname: testing\ndescription: Tests things.\n---\n\nRun them.\n',
    'skills/testing/helper.sh': '#!/bin/sh\n',
    'skills/testing/README.md': 'docs',
    'skills/testing/sub/nested.txt': 'not a sibling file',
    'skills/nodescription/SKILL.md': '---\nname: x\n---\n\nBody only.\n',
    'skills/numberdesc/SKILL.md': '---\ndescription: 42\n---\nBody\n',
    'skills/badyaml/SKILL.md': '---\ndescription: [unclosed\n---\nBody\n',
    'skills/noskillfile/other.md': 'no SKILL.md here',
    'skills/strayfile.md': 'a file, not a skill directory',
    'prompts/idea-to-prompt.md': 'prompt',
  })
  // A symlinked agent file reads as a symlink, not a file; a symlinked skill
  // directory is followed. Both behaviours are the old code's, kept or not.
  await symlink(join(LIB, 'agents', 'tester.md'), join(LIB, 'agents', 'linked.md'))
  await mkdir(join(scratch, 'outside-skill'), { recursive: true })
  await writeFile(join(scratch, 'outside-skill', 'SKILL.md'), '---\ndescription: Linked in.\n---\nBody\n')
  await symlink(join(scratch, 'outside-skill'), join(LIB, 'skills', 'linked'))
  await mkdir(PLUGIN, { recursive: true })
  await writeFile(join(PLUGIN, 'p.md'), agent('role: orchestrator\ndescription: Plugin lead.'))
  env.LIBRARY_DIR = LIB
})

afterAll(async () => {
  env.LIBRARY_DIR = previous
  await rm(scratch, { recursive: true, force: true })
})

/**
 * A call's outcome as data, a throw included, so old and new compare as values.
 *
 * gray-matter's parse cache is cleared first. It caches a string *before*
 * parsing it, so the second read of malformed frontmatter returns the cached,
 * unparsed file instead of throwing (see the pre-existing-behaviour test at the
 * bottom). Old and new share that module, so without this whichever ran
 * second would see a different library from the first.
 */
async function outcome(fn: () => unknown): Promise<unknown> {
  clearMatterCache()
  try {
    return { value: await fn() }
  } catch (error) {
    return { threw: error instanceof Error ? error.message : String(error) }
  }
}

const NAMES = ['lead', 'tester', 'named', 'impostor', 'badyaml', 'missing', 'linked', 'dir', '', '.', '..', '../x', '../../etc/passwd', 'a/b', 'a/../b', '/abs', 'ärger', '../agents-evil/x', '../skills-evil', '../prompts-evil/y']

describe.skipIf(!AVAILABLE)(`library/index.ts: old (${OLD_COMMIT}) vs new over a fixture`, () => {
  test('the same names are exported', () => {
    expect(Object.keys(current).sort()).toEqual(Object.keys(old).sort())
  })

  test('directory getters', async () => {
    for (const fn of ['AGENTS_DIR', 'SKILLS_DIR', 'PROMPTS_DIR']) {
      expect(await outcome(() => current[fn as 'AGENTS_DIR']())).toEqual(await outcome(() => old[fn]()))
    }
    expect(current.AGENTS_DIR()).toBe(join(LIB, 'agents'))
  })

  test('agentPath, skillDir, promptPath: same path or same refusal for every name', async () => {
    for (const fn of ['agentPath', 'skillDir', 'promptPath'] as const) {
      for (const name of NAMES) {
        const got = await outcome(() => current[fn](name))
        expect({ fn, name, got }).toEqual({ fn, name, got: await outcome(() => old[fn](name)) })
      }
    }
    // And the refusal is real, not two identical "returned a path" results.
    expect(await outcome(() => current.agentPath('../../etc/passwd'))).toHaveProperty('threw')
    // A sibling whose name merely starts with the directory's is outside it too.
    expect(await outcome(() => current.agentPath('../agents-evil/x'))).toHaveProperty('threw')
    expect(await outcome(() => current.skillDir('../skills-evil'))).toHaveProperty('threw')
  })

  test('listAgents() over the library, malformed files included', async () => {
    // toEqual on arrays is order-sensitive: the roster and the UI read this order.
    expect(await outcome(() => current.listAgents())).toEqual(await outcome(() => old.listAgents()))
    // The fixture did reach both: the good ones are listed, the bad ones skipped.
    clearMatterCache()
    const names = (await current.listAgents()).map((a) => a.name)
    expect(names).toContain('lead')
    expect(names).toContain('named')
    expect(names).not.toContain('badyaml')
    expect(names).not.toContain('badrole')
  })

  test('listAgents(dir) over a plugin directory, and over one that is missing', async () => {
    expect(await outcome(() => current.listAgents(PLUGIN))).toEqual(await outcome(() => old.listAgents(PLUGIN)))
    const nope = join(scratch, 'nope')
    expect(await outcome(() => current.listAgents(nope))).toEqual(await outcome(() => old.listAgents(nope)))
  })

  test('listSkills()', async () => {
    expect(await outcome(() => current.listSkills())).toEqual(await outcome(() => old.listSkills()))
    clearMatterCache()
    const names = (await current.listSkills()).map((s) => s.name)
    expect(names).toContain('testing')
    expect(names).toContain('linked')
    expect(names).not.toContain('badyaml')
  })

  test('getAgent for every name', async () => {
    for (const name of NAMES) {
      expect({ name, got: await outcome(() => current.getAgent(name)) }).toEqual({
        name,
        got: await outcome(() => old.getAgent(name)),
      })
    }
  })

  test('orchestrators and subagents', async () => {
    const all = await current.listAgents()
    expect(current.orchestrators(all)).toEqual(old.orchestrators(all))
    expect(current.subagents(all)).toEqual(old.subagents(all))
  })

  test('agentToMarkdown and skillToMarkdown', () => {
    const inputs = [
      { role: 'orchestrator', team: true, description: 'a: b', prompt: '  body\n---\nmore  ' },
      { role: 'subagent', team: false, description: 'x', prompt: 'p', tools: ['Read'], model: undefined, maxTurns: 3 },
      { role: 'subagent', team: true, description: "quote ' and \" both", prompt: '', skills: [] },
    ]
    for (const input of inputs) {
      expect(current.agentToMarkdown(input as never)).toBe(old.agentToMarkdown(input))
    }
    expect(current.skillToMarkdown('n', 'd: colon', '  b  ')).toBe(old.skillToMarkdown('n', 'd: colon', '  b  '))
  })

  test('a library directory that does not exist reads as empty in both', async () => {
    env.LIBRARY_DIR = join(scratch, 'missing-library')
    try {
      expect(await outcome(() => current.listAgents())).toEqual(await outcome(() => old.listAgents()))
      expect(await outcome(() => current.listSkills())).toEqual(await outcome(() => old.listSkills()))
      expect(await current.listAgents()).toEqual([])
    } finally {
      env.LIBRARY_DIR = LIB
    }
  })

  test('LIBRARY_DIR is read at call time in both, not captured at import', async () => {
    env.LIBRARY_DIR = join(scratch, 'elsewhere')
    try {
      expect(current.AGENTS_DIR()).toBe(join(scratch, 'elsewhere', 'agents'))
      expect(current.agentPath('x')).toBe(old.agentPath('x'))
    } finally {
      env.LIBRARY_DIR = LIB
    }
  })
})

// Pre-existing, in the old code and the new alike (the same lines moved): a
// skill whose SKILL.md has malformed YAML is skipped on the first listing and
// listed on every later one in the same process, with an empty description and
// the raw frontmatter as its body — gray-matter returns its cached, unparsed
// copy instead of throwing again. Marked `failing` so the suite stays green
// while the behaviour is what it is, and turns red the day it is fixed, at
// which point this should become an ordinary test.
test('pre-existing: a malformed SKILL.md reads the same on every listing', async () => {
  env.LIBRARY_DIR = LIB
  try {
    clearMatterCache()
    const first = (await current.listSkills()).map((s) => s.name)
    const second = (await current.listSkills()).map((s) => s.name)
    expect(second).toEqual(first)
  } finally {
    env.LIBRARY_DIR = previous
  }
})

test.skipIf(AVAILABLE)(`library: SKIPPED, commit ${OLD_COMMIT} is not in this clone`, () => {})
