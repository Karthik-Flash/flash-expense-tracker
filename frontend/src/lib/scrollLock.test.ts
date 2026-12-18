import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { currentScrollY, forceScrollTopOnUnlock, isScrollLocked, lockScroll } from './scrollLock.ts'

const origWindow = globalThis.window
const origDocument = globalThis.document

function mockDom(initialY: number) {
  const style: Record<string, string> = {}
  const scrolled: ScrollToOptions[] = []
  let y = initialY
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { body: { style } },
  })
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      get scrollY() {
        return y
      },
      set scrollY(v: number) {
        y = v
      },
      scrollTo(opts: ScrollToOptions) {
        scrolled.push(opts)
        if (typeof opts.top === 'number') y = opts.top
      },
    },
  })
  return { style, scrolled, setY: (v: number) => { y = v } }
}

afterEach(() => {
  if (origWindow === undefined) delete (globalThis as { window?: unknown }).window
  else Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow })
  if (origDocument === undefined) delete (globalThis as { document?: unknown }).document
  else Object.defineProperty(globalThis, 'document', { configurable: true, value: origDocument })
})

test('lockScroll is reference-counted, idempotent, and restores saved scrollY', () => {
  const { style, scrolled, setY } = mockDom(420)
  assert.equal(isScrollLocked(), false)

  const release1 = lockScroll()
  setY(0) // browser resets scrollY when body becomes position: fixed
  assert.equal(isScrollLocked(), true)
  assert.equal(style.position, 'fixed')
  assert.equal(style.top, '-420px')
  assert.equal(currentScrollY(), 420)

  const release2 = lockScroll()
  release1()
  release1() // idempotent
  assert.equal(isScrollLocked(), true)
  assert.equal(style.position, 'fixed')

  release2()
  assert.equal(isScrollLocked(), false)
  assert.equal(style.position, '')
  assert.deepEqual(scrolled, [{ top: 420, behavior: 'instant' }])
})

test('forceScrollTopOnUnlock overrides restore target to top: 0 on final unlock', () => {
  const { scrolled, setY } = mockDom(680)
  const release = lockScroll()
  setY(0)
  forceScrollTopOnUnlock()
  release()
  assert.deepEqual(scrolled, [{ top: 0, behavior: 'instant' }])
})
