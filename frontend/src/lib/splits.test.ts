import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildFriendNudgeText,
  buildGroupWhatsAppText,
  buildPayUrl,
  buildUpiUri,
  equalSplitPaise,
  formatUpiAmount,
  isValidVpa,
} from './splits.ts'

test('equalSplitPaise distributes exact integer paise remainder', () => {
  assert.deepEqual(equalSplitPaise(10_000, 3), [3334, 3333, 3333])
  assert.deepEqual(equalSplitPaise(100_000, 5), [20_000, 20_000, 20_000, 20_000, 20_000])
  assert.deepEqual(equalSplitPaise(1_001, 3), [334, 334, 333])
  assert.deepEqual(equalSplitPaise(0, 2), [])
})

test('formatUpiAmount formats whole rupees cleanly and preserves paise', () => {
  assert.equal(formatUpiAmount(20_000), '200')
  assert.equal(formatUpiAmount(20_050), '200.50')
  assert.equal(formatUpiAmount(5), '0.05')
})

test('VPA validation and compact /pay + upi://pay URL builders', () => {
  assert.equal(isValidVpa('test.owner@okhdfcbank'), true)
  assert.equal(isValidVpa('bad-vpa'), false)
  assert.equal(isValidVpa('javascript:alert(1)@x'), false)

  const url = buildPayUrl({ vpa: 'Test@okaxis', amountPaise: 20_000, name: 'Test Owner', note: 'Dinner' })
  assert.equal(url, 'https://flash-expense-tracker.vercel.app/pay?pa=test%40okaxis&am=200&pn=Test+Owner&tn=Dinner')

  const uri = buildUpiUri({ vpa: 'Test@okaxis', amountPaise: 20_050, name: 'Test Owner', note: 'Dinner' })
  assert.equal(uri, 'upi://pay?pa=test%40okaxis&pn=Test+Owner&am=200.50&cu=INR&tn=Dinner')
})

test('WhatsApp group breakdown and friend nudge stay concise and include /pay link', () => {
  const group = buildGroupWhatsAppText({
    title: 'Team dinner',
    totalPaise: 100_000,
    ownerSharePaise: 20_000,
    shares: [
      { participant_name: 'Friend A', share_paise: 20_000, pending_paise: 20_000, status: 'pending' },
      { participant_name: 'Friend B', share_paise: 20_000, pending_paise: 0, status: 'settled' },
    ],
    vpa: 'test@okaxis',
    ownerName: 'Test Owner',
  })
  assert.match(group, /\*Team dinner\*/)
  assert.match(group, /Friend A: ₹200/)
  assert.match(group, /Friend B: ₹200 \(settled\)/)
  assert.match(group, /https:\/\/flash-expense-tracker\.vercel\.app\/pay\?pa=test%40okaxis&am=200/)

  const nudge = buildFriendNudgeText({
    title: 'Team dinner',
    friendName: 'Friend A',
    pendingPaise: 20_000,
    vpa: 'test@okaxis',
    ownerName: 'Test Owner',
  })
  assert.match(nudge, /Hey Friend A/)
  assert.match(nudge, /₹200/)
  assert.match(nudge, /\/pay\?pa=test%40okaxis&am=200/)
})
