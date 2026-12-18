import { useEffect, useState } from 'react'

import type { Attachment } from '../api/types.ts'
import { getBillPreview, openBillInGallery } from '../native/ocr.ts'

/** Fast offline thumbnail backed by Android local Gallery/thumbnail cache (D-183). */
export function BillThumb({
  localRefKey,
  mimeType,
  alt,
  className = 'size-14 rounded-xl',
}: {
  localRefKey?: string | null
  mimeType?: string | null
  alt: string
  className?: string
}) {
  const [src, setSrc] = useState<string | null>(null)
  const [missing, setMissing] = useState(false)

  useEffect(() => {
    if (!localRefKey || mimeType === 'application/pdf') return
    let alive = true
    void getBillPreview(localRefKey, 'thumb').then((res) => {
      if (!alive) return
      if (res.found && res.data_url) setSrc(res.data_url)
      else setMissing(Boolean(res.missing))
    })
    return () => {
      alive = false
    }
  }, [localRefKey, mimeType])

  if (mimeType === 'application/pdf') {
    return (
      <div className={`flex shrink-0 items-center justify-center border border-line bg-surface text-[0.6875rem] font-semibold text-muted ${className}`}>
        PDF
      </div>
    )
  }
  if (src) {
    return <img src={src} alt={alt} className={`shrink-0 border border-line object-cover ${className}`} />
  }
  return (
    <div className={`flex shrink-0 items-center justify-center border border-line bg-surface text-[0.625rem] font-medium text-muted ${className}`}>
      {missing ? 'Moved' : 'Bill'}
    </div>
  )
}

/** Full-screen zoomable inline bill viewer (supports 100% offline local Gallery refs & legacy URLs). */
export function BillLightbox({
  title,
  localRefKey,
  fallbackUrl,
  mimeType,
  onClose,
}: {
  title: string
  localRefKey?: string | null
  fallbackUrl?: string | null
  mimeType?: string | null
  onClose: () => void
}) {
  const [url, setUrl] = useState<string | null>(fallbackUrl ?? null)
  const [mime, setMime] = useState<string | null>(mimeType ?? null)
  const [loading, setLoading] = useState<boolean>(Boolean(localRefKey && !fallbackUrl))
  const [notice, setNotice] = useState('')
  const [zoomed, setZoomed] = useState(false)

  useEffect(() => {
    if (!localRefKey) return
    let alive = true
    void getBillPreview(localRefKey, 'full').then((res) => {
      if (!alive) return
      setLoading(false)
      if (res.mime_type) setMime(res.mime_type)
      if (res.found && res.data_url) setUrl(res.data_url)
      else if (res.missing) setNotice('This photo was removed or moved from your phone’s Gallery.')
    })
    return () => {
      alive = false
    }
  }, [localRefKey])

  const handleOpenGallery = async () => {
    if (!localRefKey) return
    const res = await openBillInGallery(localRefKey)
    if (!res.opened && res.message) setNotice(res.message)
  }

  return (
    <div
      className="flash-fade-in fixed inset-0 z-50 flex flex-col bg-black/92 p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))]"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="flex items-center justify-between gap-2 pb-3 text-white">
        <p className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</p>
        <div className="flex shrink-0 items-center gap-2">
          {url && mime !== 'application/pdf' && (
            <button
              type="button"
              onClick={() => setZoomed((z) => !z)}
              className="min-h-10 rounded-lg bg-white/15 px-3 text-xs font-medium text-white"
            >
              {zoomed ? 'Fit' : 'Zoom 2×'}
            </button>
          )}
          {localRefKey && (
            <button
              type="button"
              onClick={() => void handleOpenGallery()}
              className="min-h-10 rounded-lg bg-accent px-3 text-xs font-semibold text-on-accent"
            >
              Gallery ↗
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="min-h-10 rounded-lg bg-white/15 px-3 text-sm font-medium text-white"
          >
            Close
          </button>
        </div>
      </div>

      {notice && (
        <p role="status" className="mb-3 rounded-xl bg-white/12 px-3 py-2 text-xs text-white/90">
          {notice}
        </p>
      )}

      <div className="flex flex-1 items-center justify-center overflow-auto">
        {loading ? (
          <p className="text-sm text-white/80">Loading bill from phone…</p>
        ) : mime === 'application/pdf' ? (
          <div className="rounded-2xl bg-surface p-6 text-center text-sm text-ink">
            <p className="font-semibold">PDF receipt on this phone</p>
            <p className="mt-1 text-xs text-muted">Open with your PDF viewer or Files app.</p>
            {localRefKey ? (
              <button
                type="button"
                onClick={() => void handleOpenGallery()}
                className="mt-4 min-h-11 rounded-xl bg-accent px-4 text-sm font-semibold text-on-accent"
              >
                Open in Gallery ↗
              </button>
            ) : url ? (
              <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-4 inline-block rounded-xl bg-accent px-4 py-2.5 font-semibold text-on-accent"
              >
                Open PDF
              </a>
            ) : null}
          </div>
        ) : url ? (
          <img
            src={url}
            alt={title}
            onClick={() => setZoomed((z) => !z)}
            className={`cursor-zoom-in rounded-xl transition-transform duration-200 ${
              zoomed ? 'max-w-none w-[190%] cursor-zoom-out' : 'max-h-full max-w-full object-contain'
            }`}
          />
        ) : (
          <p className="text-center text-sm text-white/75">
            {notice || 'Bill preview is stored on the phone where it was scanned.'}
          </p>
        )}
      </div>
    </div>
  )
}

/** Collapsible inline receipt card at the top of SplitView (Phase 4.2, D-184). */
export function InlineSplitBillCard({ bill }: { bill: Attachment }) {
  const [expanded, setExpanded] = useState(false)
  const [fullUrl, setFullUrl] = useState<string | null>(null)
  const [lightbox, setLightbox] = useState(false)
  const [msg, setMsg] = useState('')
  const refKey = bill.local_ref_key ?? null

  useEffect(() => {
    if (!expanded || !refKey || bill.mime_type === 'application/pdf' || fullUrl) return
    let alive = true
    void getBillPreview(refKey, 'full').then((res) => {
      if (!alive) return
      if (res.found && res.data_url) setFullUrl(res.data_url)
      else if (res.missing) setMsg('Photo was moved or removed from Gallery.')
    })
    return () => {
      alive = false
    }
  }, [expanded, refKey, bill.mime_type, fullUrl])

  if (!refKey) return null

  return (
    <div className="rounded-2xl border border-line bg-bg p-3">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
        >
          <BillThumb localRefKey={refKey} mimeType={bill.mime_type} alt={bill.merchant_note || bill.label} className="size-10 rounded-lg" />
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold text-ink">{expanded ? 'Hide bill photo' : 'View bill'}</p>
            <p className="truncate text-[0.6875rem] text-muted">
              {bill.line_items?.length ? `${bill.line_items.length} scanned items · tap to inspect` : 'Tap to preview inline'}
            </p>
          </div>
        </button>
        <button
          type="button"
          onClick={() =>
            void openBillInGallery(refKey).then((r) => {
              if (!r.opened && r.message) setMsg(r.message)
            })
          }
          className="min-h-9 shrink-0 rounded-full border border-line bg-surface px-3 text-xs font-medium text-accent active:bg-press"
        >
          Open in Gallery ↗
        </button>
      </div>
      {msg && <p className="mt-2 text-xs text-muted">{msg}</p>}
      {expanded && bill.mime_type !== 'application/pdf' && (
        <div className="mt-3 overflow-hidden rounded-xl border border-line bg-surface">
          {fullUrl ? (
            <button type="button" className="block w-full" onClick={() => setLightbox(true)} aria-label="Zoom bill photo">
              <img src={fullUrl} alt={bill.merchant_note || bill.label} className="max-h-72 w-full object-contain bg-white" />
              <span className="block py-1.5 text-center text-[0.6875rem] font-medium text-accent">Tap image to zoom full-screen</span>
            </button>
          ) : (
            <p className="px-3 py-6 text-center text-xs text-muted">{msg || 'Loading bill preview…'}</p>
          )}
        </div>
      )}
      {lightbox && (
        <BillLightbox
          title={bill.merchant_note || bill.label}
          localRefKey={refKey}
          fallbackUrl={fullUrl}
          mimeType={bill.mime_type}
          onClose={() => setLightbox(false)}
        />
      )}
    </div>
  )
}
