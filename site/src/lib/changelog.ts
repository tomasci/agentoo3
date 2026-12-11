// The app's own changelog is the source: the site renders the same file the
// What's new screen shows, at build time, so the two can never disagree.
import raw from '../../../CHANGELOG.md?raw'

export interface Section {
  kind: string
  items: string[]
}

export interface Release {
  version: string
  date: string
  sections: Section[]
}

const HEADING = /^## (\d+\.\d+\.\d+) — (\d{4}-\d{2}-\d{2})\s*$/

function parse(text: string): Release[] {
  const releases: Release[] = []
  let section: Section | undefined
  for (const line of text.split('\n')) {
    const heading = HEADING.exec(line)
    if (heading) {
      releases.push({ version: heading[1], date: heading[2], sections: [] })
      section = undefined
      continue
    }
    const current = releases.at(-1)
    if (!current) continue
    if (line.startsWith('### ')) {
      section = { kind: line.slice(4).trim(), items: [] }
      current.sections.push(section)
    } else if (line.startsWith('- ')) {
      if (!section) {
        section = { kind: 'Changes', items: [] }
        current.sections.push(section)
      }
      section.items.push(line.slice(2).trim())
    } else if (line.startsWith('  ') && section && section.items.length > 0) {
      // A bullet wrapped onto the next line.
      section.items[section.items.length - 1] += ` ${line.trim()}`
    }
  }
  if (releases.length === 0) {
    throw new Error(
      'CHANGELOG.md: no "## x.y.z — YYYY-MM-DD" headings found; has the format changed?',
    )
  }
  return releases
}

export const RELEASES = parse(raw)
export const LATEST = RELEASES[0]
export const FIRST = RELEASES[RELEASES.length - 1]

const MONTH = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC' })
const DAY = new Intl.DateTimeFormat('en', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
})

export const formatMonth = (iso: string) => MONTH.format(new Date(`${iso}T00:00:00Z`))
export const formatDay = (iso: string) => DAY.format(new Date(`${iso}T00:00:00Z`))

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * The changelog's bullets use a small, fixed slice of Markdown: inline code,
 * bold and links. Rendering exactly that keeps a full Markdown pipeline out of
 * the build for one file.
 */
export function inlineMarkdown(s: string, repoUrl: string): string {
  return escapeHtml(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text: string, url: string) => {
      // Relative links in the file point into the repository, not at this site.
      const target = /^https?:\/\//.test(url) ? url : `${repoUrl}/blob/main/${url}`
      return `<a href="${target}">${text}</a>`
    })
}

/** The first sentence of a release's first item, for a one-line summary. */
export function headline(release: Release): string {
  const first = release.sections[0]?.items[0] ?? ''
  const sentence = first.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? first
  return sentence.replace(/[`*]/g, '')
}
