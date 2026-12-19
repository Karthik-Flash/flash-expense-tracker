// Pure local impact preview for category rule scopes (Phase 4.5, D-193).
// Computes affected transactions from the in-memory snapshot with zero network calls.

import type { Txn } from '../api/types.ts'
import { countsInSpent } from '../screens/derive.ts'

export interface CategoryImpact {
  /** Other active spending payments to this payee, newest first (excludes `txn.id`). */
  others: Txn[]
  /** Other payments strictly older than `txn.time_utc` (untouched by `scope: 'future'`). */
  olderOthers: Txn[]
  /** Other payments at or newer than `txn.time_utc` (covered by `scope: 'future'`). */
  upcomingOthers: Txn[]
  /** Total integer paise across `others`. */
  othersTotalPaise: number
  /** Distinct category names across `others`, most frequent first. */
  existingCategories: string[]
  /** True when `others` already span 2+ distinct categories (mixed payee like a friend). */
  hasMixedCategories: boolean
  /** Total spending payments to this payee including `txn`. */
  totalCount: number
  /** Up to 5 sample affected rows for the expandable preview list. */
  sample: Txn[]
  /** Count of additional affected rows beyond `sample`. */
  extraCount: number
  /** Whether the target category differs from at least one other payment. */
  changingCount: number
  /** Smart UI layout: protect history when mixed, else highlight rule scopes cleanly. */
  layout: 'safe_first' | 'rule_friendly'
}

function samePayee(a: Txn, b: Txn): boolean {
  if (a.person_id && b.person_id) return a.person_id === b.person_id
  if (a.person_id || b.person_id) return false
  const an = a.display_name?.trim().toLowerCase()
  const bn = b.display_name?.trim().toLowerCase()
  return Boolean(an && bn && an === bn)
}

export function computeCategoryImpact(
  txn: Txn,
  allTxns: readonly Txn[],
  targetSlug: string,
): CategoryImpact {
  const others = allTxns
    .filter((o) => o.id !== txn.id && countsInSpent(o) && samePayee(txn, o))
    .sort((a, b) => (a.time_utc < b.time_utc ? 1 : a.time_utc > b.time_utc ? -1 : b.id - a.id))

  const olderOthers: Txn[] = []
  const upcomingOthers: Txn[] = []
  let othersTotalPaise = 0
  let changingCount = 0
  const slugSet = new Set<string>()
  const nameCounts = new Map<string, number>()

  for (const o of others) {
    othersTotalPaise += o.amount_paise
    if (o.time_utc < txn.time_utc) olderOthers.push(o)
    else upcomingOthers.push(o)
    slugSet.add(o.category)
    if (o.category !== targetSlug) changingCount += 1
    const label = o.category_name || o.category
    nameCounts.set(label, (nameCounts.get(label) ?? 0) + 1)
  }

  const existingCategories = [...nameCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name)

  const hasMixedCategories = slugSet.size >= 2
  const sample = others.slice(0, 5)
  const extraCount = Math.max(0, others.length - sample.length)

  return {
    others,
    olderOthers,
    upcomingOthers,
    othersTotalPaise,
    existingCategories,
    hasMixedCategories,
    totalCount: others.length + 1,
    sample,
    extraCount,
    changingCount,
    layout: hasMixedCategories ? 'safe_first' : 'rule_friendly',
  }
}
