// The library of this node: `library/files.ts` bound to `LIBRARY_DIR`. The
// root-independent half lives there, so code that has no node environment can
// use it; everything here keeps the signatures callers already had.

import { env } from '@/env'
import {
  agentPath as agentPathIn,
  getAgent as getAgentIn,
  libraryPaths,
  listAgentsIn,
  listSkills as listSkillsFrom,
  promptPath as promptPathIn,
  skillDir as skillDirIn,
} from './files'
import type { LibraryAgent, LibrarySkill } from './types'

export { agentToMarkdown, orchestrators, skillToMarkdown, subagents } from './files'

export const AGENTS_DIR = () => libraryPaths(env.LIBRARY_DIR).agentsDir
export const SKILLS_DIR = () => libraryPaths(env.LIBRARY_DIR).skillsDir
export const PROMPTS_DIR = () => libraryPaths(env.LIBRARY_DIR).promptsDir

export const agentPath = (name: string) => agentPathIn(env.LIBRARY_DIR, name)
export const skillDir = (name: string) => skillDirIn(env.LIBRARY_DIR, name)
export const promptPath = (name: string) => promptPathIn(env.LIBRARY_DIR, name)

/**
 * Every agent in a directory of agent markdown — the library's by default, or
 * a project's plugin folder, which holds the same format. See `listAgentsIn`.
 */
export const listAgents = (dir: string = AGENTS_DIR()): Promise<LibraryAgent[]> => listAgentsIn(dir)

/** Every skill in the library. A skill is a directory containing SKILL.md. */
export const listSkills = (): Promise<LibrarySkill[]> => listSkillsFrom(env.LIBRARY_DIR)

export const getAgent = (name: string): Promise<LibraryAgent | undefined> =>
  getAgentIn(env.LIBRARY_DIR, name)
