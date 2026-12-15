// `useMediaQuery` (shared/hooks/use-media-query.ts): a media query's answer,
// read during render so the very first paint is already right, and kept current
// as the viewport crosses it. Driven by happy-dom's `setViewport`, which is what
// its `matchMedia` answers from (see tests/shell.test.tsx).
//
//   - the first render has the right answer — no `undefined` frame, which is
//     what `useIsMobile` (use-mobile.ts) has and a layout that branches on the
//     answer cannot afford;
//   - crossing the breakpoint either way re-renders with the new answer;
//   - a different query is a different answer, and an unmounted hook has let go
//     of the one it was listening to.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useMediaQuery } from '../src/shared/hooks/use-media-query'

type HappyWindow = { happyDOM: { setViewport(v: { width: number; height: number }): void } }
const setViewport = (width: number, height = 800) =>
  (window as unknown as HappyWindow).happyDOM.setViewport({ width, height })

let container: HTMLDivElement
let root: Root
/** Every value the hook returned, render by render. */
let seen: boolean[] = []

function Probe({ query }: { query: string }) {
  const matches = useMediaQuery(query)
  seen.push(matches)
  return <span>{String(matches)}</span>
}

const WIDE = '(min-width: 1024px)'

beforeEach(() => {
  seen = []
  setViewport(1280)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
  setViewport(1024, 768)
})

/** Resizes, and waits for happy-dom to tell the listeners (it does so after the
 * current task, as a browser does). */
const resize = (width: number) =>
  act(async () => {
    setViewport(width)
    await new Promise((r) => setTimeout(r, 10))
  })

const mount = (query = WIDE) =>
  act(() => {
    root.render(<Probe query={query} />)
  })

test('the first render already has the right answer, wide', async () => {
  await mount()
  expect(seen[0]).toBe(true)
  expect(seen).not.toContain(undefined as unknown as boolean)
})

test('the first render already has the right answer, narrow — and nothing renders the wrong one first', async () => {
  setViewport(600)
  await mount()
  expect(seen[0]).toBe(false)
  expect(new Set(seen)).toEqual(new Set([false]))
})

test('the breakpoint itself is inside the query: 1023px is narrow, 1024px is wide', async () => {
  setViewport(1023)
  await mount()
  expect(container.textContent).toBe('false')
  await resize(1024)
  expect(container.textContent).toBe('true')
  await resize(1023)
  expect(container.textContent).toBe('false')
})

// Started narrow on purpose: happy-dom's MediaQueryList (as of 20.x) starts
// its own "last answer" as `false` whatever the query matches now, so the first
// resize out of a *matching* state is not reported. A browser reports it; the
// hook only has to listen, which both directions below show it does.
test('crossing the breakpoint re-renders with the new answer, both ways', async () => {
  setViewport(500)
  await mount()
  expect(container.textContent).toBe('false')

  await resize(1400)
  expect(container.textContent).toBe('true')

  await resize(500)
  expect(container.textContent).toBe('false')

  await resize(1400)
  expect(container.textContent).toBe('true')
})

test('changing the query changes the answer', async () => {
  setViewport(900)
  await mount(WIDE)
  expect(container.textContent).toBe('false')
  await mount('(min-width: 800px)')
  expect(container.textContent).toBe('true')
})

test('an unmounted hook has let go: later changes render nothing', async () => {
  setViewport(500)
  await mount()
  const before = seen.length
  await act(async () => {
    root.unmount()
  })
  await resize(1400)
  expect(seen).toHaveLength(before)
  // `afterEach` unmounts this root again; give it a live one.
  root = createRoot(container)
})
