import { type FileOrigin, fileOriginSchema } from './schema'

/**
 * A stored `origin` column as the origin it means, or null.
 *
 * The column is jsonb, so what comes back is whatever was written: by this
 * version, by a later one that knew another `kind`, or by hand. A value that
 * does not match the schema reads as "no origin" — the file is then shown as an
 * ordinary one — rather than as a cast that lets a malformed object reach the
 * wire or the agent's announcement.
 */
export function parseFileOrigin(value: unknown): FileOrigin | null {
  if (value === null || value === undefined) return null
  const parsed = fileOriginSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/**
 * How an announcement or a router input names a Jira copy: `Jira task AB-1234
 * "Summary"`. One line whatever the summary holds — it was typed by someone on
 * the Jira side and goes into text the agent reads, so a newline in it must not
 * be able to start a line of its own, and a quote must not be able to close
 * ours.
 */
export function jiraLabel(origin: FileOrigin): string {
  return `Jira task ${origin.key} "${oneLine(origin.summary, 100)}"`
}

/** Whitespace collapsed to single spaces, double quotes softened to single, and
 * cut to `max` characters — for a value that has to stay inside one quoted
 * phrase on one line. */
export function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').replaceAll('"', "'").trim()
  const chars = Array.from(line)
  return chars.length <= max ? line : `${chars.slice(0, max - 1).join('')}…`
}
