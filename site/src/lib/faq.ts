import { DEFINITION } from './site'

// Plain text on purpose: the same answers render on the page and go into the
// FAQPage structured data, and both must say exactly the same thing.
export const FAQ: { q: string; a: string }[] = [
  {
    q: 'What is agentoo?',
    a: DEFINITION,
  },
  {
    q: 'What does it cost?',
    a: 'agentoo itself is free and needs no account. You pay for the server you install it on, and for Claude: either a Claude subscription (Pro, Max, Team or Enterprise) or pay-as-you-go usage with an Anthropic Console API key. Every session carries its own spend cap, and the Usage page shows your Claude plan limits and what is using them.',
  },
  {
    q: 'Can my company use it?',
    a: 'Yes. agentoo is free to use for your own internal business purposes, including running it at work to build your company’s software, as well as for personal and non-commercial use. It is source-available under the Sustainable Use License 1.0.',
  },
  {
    q: 'Is agentoo open source?',
    a: 'It is source-available. The code is public, and you may use it, change it, and share your own version free of charge for non-commercial purposes, as long as you keep the license and notices and mark what you changed. You may not sell agentoo, offer it as a paid service, or build a paid product from it. Because the license restricts that, agentoo is not open source by the OSI definition.',
  },
  {
    q: 'What server do I need?',
    a: 'A headless machine running Ubuntu 22.04 or later, x86_64 or aarch64: a VPS, a home server or a spare box. Claude Code asks for 4 GB of RAM; the installer warns below that but does not fail, and adds a swapfile when the host has none. Agents run real builds and test suites, so more memory and cores mean more sessions at once.',
  },
  {
    q: 'Does it need a public IP address or a domain?',
    a: 'No. You reach agentoo over Tailscale, at a MagicDNS name, with an HTTPS certificate from Tailscale once HTTPS is enabled for your tailnet. The only port open to the internet is Tailscale’s WireGuard port, 41641/udp; SSH moves onto the tailnet once Tailscale is connected. If you want your own domain, the installer can get a Let’s Encrypt certificate for it through Cloudflare DNS, and the site still answers only on the tailnet.',
  },
  {
    q: 'Where does my code go?',
    a: 'Your repositories are cloned onto your server and stay there. Agents run on that server as a non-root service account. What an agent reads is sent to Anthropic as part of its conversation with Claude, exactly as with Claude Code on a laptop. Nothing is sent to an agentoo service, because there is none: the only outside request agentoo makes on its own is an hourly check of the latest version number on GitHub.',
  },
  {
    q: 'How is it different from running Claude Code on my laptop?',
    a: 'It is the same agent, on a machine that keeps working when your laptop is closed. Sessions run in parallel, each on its own git worktree and branch; a team of agents splits planning, building and testing; and you can pick any session up from a browser or from Telegram. Automations start sessions on a schedule, every project gets a Docker page, and every session a code editor in the browser.',
  },
  {
    q: 'Can I use it from my phone?',
    a: 'Yes, in two ways. The web app adapts to phones and tablets, and the Telegram bot gives every session its own topic: write to it, send photos and files, watch the agent’s plan and steps live, stop a turn, and approve the Jira drafts it prepares. The bot polls Telegram outbound, so it opens no port on your server.',
  },
  {
    q: 'Which Claude models can it use?',
    a: 'The ones your Claude account can use through Claude Code. Each agent has a model, and a session can override it; the picker loads the real list of models available to you.',
  },
  {
    q: 'Can I change how the agents work?',
    a: 'Yes. Agents, skills and system prompts are Markdown in a shared library that you edit in the app, and any project can pick which ones it uses. Session learning reviews recent sessions and proposes changes to them as diffs, which you apply or reject.',
  },
  {
    q: 'Which git hosts and repositories does it work with?',
    a: 'Any git remote. For a private repository, generate an ed25519 deploy key in the app, add its public half to the repository, and pick the key when you add the project; a public repository can be cloned over https with no key at all. A project can also adopt a folder already on the server, or start as a new empty repository.',
  },
  {
    q: 'How do I update it?',
    a: 'Run the install command again: it updates the checkout and re-runs every step, skipping what is already in place. agentoo checks for a new release every hour and shows it in the notification bell and under System → Updates. Re-running restarts the services, so do it between turns; a turn cut short is recovered on the next start.',
  },
  {
    q: 'Can I read what the installer does before running it?',
    a: 'Yes, all of it is on GitHub. On a machine you care about, download bootstrap.sh, read it, and then run it. install.sh --dry-run prints what each step would do without changing anything, and every step is a standalone script you can run on its own.',
  },
]
