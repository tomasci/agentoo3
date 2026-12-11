import type { APIRoute } from 'astro'
import { absolute } from '../lib/site'

// Answer engines are named and welcomed explicitly: being read, and quoted
// accurately, by them is part of the point of this site.
const AI_AGENTS = [
  'GPTBot',
  'OAI-SearchBot',
  'ChatGPT-User',
  'ClaudeBot',
  'Claude-SearchBot',
  'Claude-User',
  'PerplexityBot',
  'Perplexity-User',
  'Google-Extended',
  'Applebot-Extended',
  'Amazonbot',
  'DuckAssistBot',
  'Meta-ExternalAgent',
  'MistralAI-User',
  'cohere-ai',
  'CCBot',
]

export const GET: APIRoute = ({ site }) =>
  new Response(
    [
      'User-agent: *',
      'Allow: /',
      '',
      ...AI_AGENTS.map((agent) => `User-agent: ${agent}`),
      'Allow: /',
      '',
      `Sitemap: ${absolute('/sitemap-index.xml', site)}`,
      '',
    ].join('\n'),
    { headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
  )
