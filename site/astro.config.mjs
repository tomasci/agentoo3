import sitemap from '@astrojs/sitemap'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'astro/config'

// The full public address, path included. The Pages workflow passes the address
// actions/configure-pages reports, so pointing a custom domain at the site in the
// repo's Pages settings moves canonical URLs, the sitemap and social cards along
// with it on the next deploy, without a code change. The default is what Pages
// serves this repository at before any domain is set.
const siteUrl = new URL(process.env.SITE_URL || 'https://tomasci.github.io/agentoo3/')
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
