import type { APIRoute } from 'astro'
import readme from '../../../README.md?raw'
import { RELEASES } from '../lib/changelog'
import { FACTS } from '../lib/facts'
import { FAQ } from '../lib/faq'
import { absolute, DEFINITION } from '../lib/site'

export const GET: APIRoute = ({ site }) => {
  const releases = RELEASES.slice(0, 15)
    .map(
      (r) =>
        `### ${r.version} (${r.date})\n\n${r.sections
          .map((s) => `${s.kind}:\n${s.items.map((i) => `- ${i}`).join('\n')}`)
          .join('\n\n')}`,
    )
    .join('\n\n')
  const body = `# agentoo

> ${DEFINITION}

Website: ${absolute('/', site)}

## Key facts

${FACTS.map((f) => `- ${f}`).join('\n')}

## Frequently asked questions

${FAQ.map((f) => `### ${f.q}\n\n${f.a}`).join('\n\n')}

## Recent releases

${releases}

Full changelog: ${absolute('/changelog/', site)}

---

# README

${readme.replace(/^# agentoo\s*\n/, '')}`
  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}
