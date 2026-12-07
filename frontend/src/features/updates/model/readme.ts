// __README__ only exists once esbuild's `define` (vite.config.ts) has
// substituted it for the text of the repo root's README.md — true for both
// `vite dev` and `vite build`, but not for `bun test`, which runs this file
// unbundled. `typeof` is the one operator JS lets you apply to an undeclared
// identifier without throwing, so the fallback only ever executes in that
// case — tests/setup.ts seeds `globalThis.__README__` from the same file, so
// a real test run renders the real README. Mirrors env.ts's guard on
// __APP_VERSION__, for the same reason.
export const readme = typeof __README__ === 'string' ? __README__ : ''
