// gray-matter caches a file's text before it parses it, so a file with
// malformed YAML throws on the first read and, on every later read of the same
// text, returns the cached half-built result: no data, and the raw file as the
// body. library/frontmatter.ts keeps every library parse clear of that cache.
//
// Three layers, because a fix that only passed the first would still be wrong:
//   - the premise: raw gray-matter really does behave that way, so the tests
//     below cannot pass for want of the bug existing;
//   - parseFrontmatter / stringifyFrontmatter themselves;
//   - what the bug looked like from outside: the library listings and every
//     prompt-file reader, each called twice over the same malformed file.
//
// LIBRARY_DIR is changed on the parsed `env` object, as system-prompts.test.ts
// does and for the reason it gives: `@/env` is parsed once per test process.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import matter from 'gray-matter'
import './setup-env'
import { env } from '../src/env'
import { getPrompt } from '../src/features/system/prompts'
import { parseFrontmatter, stringifyFrontmatter } from '../src/library/frontmatter'
import { listAgents, listSkills } from '../src/library/files'
import {
  IDEA_PROMPT_INSTRUCTION_FALLBACK,
  IDEA_PROMPT_PATH,
  loadIdeaPromptInstruction,
} from '../src/library/idea-prompt'
import {
  loadSessionLearningInstruction,
  SESSION_LEARNING_INSTRUCTION_FALLBACK,
  SESSION_LEARNING_PATH,
} from '../src/library/learning-prompt'
import { loadOrchestratorMethod, METHOD_PATH } from '../src/library/orchestrator-prompt'

/** gray-matter's cache and its reset exist at runtime; its types declare neither. */
const cache = () => (matter as unknown as { cache: Record<string, unknown> }).cache
const clearCache = () => (matter as unknown as { clearCache(): void }).clearCache()

/** Malformed YAML (an unclosed flow sequence), distinct per call site so that no
 * test can be satisfied by a cache entry another one left behind. */
const malformed = (tag: string, body = 'The body.') =>
  `---\nrole: [unclosed ${tag}\ndescription: x\n---\n${body}\n`

const scratch = await mkdtemp(join(tmpdir(), 'agentoo-frontmatter-cache-'))
const previousLibraryDir = env.LIBRARY_DIR

afterAll(async () => {
  env.LIBRARY_DIR = previousLibraryDir
  clearCache()
  await rm(scratch, { recursive: true, force: true })
})

async function lay(root: string, files: Record<string, string>) {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(root, rel, '..'), { recursive: true })
    await writeFile(join(root, rel), text)
  }
}

describe('the premise', () => {
  test('gray-matter called plainly throws once and then stops throwing', () => {
    const text = malformed('premise')
    expect(() => matter(text)).toThrow()
    const second = matter(text)
    expect(second.data).toEqual({})
    expect(second.content).toBe(text)
  })

  test('given an options object it neither reads nor writes the cache', () => {
    const text = malformed('premise-options')
    expect(() => matter(text, {})).toThrow()
    expect(() => matter(text, {})).toThrow()
    expect(Object.hasOwn(cache(), text)).toBe(false)
  })
})

describe('parseFrontmatter and stringifyFrontmatter', () => {
  test('malformed frontmatter throws every time', () => {
    const text = malformed('parse')
    expect(() => parseFrontmatter(text)).toThrow()
    expect(() => parseFrontmatter(text)).toThrow()
    expect(Object.hasOwn(cache(), text)).toBe(false)
  })

  test('well-formed frontmatter parses the same as gray-matter would', () => {
    const text = '---\ndescription: "A: colon"\ntools: [Read, Bash]\n---\n\nBody\n\n---\n\nrule\n'
    const mine = parseFrontmatter(text)
    const theirs = matter(text, {})
    expect(mine.data).toEqual({ description: 'A: colon', tools: ['Read', 'Bash'] })
    expect(mine.content).toBe(theirs.content)
    expect(mine.data).toEqual(theirs.data)
  })

  test('two parses of the same text do not share a data object', () => {
    const text = '---\ndescription: shared?\n---\nBody\n'
    const a = parseFrontmatter(text)
    const b = parseFrontmatter(text)
    expect(a.data).not.toBe(b.data)
    a.data.description = 'changed'
    expect(parseFrontmatter(text).data.description).toBe('shared?')
  })

  test('nothing is remembered, whatever is parsed or written', () => {
    const before = Object.keys(cache()).length
    parseFrontmatter('---\ndescription: remembered?\n---\nBody\n')
    parseFrontmatter('No frontmatter at all, remembered?\n')
    stringifyFrontmatter('\nA body that must not be remembered\n', { description: 'x' })
    expect(Object.keys(cache()).length).toBe(before)
  })

  test('stringify gives what gray-matter gives', () => {
    const data = { description: 'Leads: with a colon', tools: ['Read'] }
    const body = '\nYou lead.\n\n---\n\nA rule inside the body.\n'
    expect(stringifyFrontmatter(body, data)).toBe(matter.stringify(body, data))
  })
})

describe('listing a library twice', () => {
  test('a skill with malformed YAML is skipped both times, not listed the second', async () => {
    const root = join(scratch, 'skills-lib')
    await lay(root, {
      'skills/good/SKILL.md': '---\nname: good\ndescription: Fine.\n---\nDo it.\n',
      'skills/broken/SKILL.md': malformed('skill', 'Broken skill body.'),
    })

    const first = await listSkills(root)
    const second = await listSkills(root)
    const third = await listSkills(root)

    expect(first.map((s) => s.name)).toEqual(['good'])
    expect(second).toEqual(first)
    expect(third).toEqual(first)
  })

  test('an agent with malformed YAML is skipped both times', async () => {
    const root = join(scratch, 'agents-lib')
    await lay(root, {
      'agents/good.md': '---\ndescription: Fine.\n---\nDo it.\n',
      'agents/broken.md': malformed('agent', 'Broken agent body.'),
    })

    const first = await listAgents(root)
    const second = await listAgents(root)

    expect(first.map((a) => a.name)).toEqual(['good'])
    expect(second).toEqual(first)
  })
})

describe('prompt files with malformed frontmatter', () => {
  const root = join(scratch, 'prompts-lib')

  /** What the bug did to a prompt: hand the model its own frontmatter. */
  const leaksYaml = (text: string) => text.includes('unclosed')

  test('every reader falls back on each read, never serving the raw file', async () => {
    env.LIBRARY_DIR = root
    await lay(root, {
      [IDEA_PROMPT_PATH]: malformed('idea', 'Idea instruction.'),
      [SESSION_LEARNING_PATH]: malformed('learning', 'Learning instruction.'),
      [METHOD_PATH]: malformed('method', 'Orchestration method.'),
    })

    for (let read = 1; read <= 3; read++) {
      const idea = await loadIdeaPromptInstruction()
      const learning = await loadSessionLearningInstruction()
      const method = await loadOrchestratorMethod()

      expect({ read, idea }).toEqual({ read, idea: IDEA_PROMPT_INSTRUCTION_FALLBACK })
      expect({ read, learning }).toEqual({ read, learning: SESSION_LEARNING_INSTRUCTION_FALLBACK })
      expect({ read, method }).toEqual({ read, method: '' })
      expect(leaksYaml(idea + learning + method)).toBe(false)
    }
  })

  test('the settings page reads it as the default on each read, not as the operator’s file', async () => {
    env.LIBRARY_DIR = root
    for (let read = 1; read <= 3; read++) {
      const prompt = await getPrompt('idea-to-prompt')
      expect({ read, source: prompt.source }).toEqual({ read, source: 'default' })
      expect(prompt.body).toBe(IDEA_PROMPT_INSTRUCTION_FALLBACK)
    }
  })
})
