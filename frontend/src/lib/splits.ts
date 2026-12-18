// Single-player bill splitting pure helpers (UpgradePhase 3 & 3.1, D-173, D-175):
// exact integer-paise math, locked-share rebalancing, masked-VPA filtering,
// strict VPA validation, compact /pay links, and beautified WhatsApp cards.

import type { Person, Split } from '../api/types.ts'
import { rupees } from './money.ts'

export const PAY_BASE_URL = 'https://flash-expense-tracker.vercel.app/pay'
const VPA_RE = /^[A-Za-z0-9._-]{2,64}@[A-Za-z0-9.-]{2,32}$/
const JUNK_NAMES = new Set([
  'upi',
  'web upi',
  'bank transfer',
  'bank transfer in',
  'cash withdrawal',
  'merchant',
  'unknown',
  'person',
  'manual payment',
  'cash expense',
  'manual credit',
])

export function isValidVpa(raw: string): boolean {
  return VPA_RE.test(raw.trim())
}

export function cleanVpa(raw: string): string {
  return raw.trim().toLowerCase()
}

/** Clean display name for the account owner (from profile.names), falling back to "Me". */
export function formatOwnerDisplayName(names: readonly (string | null | undefined)[] | null | undefined): string {
  for (const raw of names ?? []) {
    const clean = (raw ?? '').trim().replace(/\s+/g, ' ')
    if (clean.length < 2) continue
    if (clean.includes('@') || clean.includes('*')) continue
    const allUpperOrLower = clean === clean.toUpperCase() || clean === clean.toLowerCase()
    if (allUpperOrLower) {
      return clean
        .toLowerCase()
        .split(' ')
        .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ''))
        .join(' ')
    }
    return clean
  }
  return 'Me'
}

/** True ONLY for clean human/merchant names — strictly rejects masked VPAs (`*0008@ybl`),
 *  raw handles (`name@okaxis`), pure phone numbers, and generic bank placeholders (D-175). */
export function isCleanHumanName(raw: string | null | undefined): boolean {
  const s = (raw ?? '').trim().replace(/\s+/g, ' ')
  if (s.length < 2) return false
  if (s.includes('*') || s.includes('@')) return false
  if (JUNK_NAMES.has(s.toLowerCase())) return false
  const letters = (s.match(/[a-zA-Z]/g) ?? []).length
  const digits = (s.match(/\d/g) ?? []).length
  if (letters < 2) return false
  if (digits >= 6 || digits > letters) return false
  return true
}

/** Clean split title: prefers user note, else payee name only if it is not a masked VPA/junk. */
export function cleanSplitTitle(note: string | null | undefined, payeeName: string | null | undefined): string {
  const n = (note ?? '').trim()
  if (n) return n
  if (isCleanHumanName(payeeName)) return (payeeName ?? '').trim()
  return 'Bill split'
}

export interface SuggestedParticipant {
  key: string | null
  name: string
  initial: string
  recent: boolean
}

/** Build clean suggested participant chips: recent split friends first, then named/friend
 *  People. Never leaks masked VPAs (`*7008@ybl`), raw `@` handles, or phone numbers (D-175). */
export function suggestSplitParticipants(
  people: Pick<Person, 'key' | 'name' | 'named' | 'role'>[],
  recentSplits: Pick<Split, 'shares'>[],
  limit = 8,
): SuggestedParticipant[] {
  const seen = new Set<string>()
  const out: SuggestedParticipant[] = []
  const push = (name: string | null | undefined, key: string | null, recent: boolean) => {
    if (out.length >= limit || !isCleanHumanName(name)) return
    const clean = name!.trim().replace(/\s+/g, ' ')
    const norm = clean.toLowerCase()
    if (seen.has(norm)) return
    seen.add(norm)
    out.push({ key, name: clean, initial: clean[0].toUpperCase(), recent })
  }

  for (const sp of recentSplits) {
    for (const sh of sp.shares) {
      push(sh.participant_name, sh.person_id, true)
    }
  }
  const ranked = [...people].sort((a, b) => {
    const score = (p: Pick<Person, 'named' | 'role'>) =>
      (p.role === 'friend' ? 4 : p.role === 'income' ? 2 : 0) + (p.named ? 2 : 0)
    return score(b) - score(a)
  })
  for (const p of ranked) {
    push(p.name, p.key, false)
  }
  return out
}

/** Exact integer-paise equal split across `headcount` people (owner is index 0).
 *  Remainder paise is distributed +1 paise from index 0 upward so sum === totalPaise always. */
export function equalSplitPaise(totalPaise: number, headcount: number): number[] {
  if (!Number.isInteger(totalPaise) || totalPaise <= 0 || !Number.isInteger(headcount) || headcount < 2) {
    return []
  }
  const base = Math.floor(totalPaise / headcount)
  const rem = totalPaise - base * headcount
  return Array.from({ length: headcount }, (_, i) => base + (i < rem ? 1 : 0))
}

/** Rebalance unlocked shares in exact integer paise when one or more participants have locked
 *  custom amounts. Preserves `ownerPaise + sum(friendPaise) === totalPaise` whenever at least
 *  one slot is unlocked and locked totals do not exceed `totalPaise` (D-175). */
export function rebalanceLockedShares(
  totalPaise: number,
  owner: { locked: boolean; paise: number },
  friends: { locked: boolean; paise: number }[],
): { ownerPaise: number; friendPaise: number[]; remainingPaise: number } {
  const lockedSum =
    (owner.locked ? owner.paise : 0) +
    friends.reduce((sum, f) => sum + (f.locked ? f.paise : 0), 0)
  const unlockedIndices: number[] = []
  if (!owner.locked) unlockedIndices.push(-1)
  friends.forEach((f, i) => {
    if (!f.locked) unlockedIndices.push(i)
  })

  if (unlockedIndices.length === 0) {
    return {
      ownerPaise: owner.paise,
      friendPaise: friends.map((f) => f.paise),
      remainingPaise: totalPaise - lockedSum,
    }
  }

  const pool = totalPaise - lockedSum
  if (pool < 0) {
    return {
      ownerPaise: owner.locked ? owner.paise : 0,
      friendPaise: friends.map((f) => (f.locked ? f.paise : 0)),
      remainingPaise: pool,
    }
  }

  const base = Math.floor(pool / unlockedIndices.length)
  const rem = pool - base * unlockedIndices.length
  let ownerOut = owner.paise
  const friendsOut = friends.map((f) => f.paise)
  unlockedIndices.forEach((slot, k) => {
    const val = base + (k < rem ? 1 : 0)
    if (slot === -1) ownerOut = val
    else friendsOut[slot] = val
  })
  return { ownerPaise: ownerOut, friendPaise: friendsOut, remainingPaise: 0 }
}

export interface DishItemInput {
  name: string
  amountPaise: number
  /** Participant IDs (`'owner'` or `'f:<id>'`) who shared this dish. */
  eaterIds: readonly string[]
}

export interface DishSplitResult {
  ownerPaise: number
  friendPaise: number[]
  subtotalPaise: number
  adjustmentPaise: number
  unassignedCount: number
  unassignedPaise: number
  remainingPaise: number
}

/**
 * Exact integer-paise dish-by-dish splitter with automatic proportional GST/tax/discount balancing
 * (Phase 4.2, D-184). Uses BigInt largest-remainder (Hamilton) allocation so there is zero
 * floating-point drift and `ownerPaise + sum(friendPaise) === totalPaise` always holds once every
 * dish with a positive price is assigned to at least one participant.
 */
export function computeDishSplit(
  totalPaise: number,
  friendIds: readonly string[],
  dishes: readonly DishItemInput[],
): DishSplitResult {
  const allIds = ['owner', ...friendIds]
  const validSet = new Set(allIds)
  const subtotals = new Map<string, number>(allIds.map((id) => [id, 0]))
  let subtotalPaise = 0
  let unassignedCount = 0
  let unassignedPaise = 0

  for (const dish of dishes) {
    const amt = Math.max(0, Math.round(dish.amountPaise))
    if (amt <= 0) continue
    const eaters = allIds.filter((id) => validSet.has(id) && dish.eaterIds.includes(id))
    if (eaters.length === 0) {
      unassignedCount += 1
      unassignedPaise += amt
      continue
    }
    subtotalPaise += amt
    const base = Math.floor(amt / eaters.length)
    const rem = amt - base * eaters.length
    eaters.forEach((id, idx) => {
      subtotals.set(id, (subtotals.get(id) ?? 0) + base + (idx < rem ? 1 : 0))
    })
  }

  const allDishSum = subtotalPaise + unassignedPaise
  const adjustmentPaise = totalPaise - allDishSum

  if (unassignedCount > 0 || subtotalPaise <= 0) {
    return {
      ownerPaise: subtotals.get('owner') ?? 0,
      friendPaise: friendIds.map((id) => subtotals.get(id) ?? 0),
      subtotalPaise: allDishSum,
      adjustmentPaise,
      unassignedCount,
      unassignedPaise,
      remainingPaise: totalPaise - subtotalPaise,
    }
  }

  // Distribute adjustmentPaise proportionally using exact BigInt largest-remainder.
  const finals = new Map<string, number>(subtotals)
  const diff = totalPaise - subtotalPaise
  if (diff !== 0) {
    const sign = diff > 0 ? 1 : -1
    const absDiff = BigInt(Math.abs(diff))
    const denom = BigInt(subtotalPaise)
    const rows = allIds
      .map((id, idx) => {
        const w = BigInt(subtotals.get(id) ?? 0)
        const num = absDiff * w
        return { id, idx, quot: Number(num / denom), rem: num % denom }
      })
      .filter((r) => (subtotals.get(r.id) ?? 0) > 0)

    let distributed = 0
    for (const r of rows) {
      finals.set(r.id, (finals.get(r.id) ?? 0) + sign * r.quot)
      distributed += r.quot
    }
    let leftover = Math.abs(diff) - distributed
    rows.sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.idx - b.idx))
    for (let i = 0; i < rows.length && leftover > 0; i++) {
      const r = rows[i]
      finals.set(r.id, (finals.get(r.id) ?? 0) + sign)
      leftover -= 1
    }

    // Guard against any participant dropping below 0 on extreme discounts; absorb deficit from >0 shares.
    let deficit = 0
    for (const id of allIds) {
      const v = finals.get(id) ?? 0
      if (v < 0) {
        deficit += -v
        finals.set(id, 0)
      }
    }
    while (deficit > 0) {
      const donor = allIds.find((id) => (finals.get(id) ?? 0) > 0)
      if (!donor) break
      finals.set(donor, (finals.get(donor) ?? 0) - 1)
      deficit -= 1
    }
  }

  const ownerPaise = finals.get('owner') ?? 0
  const friendPaise = friendIds.map((id) => finals.get(id) ?? 0)
  const finalSum = ownerPaise + friendPaise.reduce((a, b) => a + b, 0)
  return {
    ownerPaise,
    friendPaise,
    subtotalPaise,
    adjustmentPaise: diff,
    unassignedCount: 0,
    unassignedPaise: 0,
    remainingPaise: totalPaise - finalSum,
  }
}

/** Exact decimal rupee string from integer paise ("200" or "200.50") without floating-point math. */
export function formatUpiAmount(paise: number): string {
  const safe = Math.max(0, Math.round(paise))
  const whole = Math.floor(safe / 100)
  const frac = safe % 100
  return frac === 0 ? String(whole) : `${whole}.${String(frac).padStart(2, '0')}`
}

export interface PayParams {
  vpa: string
  amountPaise: number
  name?: string | null
  note?: string | null
}

/** Compact public /pay redirect URL (static ~2.5 KB page on Vercel; zero backend/API load). */
export function buildPayUrl(p: PayParams): string {
  const vpa = cleanVpa(p.vpa)
  const qs = new URLSearchParams()
  qs.set('pa', vpa)
  if (p.amountPaise > 0) qs.set('am', formatUpiAmount(p.amountPaise))
  const pn = (p.name ?? '').trim().slice(0, 28)
  if (pn) qs.set('pn', pn)
  const tn = (p.note ?? '').trim().slice(0, 24)
  if (tn) qs.set('tn', tn)
  return `${PAY_BASE_URL}?${qs.toString()}`
}

/** Standard NPCI upi://pay intent URI. */
export function buildUpiUri(p: PayParams): string {
  const vpa = cleanVpa(p.vpa)
  const qs = new URLSearchParams()
  qs.set('pa', vpa)
  const pn = (p.name ?? '').trim().slice(0, 40)
  if (pn) qs.set('pn', pn)
  if (p.amountPaise > 0) qs.set('am', formatUpiAmount(p.amountPaise))
  qs.set('cu', 'INR')
  const tn = (p.note ?? '').trim().slice(0, 40)
  if (tn) qs.set('tn', tn)
  return `upi://pay?${qs.toString()}`
}

export interface ShareLine {
  participant_name: string
  share_paise: number
  pending_paise: number
  status: 'pending' | 'partial' | 'settled'
}

/** Crisp, readable WhatsApp group breakdown card with clickable /pay link + UPI ID (D-175, D-184). */
export function buildGroupWhatsAppText(input: {
  title: string
  totalPaise: number
  ownerSharePaise: number
  shares: ShareLine[]
  mode?: 'equal' | 'exact' | 'itemized'
  dishLines?: { name: string; qty: number; amountPaise: number }[]
  adjustmentPaise?: number
  vpa?: string | null
  ownerName?: string | null
}): string {
  const totalPeople = input.shares.length + 1
  const allAmounts = [input.ownerSharePaise, ...input.shares.map((s) => s.share_paise)]
  const isEqual = input.mode === 'equal' || (Math.max(...allAmounts) - Math.min(...allAmounts) <= 1 && allAmounts.length >= 2)
  const subtitle = isEqual
    ? `Split equally (${totalPeople} people · ${rupees(input.shares[0]?.share_paise ?? input.ownerSharePaise, true)} each)`
    : `${input.mode === 'exact' ? 'Exact split' : 'Itemized split'} (${totalPeople} people)`

  const ownerLabel = formatOwnerDisplayName([input.ownerName])
  const payName = ownerLabel === 'Me' ? null : ownerLabel
  const lines: string[] = [
    `*${input.title}* — ${rupees(input.totalPaise, true)}`,
    subtitle,
  ]
  if (input.mode === 'itemized' && input.dishLines && input.dishLines.length > 0) {
    lines.push('')
    for (const d of input.dishLines) {
      const qTag = d.qty > 1 ? ` ×${d.qty}` : ''
      lines.push(`- ${d.name}${qTag}: ${rupees(d.amountPaise, true)}`)
    }
    if (input.adjustmentPaise && input.adjustmentPaise !== 0) {
      const adj = input.adjustmentPaise
      lines.push(
        adj > 0
          ? `- Tax & charges: +${rupees(adj, true)} (prorated)`
          : `- Discount: -${rupees(-adj, true)} (prorated)`,
      )
    }
  }
  lines.push('')
  lines.push(`• ${ownerLabel} — ${rupees(input.ownerSharePaise, true)} ✅`)
  const unpaid = input.shares.filter((s) => s.pending_paise > 0)
  for (const s of input.shares) {
    const tag =
      s.status === 'settled'
        ? ' ✅'
        : s.status === 'partial'
          ? ` (${rupees(s.pending_paise, true)} left)`
          : ''
    lines.push(`• ${s.participant_name} — ${rupees(s.share_paise, true)}${tag}`)
  }
  const vpa = input.vpa && isValidVpa(input.vpa) ? cleanVpa(input.vpa) : null
  if (vpa) {
    const uniquePending = new Set(unpaid.map((u) => u.pending_paise))
    const sharedAmt = uniquePending.size === 1 ? [...uniquePending][0] : 0
    lines.push('')
    lines.push(`Pay via UPI: ${buildPayUrl({ vpa, amountPaise: sharedAmt, name: payName, note: input.title })}`)
    lines.push(`UPI ID: ${vpa}`)
  }
  return lines.join('\n')
}

/** Concise, polite 1-to-1 WhatsApp DM nudge for one friend with exact pending share + /pay link. */
export function buildFriendNudgeText(input: {
  title: string
  friendName: string
  pendingPaise: number
  vpa?: string | null
  ownerName?: string | null
}): string {
  const amt = rupees(input.pendingPaise, true)
  const vpa = input.vpa && isValidVpa(input.vpa) ? cleanVpa(input.vpa) : null
  if (!vpa) {
    return `Hi ${input.friendName}! Quick reminder for *${input.title}* — your share is ${amt}.`
  }
  const ownerLabel = formatOwnerDisplayName([input.ownerName])
  const payName = ownerLabel === 'Me' ? null : ownerLabel
  const link = buildPayUrl({
    vpa,
    amountPaise: input.pendingPaise,
    name: payName,
    note: input.title,
  })
  return `Hi ${input.friendName}! Your share for *${input.title}* is ${amt}.\n\nPay via UPI: ${link}\nUPI ID: ${vpa}`
}

/** Opens WhatsApp with pre-filled text (works on Android WebView + mobile browsers). */
export function openWhatsApp(text: string): void {
  const url = `https://wa.me/?text=${encodeURIComponent(text)}`
  window.open(url, '_blank', 'noopener,noreferrer')
}

/** Returns the current owner UPI VPA, including any unsynced outbox settings update. */
export function currentUpiVpa(
  savedVpa: string | null | undefined,
  ops: { path: string; state: string; body: unknown }[],
): string | null {
  const pending = ops
    .filter(
      (o) =>
        o.path === '/profile/settings' &&
        o.state !== 'failed' &&
        typeof (o.body as { upi_vpa?: unknown } | null)?.upi_vpa === 'string',
    )
    .at(-1)
  if (pending) {
    const v = ((pending.body as { upi_vpa: string }).upi_vpa || '').trim()
    return v || null
  }
  return savedVpa ?? null
}

// One-shot handoff so tapping a split row in Splits & People opens TxnSheet directly in SplitView.
let pendingSplitOpenTxnId: number | null = null

export function requestSplitOpen(txnId: number): void {
  pendingSplitOpenTxnId = txnId
}

export function takeSplitOpen(txnId: number): boolean {
  if (pendingSplitOpenTxnId === txnId) {
    pendingSplitOpenTxnId = null
    return true
  }
  return false
}
