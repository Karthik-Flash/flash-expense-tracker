import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { HOME, parseHash, parentOf, stack, toHash, type View } from './view.ts'

test('view -> URL -> view keeps every part', () => {
  const views: View[] = [
    HOME,
    { ...HOME, month: '2026-10' },
    { ...HOME, path: ['category', 'food_drinks'], month: '2026-11' },
    { ...HOME, path: ['category', 'people', 'Rohit V'], month: '2026-11', txn: 1042 },
    { ...HOME, path: ['category', 'shopping', 'A/B Stores? #1 & 50%'] },
    { ...HOME, path: ['category', 'people', 'ramesh.k@okaxis'] },
    { ...HOME, tab: 'transactions', month: '2025-12', category: 'travel', label: 3, q: ' tea  stall+1 & co ', txn: 7 },
    { ...HOME, tab: 'transactions', q: 'Café ₹' },
    { ...HOME, tab: 'todo' },
    { ...HOME, tab: 'labels', path: ['12'], txn: 1001 },
    { ...HOME, tab: 'dev', path: ['logos'] },
  ]
  for (const view of views) {
    const hash = toHash(view)
    assert.deepEqual(parseHash(hash), view, hash)
    assert.equal(toHash(parseHash(hash)), hash)
  }
})

test('URL -> view -> URL cleans what it cannot use', () => {
  const cases: [string, string][] = [
    ['', '#/home'],
    ['#', '#/home'],
    ['#/', '#/home'],
    ['#/nowhere/x?m=2026-11', '#/home?m=2026-11'],
    ['#/home?m=2026-13&txn=abc&label=0', '#/home'],
    ['#/transactions?txn=-4&q=', '#/transactions'],
    ['#/home/category/bad%E0%A4', '#/home/category/bad%25E0%25A4'],
    ['#/labels/3?zzz=1', '#/labels/3'],
  ]
  for (const [hash, clean] of cases) assert.equal(toHash(parseHash(hash)), clean, hash)
})

test('Back closes the sheet, then the detail, then reaches the tab root', () => {
  const deep = parseHash('#/home/category/people/Rohit%20V?m=2026-10&txn=1042')
  assert.deepEqual(stack(deep).map(toHash), [
    '#/home?m=2026-10',
    '#/home/category/people?m=2026-10',
    '#/home/category/people/Rohit%20V?m=2026-10',
    '#/home/category/people/Rohit%20V?m=2026-10&txn=1042',
  ])
  assert.deepEqual(stack(parseHash('#/labels/2?txn=5')).map(toHash), ['#/labels', '#/labels/2', '#/labels/2?txn=5'])
  const filtered = parseHash('#/transactions?cat=travel&q=ira&txn=9')
  assert.equal(toHash(parentOf(filtered)!), '#/transactions?cat=travel&q=ira')
  assert.equal(parentOf(parseHash('#/transactions?cat=travel')), null)
  assert.equal(parentOf(parseHash('#/dev/logos')), null)
})

test('app-wide sheets live in the URL and close first on Back', () => {
  const speed = parseHash('#/home?m=2026-11&speed')
  assert.equal(speed.sheet, 'speed')
  assert.equal(toHash(speed), '#/home?m=2026-11&speed')
  assert.equal(toHash(parentOf(speed)!), '#/home?m=2026-11')
  assert.equal(toHash(parseHash('#/home?speed')), '#/home?speed')
  assert.equal(parseHash('#/todo?unsaved').sheet, 'unsaved')
  assert.equal(parseHash('#/todo?nothing').sheet, null)
  assert.deepEqual(stack(parseHash('#/transactions?txn=9&unsaved')).map(toHash), ['#/transactions', '#/transactions?txn=9', '#/transactions?txn=9&unsaved'])
})

test('4E: one person\'s payments and the person sheet live in the URL; Back steps out', () => {
  const pay: View = { ...HOME, tab: 'transactions', who: 'p_12' }
  const sheet: View = { ...HOME, tab: 'todo', person: 's_ab12', act: 'join' }
  for (const view of [pay, sheet, { ...pay, txn: 7, person: 'p_12' }]) assert.deepEqual(parseHash(toHash(view)), view)
  assert.equal(toHash(sheet), '#/todo?person=s_ab12&do=join')
  assert.equal(toHash(parseHash('#/todo?do=join')), '#/todo') // a step needs its person
  assert.equal(toHash(parseHash('#/todo?person=p_1&do=delete')), '#/todo?person=p_1')
  // The person sheet closes first, then the transaction, then the filter.
  assert.deepEqual(
    stack({ ...pay, txn: 7, person: 'p_12', act: 'name' }).map(toHash),
    ['#/transactions', '#/transactions?who=p_12', '#/transactions?txn=7&who=p_12', '#/transactions?txn=7&who=p_12&person=p_12&do=name'],
  )
  assert.deepEqual(parentOf(pay), { ...pay, who: null })
})

test('D-191: Transactions row click opens and closes TxnSheet cleanly without CSS containing-block trap', () => {
  // Opening a row from Transactions (plain, month-filtered, search/category/label-filtered, or person-filtered)
  const cases: View[] = [
    { ...HOME, tab: 'transactions', month: '2026-12' },
    { ...HOME, tab: 'transactions', month: '2026-12', category: 'food_drinks', label: 3, q: 'cafe' },
    { ...HOME, tab: 'transactions', who: 'p_9' },
  ]
  for (const base of cases) {
    const opened = parseHash(toHash({ ...base, txn: 42 }))
    assert.equal(opened.tab, 'transactions')
    assert.equal(opened.txn, 42)
    assert.deepEqual(parentOf(opened), base)
  }

  // Regression guard: Sheet portals to document.body and .flash-tab-in ends at transform: none with no will-change.
  const uiSrc = readFileSync(new URL('./ui.tsx', import.meta.url), 'utf8')
  assert.match(uiSrc, /createPortal\(overlay,\s*document\.body\)/)
  const cssSrc = readFileSync(new URL('./index.css', import.meta.url), 'utf8')
  const tabKeyframes = cssSrc.match(/@keyframes flash-tab-in\s*\{[\s\S]*?\n\}/)?.[0] ?? ''
  assert.match(tabKeyframes, /to\s*\{[\s\S]*?transform:\s*none;/)
  const tabRule = cssSrc.match(/\.flash-tab-in\s*\{[\s\S]*?\}/)?.[0] ?? ''
  assert.doesNotMatch(tabRule, /will-change:/)
})
