// Single-player bill splitting pure helpers (UpgradePhase 3, D-173):
// exact integer-paise math, strict VPA validation, compact /pay links, and WhatsApp share text.

import { rupees } from './money.ts'

export const PAY_BASE_URL = 'https://flash-expense-tracker.vercel.app/pay'
const VPA_RE = /^[A-Za-z0-9._-]{2,64}@[A-Za-z0-9.-]{2,32}$/

export function isValidVpa(raw: string): boolean {
  return VPA_RE.test(raw.trim())
}

export function cleanVpa(raw: string): string {
  return raw.trim().toLowerCase()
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

/** Compact public /pay redirect URL (static ~2 KB page on Vercel; zero backend/API load). */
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

/** Compact WhatsApp group breakdown with short clickable /pay link (when all unpaid shares match
 *  or general pay link) + UPI ID fallback. */
export function buildGroupWhatsAppText(input: {
  title: string
  totalPaise: number
  ownerSharePaise: number
  shares: ShareLine[]
  vpa?: string | null
  ownerName?: string | null
}): string {
  const lines: string[] = [
    `*${input.title}* · Total ${rupees(input.totalPaise, true)}`,
    `• Me: ${rupees(input.ownerSharePaise, true)} (paid)`,
  ]
  const unpaid = input.shares.filter((s) => s.pending_paise > 0)
  for (const s of input.shares) {
    const tag = s.status === 'settled' ? ' (settled)' : s.status === 'partial' ? ` (${rupees(s.pending_paise, true)} left)` : ''
    lines.push(`• ${s.participant_name}: ${rupees(s.share_paise, true)}${tag}`)
  }
  const vpa = input.vpa && isValidVpa(input.vpa) ? cleanVpa(input.vpa) : null
  if (vpa) {
    const uniquePending = new Set(unpaid.map((u) => u.pending_paise))
    const sharedAmt = uniquePending.size === 1 ? [...uniquePending][0] : 0
    lines.push(`UPI: ${vpa}`)
    lines.push(`Pay: ${buildPayUrl({ vpa, amountPaise: sharedAmt, name: input.ownerName, note: input.title })}`)
  }
  return lines.join('\n')
}

/** Concise 1-to-1 WhatsApp nudge message for one friend with their exact pending share. */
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
    return `Hey ${input.friendName}, quick reminder for ${input.title}: your share is ${amt}.`
  }
  const link = buildPayUrl({
    vpa,
    amountPaise: input.pendingPaise,
    name: input.ownerName,
    note: input.title,
  })
  return `Hey ${input.friendName}, your share for ${input.title} is ${amt}.\nUPI: ${vpa}\nPay: ${link}`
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
