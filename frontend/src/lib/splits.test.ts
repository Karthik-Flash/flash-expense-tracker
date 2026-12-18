import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildFriendNudgeText,
  buildGroupWhatsAppText,
  buildPayUrl,
  buildUpiUri,
  cleanSplitTitle,
  equalSplitPaise,
  formatOwnerDisplayName,
  formatUpiAmount,
  isCleanHumanName,
  isValidVpa,
  rebalanceLockedShares,
  suggestSplitParticipants,
} from './splits.ts'

test('equalSplitPaise distributes exact integer paise remainder', () => {
  assert.deepEqual(equalSplitPaise(10_000, 3), [3334, 3333, 3333])
  assert.deepEqual(equalSplitPaise(100_000, 5), [20_000, 20_000, 20_000, 20_000, 20_000])
  assert.deepEqual(equalSplitPaise(1_001, 3), [334, 334, 333])
  assert.deepEqual(equalSplitPaise(0, 2), [])
})

test('rebalanceLockedShares preserves exact paise sum when one share is locked', () => {
  // Rs.1,000 among 4 people; friend 0 locks Rs.400 -> remaining Rs.600 splits 200 / 200 / 200
  const r1 = rebalanceLockedShares(
    100_000,
    { locked: false, paise: 0 },
    [
      { locked: true, paise: 40_000 },
      { locked: false, paise: 0 },
      { locked: false, paise: 0 },
    ],
  )
  assert.equal(r1.ownerPaise, 20_000)
  assert.deepEqual(r1.friendPaise, [40_000, 20_000, 20_000])
  assert.equal(r1.remainingPaise, 0)

  // Rs.100 among 3 people; friend 0 locks Rs.50 -> remaining Rs.50 splits 25 / 25
  // Rs.100.01 among 3; friend 0 locks Rs.50 -> 25.01 / 25.00
  const r2 = rebalanceLockedShares(
    10_001,
    { locked: false, paise: 0 },
    [
      { locked: true, paise: 5_000 },
      { locked: false, paise: 0 },
    ],
  )
  assert.equal(r2.ownerPaise, 2_501)
  assert.deepEqual(r2.friendPaise, [5_000, 2_500])
  assert.equal(r2.ownerPaise + r2.friendPaise[0] + r2.friendPaise[1], 10_001)
})

test('isCleanHumanName and suggestSplitParticipants strictly filter masked VPAs and phone junk', () => {
  assert.equal(isCleanHumanName('*0008@ybl'), false)
  assert.equal(isCleanHumanName('*1563@okaxis'), false)
  assert.equal(isCleanHumanName('alice@okhdfcbank'), false)
  assert.equal(isCleanHumanName('9876543210'), false)
  assert.equal(isCleanHumanName('Web Upi'), false)
  assert.equal(isCleanHumanName('Rahul Verma'), true)
  assert.equal(cleanSplitTitle(null, '*0008@ybl'), 'Bill split')
  assert.equal(cleanSplitTitle(null, 'Test Bistro'), 'Test Bistro')

  const suggestions = suggestSplitParticipants(
    [
      { key: 'p_1', name: '*0008@ybl', named: false, role: 'friend' },
      { key: 'p_2', name: 'alice@okaxis', named: false, role: 'friend' },
      { key: 'p_3', name: '9876543210', named: false, role: 'friend' },
      { key: 'p_4', name: 'Priya Sharma', named: true, role: 'friend' },
      { key: 'p_5', name: 'Aman Patel', named: true, role: null },
    ],
    [
      {
        shares: [
          {
            id: 1,
            party_id: 9,
            person_id: 'p_9',
            participant_name: 'Rahul Verma',
            share_paise: 10000,
            settled_paise: 0,
            pending_paise: 10000,
            settled_txn_id: null,
            status: 'pending',
          },
          {
            id: 2,
            party_id: null,
            person_id: null,
            participant_name: '*9999@ybl',
            share_paise: 10000,
            settled_paise: 0,
            pending_paise: 10000,
            settled_txn_id: null,
            status: 'pending',
          },
        ],
      },
    ],
  )
  assert.deepEqual(
    suggestions.map((s) => s.name),
    ['Rahul Verma', 'Priya Sharma', 'Aman Patel'],
  )
  assert.equal(suggestions[0].recent, true)
  assert.equal(suggestions[0].initial, 'R')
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

test('formatOwnerDisplayName title-cases owner profile name and falls back to Me', () => {
  assert.equal(formatOwnerDisplayName(['TEST OWNER']), 'Test Owner')
  assert.equal(formatOwnerDisplayName(['rahul verma']), 'Rahul Verma')
  assert.equal(formatOwnerDisplayName(['Aarav']), 'Aarav')
  assert.equal(formatOwnerDisplayName(['*0008@ybl', 'Priya Nair']), 'Priya Nair')
  assert.equal(formatOwnerDisplayName([]), 'Me')
  assert.equal(formatOwnerDisplayName(null), 'Me')
})

test('WhatsApp group breakdown card and friend DM use real owner name and clean /pay link', () => {
  const group = buildGroupWhatsAppText({
    title: 'Team dinner',
    totalPaise: 100_000,
    ownerSharePaise: 20_000,
    mode: 'equal',
    shares: [
      { participant_name: 'Rahul', share_paise: 20_000, pending_paise: 20_000, status: 'pending' },
      { participant_name: 'Priya', share_paise: 20_000, pending_paise: 0, status: 'settled' },
    ],
    vpa: 'test@okaxis',
    ownerName: 'TEST OWNER',
  })
  assert.match(group, /\*Team dinner\* — ₹1,000/)
  assert.match(group, /Split equally \(3 people · ₹200 each\)/)
  assert.match(group, /• Test Owner — ₹200 ✅/)
  assert.match(group, /• Priya — ₹200 ✅/)
  assert.match(group, /• Rahul — ₹200$|^• Rahul — ₹200\n/m)
  assert.match(group, /Pay via UPI: https:\/\/flash-expense-tracker\.vercel\.app\/pay\?pa=test%40okaxis&am=200&pn=Test\+Owner/)
  assert.match(group, /UPI ID: test@okaxis/)

  const nudge = buildFriendNudgeText({
    title: 'Team dinner',
    friendName: 'Rahul',
    pendingPaise: 20_000,
    vpa: 'test@okaxis',
    ownerName: 'TEST OWNER',
  })
  assert.match(nudge, /Hi Rahul! Your share for \*Team dinner\* is ₹200\./)
  assert.match(nudge, /Pay via UPI: https:\/\/flash-expense-tracker\.vercel\.app\/pay\?pa=test%40okaxis&am=200&pn=Test\+Owner/)
  assert.match(nudge, /UPI ID: test@okaxis/)
})
