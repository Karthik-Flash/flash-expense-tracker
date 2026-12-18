import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildFriendNudgeText,
  buildGroupWhatsAppText,
  buildPayUrl,
  buildUpiUri,
  cleanSplitTitle,
  computeDishSplit,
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

test('computeDishSplit prorates GST on ₹693 Udupi Darshini Cafe bill in exact integer paise', () => {
  // Dishes sum to ₹660.00 (66,000p); bill total ₹693.00 (69,300p) -> +₹33.00 GST (+5%)
  const res = computeDishSplit(
    69_300,
    ['f:1', 'f:2'],
    [
      { name: 'Masala Dosa', amountPaise: 18_000, eaterIds: ['owner', 'f:1'] }, // 9,000 each
      { name: 'Paneer Biryani', amountPaise: 26_000, eaterIds: ['f:2'] }, // 26,000
      { name: 'Filter Coffee', amountPaise: 12_000, eaterIds: ['owner', 'f:1', 'f:2'] }, // 4,000 each
      { name: 'Fresh Lime Soda', amountPaise: 10_000, eaterIds: ['owner', 'f:1'] }, // 5,000 each
    ],
  )
  // Raw subtotals: owner=18,000, f:1=18,000, f:2=30,000 (sum=66,000)
  // +5% GST exact: owner=18,900, f:1=18,900, f:2=31,500 (sum=69,300)
  assert.equal(res.subtotalPaise, 66_000)
  assert.equal(res.adjustmentPaise, 3_300)
  assert.equal(res.unassignedCount, 0)
  assert.equal(res.remainingPaise, 0)
  assert.equal(res.ownerPaise, 18_900)
  assert.deepEqual(res.friendPaise, [18_900, 31_500])
  assert.equal(res.ownerPaise + res.friendPaise[0] + res.friendPaise[1], 69_300)
})

test('computeDishSplit handles odd-paise totals, discounts, and unassigned dishes cleanly', () => {
  // Odd prime tax remainder with 3 eaters
  const odd = computeDishSplit(
    10_001,
    ['f:1', 'f:2'],
    [{ name: 'Thali', amountPaise: 9_000, eaterIds: ['owner', 'f:1', 'f:2'] }],
  )
  assert.equal(odd.ownerPaise + odd.friendPaise[0] + odd.friendPaise[1], 10_001)
  assert.equal(odd.remainingPaise, 0)
  assert.deepEqual([odd.ownerPaise, ...odd.friendPaise], [3334, 3334, 3333])

  // Discount (-₹200) prorated proportionally across 2 eaters
  const disc = computeDishSplit(
    159_950,
    ['f:1'],
    [
      { name: 'Shoes', amountPaise: 119_950, eaterIds: ['owner'] },
      { name: 'Socks', amountPaise: 60_000, eaterIds: ['f:1'] },
    ],
  )
  assert.equal(disc.adjustmentPaise, -20_000)
  assert.equal(disc.ownerPaise + disc.friendPaise[0], 159_950)
  assert.equal(disc.remainingPaise, 0)

  // Unassigned dish blocks completion cleanly
  const un = computeDishSplit(
    20_000,
    ['f:1'],
    [
      { name: 'Dosa', amountPaise: 10_000, eaterIds: ['owner'] },
      { name: 'Coffee', amountPaise: 10_000, eaterIds: [] },
    ],
  )
  assert.equal(un.unassignedCount, 1)
  assert.equal(un.unassignedPaise, 10_000)
  assert.equal(un.remainingPaise, 10_000)
})

test('buildGroupWhatsAppText renders clean itemized dish summary with prorated tax', () => {
  const txt = buildGroupWhatsAppText({
    title: 'Udupi Darshini Cafe',
    totalPaise: 69_300,
    ownerSharePaise: 18_900,
    mode: 'itemized',
    dishLines: [
      { name: 'Masala Dosa', qty: 2, amountPaise: 18_000 },
      { name: 'Paneer Biryani', qty: 1, amountPaise: 26_000 },
    ],
    adjustmentPaise: 3_300,
    shares: [
      { participant_name: 'Rahul', share_paise: 18_900, pending_paise: 18_900, status: 'pending' },
      { participant_name: 'Priya', share_paise: 31_500, pending_paise: 31_500, status: 'pending' },
    ],
    ownerName: 'Test Owner',
  })
  assert.match(txt, /- Masala Dosa ×2: ₹180/)
  assert.match(txt, /- Paneer Biryani: ₹260/)
  assert.match(txt, /- Tax & charges: \+₹33 \(prorated\)/)
})
