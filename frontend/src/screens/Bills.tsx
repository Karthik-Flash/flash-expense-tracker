import { useRef, useState } from 'react'

import type { Attachment, Txn } from '../api/types.ts'
import { actions, enqueue } from '../data/outbox.ts'
import { useSnapshot } from '../data/store.ts'
import { addDaysIso, addMonthsIso, daysUntil, formatCountdown, isActiveWarranty, isExpiringSoon, requestBillAddFocus, RETURN_PRESETS, WARRANTY_PRESETS } from '../lib/bills.ts'
import { dayKey, dayLabel, today } from '../lib/dates.ts'
import { rupees } from '../lib/money.ts'
import { isNativeOcrAvailable, prepareWebAttachment, scanReceiptNative } from '../native/ocr.ts'
import { useApp, useNav } from '../state.tsx'
import { Button, Empty, Sheet } from '../ui.tsx'
import { nameOf } from './common.ts'

type BillsTab = 'expiring' | 'warranties' | 'all'
const LABELS = ['Receipt', 'Invoice', 'Warranty card'] as const
const PILL = 'min-h-9 rounded-full border border-line bg-bg px-3 text-xs font-medium text-ink active:bg-press'
const FIELD = 'mt-1 min-h-11 w-full rounded-xl border border-line bg-bg px-3 text-sm text-ink'

function ReceiptViewerModal({
  url,
  mimeType,
  title,
  onClose,
}: {
  url: string
  mimeType: string | null
  title: string
  onClose: () => void
}) {
  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-ink/90 p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="flex items-center justify-between gap-3 pb-3 text-white">
        <p className="min-w-0 truncate text-sm font-semibold">{title}</p>
        <button type="button" onClick={onClose} className="min-h-10 rounded-lg bg-white/15 px-3 text-sm font-medium text-white">
          Close
        </button>
      </div>
      <div className="flex flex-1 items-center justify-center overflow-auto">
        {mimeType === 'application/pdf' ? (
          <div className="rounded-2xl bg-surface p-6 text-center text-sm text-ink">
            <p className="font-medium">PDF receipt ready</p>
            <a href={url} target="_blank" rel="noopener noreferrer" className="mt-3 inline-block rounded-xl bg-accent px-4 py-2.5 font-semibold text-on-accent">
              Open PDF
            </a>
          </div>
        ) : (
          <img src={url} alt={title} className="max-h-full max-w-full rounded-xl object-contain" />
        )}
      </div>
    </div>
  )
}

/** Bills & Warranties Pro Hub (?bills, UpgradePhase 4, D-179). */
export function BillsSheet({ onClose }: { onClose: () => void }) {
  const [load] = useSnapshot()
  const { api } = useApp()
  const { open } = useNav()
  const [tab, setTab] = useState<BillsTab>('expiring')
  const [editing, setEditing] = useState<Attachment | null>(null)
  const [editLabel, setEditLabel] = useState('Receipt')
  const [editNote, setEditNote] = useState('')
  const [editReturn, setEditReturn] = useState('')
  const [editWarranty, setEditWarranty] = useState('')
  const [viewing, setViewing] = useState<{ url: string; mime: string | null; title: string } | null>(null)
  const [viewErr, setViewErr] = useState('')
  const [loadingId, setLoadingId] = useState<number | null>(null)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [pickingTxn, setPickingTxn] = useState(false)
  const [txnQuery, setTxnQuery] = useState('')
  const [attachingTxn, setAttachingTxn] = useState<Txn | null>(null)

  const todayIso = today()
  const snap = load.status === 'ready' ? load.data : null
  const all = snap?.attachments ?? []
  const txnById = new Map((snap?.transactions ?? []).map((t) => [t.id, t]))
  const attachedTxnIds = new Set(all.map((a) => a.transaction_id))

  const unattachedDebits = (snap?.transactions ?? [])
    .filter((t) => t.direction === 'debit' && t.role !== 'ignored' && t.role !== 'duplicate' && !attachedTxnIds.has(t.id))
    .sort((a, b) => (a.time_utc < b.time_utc ? 1 : a.time_utc > b.time_utc ? -1 : b.id - a.id))
  const q = txnQuery.trim().toLowerCase()
  const matchingDebits = (
    q
      ? unattachedDebits.filter((t) => {
          const hay = `${nameOf(t)} ${t.identifier ?? ''} ${t.category_name ?? ''} ${rupees(t.amount_paise, true)}`.toLowerCase()
          return hay.includes(q)
        })
      : unattachedDebits
  ).slice(0, 40)

  const expiring = all.filter((a) => isExpiringSoon(a, todayIso))
  const activeWarranties = all.filter((a) => isActiveWarranty(a, todayIso))
  const shown = tab === 'expiring' ? expiring : tab === 'warranties' ? activeWarranties : all
  const showBillsFab = !editing && !viewing && !addMenuOpen && !pickingTxn && !attachingTxn

  const startEdit = (att: Attachment) => {
    setEditing(att)
    setEditLabel(att.label)
    setEditNote(att.merchant_note ?? '')
    setEditReturn(att.return_until_date ?? '')
    setEditWarranty(att.warranty_until_date ?? '')
  }

  const openFile = async (att: Attachment, title: string) => {
    setViewErr('')
    if (!api.attachmentUrl) return
    setLoadingId(att.id)
    try {
      const res = await api.attachmentUrl(att.id)
      setViewing({ url: res.url, mime: res.mime_type, title })
    } catch (e) {
      setViewErr(e instanceof Error ? e.message : 'Could not open receipt.')
    } finally {
      setLoadingId(null)
    }
  }

  if (attachingTxn) {
    return (
      <Sheet title={`Attach bill · ${nameOf(attachingTxn)}`} tall onClose={() => setAttachingTxn(null)}>
        <AttachBillView
          txn={attachingTxn}
          existing={all.filter((a) => a.transaction_id === attachingTxn.id)}
          onBack={() => setAttachingTxn(null)}
        />
      </Sheet>
    )
  }

  if (pickingTxn) {
    return (
      <Sheet title="Attach to payment" tall onClose={() => { setPickingTxn(false); setTxnQuery('') }}>
        <div className="space-y-3 px-4 py-4 text-sm">
          <button
            type="button"
            onClick={() => { setPickingTxn(false); setTxnQuery('') }}
            className="min-h-10 text-sm font-medium text-accent"
          >
            ← Back to Bills &amp; Warranties
          </button>
          <input
            type="search"
            autoFocus
            value={txnQuery}
            onChange={(e) => setTxnQuery(e.target.value)}
            placeholder="Search payee, category, or amount…"
            aria-label="Search recent payments"
            className="min-h-11 w-full rounded-xl border border-line bg-bg px-3 text-sm text-ink"
          />
          {matchingDebits.length === 0 ? (
            <Empty>
              {q ? 'No matching payments without a bill.' : 'All recent payments already have bills attached.'}
            </Empty>
          ) : (
            <ul className="space-y-2">
              {matchingDebits.map((t) => (
                <li key={t.id}>
                  <button
                    type="button"
                    onClick={() => {
                      setAttachingTxn(t)
                      setPickingTxn(false)
                      setTxnQuery('')
                    }}
                    className="flex min-h-14 w-full items-center justify-between gap-3 rounded-2xl border border-line bg-bg px-3.5 py-2.5 text-left active:bg-press"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-semibold text-ink">{nameOf(t)}</p>
                      <p className="mt-0.5 truncate text-xs text-muted">
                        {dayLabel(t.time_utc)}
                        {t.category_name ? ` · ${t.category_name}` : ''}
                      </p>
                    </div>
                    <span className="shrink-0 font-semibold tabular-nums text-ink">{rupees(t.amount_paise, true)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Sheet>
    )
  }

  return (
    <Sheet title="Bills & Warranties" tall onClose={onClose}>
      <div className="space-y-4 px-4 pt-4 pb-24 text-sm">
        <div className="grid grid-cols-3 gap-1.5 rounded-2xl border border-line bg-bg p-1.5" role="tablist" aria-label="Filter bills">
          {(
            [
              ['expiring', `Expiring (${expiring.length})`],
              ['warranties', `Warranties (${activeWarranties.length})`],
              ['all', `All (${all.length})`],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={tab === k}
              onClick={() => setTab(k)}
              className={`min-h-10 rounded-xl px-1 text-xs font-semibold transition ${tab === k ? 'bg-surface text-ink shadow-xs' : 'text-muted'}`}
            >
              {label}
            </button>
          ))}
        </div>

        {viewErr && (
          <p role="alert" className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
            {viewErr}
          </p>
        )}

        {editing && (
          <form
            className="space-y-3 rounded-2xl border border-accent/40 bg-bg p-4"
            onSubmit={(e) => {
              e.preventDefault()
              void enqueue(
                actions.updateAttachment(editing.id, editing.merchant_note || editing.label, {
                  label: editLabel,
                  merchant_note: editNote.trim() || null,
                  return_until_date: editReturn || null,
                  warranty_until_date: editWarranty || null,
                }),
              )
              setEditing(null)
            }}
          >
            <div className="flex items-center justify-between">
              <p className="font-semibold">Edit bill details</p>
              <button type="button" onClick={() => setEditing(null)} className="text-xs text-muted">
                Cancel
              </button>
            </div>
            <label className="block text-xs text-muted">
              Type
              <select className={FIELD} value={editLabel} onChange={(e) => setEditLabel(e.target.value)}>
                {LABELS.map((l) => <option key={l} value={l}>{l}</option>)}
              </select>
            </label>
            <label className="block text-xs text-muted">
              Item / note
              <input maxLength={160} value={editNote} onChange={(e) => setEditNote(e.target.value)} className={FIELD} />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block text-xs text-muted">
                Return until
                <input type="date" value={editReturn} onChange={(e) => setEditReturn(e.target.value)} className={FIELD} />
              </label>
              <label className="block text-xs text-muted">
                Warranty until
                <input type="date" value={editWarranty} onChange={(e) => setEditWarranty(e.target.value)} className={FIELD} />
              </label>
            </div>
            <Button type="submit" kind="primary" className="w-full">Save changes</Button>
          </form>
        )}

        {shown.length === 0 ? (
          <Empty>
            {tab === 'expiring'
              ? 'No return windows or warranties expiring soon.'
              : tab === 'warranties'
                ? 'No active warranties tracked yet. Attach one from any payment or scan a receipt from +.'
                : 'No bills or warranties saved yet. Tap + and Scan receipt, or open any payment to attach one.'}
          </Empty>
        ) : (
          <ul className="space-y-2.5">
            {shown.map((att) => {
              const txn = txnById.get(att.transaction_id)
              const title = att.merchant_note || (txn ? nameOf(txn) : att.label)
              const rd = daysUntil(att.return_until_date, todayIso)
              const wd = daysUntil(att.warranty_until_date, todayIso)
              const rBadge = rd !== null ? formatCountdown(rd, 'return') : null
              const wBadge = wd !== null ? formatCountdown(wd, 'warranty') : null
              return (
                <li key={att.id} className="rounded-2xl border border-line bg-bg p-3.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-semibold">{title}</p>
                      <p className="mt-0.5 text-xs text-muted">
                        {att.label}
                        {txn ? ` · ${dayLabel(txn.time_utc)}` : ''}
                        {att.has_file ? ' · Photo saved' : ''}
                      </p>
                    </div>
                    {txn && <span className="shrink-0 font-semibold tabular-nums">{rupees(txn.amount_paise, true)}</span>}
                  </div>
                  {(rBadge || wBadge) && (
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {rBadge && (
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                            rBadge.urgent
                              ? 'bg-danger/15 text-danger'
                              : rBadge.expired
                                ? 'bg-surface text-muted'
                                : 'bg-accent/15 text-accent'
                          }`}
                        >
                          {rBadge.text}
                        </span>
                      )}
                      {wBadge && (
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                            wBadge.urgent
                              ? 'bg-danger/15 text-danger'
                              : wBadge.expired
                                ? 'bg-surface text-muted'
                                : 'bg-positive/15 text-positive'
                          }`}
                        >
                          {wBadge.text}
                        </span>
                      )}
                    </div>
                  )}
                  <div className="mt-3 flex flex-wrap justify-end gap-1.5">
                    {att.has_file && (
                      <button
                        type="button"
                        disabled={loadingId === att.id}
                        onClick={() => void openFile(att, title)}
                        className="min-h-9 rounded-full bg-accent px-3.5 text-xs font-semibold text-on-accent"
                      >
                        {loadingId === att.id ? 'Opening…' : 'View receipt'}
                      </button>
                    )}
                    <button type="button" className={PILL} onClick={() => startEdit(att)}>
                      Edit
                    </button>
                    {txn && (
                      <button
                        type="button"
                        className={PILL}
                        onClick={() => open({ sheet: null, txn: txn.id })}
                      >
                        Payment
                      </button>
                    )}
                    <button
                      type="button"
                      className="min-h-9 px-2 text-xs font-medium text-danger"
                      onClick={() => void enqueue(actions.deleteAttachment(att.id, title))}
                    >
                      Delete
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {showBillsFab && (
        <div className="pointer-events-none fixed inset-x-0 bottom-[calc(1.25rem+env(safe-area-inset-bottom))] z-40 mx-auto flex max-w-[480px] justify-end px-4">
          <button
            type="button"
            onClick={() => setAddMenuOpen(true)}
            aria-label="Add bill or warranty"
            className="pointer-events-auto flex size-14 items-center justify-center rounded-full bg-accent text-2xl leading-none font-medium text-on-accent shadow-lg active:scale-95"
          >
            +
          </button>
        </div>
      )}

      {addMenuOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-ink/50"
          role="dialog"
          aria-modal="true"
          aria-label="Add bill or warranty"
          onClick={() => setAddMenuOpen(false)}
        >
          <div
            className="w-full max-w-[480px] rounded-t-2xl border-t border-line bg-surface px-4 pt-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-3">
              <p className="text-base font-semibold text-ink">Add bill or warranty</p>
              <button
                type="button"
                onClick={() => setAddMenuOpen(false)}
                className="min-h-9 px-2 text-xs font-medium text-muted"
              >
                Close
              </button>
            </div>
            <div className="space-y-2.5">
              <button
                type="button"
                onClick={() => {
                  setAddMenuOpen(false)
                  requestBillAddFocus()
                  open({ sheet: 'add' })
                }}
                className="flex w-full flex-col items-start rounded-2xl border border-accent/40 bg-bg px-4 py-3.5 text-left active:bg-press"
              >
                <span className="text-sm font-semibold text-ink">Scan / add new bill &amp; expense</span>
                <span className="mt-0.5 text-xs text-muted">
                  Scan a receipt on-device or log a new expense with return &amp; warranty dates
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setAddMenuOpen(false)
                  setPickingTxn(true)
                }}
                className="flex w-full flex-col items-start rounded-2xl border border-line bg-bg px-4 py-3.5 text-left active:bg-press"
              >
                <span className="text-sm font-semibold text-ink">Attach to existing payment</span>
                <span className="mt-0.5 text-xs text-muted">
                  Pick a recent payment to attach a bill photo, return window, or warranty
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {viewing && (
        <ReceiptViewerModal
          url={viewing.url}
          mimeType={viewing.mime}
          title={viewing.title}
          onClose={() => setViewing(null)}
        />
      )}
    </Sheet>
  )
}

/** Attach/manage bill & warranty inside TxnSheet (step = 'bill', D-179, D-180). */
export function AttachBillView({
  txn,
  existing,
  onBack,
}: {
  txn: Txn
  existing: Attachment[]
  onBack: () => void
}) {
  const { api } = useApp()
  const baseDate = dayKey(txn.time_utc)
  const fileRef = useRef<HTMLInputElement>(null)
  const [label, setLabel] = useState<string>('Invoice')
  const [note, setNote] = useState(nameOf(txn))
  const [returnUntil, setReturnUntil] = useState('')
  const [warrantyUntil, setWarrantyUntil] = useState('')
  const [fileB64, setFileB64] = useState<string | null>(null)
  const [mime, setMime] = useState<string | null>(null)
  const [sizeBytes, setSizeBytes] = useState<number | null>(null)
  const [scanMsg, setScanMsg] = useState('')
  const [scanning, setScanning] = useState(false)
  const [viewing, setViewing] = useState<{ url: string; mime: string | null; title: string } | null>(null)

  const handleNativeScan = async (source: 'camera' | 'gallery') => {
    setScanning(true)
    setScanMsg('')
    try {
      const res = await scanReceiptNative(source)
      if (res.cancelled) return
      if (res.image_base64 && res.mime_type) {
        setFileB64(res.image_base64)
        setMime(res.mime_type)
        setSizeBytes(res.size_bytes)
      }
      if (res.return_days_hint) setReturnUntil(addDaysIso(baseDate, res.return_days_hint))
      if (res.warranty_months_hint) setWarrantyUntil(addMonthsIso(baseDate, res.warranty_months_hint))
      if (res.merchant && note === nameOf(txn)) setNote(res.merchant)
      setScanMsg(
        res.return_days_hint || res.warranty_months_hint
          ? 'Receipt scanned on-device · warranty/return dates prefilled.'
          : 'Receipt compressed on-device and ready to attach.',
      )
    } catch {
      setScanMsg('Could not scan receipt. You can still save dates below.')
    } finally {
      setScanning(false)
    }
  }

  const handleWebFile = async (file: File | undefined) => {
    if (!file) return
    setScanMsg('')
    try {
      const prepared = await prepareWebAttachment(file)
      setFileB64(prepared.image_base64)
      setMime(prepared.mime_type)
      setSizeBytes(prepared.size_bytes)
      setScanMsg(`Attached (${Math.max(1, Math.round(prepared.size_bytes / 1024))} KB)`)
    } catch (e) {
      setScanMsg(e instanceof Error ? e.message : 'Could not prepare file.')
    }
  }

  const saveBill = (e: React.FormEvent) => {
    e.preventDefault()
    void enqueue(
      actions.createAttachment(txn.id, nameOf(txn), {
        label,
        merchant_note: note.trim() || null,
        return_until_date: returnUntil || null,
        warranty_until_date: warrantyUntil || null,
        file_base64: fileB64,
        mime_type: mime,
      }),
    )
    onBack()
  }

  return (
    <div className="space-y-4 px-4 py-4 text-sm">
      <div className="flex items-center justify-between">
        <button type="button" onClick={onBack} className="min-h-10 text-sm font-medium text-accent">
          ← Back
        </button>
        <span className="text-xs font-medium text-muted">{rupees(txn.amount_paise, true)}</span>
      </div>

      {existing.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs font-semibold tracking-wide text-muted uppercase">Saved on this payment</p>
          {existing.map((att) => (
            <div key={att.id} className="flex items-center justify-between gap-2 rounded-xl border border-line bg-bg p-3">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{att.merchant_note || att.label}</p>
                <p className="text-xs text-muted">
                  {[
                    att.return_until_date ? `Return by ${att.return_until_date}` : null,
                    att.warranty_until_date ? `Warranty until ${att.warranty_until_date}` : null,
                    att.has_file ? 'Photo saved' : null,
                  ]
                    .filter(Boolean)
                    .join(' · ') || att.label}
                </p>
              </div>
              <div className="flex shrink-0 gap-1.5">
                {att.has_file && (
                  <button
                    type="button"
                    className={PILL}
                    onClick={() =>
                      void api
                        .attachmentUrl?.(att.id)
                        .then((r) => setViewing({ url: r.url, mime: r.mime_type, title: att.merchant_note || att.label }))
                        .catch(() => setScanMsg('Could not open receipt right now.'))
                    }
                  >
                    View
                  </button>
                )}
                <button
                  type="button"
                  className="min-h-9 px-2 text-xs text-danger"
                  onClick={() => void enqueue(actions.deleteAttachment(att.id, att.merchant_note || att.label))}
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <form className="space-y-3.5" onSubmit={saveBill}>
        <div className="rounded-2xl border border-line bg-bg p-3.5">
          <p className="text-xs font-semibold text-ink">Receipt photo / PDF (optional)</p>
          <p className="mt-0.5 text-xs text-muted">Compressed on-device (≤5 MB). OCR runs privately on your phone.</p>
          <div className="mt-2.5 flex flex-wrap gap-2">
            {isNativeOcrAvailable() ? (
              <>
                <Button type="button" disabled={scanning} onClick={() => void handleNativeScan('camera')}>
                  {scanning ? 'Scanning…' : 'Take photo'}
                </Button>
                <Button type="button" disabled={scanning} onClick={() => void handleNativeScan('gallery')}>
                  Pick from gallery
                </Button>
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
                <Button type="button" onClick={() => fileRef.current?.click()}>
                  Choose image or PDF
                </Button>
              </>
            )}
            {fileB64 && (
              <button
                type="button"
                onClick={() => {
                  setFileB64(null)
                  setMime(null)
                  setSizeBytes(null)
                  setScanMsg('')
                }}
                className="min-h-10 px-2 text-xs text-danger"
              >
                Remove file
              </button>
            )}
          </div>
          {(scanMsg || sizeBytes) && (
            <p className="mt-2 text-xs text-positive">
              {scanMsg || `Ready to upload (${Math.max(1, Math.round((sizeBytes ?? 0) / 1024))} KB)`}
            </p>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2">
          <label className="block text-xs text-muted">
            Type
            <select className={FIELD} value={label} onChange={(e) => setLabel(e.target.value)}>
              {LABELS.map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
          </label>
          <label className="block text-xs text-muted">
            Item / note
            <input maxLength={160} value={note} onChange={(e) => setNote(e.target.value)} className={FIELD} />
          </label>
        </div>

        <div>
          <p className="text-xs font-medium text-muted">Return window presets</p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {RETURN_PRESETS.map((p) => (
              <button
                key={p.days}
                type="button"
                className={PILL}
                onClick={() => setReturnUntil(addDaysIso(baseDate, p.days))}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <div>
          <p className="text-xs font-medium text-muted">Warranty presets</p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {WARRANTY_PRESETS.map((p) => (
              <button
                key={p.months}
                type="button"
                className={PILL}
                onClick={() => setWarrantyUntil(addMonthsIso(baseDate, p.months))}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <label className="block text-xs text-muted">
            Return until
            <input type="date" value={returnUntil} onChange={(e) => setReturnUntil(e.target.value)} className={FIELD} />
          </label>
          <label className="block text-xs text-muted">
            Warranty until
            <input type="date" value={warrantyUntil} onChange={(e) => setWarrantyUntil(e.target.value)} className={FIELD} />
          </label>
        </div>

        <Button type="submit" kind="primary" className="w-full" disabled={!fileB64 && !returnUntil && !warrantyUntil}>
          Save bill / warranty
        </Button>
      </form>

      {viewing && (
        <ReceiptViewerModal
          url={viewing.url}
          mimeType={viewing.mime}
          title={viewing.title}
          onClose={() => setViewing(null)}
        />
      )}
    </div>
  )
}
