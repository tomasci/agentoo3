import type { APIRoute, GetStaticPaths } from 'astro'
import { FIRST, formatMonth, LATEST, RELEASES } from '../../lib/changelog'
import { type Card, socialCard } from '../../lib/render'
import { VERSION } from '../../lib/site'

const footer = 'sudo bash -c "$(curl -fsSL …/agentoo3/main/bootstrap.sh)"'
const badge = `v${VERSION}`

const CARDS: Record<string, Card> = {
  home: {
    title: 'Your own AI engineering team, on your own server.',
    subtitle:
      'One command installs a team of Claude Code agents on bare Ubuntu. Private over Tailscale.',
    footer,
    badge,
  },
  install: {
    title: 'Install agentoo on a bare Ubuntu server',
    subtitle: 'One command, 19 idempotent steps. Ubuntu 22.04+, x86_64 or arm64, 4 GB RAM.',
    footer,
    badge,
  },
  security: {
    title: 'Private by default',
    subtitle:
      'Only WireGuard is reachable from the internet. Agents run as a non-root account, away from agentoo’s own secrets.',
    footer,
    badge,
  },
  telegram: {
    title: 'Drive your coding agents from Telegram',
    subtitle:
      'A topic per session, live progress with a Stop button, and Jira drafts you approve with one tap.',
    footer,
    badge,
  },
  changelog: {
    title: 'Changelog',
    subtitle: `${RELEASES.length} releases since ${formatMonth(FIRST.date)}. Latest: v${LATEST.version}.`,
    footer,
    badge,
  },
}

export const getStaticPaths = (() =>
  Object.keys(CARDS).map((slug) => ({ params: { slug } }))) satisfies GetStaticPaths

export const GET: APIRoute = async ({ params }) => {
  const card = CARDS[params.slug as string]
  if (!card) return new Response('Not found', { status: 404 })
  const body = await socialCard(card)
  return new Response(new Uint8Array(body), { headers: { 'Content-Type': 'image/png' } })
}
