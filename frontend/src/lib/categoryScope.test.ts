import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { Txn } from '../api/types.ts'
import { computeCategoryImpact } from './categoryScope.ts'

const mkTxn = (id: number, over: Partial<Txn> = {}): Txn => ({
  id,
  time_utc: '2026-12-10T10:00:00Z',
  amount_paise: 10_000,
  direction: 'debit',
  display_name: 'Test Friend A',
  person_id: 'p_7',
  role: 'spend',
  role_basis: 'engine',
  category: 'people',
  category_name: 'People',
  category_basis: 'engine',
  label: null,
  ...over,
})

test('D-193: mixed-category payee selects safe_first layout and computes exact older/upcoming split & totals', () => {
  const target = mkTxn(10, { time_utc: '2026-12-10T10:00:00Z', amount_paise: 50_000, category: 'people', category_name: 'People' })
  const all: Txn[] = [
    target,
    mkTxn(1, { time_utc: '2026-12-01T10:00:00Z', amount_paise: 25_000, category: 'food_drinks', category_name: 'Food & Drinks' }),
    mkTxn(2, { time_utc: '2026-12-05T10:00:00Z', amount_paise: 40_000, category: 'travel', category_name: 'Travel' }),
    mkTxn(3, { time_utc: '2026-12-08T10:00:00Z', amount_paise: 15_000, category: 'food_drinks', category_name: 'Food & Drinks' }),
    // Newer payment (covered by `future`)
    mkTxn(11, { time_utc: '2026-12-12T10:00:00Z', amount_paise: 20_000, category: 'people', category_name: 'People', display_name: 'Different Alias Same Person' }),
    // Non-spending rows must be excluded from spending impact
    mkTxn(12, { direction: 'credit', role: 'payback', amount_paise: 99_900 }),
    mkTxn(13, { role: 'ignored', amount_paise: 99_900 }),
    mkTxn(14, { role: 'duplicate', amount_paise: 99_900 }),
    // Different person must be excluded
    mkTxn(15, { person_id: 'p_8', display_name: 'Other Person', amount_paise: 77_000 }),
  ]

  const impact = computeCategoryImpact(target, all, 'rent_hostel')
  assert.equal(impact.others.length, 4)
  assert.equal(impact.totalCount, 5)
  assert.equal(impact.olderOthers.length, 3)
  assert.equal(impact.upcomingOthers.length, 1)
  assert.equal(impact.othersTotalPaise, 100_000)
  assert.deepEqual(impact.existingCategories, ['Food & Drinks', 'People', 'Travel'])
  assert.equal(impact.hasMixedCategories, true)
  assert.equal(impact.layout, 'safe_first')
  assert.equal(impact.changingCount, 4)
  assert.deepEqual(impact.sample.map((x) => x.id), [11, 3, 2, 1]) // newest first
  assert.equal(impact.extraCount, 0)
})

test('D-193: fresh single-category payee uses rule_friendly layout and caps sample preview at 5', () => {
  const target = mkTxn(100, { person_id: null, display_name: 'Test Fresh Cafe', category: 'uncategorised', category_name: 'Uncategorised' })
  const others = Array.from({ length: 7 }, (_, i) =>
    mkTxn(i + 1, {
      person_id: null,
      display_name: 'test fresh cafe',
      time_utc: `2026-12-0${i + 1}T10:00:00Z`,
      amount_paise: 10_000,
      category: 'uncategorised',
      category_name: 'Uncategorised',
    }),
  )

  const impact = computeCategoryImpact(target, [target, ...others], 'food_drinks')
  assert.equal(impact.others.length, 7)
  assert.equal(impact.totalCount, 8)
  assert.equal(impact.othersTotalPaise, 70_000)
  assert.equal(impact.hasMixedCategories, false)
  assert.equal(impact.layout, 'rule_friendly')
  assert.equal(impact.sample.length, 5)
  assert.equal(impact.extraCount, 2)
  assert.equal(impact.sample[0].id, 7)
})
