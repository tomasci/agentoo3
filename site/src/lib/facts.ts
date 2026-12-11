// The facts every machine-readable surface (llms.txt, llms-full.txt) states,
// in one place so they cannot drift apart. Each is checkable against the README.
import { FIRST, LATEST, RELEASES } from './changelog'
import { INSTALL_COMMAND, LICENSE, REPO_URL, VERSION } from './site'

export const FACTS = [
  `Install: on a fresh Ubuntu server, run \`${INSTALL_COMMAND}\`. The same command updates an existing install.`,
  'Requirements: Ubuntu 22.04 or later, x86_64 or aarch64, headless; Claude Code asks for 4 GB of RAM. A Claude subscription (Pro, Max, Team, Enterprise) via `claude setup-token`, or an Anthropic API key.',
  'What the installer sets up (19 idempotent steps): system update, swap, base utilities, Python with uv, Node.js LTS, Bun, Claude Code, Playwright, PostgreSQL with pgvector, Redis, Tailscale, Docker with Compose, nginx, the backend (API, worker, Telegram bot), the frontend, the ufw firewall, optional HTTPS on your own domain, and a verification summary.',
  'Agents: a starter library with an orchestrator that leads architect, planner, backend-dev, frontend-dev and tester subagents, plus a solo agent called global. Planners are read-only, implementers write code, the tester owns tests only. Agents, skills and prompts are Markdown files you can edit.',
  'Sessions: each runs on its own git worktree and branch, several can run at once across projects, and each message runs in Auto, Code (may change files) or Talk (reply only) mode.',
  'Interfaces: a web app (works on phones), and a Telegram bot where every session is a topic, with live progress, a Stop button, file uploads and Jira draft approval.',
  'Integrations and tools: Jira Cloud (attach tasks; agent creates, comments, assigns and moves tasks, with drafts you approve), scheduled automations, an ideas canvas, session learning, a per-session code-server editor, per-project Docker pages, env files, a Usage page with Claude plan limits, per-session spend caps, daily PostgreSQL backups.',
  'Security: reached over Tailscale; the only internet-facing port is 41641/udp (WireGuard). SSH moves to the tailnet once Tailscale is connected. PostgreSQL and Redis listen on loopback only. Services run as a non-root account, and sessions never receive agentoo’s own database or Redis passwords.',
  'Cost: agentoo is free and has no accounts or hosted service. You pay for your server and for Claude.',
  `License: source-available under the ${LICENSE.name} (${LICENSE.url}). Free for internal business, personal and non-commercial use, including at work; you may modify it and share your version free of charge for non-commercial purposes. Selling it, offering it as a paid service or building a paid product from it is not allowed, so it is not open source by the OSI definition.`,
  `Status: actively developed; version ${VERSION}, ${RELEASES.length} releases between ${FIRST.date} and ${LATEST.date}. Source: ${REPO_URL}.`,
]
