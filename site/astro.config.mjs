import sitemap from '@astrojs/sitemap'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'astro/config'

// The full public address, path included. The Pages workflow passes the address
// actions/configure-pages reports, which is the custom domain set in the repo's
// Pages settings, so changing it there moves canonical URLs, the sitemap and
// social cards with it on the next deploy. The default only matters for local
// and pre-push builds, and matches what is deployed.
const siteUrl = new URL(process.env.SITE_URL || 'https://agentoo-ai.skyparadise.org/')
const base = siteUrl.pathname.replace(/\/+$/, '') || '/'

export default defineConfig({
  site: siteUrl.origin,
  base,
  // Pages serves every page as a directory, so URLs end in a slash; saying so
  // keeps the sitemap and canonical links to one form per page.
  trailingSlash: 'always',
  // Astro 7 defaults to JSX whitespace rules, which drop the space between a
  // line of text and an inline tag on the next line ("so<strong>"). These
  // templates are written as HTML, so collapse whitespace the way HTML does.
  compressHTML: true,
  build: { format: 'directory' },
  integrations: [
    sitemap({
      filter: (page) => !page.includes('/404'),
    }),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
})
