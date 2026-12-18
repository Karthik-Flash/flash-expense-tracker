import { useEffect, useRef, useState } from 'react'

import { actions, enqueue } from '../data/outbox.ts'
import { refresh, useSnapshot } from '../data/store.ts'
import { addDaysIso, addMonthsIso, RETURN_PRESETS, takeBillAddFocus, WARRANTY_PRESETS } from '../lib/bills.ts'
import { today } from '../lib/dates.ts'
import { parsePaise } from '../lib/money.ts'
import { formatUpiAmount } from '../lib/splits.ts'
import { isNativeOcrAvailable, prepareWebAttachment, scanReceiptNative } from '../native/ocr.ts'
import { useApp } from '../state.tsx'
import { Button, Sheet } from '../ui.tsx'

type Channel = 'cash' | 'upi' | 'card' | 'bank_transfer' | 'other'
const CHANNELS: [Channel, string][] = [
  ['cash', 'Cash'],
  ['upi', 'UPI'],
  ['card', 'Card'],
  ['bank_transfer', 'Bank'],
  ['other', 'Other'],
]

/** Build an ISO UTC timestamp for the chosen IST date (keeps current time of day when today). */
function toTxnUtc(dateIst: string): string {
  const now = new Date()
  if (dateIst === today()) return now.toISOString()
  // Noon IST (06:30 UTC) keeps the chosen IST calendar date unambiguous across every timezone.
  return `${dateIst}T06:30:00.000Z`
}

/** Fast offline-safe manual entry sheet with on-device ML Kit receipt scan prefill (?add, D-180). */
export function AddTxnSheet({ onClose }: { onClose: () => void }) {
  const [load] = useSnapshot()
  const { api } = useApp()
  const cats = load.status === 'ready' ? load.data.categories.filter((c) => c.slug !== 'uncategorised') : []
  const labels = load.status === 'ready' ? load.data.labels : []
  const fileRef = useRef<HTMLInputElement>(null)
  const scanCardRef = useRef<HTMLDivElement>(null)
  const [billFocus] = useState<boolean>(() => takeBillAddFocus())

  const [direction, setDirection] = useState<'debit' | 'credit'>('debit')
  const [amount, setAmount] = useState('')
  const [payee, setPayee] = useState('')
  const [category, setCategory] = useState<string>('food_drinks')
  const [categoryTouched, setCategoryTouched] = useState(false)
  const [labelId, setLabelId] = useState<string>('')
  const [dateIst, setDateIst] = useState<string>(today())
  const [channel, setChannel] = useState<Channel>('cash')

  // Optional scanned receipt & return/warranty dates (UpgradePhase 4 / 4.1)
  const [scanBusy, setScanBusy] = useState(false)
  const [scanNote, setScanNote] = useState('')
  const [receiptB64, setReceiptB64] = useState<string | null>(null)
  const [receiptMime, setReceiptMime] = useState<string | null>(null)
  const [receiptSize, setReceiptSize] = useState<number | null>(null)
  const [returnUntil, setReturnUntil] = useState('')
  const [warrantyUntil, setWarrantyUntil] = useState('')
  const [billDatesOpen, setBillDatesOpen] = useState<boolean>(billFocus)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (billFocus) {
      scanCardRef.current?.scrollIntoView({ block: 'nearest' })
      scanCardRef.current?.focus()
    }
  }, [billFocus])

  const paise = parsePaise(amount)
  const field = 'mt-1 min-h-11 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink'
  const hasBillData = Boolean(receiptB64 || returnUntil || warrantyUntil)

  const handleNativeScan = async (source: 'camera' | 'gallery') => {
    setScanBusy(true)
    setScanNote('')
    try {
      const res = await scanReceiptNative(source)
      if (res.cancelled) return
      if (res.amount_paise && res.amount_paise > 0) setAmount(formatUpiAmount(res.amount_paise))
      if (res.merchant) setPayee(res.merchant)
      const validCat =
        res.suggested_category && cats.some((c) => c.slug === res.suggested_category)
          ? res.suggested_category
          : null
      if (validCat && !categoryTouched) setCategory(validCat)
      const effectiveDate = res.date && res.date <= today() ? res.date : dateIst
      if (res.date && res.date <= today()) setDateIst(res.date)
      if (res.return_days_hint) {
        setReturnUntil(addDaysIso(effectiveDate, res.return_days_hint))
        setBillDatesOpen(true)
      }
      if (res.warranty_months_hint) {
        setWarrantyUntil(addMonthsIso(effectiveDate, res.warranty_months_hint))
        setBillDatesOpen(true)
      }
      if (res.image_base64 && res.mime_type) {
        setReceiptB64(res.image_base64)
        setReceiptMime(res.mime_type)
        setReceiptSize(res.size_bytes)
      }
      setDirection('debit')
      const catLabel = validCat ? cats.find((c) => c.slug === validCat)?.name ?? null : null
      const hits = [
        res.amount_paise ? 'amount' : null,
        res.merchant ? 'merchant' : null,
        catLabel,
        res.date ? 'date' : null,
        res.return_days_hint ? `${res.return_days_hint}d return` : null,
        res.warranty_months_hint ? `${res.warranty_months_hint}m warranty` : null,
      ].filter(Boolean)
      setScanNote(hits.length ? `Scanned on-device: ${hits.join(', ')}` : 'Receipt attached on-device.')
    } catch {
      setScanNote('Could not scan receipt. You can still type details manually.')
    } finally {
      setScanBusy(false)
    }
  }

  const handleWebFile = async (file: File | undefined) => {
    if (!file) return
    setScanNote('')
    try {
      const prep = await prepareWebAttachment(file)
      setReceiptB64(prep.image_base64)
      setReceiptMime(prep.mime_type)
      setReceiptSize(prep.size_bytes)
      setScanNote(`Receipt attached (${Math.max(1, Math.round(prep.size_bytes / 1024))} KB)`)
    } catch (e) {
      setScanNote(e instanceof Error ? e.message : 'Could not prepare receipt file.')
    }
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!paise || saving) return
    const catSlug = direction === 'debit' ? category : null
    const catName = cats.find((c) => c.slug === catSlug)?.name
    const txnPayload = {
      direction,
      amount_paise: paise,
      counterparty: payee.trim() || null,
      txn_time_utc: toTxnUtc(dateIst),
      category: catSlug,
      label_id: labelId ? Number(labelId) : null,
      channel,
    }

    // If user attached a receipt/warranty, create the txn online-first so we immediately attach the bill.
    if (hasBillData && direction === 'debit' && api.createManualTxnNow) {
      setSaving(true)
      try {
        const created = await api.createManualTxnNow(txnPayload, crypto.randomUUID())
        await enqueue(
          actions.createAttachment(created.id, payee.trim() || 'Receipt', {
            label: warrantyUntil ? 'Warranty card' : 'Receipt',
            merchant_note: payee.trim() || null,
            return_until_date: returnUntil || null,
            warranty_until_date: warrantyUntil || null,
            file_base64: receiptB64,
            mime_type: receiptMime,
          }),
        )
        void refresh()
        onClose()
        return
      } catch {
        // Offline or server sleeping: fall back cleanly to outbox manual transaction.
      } finally {
        setSaving(false)
      }
    }

    void enqueue(
      actions.createManualTxn({
        ...txnPayload,
        category_name: catName,
      }),
    )
    onClose()
  }

  return (
    <Sheet title="Add payment or bill" tall onClose={onClose}>
      <form className="space-y-3.5 px-4 py-4 text-sm" onSubmit={(e) => void submit(e)}>
        <div role="group" aria-label="Type" className="grid grid-cols-2 gap-1 rounded-lg border border-line bg-surface p-1">
          {(['debit', 'credit'] as const).map((d) => (
            <button
              key={d}
              type="button"
              aria-pressed={direction === d}
              onClick={() => setDirection(d)}
              className={`min-h-10 rounded-md font-medium ${direction === d ? 'bg-press text-ink' : 'text-muted'}`}
            >
              {d === 'debit' ? 'Spent (Debit)' : 'Received (Credit)'}
            </button>
          ))}
        </div>

        {direction === 'debit' && (
          <div
            ref={scanCardRef}
            tabIndex={-1}
            className={`rounded-xl border p-3 outline-none ${billFocus ? 'border-accent/60 bg-accent/5' : 'border-line bg-bg'}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-xs font-semibold text-ink">Scan receipt (on-device)</p>
                <p className="text-[0.6875rem] text-muted">Prefills amount, merchant, category, date &amp; warranty locally</p>
                <p className="text-[0.6875rem] text-muted">For best results, use Gallery or frame only the bill.</p>
              </div>
              <div className="flex gap-1.5">
                {isNativeOcrAvailable() ? (
                  <>
                    <button
                      type="button"
                      disabled={scanBusy}
                      onClick={() => void handleNativeScan('camera')}
                      className="min-h-9 rounded-full bg-accent px-3 text-xs font-semibold text-on-accent"
                    >
                      {scanBusy ? 'Scanning…' : 'Camera'}
                    </button>
                    <button
                      type="button"
                      disabled={scanBusy}
                      onClick={() => void handleNativeScan('gallery')}
                      className="min-h-9 rounded-full border border-line bg-surface px-3 text-xs font-medium text-ink"
                    >
                      Gallery
                    </button>
                  </>
                ) : (
                  <>
                    <input
                      ref={fileRef}
                      type="file"
                      accept="image/jpeg,image/png,image/webp,application/pdf"
                      className="hidden"
                      onChange={(e) => void handleWebFile(e.target.files?.[0])}
                    />
                    <button
                      type="button"
                      onClick={() => fileRef.current?.click()}
                      className="min-h-9 rounded-full border border-line bg-surface px-3 text-xs font-medium text-ink"
                    >
                      Attach receipt
                    </button>
                  </>
                )}
              </div>
            </div>
            {(scanNote || receiptSize) && (
              <div className="mt-2 flex items-center justify-between gap-2 text-xs">
                <span className="text-positive">
                  {scanNote || `Receipt ready (${Math.max(1, Math.round((receiptSize ?? 0) / 1024))} KB)`}
                </span>
                {receiptB64 && (
                  <button
                    type="button"
                    className="text-danger"
                    onClick={() => {
                      setReceiptB64(null)
                      setReceiptMime(null)
                      setReceiptSize(null)
                      setScanNote('')
                    }}
                  >
                    Remove
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        <label className="block text-xs text-muted">
          Amount (₹)
          <input
            type="text"
            inputMode="decimal"
            autoFocus={!billFocus}
            required
            placeholder="0"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="mt-1 min-h-14 w-full rounded-lg border border-line bg-surface px-3 text-2xl font-semibold tabular-nums text-ink"
          />
        </label>

        <label className="block text-xs text-muted">
          {direction === 'debit' ? 'Paid to / note' : 'Received from / note'}
          <input
            type="text"
            maxLength={120}
            placeholder={direction === 'debit' ? 'e.g. Auto rickshaw, Tea stall' : 'e.g. Friend cash'}
            value={payee}
            onChange={(e) => setPayee(e.target.value)}
            className={field}
          />
        </label>

        {direction === 'debit' && cats.length > 0 && (
          <label className="block text-xs text-muted">
            Category
            <select
              className={field}
              value={category}
              onChange={(e) => {
                setCategory(e.target.value)
                setCategoryTouched(true)
              }}
            >
              {cats.map((c) => (
                <option key={c.slug} value={c.slug}>{c.name}</option>
              ))}
            </select>
          </label>
        )}

        <div className="grid grid-cols-2 gap-2">
          <label className="block text-xs text-muted">
            Date
            <input type="date" max={today()} value={dateIst} onChange={(e) => setDateIst(e.target.value)} className={field} />
          </label>
          <label className="block text-xs text-muted">
            Mode
            <select className={field} value={channel} onChange={(e) => setChannel(e.target.value as Channel)}>
              {CHANNELS.map(([v, name]) => (
                <option key={v} value={v}>{name}</option>
              ))}
            </select>
          </label>
        </div>

        {direction === 'debit' && (
          <div className="rounded-xl border border-line bg-bg p-3">
            <button
              type="button"
              aria-expanded={billDatesOpen}
              onClick={() => setBillDatesOpen((v) => !v)}
              className="flex w-full items-center justify-between text-left text-xs font-semibold text-ink"
            >
              <span>
                Return window &amp; warranty{returnUntil || warrantyUntil ? ' · Set' : ' (optional)'}
              </span>
              <span className="text-muted">{billDatesOpen ? 'Hide' : 'Add'}</span>
            </button>
            {billDatesOpen && (
              <div className="mt-3 space-y-2.5">
                <div className="flex flex-wrap gap-1.5">
                  {RETURN_PRESETS.map((p) => (
                    <button
                      key={p.days}
                      type="button"
                      onClick={() => setReturnUntil(addDaysIso(dateIst, p.days))}
                      className="min-h-8 rounded-full border border-line bg-surface px-2.5 text-[0.6875rem] font-medium text-ink active:bg-press"
                    >
                      {p.label}
                    </button>
                  ))}
                  {WARRANTY_PRESETS.map((p) => (
                    <button
                      key={p.months}
                      type="button"
                      onClick={() => setWarrantyUntil(addMonthsIso(dateIst, p.months))}
                      className="min-h-8 rounded-full border border-line bg-surface px-2.5 text-[0.6875rem] font-medium text-ink active:bg-press"
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label className="block text-xs text-muted">
                    Return until
                    <input type="date" value={returnUntil} onChange={(e) => setReturnUntil(e.target.value)} className={field} />
                  </label>
                  <label className="block text-xs text-muted">
                    Warranty until
                    <input type="date" value={warrantyUntil} onChange={(e) => setWarrantyUntil(e.target.value)} className={field} />
                  </label>
                </div>
              </div>
            )}
          </div>
        )}

        {labels.length > 0 && (
          <label className="block text-xs text-muted">
            Label (optional)
            <select className={field} value={labelId} onChange={(e) => setLabelId(e.target.value)}>
              <option value="">None</option>
              {labels.map((l) => (
                <option key={l.id} value={l.id}>{l.name}</option>
              ))}
            </select>
          </label>
        )}

        <div className="flex items-center gap-2 pt-1">
          <Button type="submit" kind="primary" disabled={!paise || saving} className="flex-1">
            {saving ? 'Saving…' : `Save ${direction === 'debit' ? 'expense' : 'credit'}`}
          </Button>
          <Button type="button" onClick={onClose}>Cancel</Button>
        </div>
        <p className="text-xs text-muted">Works offline: saved on this phone first and synced automatically.</p>
      </form>
    </Sheet>
  )
}
