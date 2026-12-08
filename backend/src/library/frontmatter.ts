// The one place library markdown is split into frontmatter and body, and put
// back together. Everything that reads or writes an agent, a skill or a prompt
// file goes through here, never through `gray-matter` directly.
//
// Why: gray-matter keeps a cache keyed on the file's text, and fills it
// *before* it parses. A file with malformed YAML therefore throws once, on the
// first read, and on every later read of the same text returns the cached,
// half-built result instead of throwing again: no data, and the whole raw
// file, frontmatter included, as the body. A skill with a broken SKILL.md was
// skipped on the first listing and then listed with an empty description and
// its YAML as its body; a prompt file with a broken header handed the model its
// own frontmatter as the instruction. The cache also grows with every distinct
// file ever read, and hands out a shared `data` object.
//
// gray-matter reads and writes the cache only when it is called without an
// options argument (4.0.3, index.js: `if (!options)`), so an options object,
// even an empty one, bypasses it. That is the whole fix, and it is held by
// tests/library-frontmatter-cache.test.ts, which would fail the day a gray-matter
// upgrade changes it. A fresh object per call, since gray-matter is free to
// treat what it is handed as its own.

import matter from 'gray-matter'

/** Frontmatter and body of `raw`. Throws on malformed frontmatter, every time. */
export function parseFrontmatter(raw: string) {
  return matter(raw, {})
}

/** `body` with `data` as its frontmatter. */
export function stringifyFrontmatter(body: string, data: Record<string, unknown>): string {
  return matter.stringify(body, data, {})
}
