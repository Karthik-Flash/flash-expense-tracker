import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import type { Attachment } from '../api/types.ts'
import { pushBack } from '../back.ts'
import { lockScroll } from '../lib/scrollLock.ts'
import { getBillPreview, openBillInGallery } from '../native/ocr.ts'

/** Fast offline thumbnail backed by Android local persistent preview/thumbnail cache (D-183, D-186). */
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

function touchDistance(t1: React.Touch, t2: React.Touch): number {
  const dx = t1.clientX - t2.clientX
  const dy = t1.clientY - t2.clientY
  return Math.hypot(dx, dy)
}

/**
 * Full-screen solid-opaque zoomable inline bill viewer rendered via Portal to `document.body`
 * so it escapes Sheet transform containing blocks and never bleeds through underlying headers
 * (Phase 4.3, D-186). Supports pinch-to-zoom and tap-to-zoom; shows at most one error state.
 */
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
  const [errorMsg, setErrorMsg] = useState('')
  const [scale, setScale] = useState(1)
  const pinchRef = useRef<{ startDist: number; startScale: number } | null>(null)
  const closeRef = useRef(onClose)

  useEffect(() => {
    closeRef.current = onClose
  })

  useEffect(() => {
    const unlock = lockScroll()
    const forget = pushBack(() => closeRef.current())
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      forget()
      window.removeEventListener('keydown', onKey)
      unlock()
    }
  }, [])

  useEffect(() => {
    if (!localRefKey) return
    let alive = true
    void getBillPreview(localRefKey, 'full').then((res) => {
      if (!alive) return
      setLoading(false)
      if (res.mime_type) setMime(res.mime_type)
      if (res.found && res.data_url) setUrl(res.data_url)
      else if (res.missing || !res.data_url) {
        setErrorMsg('Bill preview is unavailable on this device. Try Open in Gallery ↗ if saved locally.')
      }
    })
    return () => {
      alive = false
    }
  }, [localRefKey])

  const handleOpenGallery = async () => {
    if (!localRefKey) return
    const res = await openBillInGallery(localRefKey)
    if (!res.opened && res.message) setErrorMsg(res.message)
  }

  const toggleZoom = () => setScale((s) => (s > 1.2 ? 1 : 2))

  const onTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 2) {
      pinchRef.current = {
        startDist: Math.max(10, touchDistance(e.touches[0], e.touches[1])),
        startScale: scale,
      }
    }
  }

  const onTouchMove = (e: React.TouchEvent) => {
    if (e.touches.length === 2 && pinchRef.current) {
      const dist = touchDistance(e.touches[0], e.touches[1])
      const next = Math.max(1, Math.min(3.5, pinchRef.current.startScale * (dist / pinchRef.current.startDist)))
      setScale(next)
    }
  }

  const onTouchEnd = () => {
    pinchRef.current = null
  }

  const overlay = (
    <div
      className="flash-fade-in fixed inset-0 z-[60] flex flex-col bg-zinc-950 p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))]"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/10 pb-3 text-white">
        <p className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</p>
        <div className="flex shrink-0 items-center gap-1.5">
          {url && mime !== 'application/pdf' && (
            <button
              type="button"
              onClick={toggleZoom}
              className="min-h-10 rounded-lg bg-white/12 px-3 text-xs font-medium text-white active:bg-white/20"
            >
              {scale > 1.2 ? 'Reset' : 'Zoom'}
            </button>
          )}
          {localRefKey && (
            <button
              type="button"
              onClick={() => void handleOpenGallery()}
              className="min-h-10 rounded-lg bg-accent px-3 text-xs font-semibold text-on-accent active:opacity-90"
            >
              Gallery ↗
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="min-h-10 rounded-lg bg-white/12 px-3 text-sm font-medium text-white active:bg-white/20"
          >
            Close
          </button>
        </div>
      </div>

      {/* Inline banner only when image is already displayed and an action (e.g. Gallery ↗) reports a message */}
      {errorMsg && url && (
        <p role="status" className="mt-3 rounded-xl bg-white/10 px-3 py-2 text-xs text-white/90">
          {errorMsg}
        </p>
      )}

      <div
        className="flex flex-1 items-center justify-center overflow-auto overscroll-contain pt-3"
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
      >
        {loading ? (
          <p className="text-sm text-zinc-400">Loading bill from phone…</p>
        ) : mime === 'application/pdf' ? (
          <div className="rounded-2xl border border-white/10 bg-zinc-900 p-6 text-center text-sm text-white">
            <p className="font-semibold">PDF receipt on this phone</p>
            <p className="mt-1 text-xs text-zinc-400">Open with your PDF viewer or Files app.</p>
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
            onClick={toggleZoom}
            style={scale > 1.02 ? { width: `${Math.round(scale * 100)}%`, maxWidth: 'none', maxHeight: 'none' } : undefined}
            className={`rounded-xl bg-white select-none ${
              scale > 1.02 ? 'cursor-zoom-out' : 'max-h-full max-w-full cursor-zoom-in object-contain'
            }`}
          />
        ) : (
          <div className="max-w-xs rounded-2xl border border-white/10 bg-zinc-900 px-5 py-6 text-center">
            <p className="text-sm font-medium text-white">Could not load bill</p>
            <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
              {errorMsg || 'This photo is stored on the phone where it was scanned.'}
            </p>
            {localRefKey && (
              <button
                type="button"
                onClick={() => void handleOpenGallery()}
                className="mt-4 min-h-10 rounded-full bg-accent px-4 text-xs font-semibold text-on-accent"
              >
                Open in Gallery ↗
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(overlay, document.body) : overlay
}

/** Collapsible inline receipt card inside TxnSheet and SplitView (Phase 4.2 / 4.3, D-184, D-186). */
export function InlineSplitBillCard({
  bill,
  isFood = false,
}: {
  bill: Attachment
  isFood?: boolean
}) {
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
      else setMsg('Preview unavailable. Tap Gallery ↗ to open.')
    })
    return () => {
      alive = false
    }
  }, [expanded, refKey, bill.mime_type, fullUrl])

  if (!refKey) return null

  const count = bill.line_items?.length ?? 0
  const noun = isFood ? (count === 1 ? 'dish' : 'dishes') : count === 1 ? 'item' : 'items'
  const subtext = count > 0 ? `${count} ${noun} · Tap to view` : 'Tap to view receipt'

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
            <p className="text-xs font-semibold text-ink">{expanded ? 'Hide bill' : 'View bill'}</p>
            <p className="truncate text-[0.6875rem] text-muted">{subtext}</p>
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
          Gallery ↗
        </button>
      </div>
      {expanded && bill.mime_type !== 'application/pdf' ? (
        <div className="mt-3 overflow-hidden rounded-xl border border-line bg-surface">
          {fullUrl ? (
            <button type="button" className="block w-full" onClick={() => setLightbox(true)} aria-label="Zoom bill photo">
              <img src={fullUrl} alt={bill.merchant_note || bill.label} className="max-h-72 w-full bg-white object-contain" />
              <span className="block py-1.5 text-center text-[0.6875rem] font-medium text-accent">Tap to zoom full-screen</span>
            </button>
          ) : (
            <p className="px-3 py-6 text-center text-xs text-muted">{msg || 'Loading bill preview…'}</p>
          )}
        </div>
      ) : (
        msg && <p className="mt-2 text-xs text-muted">{msg}</p>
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
