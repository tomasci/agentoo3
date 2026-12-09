import { readFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import { plugin } from 'bun'
import { mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import {
  mergeChangelogMarkdown,
  parseChangelogMarkdown,
} from '../src/features/whats-new/model/changelog-markdown'

// React's `act` only exists in its development build, and only runs when the
// environment declares itself a test one. Set before anything imports React —
// and set unconditionally, because this host runs with NODE_ENV=production,
// under which React's entry point exports no `act` at all.
process.env.NODE_ENV = 'development'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// A DOM, so the shell can be mounted and clicked rather than only rendered to a
// string: the tab rules live in effects, and effects do not run in SSR.
//
// `navigation.disableChildFrameNavigation` — features/editor's dashboard used
// to be this app's first real `<iframe src>` (it opens the whole editor as
// its own browser tab now, with no iframe left anywhere in the app — see
// editor-launcher.tsx), and without this happy-dom actually tries to fetch
// and navigate a rendered one, firing real requests against whatever is
// listening on localhost (or hanging waiting for one) from every test that
// happens to render one, not just that feature's own. Left in place as a
// guard for whichever feature adds the next one.
GlobalRegistrator.register({
  url: 'http://localhost/',
  settings: { navigation: { disableChildFrameNavigation: true } },
})

// TanStack Router ships a per-runtime `isServer`, and its export map answers
// the "bun" condition with the *server* build. That build skips `Transitioner`,
// the component that initialises the router for a live DOM, so the first layout
// effect throws on `router._rendered`. A bare specifier cannot be re-pointed
// from a runtime plugin, but the file it resolves to can be replaced with the
// browser's answer — which is what a real browser and Vite both get.
plugin({
  name: 'tanstack-isserver-browser',
  setup(build) {
    build.onLoad({ filter: /router-core[\\/]dist[\\/]esm[\\/]isServer[\\/]server\.js$/ }, () => ({
      contents: 'export const isServer = false\nexport const loadServerRoute = undefined\n',
      loader: 'js',
    }))
  },
})

// __CHANGELOG__ is normally substituted by vite.config.ts's `define` at
// config-load time (see that file, and features/whats-new/model/changelog.ts) —
// `bun test` never runs vite at all, so this preload parses the same two
// repo-root files with the same parser and sets the same global, before any
// test file can import model/changelog.ts. Component tests render the real
// changelog this way, the same way they see the real `en`/`ru` i18n bundles.
const changelogEnPath = fileURLToPath(new URL('../../CHANGELOG.md', import.meta.url))
const changelogRuPath = fileURLToPath(new URL('../../CHANGELOG.ru.md', import.meta.url))
const changelogEn = parseChangelogMarkdown(
  readFileSync(changelogEnPath, 'utf8'),
  'en',
  'CHANGELOG.md',
)
const changelogRu = parseChangelogMarkdown(
  readFileSync(changelogRuPath, 'utf8'),
  'ru',
  'CHANGELOG.ru.md',
)
;(globalThis as { __CHANGELOG__?: unknown }).__CHANGELOG__ = mergeChangelogMarkdown(
  changelogEn,
  changelogRu,
  'CHANGELOG.md',
  'CHANGELOG.ru.md',
)

// __README__ is the same story as __CHANGELOG__ above: vite.config.ts's
// `define` bakes the repo root's README.md into the bundle, `bun test` never
// runs vite, so the same file is read here and set as the same global. The
// update drawer's tests render the real README, not a fixture.
;(globalThis as { __README__?: string }).__README__ = readFileSync(
  fileURLToPath(new URL('../../README.md', import.meta.url)),
  'utf8',
)

// Jira, for every test that mounts a page which asks about it without being
// about it: the session page reads the project's Jira to decide what its `+`
// button does, and the project Settings page now carries a Jira card. Left
// unmocked those requests go out to whatever answers on localhost (a 404 here,
// a refused connection elsewhere) and print a console error, which the tests
// that count console errors rightly fail on. The default answer is the common
// one — nothing configured — and a test that is about Jira replaces it for its
// own file with `mockModule` (tests/mock-module.ts), which puts this one back
// afterwards.
mock.module('@/shared/api/generated/clients/getProjectJira', () => ({
  getProjectJira: async () => ({
    data: { connectionId: null, connection: null, projectKeys: [], defaultJql: null },
  }),
}))
mock.module('@/shared/api/generated/clients/listJiraConnections', () => ({
  listJiraConnections: async () => ({ data: { connections: [] } }),
}))
