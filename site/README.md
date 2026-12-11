# site

agentoo's public website: a static [Astro](https://astro.build) site, published
to GitHub Pages by `.github/workflows/pages.yml` on every push to `main` that
touches it.

It is not part of the app. The installer never builds it, and a commit that
touches only `site/` (or `.github/`) does not bump `version.json`, so installed
servers are not told about a "new release" with nothing in it
(`scripts/bump-build.ts`).

## Develop

```
cd site
bun install
bun run dev        # http://localhost:4321/agentoo3/
bun run build      # static output in dist/
bun run preview    # serve dist/
bun run check      # astro check: types, including .astro files
bun run lint       # biome: .ts, .mjs, .json, .css
```

The pre-commit hook runs biome on staged site files. The pre-push hook runs
lint, `astro check` and a full build, but only when a push carries changes
under `site/`.

## Where the content comes from

Most of what the site states is read from the repository at build time, so
it cannot drift from the app:

| On the site | Source |
|---|---|
| Version, social cards, structured data | `version.json` |
| Changelog page, release count, latest release in the hero | `CHANGELOG.md` |
| The install guide's table of steps | the `STEPS` array in `install.sh` |
| `llms-full.txt` | `README.md`, the FAQ and recent releases |
| "N of M pull requests came from agentoo sessions" | git history (left off on a shallow clone) |

The rest is written by hand in `src/`. The FAQ (`src/lib/faq.ts`) and key facts
(`src/lib/facts.ts`) feed both the pages and the machine-readable files, so
each answer is written once.

The app mockups (`AppMockup.astro`, `PhoneMockup.astro`) are HTML, not
screenshots, and show invented demo data. Labels follow the app's own strings,
so update them when the UI's wording changes.

## No binaries in git

Every server clones this repository on install, so anything committed here is
weight every install carries forever. Favicons, app icons and the 1200×630
social cards are rendered during the build (`src/lib/render.ts`, satori +
resvg), and fonts come from npm. Keep it that way: no committed images, and no
video.

## Deploy

One-time, by a repository admin: **Settings → Pages → Build and deployment →
Source: GitHub Actions.** After that, every push to `main` that touches the
site deploys it, and **Actions → Website → Run workflow** deploys by hand.

The site is built against the address Pages reports (`actions/configure-pages`),
so it works at `https://tomasci.github.io/agentoo3/` and moves cleanly to a
custom domain.

### A custom domain (recommended)

On `github.io`, the site lives under `/agentoo3/`, and crawlers only read
`robots.txt` (and look for `llms.txt`) at the root of a host. So the ones the
build generates are ignored until the site has a domain of its own. The sitemap
still works if you submit it to Search Console by hand.

To move it:

1. Add the domain in **Settings → Pages → Custom domain**, and point DNS at
   GitHub Pages as its docs describe.
2. Re-run the workflow. Canonical URLs, the sitemap, `robots.txt`, `llms.txt`
   and the social cards all follow the new address; nothing in the code changes.
3. Update the website link at the top of the root `README.md` and in the
   repository's About box.

## SEO and answer engines

- Every page has a title, description, canonical URL, Open Graph and Twitter
  cards, and its own generated social image.
- Structured data (`src/lib/jsonld.ts`) describes agentoo as a
  `SoftwareApplication` with its `SoftwareSourceCode`, plus `FAQPage`, `HowTo`,
  `BreadcrumbList` and `TechArticle` nodes where they apply.
- `robots.txt` names AI crawlers explicitly and allows them. `llms.txt` and
  `llms-full.txt` follow [llmstxt.org](https://llmstxt.org).
- One definition sentence (`DEFINITION` in `src/lib/site.ts`) is used
  everywhere agentoo is defined, so answer engines quote it consistently.

After the first deploy: verify the site in Google Search Console and Bing
Webmaster Tools and submit `sitemap-index.xml`; set the repository's
description, website and topics in its About box; and upload
`dist/og/home.png` as the repository's social preview image.
