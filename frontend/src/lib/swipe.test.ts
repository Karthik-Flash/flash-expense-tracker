import assert from 'node:assert/strict'
import test from 'node:test'

import { decideSwipe } from './swipe.ts'

test('swipe left advances through the 4 tabs and stops at To-do', () => {
  const base = { atRoot: true, modalOpen: false, startX: 200, viewportWidth: 384, dy: 8 }
  assert.deepEqual(decideSwipe({ ...base, tab: 'home', dx: -80 }), { kind: 'tab', tab: 'transactions' })
  assert.deepEqual(decideSwipe({ ...base, tab: 'transactions', dx: -80 }), { kind: 'tab', tab: 'insights' })
  assert.deepEqual(decideSwipe({ ...base, tab: 'insights', dx: -80 }), { kind: 'tab', tab: 'todo' })
  assert.deepEqual(decideSwipe({ ...base, tab: 'todo', dx: -80 }), { kind: 'none' })
})

test('swipe right steps back through tabs and opens Left Drawer on Home', () => {
  const base = { atRoot: true, modalOpen: false, startX: 140, viewportWidth: 384, dy: -6 }
  assert.deepEqual(decideSwipe({ ...base, tab: 'todo', dx: 80 }), { kind: 'tab', tab: 'insights' })
  assert.deepEqual(decideSwipe({ ...base, tab: 'insights', dx: 80 }), { kind: 'tab', tab: 'transactions' })
  assert.deepEqual(decideSwipe({ ...base, tab: 'transactions', dx: 80 }), { kind: 'tab', tab: 'home' })
  assert.deepEqual(decideSwipe({ ...base, tab: 'home', dx: 80 }), { kind: 'drawer' })
})

test('outer 28px Android Predictive Back edge zone, diagonal drags, and modals are ignored', () => {
  const base = { tab: 'home', atRoot: true, modalOpen: false, viewportWidth: 384 }
  assert.deepEqual(decideSwipe({ ...base, startX: 18, dx: 90, dy: 0 }), { kind: 'none' })
  assert.deepEqual(decideSwipe({ ...base, startX: 365, dx: -90, dy: 0 }), { kind: 'none' })
  assert.deepEqual(decideSwipe({ ...base, startX: 160, dx: 70, dy: 60 }), { kind: 'none' })
  assert.deepEqual(decideSwipe({ ...base, startX: 160, dx: 80, dy: 0, modalOpen: true }), { kind: 'none' })
  assert.deepEqual(decideSwipe({ ...base, startX: 160, dx: 80, dy: 0, atRoot: false }), { kind: 'none' })
})
