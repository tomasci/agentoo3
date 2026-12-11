// The installer's step list, read from install.sh's STEPS array at build time,
// so the install guide lists exactly the steps the script runs.
import script from '../../../install.sh?raw'

export interface Step {
  name: string
  file: string
  description: string
}

function parse(text: string): Step[] {
  const block = /^STEPS=\(\n([\s\S]*?)\n\)/m.exec(text)?.[1]
  if (!block) throw new Error('install.sh: STEPS=( ... ) not found; has the format changed?')
  const steps = [...block.matchAll(/^\s*"([^:"]+):([^:"]+):([^"]+)"\s*$/gm)].map((m) => ({
    name: m[1],
    file: m[2],
    description: m[3],
  }))
  if (steps.length === 0)
    throw new Error('install.sh: STEPS is empty or no longer "name:file:description"')
  return steps
}

export const STEPS = parse(script)
