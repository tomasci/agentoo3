// `pickAnchor` (session-page.tsx): which element an older-page prepend holds
// still. happy-dom does no layout, so each element's top is stubbed — what is
// under test is the choice, not the browser's measurements.

import { afterEach, expect, test } from 'bun:test'
import { pickAnchor } from '../src/features/sessions/components/session-page'

const real = Element.prototype.getBoundingClientRect
const tops = new Map<Element, number>()
const VIEWPORT = 500

afterEach(() => {
  Element.prototype.getBoundingClientRect = real
  tops.clear()
})

/** A scroller `VIEWPORT` px tall at the top of the page; every element placed
 *  with `at` reports that top (and a 40px height). */
function scrollerWith(children: HTMLElement[]): HTMLElement {
  const scroller = document.createElement('div')
  scroller.append(...children)
  tops.set(scroller, 0)
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const top = tops.get(this) ?? 0
    const bottom = this === scroller ? VIEWPORT : top + 40
    return { top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top } as DOMRect
  }
  return scroller
}

const at = <T extends HTMLElement>(el: T, top: number): T => {
  tops.set(el, top)
  return el
}

/** A top-level transcript row (transcript.tsx's wrapper). */
const topRow = (top: number, ...children: HTMLElement[]) => {
  const el = document.createElement('div')
  el.setAttribute('data-transcript-row', '')
  el.append(...children)
  return at(el, top)
}

/** A step of an open work block's trace (work-block.tsx). */
const step = (top: number) => {
  const el = document.createElement('li')
  el.setAttribute('data-transcript-anchor', '')
  return at(el, top)
}

test('inside an open work block, the lowest visible step is held, not the block around it', () => {
  const held = step(300)
  const list = document.createElement('ul')
  list.append(step(150), held, step(620))
  const scroller = scrollerWith([topRow(0), topRow(100, list), topRow(700)])

  const picked = pickAnchor(scroller)
  expect(picked?.el === held).toBe(true)
  expect(picked?.offset).toBe(300)
})

test('a top-level row below an open block, still in view, is held over the steps above it', () => {
  const list = document.createElement('ul')
  list.append(step(120), step(200))
  const answer = topRow(320)
  const scroller = scrollerWith([topRow(0), topRow(100, list), answer, topRow(900)])
  expect(pickAnchor(scroller)?.el === answer).toBe(true)
})

test('with every block closed, it is the lowest visible top-level row, as before', () => {
  const held = topRow(260)
  const scroller = scrollerWith([topRow(10), held, topRow(800)])
  expect(pickAnchor(scroller)?.el === held).toBe(true)
})

test('nothing in view means no anchor at all', () => {
  const scroller = scrollerWith([topRow(900)])
  expect(pickAnchor(scroller)).toBeNull()
})
