// How much of agentoo was built by agentoo: pull requests merged from the
// branches its sessions create (agentoo/s-<id>). Read from git history at build
// time, so the number is never hand-maintained. A shallow clone has no history
// to count, and then the claim is simply left off the page rather than guessed.
import { execFileSync } from 'node:child_process'

export interface BuiltWithStats {
  merged: number
  fromSessions: number
}

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
}

function read(): BuiltWithStats | null {
  try {
    if (git(['rev-parse', '--is-shallow-repository']).trim() === 'true') return null
    const subjects = git(['log', '--merges', '--format=%s', 'HEAD'])
      .split('\n')
      .filter((s) => s.startsWith('Merge pull request #'))
    if (subjects.length === 0) return null
    return {
      merged: subjects.length,
      fromSessions: subjects.filter((s) => / from [^/\s]+\/agentoo\/s-/.test(s)).length,
    }
  } catch {
    return null
  }
}

export const BUILT_WITH = read()
