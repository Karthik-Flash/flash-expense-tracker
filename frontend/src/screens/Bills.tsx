import { useRef, useState } from 'react'

import type { Attachment, AttachmentLineItem, Txn } from '../api/types.ts'
import { actions, deleteBillWithLinked, discard, enqueue, mergedAttachments, retry, useOutbox } from '../data/outbox.ts'
import { useSnapshot } from '../data/store.ts'
import {
  addDaysIso,
  addMonthsIso,
  daysUntil,
  formatCountdown,
  isActiveWarranty,
  isExpiringSoon,
  requestBillAddFocus,
  RETURN_PRESETS,
  WARRANTY_PRESETS,
} from '../lib/bills.ts'
import { dayKey, dayLabel, today } from '../lib/dates.ts'
import { rupees } from '../lib/money.ts'
import { deleteLocalBillRef, isNativeOcrAvailable, openBillInGallery, scanReceiptNative } from '../native/ocr.ts'
import { requestScrollTop, useApp, useNav } from '../state.tsx'
import { Button, Empty, Sheet } from '../ui.tsx'
import { BillLightbox, BillThumb } from './BillPreview.tsx'
import { nameOf } from './common.ts'

type BillsTab = 'expiring' | 'warranties' | 'all'
const LABELS = ['Receipt', 'Invoice', 'Warranty card'] as const
const PILL = 'min-h-9 rounded-full border border-line bg-bg px-3 text-xs font-medium text-ink active:bg-press'
const FIELD = 'mt-1 min-h-11 w-full rounded-xl border border-line bg-bg px-3 text-sm text-ink'

/** Bills & Warranties Pro Hub (?bills, UpgradePhase 4–4.2, D-179, D-183, D-185). */
export function BillsSheet({ onClose }: { onClose: () => void }) {
  const [load] = useSnapshot()
  const { ops } = useOutbox()
  const { api } = useApp()
  const { open } = useNav()

  const todayIso = today()
  const snap = load.status === 'ready' ? load.data : null
  const all = mergedAttachments(snap?.attachments, ops)
  const txnById = new Map((snap?.transactions ?? []).map((t) => [t.id, t]))
  const attachedTxnIds = new Set(all.map((a) => a.transaction_id))

  const expiring = all.filter((a) => isExpiringSoon(a, todayIso))
  const activeWarranties = all.filter((a) => isActiveWarranty(a, todayIso))
  const hasPending = all.some((a) => a.pending)

  const [tab, setTab] = useState<BillsTab>(() => (expiring.length > 0 ? 'expiring' : 'all'))
  const [editing, setEditing] = useState<Attachment | null>(null)
  const [editLabel, setEditLabel] = useState('Receipt')
  const [editNote, setEditNote] = useState('')
  const [editReturn, setEditReturn] = useState('')
  const [editWarranty, setEditWarranty] = useState('')
  const [viewing, setViewing] = useState<{
    localRefKey?: string | null
    url?: string | null
    mime: string | null
    title: string
  } | null>(null)
  const [viewErr, setViewErr] = useState('')
  const [loadingId, setLoadingId] = useState<number | null>(null)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [pickingTxn, setPickingTxn] = useState(false)
  const [txnQuery, setTxnQuery] = useState('')
  const [attachingTxn, setAttachingTxn] = useState<Txn | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null)
  const contentRef = useRef<HTMLDivElement>(null)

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
    if (att.local_ref_key) {
      setViewing({ localRefKey: att.local_ref_key, mime: att.mime_type, title })
      return
    }
    if (!api.attachmentUrl || !att.has_file) return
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

  const openGallery = async (att: Attachment) => {
    setViewErr('')
    if (!att.local_ref_key) return
    const res = await openBillInGallery(att.local_ref_key)
    if (!res.opened && res.message) setViewErr(res.message)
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
      {(load.status === 'loading' || hasPending) && (
        <div className="h-0.5 w-full overflow-hidden bg-track" role="status" aria-label="Syncing bills">
          <div className="flash-shimmer h-full w-2/5 rounded-full bg-accent" />
        </div>
      )}
      <div ref={contentRef} className="space-y-4 px-4 pt-4 pb-24 text-sm">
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
            {tab === 'expiring' && all.length > 0 ? (
              <span>
                No return windows or warranties expiring soon.{' '}
                <button type="button" className="font-semibold text-accent" onClick={() => setTab('all')}>
                  View all {all.length} saved {all.length === 1 ? 'bill' : 'bills'} →
                </button>
              </span>
            ) : tab === 'expiring' ? (
              'No bills saved yet. Tap + below to scan a receipt or attach one to a payment.'
            ) : tab === 'warranties' ? (
              'No active warranties tracked yet. Tap + below to scan a bill and set a warranty date.'
            ) : (
              'No bills or warranties saved yet. Tap + below to scan a receipt or attach one to a payment.'
            )}
          </Empty>
        ) : (
          <ul className="space-y-2.5">
            {shown.map((att) => {
              const txn = txnById.get(att.transaction_id)
              const title = att.merchant_note || (txn ? nameOf(txn) : att.label)
              const amountPaise = txn?.amount_paise ?? att.pendingAmountPaise
              const timeUtc = txn?.time_utc ?? att.pendingTimeUtc
              const rd = daysUntil(att.return_until_date, todayIso)
              const wd = daysUntil(att.warranty_until_date, todayIso)
              const rBadge = rd !== null ? formatCountdown(rd, 'return') : null
              const wBadge = wd !== null ? formatCountdown(wd, 'warranty') : null
              const itemCount = att.line_items?.length ?? 0
              const isFoodBill = txn?.category === 'food_drinks'
              const itemNoun = isFoodBill ? (itemCount === 1 ? 'dish' : 'dishes') : itemCount === 1 ? 'item' : 'items'
              const hasPhoto = Boolean(att.local_ref_key || att.has_file)
              const isManualBill = att.transaction_id < 0 || Boolean(txn?.manual)
              const canDelete =
                !att.failed &&
                (att.id > 0 ||
                  att.transaction_id < 0 ||
                  att.pendingOp?.state === 'pending' ||
                  Boolean(txn?.manual))
              const confirmingDelete = confirmDeleteId === att.id
              return (
                <li
                  key={att.id}
                  className={`rounded-2xl border bg-bg p-3.5 ${
                    att.failed ? 'border-danger/45' : att.pending ? 'border-accent/35' : 'border-line'
                  }`}
                >
                  <div className="flex items-start gap-3">
                    {att.local_ref_key && (
                      <button
                        type="button"
                        onClick={() => void openFile(att, title)}
                        aria-label={`Preview ${title}`}
                        className="shrink-0"
                      >
                        <BillThumb localRefKey={att.local_ref_key} mimeType={att.mime_type} alt={title} />
                      </button>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-start justify-between gap-2">
                        <p className="truncate font-semibold">{title}</p>
                        {amountPaise !== undefined && (
                          <span className="shrink-0 font-semibold tabular-nums">{rupees(amountPaise, true)}</span>
                        )}
                      </div>
                      <p className="mt-0.5 text-xs text-muted">
                        {att.label}
                        {timeUtc ? ` · ${dayLabel(timeUtc)}` : ''}
                        {itemCount > 0 ? ` · ${itemCount} ${itemNoun}` : ''}
                      </p>
                      {(att.pending || att.failed) && (
                        <span
                          className={`mt-1.5 inline-block rounded-full px-2 py-0.5 text-[0.6875rem] font-medium ${
                            att.failed ? 'bg-danger/15 text-danger' : 'bg-accent/15 text-accent'
                          }`}
                        >
                          {att.failed ? 'Not saved · tap Retry' : 'Saving…'}
                        </span>
                      )}
                    </div>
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
                    {att.failed && att.pendingOp && (
                      <>
                        <button
                          type="button"
                          className="min-h-9 rounded-full bg-accent px-3.5 text-xs font-semibold text-on-accent"
                          onClick={() => void retry(att.pendingOp!)}
                        >
                          Retry
                        </button>
                        <button
                          type="button"
                          className="min-h-9 px-2 text-xs font-medium text-danger"
                          onClick={() => {
                            if (att.local_ref_key) void deleteLocalBillRef(att.local_ref_key)
                            void discard(att.pendingOp!)
                          }}
                        >
                          Discard
                        </button>
                      </>
                    )}
                    {hasPhoto && (
                      <button
                        type="button"
                        disabled={loadingId === att.id}
                        onClick={() => void openFile(att, title)}
                        className="min-h-9 rounded-full bg-accent px-3.5 text-xs font-semibold text-on-accent"
                      >
                        {loadingId === att.id ? 'Opening…' : 'View bill'}
                      </button>
                    )}
                    {att.local_ref_key && (
                      <button type="button" className={PILL} onClick={() => void openGallery(att)}>
                        Open in Gallery ↗
                      </button>
                    )}
                    {att.id > 0 && (
                      <button type="button" className={PILL} onClick={() => startEdit(att)}>
                        Edit
                      </button>
                    )}
                    {txn && txn.id > 0 && (
                      <button
                        type="button"
                        className={PILL}
                        onClick={() => open({ sheet: null, txn: txn.id })}
                      >
                        Payment
                      </button>
                    )}
                    {canDelete &&
                      (confirmingDelete ? (
                        <div className="flex w-full flex-wrap items-center justify-end gap-1.5 border-t border-line pt-2">
                          <button
                            type="button"
                            className={PILL}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="min-h-9 rounded-full bg-danger px-3.5 text-xs font-semibold text-white active:opacity-90"
                            onClick={() => {
                              setConfirmDeleteId(null)
                              if (editing?.id === att.id) setEditing(null)
                              if (att.local_ref_key) void deleteLocalBillRef(att.local_ref_key)
                              requestScrollTop(contentRef.current?.closest<HTMLElement>('[role="dialog"]'))
                              void deleteBillWithLinked(att, txn, title)
                            }}
                          >
                            {isManualBill ? 'Delete bill & payment' : 'Remove bill attachment'}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="min-h-9 px-2 text-xs font-medium text-danger"
                          onClick={() => setConfirmDeleteId(att.id)}
                        >
                          {isManualBill ? 'Delete' : 'Remove bill'}
                        </button>
                      ))}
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
            className="pointer-events-auto flex size-14 items-center justify-center rounded-full bg-accent text-2xl leading-none font-medium text-on-accent shadow-lg transition-transform active:scale-95"
          >
            +
          </button>
        </div>
      )}

      {addMenuOpen && (
        <div
          className="flash-fade-in fixed inset-0 z-50 flex touch-none items-end justify-center bg-scrim"
          role="dialog"
          aria-modal="true"
          aria-label="Add bill or warranty"
          onClick={() => setAddMenuOpen(false)}
        >
          <div
            className="flash-sheet-in w-full max-w-[480px] rounded-t-2xl border-t border-line bg-surface px-4 pt-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] shadow-xl"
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
                  Pick a recent payment to link a bill photo, return window, or warranty
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {viewing && (
        <BillLightbox
          key={viewing.localRefKey ?? viewing.url ?? 'bill'}
          title={viewing.title}
          localRefKey={viewing.localRefKey}
          fallbackUrl={viewing.url}
          mimeType={viewing.mime}
          onClose={() => setViewing(null)}
        />
      )}
    </Sheet>
  )
}

/** Attach/manage bill & warranty inside TxnSheet or BillsSheet picker (D-179, D-183). */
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
  const [label, setLabel] = useState<string>('Invoice')
  const [note, setNote] = useState(nameOf(txn))
  const [returnUntil, setReturnUntil] = useState('')
  const [warrantyUntil, setWarrantyUntil] = useState('')
  const [saveToGallery, setSaveToGallery] = useState(true)
  const [localRefKey, setLocalRefKey] = useState<string | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [mime, setMime] = useState<string | null>(null)
  const [lineItems, setLineItems] = useState<AttachmentLineItem[]>([])
  const [scanMsg, setScanMsg] = useState('')
  const [scanning, setScanning] = useState(false)
  const [viewing, setViewing] = useState<{
    localRefKey?: string | null
    url?: string | null
    mime: string | null
    title: string
  } | null>(null)

  const handleNativeScan = async (source: 'camera' | 'gallery') => {
    setScanning(true)
    setScanMsg('')
    try {
      const res = await scanReceiptNative(source, saveToGallery)
      if (res.cancelled) return
      if (localRefKey && res.local_ref_key && localRefKey !== res.local_ref_key) {
        void deleteLocalBillRef(localRefKey)
      }
      if (res.local_ref_key) {
        setLocalRefKey(res.local_ref_key)
        setPreviewUrl(res.preview_data_url ?? null)
        setMime(res.mime_type)
      }
      if (res.return_days_hint) setReturnUntil(addDaysIso(baseDate, res.return_days_hint))
      if (res.warranty_months_hint) setWarrantyUntil(addMonthsIso(baseDate, res.warranty_months_hint))
      if (res.merchant && note === nameOf(txn)) setNote(res.merchant)
      const items = (res.line_items ?? []).filter((i) => i.name && i.amount_paise > 0)
      setLineItems(items)
      const attachNoun = txn.category === 'food_drinks' ? (items.length === 1 ? 'dish' : 'dishes') : items.length === 1 ? 'item' : 'items'
      setScanMsg(
        items.length > 0
          ? `Linked locally · ${items.length} ${attachNoun} ready for Split.`
          : source === 'gallery'
            ? 'Linked to Gallery photo on this phone.'
            : 'Saved bill photo on this phone.',
      )
    } catch {
      setScanMsg('Could not scan receipt. You can still save dates below.')
    } finally {
      setScanning(false)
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
        local_ref_key: localRefKey,
        line_items: lineItems.length > 0 ? lineItems : undefined,
        mime_type: mime,
      }),
    )
    onBack()
  }

  const cancelAndBack = () => {
    if (localRefKey) void deleteLocalBillRef(localRefKey)
    onBack()
  }

  return (
    <div className="space-y-4 px-4 py-4 text-sm">
      <div className="flex items-center justify-between">
        <button type="button" onClick={cancelAndBack} className="min-h-10 text-sm font-medium text-accent">
          ← Back
        </button>
        <span className="text-xs font-medium text-muted">{rupees(txn.amount_paise, true)}</span>
      </div>

      {existing.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs font-semibold tracking-wide text-muted uppercase">Saved on this payment</p>
          {existing.map((att) => (
            <div key={att.id} className="flex items-center justify-between gap-2.5 rounded-xl border border-line bg-bg p-3">
              {att.local_ref_key && (
                <BillThumb
                  localRefKey={att.local_ref_key}
                  mimeType={att.mime_type}
                  alt={att.merchant_note || att.label}
                  className="size-10 rounded-lg"
                />
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{att.merchant_note || att.label}</p>
                <p className="text-xs text-muted">
                  {[
                    att.return_until_date ? `Return by ${att.return_until_date}` : null,
                    att.warranty_until_date ? `Warranty until ${att.warranty_until_date}` : null,
                    att.local_ref_key ? 'In phone Gallery' : att.has_file ? 'Photo saved' : null,
                  ]
                    .filter(Boolean)
                    .join(' · ') || att.label}
                </p>
              </div>
              <div className="flex shrink-0 gap-1.5">
                {att.local_ref_key ? (
                  <button
                    type="button"
                    className={PILL}
                    onClick={() => setViewing({ localRefKey: att.local_ref_key, mime: att.mime_type, title: att.merchant_note || att.label })}
                  >
                    View
                  </button>
                ) : att.has_file ? (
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
                ) : null}
                {att.id > 0 && (
                  <button
                    type="button"
                    className="min-h-9 px-2 text-xs text-danger"
                    onClick={() => {
                      if (att.local_ref_key) void deleteLocalBillRef(att.local_ref_key)
                      void enqueue(actions.deleteAttachment(att.id, att.merchant_note || att.label))
                    }}
                  >
                    Delete
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <form className="space-y-3.5" onSubmit={saveBill}>
        <div className="rounded-2xl border border-line bg-bg p-3.5">
          <p className="text-xs font-semibold text-ink">Receipt photo / PDF (stored on phone)</p>
          <p className="mt-0.5 text-xs text-muted">
            Zero cloud upload. Links directly to your phone’s Gallery and runs OCR privately.
          </p>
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
              <p className="text-xs text-muted">Open the Android app to attach a Gallery photo or scan OCR.</p>
            )}
            {localRefKey && (
              <button
                type="button"
                onClick={() => {
                  void deleteLocalBillRef(localRefKey)
                  setLocalRefKey(null)
                  setPreviewUrl(null)
                  setMime(null)
                  setLineItems([])
                  setScanMsg('')
                }}
                className="min-h-10 px-2 text-xs text-danger"
              >
                Remove link
              </button>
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
              <span>Save camera photo to Gallery (Pictures/Flash Bills)</span>
            </label>
          )}
          {(previewUrl || scanMsg) && (
            <div className="mt-2.5 flex items-center gap-2.5">
              {previewUrl && (
                <img src={previewUrl} alt="Receipt preview" className="size-12 rounded-lg border border-line object-cover" />
              )}
              {scanMsg && <p className="text-xs text-positive">{scanMsg}</p>}
            </div>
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

        <Button type="submit" kind="primary" className="w-full" disabled={!localRefKey && !returnUntil && !warrantyUntil}>
          Save bill / warranty
        </Button>
      </form>

      {viewing && (
        <BillLightbox
          key={viewing.localRefKey ?? viewing.url ?? 'bill'}
          title={viewing.title}
          localRefKey={viewing.localRefKey}
          fallbackUrl={viewing.url}
          mimeType={viewing.mime}
          onClose={() => setViewing(null)}
        />
      )}
    </div>
  )
}
