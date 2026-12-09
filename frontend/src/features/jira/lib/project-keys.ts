/** Jira's own rule for a project key, as the backend applies it: a letter,
 * then letters, digits or underscores. */
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,49}$/

/** The most keys one project may name — the backend's own cap. */
export const MAX_PROJECT_KEYS = 50

/**
 * The keys typed into the "Jira projects" field: split on commas, semicolons
 * and whitespace in any mix, upper-cased (people type `ab-` and `AB` alike and
 * Jira's keys are upper-case), and de-duplicated in the order first typed.
 */
export function parseProjectKeys(input: string): string[] {
  const seen = new Set<string>()
  for (const part of input.split(/[\s,;]+/)) {
    const key = part.trim().toUpperCase()
    if (key) seen.add(key)
  }
  return [...seen]
}

export const isProjectKey = (key: string) => PROJECT_KEY.test(key)

/** The field's text for a stored list, the way it is shown back after a save. */
export const formatProjectKeys = (keys: string[]) => keys.join(', ')
