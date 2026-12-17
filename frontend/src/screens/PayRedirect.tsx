import { useState } from 'react'

import { buildUpiUri, cleanVpa, isValidVpa } from '../lib/splits.ts'

/** Lightweight zero-auth /pay card for Vite dev/preview (Vercel serves static public/pay.html
 *  in ~2.5 KB without booting React or calling any backend API, D-173). */
export function PayRedirect() {
  const qs = new URLSearchParams(window.location.search)
  const rawPa = qs.get('pa') ?? ''
  const pa = cleanVpa(rawPa)
  const pn = (qs.get('pn') ?? '').trim().slice(0, 40)
  const amRaw = (qs.get('am') ?? '').trim()
  const tn = (qs.get('tn') ?? '').trim().slice(0, 40)
  const [copied, setCopied] = useState(false)

  const vpaOk = isValidVpa(pa)
  const amOk = !amRaw || (/^\d{1,7}(\.\d{1,2})?$/.test(amRaw) && Number(amRaw) > 0)
  const valid = vpaOk && amOk

  const amountPaise = amRaw && amOk ? Math.round(Number(amRaw) * 100) : 0
  const upiHref = valid ? buildUpiUri({ vpa: pa, amountPaise, name: pn, note: tn }) : ''

  return (
    <main className="flex min-h-dvh items-center justify-center bg-bg px-5 py-8 text-ink">
      <div className="w-full max-w-sm rounded-2xl border border-line bg-surface p-6 text-center shadow-sm">
        <p className="text-xs font-semibold tracking-wider text-muted uppercase">Flash · UPI Settlement</p>
        {!valid ? (
          <p className="mt-4 text-sm text-danger">This payment link is invalid or incomplete.</p>
        ) : (
          <>
            {amRaw && <p className="mt-4 text-4xl font-bold tabular-nums">₹{amRaw}</p>}
            <p className="mt-1 text-base font-medium">{pn ? `Pay ${pn}` : 'Pay via UPI'}</p>
            {tn && <p className="mt-1 text-xs text-muted">{tn}</p>}
            <p className="mt-4 inline-block rounded-full border border-line bg-bg px-3 py-1 text-xs text-muted break-all">{pa}</p>
            <a
              href={upiHref}
              className="mt-5 flex min-h-12 w-full items-center justify-center rounded-xl bg-accent px-4 text-sm font-semibold text-on-accent"
            >
              Open UPI App (GPay / PhonePe / Paytm)
            </a>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(pa).then(() => setCopied(true))
              }}
              className="mt-3 flex min-h-11 w-full items-center justify-center rounded-xl border border-line bg-bg px-4 text-sm font-medium text-ink"
            >
              {copied ? 'UPI ID copied' : 'Copy UPI ID'}
            </button>
            <p className="mt-4 text-xs text-muted">No login needed. Opens your installed UPI app directly.</p>
          </>
        )}
      </div>
    </main>
  )
}
