import type { APIRoute } from 'astro'
import { FACTS } from '../lib/facts'
import { absolute, DEFINITION, REPO, REPO_URL } from '../lib/site'

// The llms.txt convention (llmstxt.org): a title, a one-paragraph summary, then
// annotated links to the pages worth reading.
export const GET: APIRoute = ({ site }) => {
  const url = (path: string) => absolute(path, site)
  const body = `# agentoo

> ${DEFINITION}

${FACTS.map((f) => `- ${f}`).join('\n')}

## Docs

- [Install guide](${url('/install/')}): requirements, the install command, connecting Claude, reaching the app over Tailscale, your own domain, updating.
- [Security model](${url('/security/')}): what is exposed to the internet and why, the service account, secrets, backups.
- [Telegram bot](${url('/telegram/')}): driving sessions from a phone, commands, live progress, Jira drafts.
- [Changelog](${url('/changelog/')}): every release, newest first.
- [README](https://raw.githubusercontent.com/${REPO}/main/README.md): the complete technical reference, as Markdown.

## Optional

- [Everything in one file](${url('/llms-full.txt')}): the facts above, the FAQ, recent releases and the full README.
- [Source code](${REPO_URL}): the GitHub repository.
`
  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}
