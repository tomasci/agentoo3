// schema.org structured data, emitted as one @graph per page. The site-wide
// nodes (the software, its source, the site and its author) are on every page,
// linked by @id, so a crawler that lands anywhere gets the same entity.
import { FIRST, LATEST } from './changelog'
import {
  AUTHOR,
  absolute,
  DEFINITION,
  INSTALL_COMMAND,
  LICENSE,
  NAME,
  REPO,
  REPO_URL,
  TAGLINE,
  VERSION,
} from './site'

export type JsonLdNode = Record<string, unknown>

export const FEATURES = [
  'One-command install on a bare Ubuntu 22.04+ server (x86_64 and aarch64)',
  'A team of Claude Code agents: orchestrator, architect, planner, backend and frontend developers, tester',
  'Parallel sessions, each on its own git worktree and branch',
  'Auto, Code and Talk modes per message',
  'Web app that works on phones, plus a Telegram bot with a topic per session',
  'Jira Cloud: attach tasks, and approve the drafts the agent prepares',
  'Scheduled automations, an ideas canvas and session learning',
  'Per-session code editor in the browser, and per-project Docker pages',
  'Private by default over Tailscale: only WireGuard is reachable from the internet',
  'Daily PostgreSQL backups',
]

export function id(site: URL | undefined, fragment: string): string {
  return `${absolute('/', site)}#${fragment}`
}

export function graph(site: URL | undefined, pageNodes: JsonLdNode[]) {
  const home = absolute('/', site)
  const author = {
    '@type': 'Person',
    '@id': id(site, 'author'),
    name: AUTHOR.name,
    url: AUTHOR.url,
  }
  const website = {
    '@type': 'WebSite',
    '@id': id(site, 'website'),
    url: home,
    name: NAME,
    description: TAGLINE,
    inLanguage: 'en',
    publisher: { '@id': author['@id'] },
  }
  const software = {
    '@type': 'SoftwareApplication',
    '@id': id(site, 'software'),
    name: NAME,
    alternateName: 'agentoo3',
    description: DEFINITION,
    url: home,
    applicationCategory: 'DeveloperApplication',
    applicationSubCategory: 'AI coding agent',
    operatingSystem: 'Ubuntu 22.04 or later (x86_64, aarch64)',
    memoryRequirements: '4 GB RAM recommended',
    softwareVersion: VERSION,
    datePublished: FIRST.date,
    dateModified: LATEST.date,
    downloadUrl: `https://raw.githubusercontent.com/${REPO}/main/bootstrap.sh`,
    installUrl: absolute('/install/', site),
    releaseNotes: absolute('/changelog/', site),
    softwareRequirements: 'A Claude subscription or an Anthropic API key',
    featureList: FEATURES,
    image: absolute('/og/home.png', site),
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    license: LICENSE.url,
    author: { '@id': author['@id'] },
    sameAs: [REPO_URL],
    potentialAction: {
      '@type': 'InstallAction',
      name: 'Install agentoo',
      description: `Run on a fresh Ubuntu server: ${INSTALL_COMMAND}`,
      target: absolute('/install/', site),
    },
  }
  const source = {
    '@type': 'SoftwareSourceCode',
    '@id': id(site, 'source'),
    name: `${NAME} source code`,
    codeRepository: REPO_URL,
    programmingLanguage: ['TypeScript', 'Bash'],
    runtimePlatform: 'Bun',
    license: LICENSE.url,
    targetProduct: { '@id': software['@id'] },
    author: { '@id': author['@id'] },
  }
  return {
    '@context': 'https://schema.org',
    '@graph': [website, software, source, author, ...pageNodes],
  }
}

export function webPage(
  site: URL | undefined,
  path: string,
  name: string,
  description: string,
  extra: JsonLdNode = {},
): JsonLdNode {
  const url = absolute(path, site)
  return {
    '@type': 'WebPage',
    '@id': `${url}#webpage`,
    url,
    name,
    headline: name,
    description,
    inLanguage: 'en',
    isPartOf: { '@id': id(site, 'website') },
    about: { '@id': id(site, 'software') },
    dateModified: LATEST.date,
    ...extra,
  }
}

export function breadcrumbs(
  site: URL | undefined,
  trail: { name: string; path: string }[],
): JsonLdNode {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: [{ name: 'Home', path: '/' }, ...trail].map((crumb, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: crumb.name,
      item: absolute(crumb.path, site),
    })),
  }
}

export function faqPage(
  site: URL | undefined,
  path: string,
  items: { q: string; a: string }[],
): JsonLdNode {
  return {
    '@type': 'FAQPage',
    '@id': `${absolute(path, site)}#faq`,
    mainEntity: items.map((item) => ({
      '@type': 'Question',
      name: item.q,
      acceptedAnswer: { '@type': 'Answer', text: item.a },
    })),
  }
}
