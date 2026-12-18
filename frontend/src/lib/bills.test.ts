import assert from 'node:assert/strict'
import test from 'node:test'

import type { Attachment } from '../api/types.ts'
import { addDaysIso, addMonthsIso, daysUntil, formatCountdown, isActiveWarranty, isExpiringSoon, requestBillAddFocus, takeBillAddFocus, todoExpiringBills } from './bills.ts'

function att(partial: Partial<Attachment> & { id: number }): Attachment {
  return {
    id: partial.id,
    transaction_id: partial.transaction_id ?? 100 + partial.id,
    label: partial.label ?? 'Invoice',
    merchant_note: partial.merchant_note ?? 'Test Item',
    return_until_date: partial.return_until_date ?? null,
    warranty_until_date: partial.warranty_until_date ?? null,
    has_file: partial.has_file ?? false,
    mime_type: partial.mime_type ?? null,
    size_bytes: partial.size_bytes ?? null,
    created_at: null,
    updated_at: null,
  }
}

test('addDaysIso and addMonthsIso compute exact calendar deadlines', () => {
  assert.equal(addDaysIso('2026-12-18', 7), '2026-12-25')
  assert.equal(addDaysIso('2026-12-25', 10), '2027-01-04')
  assert.equal(addMonthsIso('2026-12-18', 12), '2027-12-18')
  assert.equal(addMonthsIso('2026-01-31', 1), '2026-02-28')
})

test('formatCountdown renders urgent return and warranty pills cleanly', () => {
  assert.deepEqual(formatCountdown(0, 'return'), { text: 'Return ends today', urgent: true, expired: false })
  assert.deepEqual(formatCountdown(3, 'return'), { text: 'Return ends in 3d', urgent: true, expired: false })
  assert.deepEqual(formatCountdown(-1, 'return'), { text: 'Return ended', urgent: false, expired: true })
  assert.deepEqual(formatCountdown(10, 'warranty'), { text: 'Warranty · 10d left', urgent: true, expired: false })
  assert.deepEqual(formatCountdown(330, 'warranty'), { text: 'Warranty · 11 mo left', urgent: false, expired: false })
})

test('isExpiringSoon, isActiveWarranty, and todoExpiringBills filter and sort soonest first', () => {
  const today = '2026-12-18'
  const items = [
    att({ id: 1, return_until_date: '2026-12-21', warranty_until_date: '2027-12-18' }), // return 3d
    att({ id: 2, warranty_until_date: '2026-12-28' }), // warranty 10d
    att({ id: 3, return_until_date: '2026-12-19' }), // return 1d
    att({ id: 4, warranty_until_date: '2027-06-18' }), // active, not soon
    att({ id: 5, return_until_date: '2026-12-10', warranty_until_date: '2026-12-15' }), // expired
  ]
  assert.equal(daysUntil('2026-12-21', today), 3)
  assert.equal(isExpiringSoon(items[0], today), true)
  assert.equal(isExpiringSoon(items[1], today), true)
  assert.equal(isExpiringSoon(items[3], today), false)
  assert.equal(isActiveWarranty(items[3], today), true)
  assert.equal(isActiveWarranty(items[4], today), false)

  const due = todoExpiringBills(items, today, new Set([3]))
  assert.deepEqual(
    due.map((d) => [d.attachment.id, d.kind, d.daysLeft]),
    [
      [1, 'return', 3],
      [2, 'warranty', 10],
    ],
  )
})

test('requestBillAddFocus is consumed once by takeBillAddFocus', () => {
  assert.equal(takeBillAddFocus(), false)
  requestBillAddFocus()
  assert.equal(takeBillAddFocus(), true)
  assert.equal(takeBillAddFocus(), false)
})
