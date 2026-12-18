// Pure date & expiry-countdown helpers for Bills, Return-Window & Warranty Vault (D-179, D-180).

import type { Attachment } from '../api/types.ts'

export const RETURN_PRESETS = [
  { days: 7, label: '7d return' },
  { days: 10, label: '10d return' },
  { days: 30, label: '30d return' },
] as const

export const WARRANTY_PRESETS = [
  { months: 6, label: '6m warranty' },
  { months: 12, label: '1y warranty' },
  { months: 24, label: '2y warranty' },
] as const

function parseUtcDate(iso: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null
  const [y, m, d] = iso.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return Number.isNaN(dt.getTime()) ? null : dt
}

function toIsoDate(dt: Date): string {
  const y = dt.getUTCFullYear()
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const d = String(dt.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function addDaysIso(baseIso: string, days: number): string {
  const dt = parseUtcDate(baseIso)
  if (!dt) return baseIso
  dt.setUTCDate(dt.getUTCDate() + days)
  return toIsoDate(dt)
}

export function addMonthsIso(baseIso: string, months: number): string {
  const dt = parseUtcDate(baseIso)
  if (!dt) return baseIso
  const day = dt.getUTCDate()
  dt.setUTCDate(1)
  dt.setUTCMonth(dt.getUTCMonth() + months)
  const lastDay = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate()
  dt.setUTCDate(Math.min(day, lastDay))
  return toIsoDate(dt)
}

export function daysUntil(targetIso: string | null | undefined, todayIso: string): number | null {
  if (!targetIso) return null
  const target = parseUtcDate(targetIso)
  const today = parseUtcDate(todayIso)
  if (!target || !today) return null
  return Math.round((target.getTime() - today.getTime()) / 86_400_000)
}

export interface CountdownBadge {
  text: string
  urgent: boolean
  expired: boolean
}

export function formatCountdown(days: number, kind: 'return' | 'warranty'): CountdownBadge {
  if (days < 0) {
    return { text: kind === 'return' ? 'Return ended' : 'Warranty expired', urgent: false, expired: true }
  }
  if (kind === 'return') {
    if (days === 0) return { text: 'Return ends today', urgent: true, expired: false }
    if (days === 1) return { text: 'Return ends tomorrow', urgent: true, expired: false }
    return { text: `Return ends in ${days}d`, urgent: days <= 3, expired: false }
  }
  if (days === 0) return { text: 'Warranty ends today', urgent: true, expired: false }
  if (days <= 30) return { text: `Warranty · ${days}d left`, urgent: days <= 14, expired: false }
  const months = Math.round(days / 30)
  if (months < 12) return { text: `Warranty · ${months} mo left`, urgent: false, expired: false }
  const years = Math.floor(months / 12)
  const remMo = months % 12
  return {
    text: remMo > 0 ? `Warranty · ${years}y ${remMo}m left` : `Warranty · ${years}y left`,
    urgent: false,
    expired: false,
  }
}

export function isExpiringSoon(att: Pick<Attachment, 'return_until_date' | 'warranty_until_date'>, todayIso: string): boolean {
  const rd = daysUntil(att.return_until_date, todayIso)
  if (rd !== null && rd >= 0 && rd <= 3) return true
  const wd = daysUntil(att.warranty_until_date, todayIso)
  return wd !== null && wd >= 0 && wd <= 14
}

export function isActiveWarranty(att: Pick<Attachment, 'warranty_until_date'>, todayIso: string): boolean {
  const wd = daysUntil(att.warranty_until_date, todayIso)
  return wd !== null && wd >= 0
}

export interface ExpiringTodoBill {
  attachment: Attachment
  kind: 'return' | 'warranty'
  daysLeft: number
  badge: CountdownBadge
}

/** Expiring return windows (<=3d) and warranties (<=14d) for To-do cards, soonest first. */
export function todoExpiringBills(
  attachments: Attachment[],
  todayIso: string,
  dismissedIds: ReadonlySet<number> = new Set(),
): ExpiringTodoBill[] {
  const out: ExpiringTodoBill[] = []
  for (const att of attachments) {
    if (dismissedIds.has(att.id)) continue
    const rd = daysUntil(att.return_until_date, todayIso)
    if (rd !== null && rd >= 0 && rd <= 3) {
      out.push({ attachment: att, kind: 'return', daysLeft: rd, badge: formatCountdown(rd, 'return') })
      continue
    }
    const wd = daysUntil(att.warranty_until_date, todayIso)
    if (wd !== null && wd >= 0 && wd <= 14) {
      out.push({ attachment: att, kind: 'warranty', daysLeft: wd, badge: formatCountdown(wd, 'warranty') })
    }
  }
  return out.sort((a, b) => a.daysLeft - b.daysLeft || a.attachment.id - b.attachment.id)
}

let billAddFocusRequested = false

/** Signal AddTxnSheet to open with Scan receipt & return/warranty expanded and focused. */
export function requestBillAddFocus(): void {
  billAddFocusRequested = true
}

/** Consume the one-shot bill-focus request when AddTxnSheet mounts. */
export function takeBillAddFocus(): boolean {
  const v = billAddFocusRequested
  billAddFocusRequested = false
  return v
}
