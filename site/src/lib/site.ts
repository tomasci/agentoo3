import versionJson from '../../../version.json'

export const NAME = 'agentoo'

export const REPO = 'tomasci/agentoo3'
export const REPO_URL = `https://github.com/${REPO}`
export const AUTHOR = { name: 'tomasci', url: 'https://github.com/tomasci' }

// Source-available, not open source: the Sustainable Use License allows any
// internal business, personal or non-commercial use, and free non-commercial
// redistribution, but not selling it. Never call agentoo "open source" on the
// site; the OSI definition requires allowing commercial redistribution.
export const LICENSE = {
  name: 'Sustainable Use License 1.0',
  short: 'Sustainable Use License',
  url: `${REPO_URL}/blob/main/LICENSE.md`,
}

const RAW = `https://raw.githubusercontent.com/${REPO}/main`

export const INSTALL_COMMAND = `sudo bash -c "$(curl -fsSL ${RAW}/bootstrap.sh)"`
// The read-first form the README recommends on a machine you care about.
export const INSTALL_READ_FIRST = [
  `curl -fsSLO ${RAW}/bootstrap.sh`,
  'less bootstrap.sh',
  'sudo bash bootstrap.sh',
]

export const TAGLINE = 'Your own AI engineering team, on your own server.'

// The one sentence an answer engine should be able to lift verbatim. Every page
// that defines agentoo uses this wording, so the definition stays consistent
// wherever it is quoted from.
export const DEFINITION =
  'agentoo is a self-hosted system that installs onto a bare Ubuntu server with one command and runs a team of Claude Code agents there: each session works on its own git worktree, and you drive it from a web app or Telegram, privately over Tailscale.'

export const DESCRIPTION =
  'Self-hosted AI coding agents on your own server. One command installs a team of Claude Code agents on Ubuntu, with a web app and Telegram, private over Tailscale.'

function parseVersion(value: unknown): string {
  const v = value as Record<string, unknown>
  const parts = [v.major, v.minor, v.build]
  if (!parts.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0)) {
    throw new Error('version.json: expected non-negative integers major, minor, build')
  }
  return parts.join('.')
}

export const VERSION = parseVersion(versionJson)

const BASE = import.meta.env.BASE_URL.replace(/\/+$/, '')

/** A site-relative path ('/install/') with the deploy base prepended. */
export function href(path: string): string {
  if (!path.startsWith('/')) throw new Error(`href() wants a path starting with "/": ${path}`)
  return `${BASE}${path}`
}

/** The absolute URL of a site-relative path, for canonical links and structured data. */
export function absolute(path: string, site: URL | undefined): string {
  if (!site) throw new Error('`site` is not configured, so absolute URLs cannot be built')
  return new URL(href(path), site).toString()
}

export const NAV = [
  { label: 'Features', path: '/#features' },
  { label: 'How it works', path: '/#how-it-works' },
  { label: 'Security', path: '/security/' },
  { label: 'Telegram', path: '/telegram/' },
  { label: 'Changelog', path: '/changelog/' },
] as const
