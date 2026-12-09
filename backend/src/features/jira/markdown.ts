// A Jira issue as the Markdown file the agent reads. This text is what attaching
// a task saves into the session, and also what the task picker previews, from
// the same function: what a person approves is byte for byte what the agent gets.
//
// Pure, and deliberately free of anything that changes while the issue does not:
// no fetch time, no ordering that depends on the request. An unchanged task must
// produce identical bytes so that attaching it again is recognised by checksum as
// the copy the session already has (attachments/service.ts dedupes on it), instead
// of adding a second file that says the same.

import { humanSize } from '@/features/attachments/manifest'
import { adfToMarkdown } from './adf'
import type { JiraCommentPage, JiraIssue } from './client'

/** A description past this is cut; a task that long is a paste of something else. */
export const DESCRIPTION_MAX_CHARS = 100_000
export const COMMENT_MAX_CHARS = 10_000
/** The whole document, in bytes, as saved. Well under the per-file upload limit. */
export const DOCUMENT_MAX_BYTES = 300 * 1024

const TRUNCATED = '_[truncated]_'

/** `https://acme.atlassian.net/browse/AB-1234`, always on the site's own address,
 * even when every call went through Atlassian's gateway. */
export function issueUrl(siteUrl: string, key: string): string {
  return `${siteUrl.replace(/\/+$/, '')}/browse/${encodeURIComponent(key)}`
}

/** A value from Jira on one line, since it goes where a newline would start a
 * line of its own. */
const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim()

/** `text` cut to `max` characters, with the cut visible. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  let end = max
  // Not between the two halves of a character outside the BMP.
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${text.slice(0, end).trimEnd()}\n\n${TRUNCATED}`
}

/** The whole document cut to its byte budget, at a character boundary. */
function capDocument(text: string): string {
  const bytes = new TextEncoder().encode(text)
  if (bytes.length <= DOCUMENT_MAX_BYTES) return text
  const marker = `\n\n${TRUNCATED}\n`
  const room = DOCUMENT_MAX_BYTES - new TextEncoder().encode(marker).length
  // `stream` holds back a character the cut landed in the middle of, rather than
  // turning it into U+FFFD.
  const head = new TextDecoder('utf-8').decode(bytes.subarray(0, room), { stream: true })
  return `${head.trimEnd()}${marker}`
}

function refLine(ref: { key: string; summary: string | null; status: string | null }): string {
  const summary = ref.summary ? oneLine(ref.summary) : ''
  const status = ref.status ? oneLine(ref.status) : ''
  return `${ref.key}${summary ? ` — ${summary}` : ''}${status ? ` (${status})` : ''}`
}

export interface IssueDocumentInput {
  issue: JiraIssue
  comments: JiraCommentPage
  /** The site, as stored on the connection. */
  siteUrl: string
}

export function buildIssueMarkdown({ issue, comments, siteUrl }: IssueDocumentInput): string {
  const summary = oneLine(issue.summary)
  const title = `# ${issue.key}${summary ? `: ${summary}` : ''}`

  // Lines with nothing to say are left out, not printed as "None".
  const facts: [string, string | null | undefined][] = [
    ['Type', issue.issueType],
    ['Status', issue.status],
    ['Priority', issue.priority],
    ['Assignee', issue.assignee],
    ['Reporter', issue.reporter],
    ['Labels', issue.labels.map(oneLine).join(', ')],
    ['Components', issue.components.map(oneLine).join(', ')],
    ['Fix versions', issue.fixVersions.map(oneLine).join(', ')],
    ['Parent', issue.parent ? refLine(issue.parent) : null],
    ['Created', issue.created],
    ['Updated', issue.updated],
    ['Link', issueUrl(siteUrl, issue.key)],
  ]
  const header = facts
    .filter((fact): fact is [string, string] => Boolean(fact[1]?.trim()))
    .map(([label, value]) => `- **${label}:** ${oneLine(value)}`)
    .join('\n')

  // Headings in the description are pushed down so they sit under this
  // document's own "## Description", not beside it.
  const description = truncate(
    adfToMarkdown(issue.description, { headingOffset: 2 }),
    DESCRIPTION_MAX_CHARS,
  )

  const sections: string[] = [
    title,
    header,
    `## Description\n\n${description || '_No description._'}`,
  ]

  if (issue.subtasks.length > 0) {
    sections.push(`## Subtasks\n\n${issue.subtasks.map((s) => `- ${refLine(s)}`).join('\n')}`)
  }

  if (issue.links.length > 0) {
    const lines = issue.links.map((l) => `- ${oneLine(l.relation)} ${refLine(l)}`)
    sections.push(`## Linked issues\n\n${lines.join('\n')}`)
  }

  if (issue.attachments.length > 0) {
    const lines = issue.attachments.map((a) => {
      const details = [a.mimeType, a.size === null ? null : humanSize(a.size)].filter(Boolean)
      return `- ${oneLine(a.filename)}${details.length > 0 ? ` (${details.join(', ')})` : ''} — not downloaded`
    })
    sections.push(`## Attachments\n\n${lines.join('\n')}`)
  }

  if (comments.comments.length > 0) {
    const shown = comments.comments.length
    const label = comments.total > shown ? `latest ${shown} of ${comments.total}` : `${shown}`
    const entries = comments.comments.map((c) => {
      const body = truncate(adfToMarkdown(c.body, { headingOffset: 3 }), COMMENT_MAX_CHARS)
      const who = c.author ? oneLine(c.author) : 'Unknown author'
      return `### ${who} — ${c.created ?? 'unknown date'}\n\n${body || '_(empty comment)_'}`
    })
    sections.push(`## Comments (${label})\n\n${entries.join('\n\n')}`)
  }

  return capDocument(`${sections.filter((s) => s !== '').join('\n\n')}\n`)
}
