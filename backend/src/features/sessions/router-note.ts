import type { ManifestFile } from '@/features/attachments/manifest'
import { jiraLabel, oneLine } from '@/features/attachments/origin'

// auto-mode.ts keeps the first 8,000 characters of what the router reads. A note
// added after a longer message would be the part cut, so the message gives up
// room for it first. A literal rather than that file's constant because the
// worker imports this alongside it, and some tests replace auto-mode.ts with a
// hand-written stand-in that lacks the constant.
const MAX_TEXT_CHARS = 7_000
const MAX_LISTED = 10

/**
 * What the auto-mode router reads in place of the message alone, when the turn
 * is announcing attachments: the message, then a line naming them
 * (`[Attached: Jira task AB-1234 "Add login"; file design.pdf]`).
 *
 * The router sees only text, so a Jira task sent with nothing typed would
 * otherwise reach it as an empty message and be called unclear. Only the router's
 * input changes; the stored prompt, the transcript and the agent's prompt are
 * what the person sent.
 */
export function routerMessage(text: string, announced: ManifestFile[]): string {
  if (announced.length === 0) return text
  const listed = announced.slice(0, MAX_LISTED).map((f) => {
    return f.origin ? jiraLabel(f.origin) : `file ${oneLine(f.originalFilename, 80)}`
  })
  const more = announced.length - listed.length
  if (more > 0) listed.push(`${more} more`)
  const note = `[Attached: ${listed.join('; ')}]`
  const chars = Array.from(text.trim())
  const body =
    chars.length > MAX_TEXT_CHARS ? `${chars.slice(0, MAX_TEXT_CHARS).join('')}…` : text.trim()
  return body === '' ? note : `${body}\n\n${note}`
}
