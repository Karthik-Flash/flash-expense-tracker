import { useEffect, useRef, useState } from 'react'

import type { AttachmentLineItem } from '../api/types.ts'
import { actions, enqueue } from '../data/outbox.ts'
import { useSnapshot } from '../data/store.ts'
import { addDaysIso, addMonthsIso, RETURN_PRESETS, takeBillAddFocus, WARRANTY_PRESETS } from '../lib/bills.ts'
import { today } from '../lib/dates.ts'
import { parsePaise } from '../lib/money.ts'
import { formatUpiAmount } from '../lib/splits.ts'
import { deleteLocalBillRef, isNativeOcrAvailable, openBillInGallery, scanReceiptNative } from '../native/ocr.ts'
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

/** Fast offline-safe manual entry sheet with on-device ML Kit OCR v2 & local Gallery bill refs (D-180–D-183). */
export function AddTxnSheet({ onClose }: { onClose: () => void }) {
  const [load] = useSnapshot()
  const cats = load.status === 'ready' ? load.data.categories.filter((c) => c.slug !== 'uncategorised') : []
  const labels = load.status === 'ready' ? load.data.labels : []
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

  // Local phone-Gallery bill reference & return/warranty dates (zero cloud binary uploads, D-183)
  const [saveToGallery, setSaveToGallery] = useState(true)
  const [scanBusy, setScanBusy] = useState(false)
  const [scanNote, setScanNote] = useState('')
  const [localRefKey, setLocalRefKey] = useState<string | null>(null)
  const [savedToGallery, setSavedToGallery] = useState(false)
  const [scanSource, setScanSource] = useState<'camera' | 'gallery' | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [receiptMime, setReceiptMime] = useState<string | null>(null)
  const [lineItems, setLineItems] = useState<AttachmentLineItem[]>([])
  const [returnUntil, setReturnUntil] = useState('')
  const [warrantyUntil, setWarrantyUntil] = useState('')
  const [billDatesOpen, setBillDatesOpen] = useState<boolean>(billFocus)

  useEffect(() => {
    if (billFocus) {
      scanCardRef.current?.scrollIntoView({ block: 'nearest' })
      scanCardRef.current?.focus()
    }
  }, [billFocus])

  const paise = parsePaise(amount)
  const field = 'mt-1 min-h-11 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink'
  const hasBillData = Boolean(localRefKey || returnUntil || warrantyUntil || lineItems.length > 0)

  const handleNativeScan = async (source: 'camera' | 'gallery') => {
    setScanBusy(true)
    setScanNote('')
    try {
      const res = await scanReceiptNative(source, saveToGallery)
      if (res.cancelled) return
      if (localRefKey && res.local_ref_key && localRefKey !== res.local_ref_key) {
        void deleteLocalBillRef(localRefKey)
      }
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
      if (res.local_ref_key) {
        setLocalRefKey(res.local_ref_key)
        setSavedToGallery(Boolean(res.saved_to_gallery))
        setScanSource(source)
        setPreviewUrl(res.preview_data_url ?? null)
        setReceiptMime(res.mime_type)
      }
      const items = (res.line_items ?? []).filter((i) => i.name && i.amount_paise > 0)
      setLineItems(items)
      setDirection('debit')

      const catLabel = validCat ? cats.find((c) => c.slug === validCat)?.name ?? null : null
      const effectiveCat = validCat ?? category
      const scannedNoun = effectiveCat === 'food_drinks' ? (items.length === 1 ? 'dish' : 'dishes') : items.length === 1 ? 'item' : 'items'
      const hits = [
        res.amount_paise ? 'amount' : null,
        res.merchant ? 'merchant' : null,
        catLabel,
        res.date ? 'date' : null,
        items.length ? `${items.length} ${scannedNoun}` : null,
        res.return_days_hint ? `${res.return_days_hint}d return` : null,
        res.warranty_months_hint ? `${res.warranty_months_hint}m warranty` : null,
      ].filter(Boolean)
      setScanNote(
        hits.length
          ? `Scanned on-device: ${hits.join(', ')}`
          : source === 'gallery'
            ? 'Linked to Gallery photo on this phone.'
            : 'Saved bill photo on this phone.',
      )
    } catch {
      setScanNote('Could not scan receipt. You can still type details manually.')
    } finally {
      setScanBusy(false)
    }
  }

  const removeLinkedBill = () => {
    if (localRefKey) void deleteLocalBillRef(localRefKey)
    setLocalRefKey(null)
    setSavedToGallery(false)
    setScanSource(null)
    setPreviewUrl(null)
    setReceiptMime(null)
    setLineItems([])
    setScanNote('')
  }

  const handleClose = () => {
    if (localRefKey) void deleteLocalBillRef(localRefKey)
    onClose()
  }

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!paise) return
    const catSlug = direction === 'debit' ? category : null
    const catName = cats.find((c) => c.slug === catSlug)?.name
    const attachment =
      hasBillData && direction === 'debit'
        ? {
            label: warrantyUntil ? 'Warranty card' : 'Receipt',
            merchant_note: payee.trim() || null,
            return_until_date: returnUntil || null,
            warranty_until_date: warrantyUntil || null,
            local_ref_key: localRefKey,
            line_items: lineItems.length > 0 ? lineItems : undefined,
            mime_type: receiptMime,
          }
        : null

    // Single atomic offline-safe outbox op (POST /transactions with optional inline attachment).
    void enqueue(
      actions.createManualTxn({
        direction,
        amount_paise: paise,
        counterparty: payee.trim() || null,
        txn_time_utc: toTxnUtc(dateIst),
        category: catSlug,
        category_name: catName,
        label_id: labelId ? Number(labelId) : null,
        channel,
        attachment,
      }),
    )
    onClose()
  }

  return (
    <Sheet title="Add payment or bill" tall onClose={handleClose}>
      <form className="space-y-3.5 px-4 py-4 text-sm" onSubmit={submit}>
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
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-ink">Scan receipt (100% on-device)</p>
                <p className="text-[0.6875rem] text-muted">
                  Photos stay in your phone’s Gallery — never uploaded to the cloud.
                </p>
                <p className="text-[0.6875rem] text-muted">For best results, use Gallery or frame only the bill.</p>
              </div>
              {isNativeOcrAvailable() ? (
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    disabled={scanBusy}
                    onClick={() => void handleNativeScan('camera')}
                    className="min-h-9 rounded-full bg-accent px-3 text-xs font-semibold text-on-accent active:scale-95"
                  >
                    {scanBusy ? 'Scanning…' : 'Camera'}
                  </button>
                  <button
                    type="button"
                    disabled={scanBusy}
                    onClick={() => void handleNativeScan('gallery')}
                    className="min-h-9 rounded-full border border-line bg-surface px-3 text-xs font-medium text-ink active:scale-95"
                  >
                    Gallery
                  </button>
                </div>
              ) : (
                <span className="rounded-full border border-line bg-surface px-2.5 py-1 text-[0.6875rem] text-muted">
                  Scan on Android app
                </span>
              )}
            </div>

            {isNativeOcrAvailable() && (
              <label className="mt-2.5 flex cursor-pointer items-center gap-2 text-xs text-muted">
                <input
                  type="checkbox"
                  checked={saveToGallery}
                  onChange={(e) => setSaveToGallery(e.target.checked)}
                  className="size-4 accent-accent"
                />
                <span>Save photo to phone Gallery (Pictures/Flash Bills)</span>
              </label>
            )}

            {(localRefKey || scanNote) && (
              <div className="mt-2.5 flex items-center gap-2.5 rounded-xl border border-line bg-surface p-2">
                {previewUrl && (
                  <img
                    src={previewUrl}
                    alt="Scanned receipt"
                    className="size-12 shrink-0 rounded-lg border border-line object-cover"
                  />
                )}
                <div className="min-w-0 flex-1 text-xs">
                  {localRefKey && (
                    <span className="inline-block rounded-full bg-positive/15 px-2 py-0.5 text-[0.6875rem] font-medium text-positive">
                      {scanSource === 'gallery'
                        ? 'Linked to Gallery photo'
                        : savedToGallery
                          ? 'Saved to Gallery'
                          : 'Saved privately on phone'}
                    </span>
                  )}
                  {scanNote && <p className="mt-1 text-ink">{scanNote}</p>}
                  {localRefKey && (
                    <button
                      type="button"
                      onClick={() => void openBillInGallery(localRefKey)}
                      className="mt-1 text-[0.6875rem] font-medium text-accent"
                    >
                      Open in Gallery ↗
                    </button>
                  )}
                </div>
                {localRefKey && (
                  <button type="button" className="shrink-0 px-2 py-1 text-xs text-danger" onClick={removeLinkedBill}>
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
          <Button type="submit" kind="primary" disabled={!paise} className="flex-1">
            {hasBillData && direction === 'debit'
              ? 'Save bill & expense'
              : `Save ${direction === 'debit' ? 'expense' : 'credit'}`}
          </Button>
          <Button type="button" onClick={handleClose}>Cancel</Button>
        </div>
        <p className="text-xs text-muted">
          Saved atomically in one tap. Works offline and syncs metadata automatically.
        </p>
      </form>
    </Sheet>
  )
}
