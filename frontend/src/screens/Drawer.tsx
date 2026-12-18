import { useEffect, useRef } from 'react'

import { pushBack } from '../back.ts'
import { deletedTxnIds, mergedAttachments, unsynced, useOutbox } from '../data/outbox.ts'
import { useSnapshot } from '../data/store.ts'
import { isExpiringSoon } from '../lib/bills.ts'
import { today } from '../lib/dates.ts'
import { rupees } from '../lib/money.ts'
import { lockScroll } from '../lib/scrollLock.ts'
import { formatOwnerDisplayName } from '../lib/splits.ts'
import { isNativeApp } from '../native/sms.ts'
import { navigate, useApp, useNav } from '../state.tsx'
import { Icon } from '../ui.tsx'
import { HOME, type SheetName } from '../view.ts'

const ITEM = 'flex min-h-11 w-full items-center justify-between gap-3 px-4 text-left text-sm text-ink active:bg-press'
const SECTION_TITLE = 'px-4 pt-4 pb-1.5 text-[0.6875rem] font-semibold tracking-wider text-muted uppercase'

/** Left-side Navigation & Pro Hub Drawer (UpgradePhase 3.1, D-174).
 *  Registers on the back stack so Android Predictive Back closes the drawer first.
 *  Swipe left on the drawer panel to dismiss. */
export function Drawer({ onClose }: { onClose: () => void }) {
  const { open, view } = useNav()
  const { signOut } = useApp()
  const [load] = useSnapshot()
  const { ops } = useOutbox()
  const start = useRef<{ x: number; y: number } | null>(null)

  const snap = load.status === 'ready' ? load.data : null
  const admin = snap?.account?.role === 'admin'
  const email = snap?.account?.email ?? null
  const ownerName = formatOwnerDisplayName(snap?.profile?.names)
  const displayName = ownerName !== 'Me' ? ownerName : email ? email.split('@')[0] : 'Flash'
  const initials = displayName
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('')
  const pendingCount = unsynced(ops)
  const goneTxns = deletedTxnIds(ops)
  const goneSplits = new Set(
    ops
      .filter((o) => o.method === 'DELETE' && /^\/transactions\/\d+\/split$/.test(o.path) && o.state !== 'failed')
      .map((o) => Number(o.path.slice('/transactions/'.length).split('/', 1)[0])),
  )
  const owedPaise = (snap?.splits ?? [])
    .filter((sp) => !goneTxns.has(sp.transaction_id) && !goneSplits.has(sp.transaction_id))
    .reduce((sum, sp) => sum + sp.pending_paise, 0)
  const expiringBillsCount = mergedAttachments(snap?.attachments, ops).filter((a) => isExpiringSoon(a, today())).length
  const captureActive = Boolean(snap?.devices?.some((d) => !d.revoked_utc))

  useEffect(() => lockScroll(), [])
  useEffect(() => pushBack(onClose), [onClose])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const goSheet = (sheet: SheetName) => () => {
    onClose()
    open({ sheet })
  }

  const goSplitsPeople = () => {
    onClose()
    navigate({ ...HOME, tab: 'home', path: ['category', 'people'], month: view.month }, 'push')
  }

  const goLabels = () => {
    onClose()
    navigate({ ...HOME, tab: 'labels', month: view.month }, 'push')
  }

  const goExport = () => {
    onClose()
    navigate({ ...HOME, tab: 'insights', month: view.month }, 'push')
  }

  return (
    <div
      className="flash-fade-in fixed inset-0 z-40 flex justify-start bg-scrim"
      role="dialog"
      aria-modal="true"
      aria-label="Menu"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <aside
        className="flash-drawer-in flex h-full w-[min(20.5rem,85vw)] flex-col bg-surface shadow-xl"
        onTouchStart={(e) => {
          const t = e.touches[0]
          if (t) start.current = { x: t.clientX, y: t.clientY }
        }}
        onTouchEnd={(e) => {
          const t = e.changedTouches[0]
          const s = start.current
          start.current = null
          if (!t || !s) return
          const dx = t.clientX - s.x
          const dy = t.clientY - s.y
          if (dx <= -56 && Math.abs(dx) > Math.abs(dy) * 1.4) onClose()
        }}
      >
        <div className="border-b border-line px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-3.5">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <span
                aria-hidden="true"
                className={`flex size-11 shrink-0 items-center justify-center rounded-full text-sm font-bold ${
                  admin
                    ? 'bg-accent text-on-accent ring-2 ring-accent/25'
                    : 'border border-line bg-bg text-ink'
                }`}
              >
                {initials || 'F'}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <p className="truncate text-base font-semibold text-ink">{displayName}</p>
                  {admin && (
                    <span className="shrink-0 rounded-full bg-accent/15 px-2 py-0.5 text-[0.6875rem] font-semibold text-accent">
                      Admin
                    </span>
                  )}
                </div>
                {email && <p className="truncate text-xs text-muted">{email}</p>}
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close menu"
              className="-mt-1 -mr-2 flex size-10 shrink-0 items-center justify-center rounded-lg text-lg text-muted active:bg-press"
            >
              ✕
            </button>
          </div>
          <p className="mt-2 text-[0.6875rem] font-medium tracking-wide text-muted">Flash: Expense Tracker</p>
        </div>

        <nav className="flex-1 overflow-y-auto overscroll-contain pb-4" aria-label="App menu">
          <p className={SECTION_TITLE}>Tools</p>
          <ul className="divide-y divide-line border-y border-line">
            <li>
              <button type="button" className={ITEM} onClick={goSplitsPeople}>
                <span className="flex min-w-0 items-center gap-2.5">
                  <Icon name="users" className="text-muted" />
                  <span className="truncate">Splits &amp; People</span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {owedPaise > 0 && (
                    <span className="rounded-full bg-bg px-2 py-0.5 text-xs font-semibold text-positive tabular-nums">
                      {rupees(owedPaise)} owed
                    </span>
                  )}
                  <Icon name="chevron-right" className="text-muted" />
                </span>
              </button>
            </li>
            <li>
              <button type="button" className={ITEM} onClick={goLabels}>
                <span className="flex min-w-0 items-center gap-2.5">
                  <Icon name="tag" className="text-muted" />
                  <span className="truncate">Labels &amp; Trips</span>
                </span>
                <Icon name="chevron-right" className="text-muted" />
              </button>
            </li>
            <li>
              <button type="button" className={ITEM} onClick={goSheet('bills')}>
                <span className="flex min-w-0 items-center gap-2.5">
                  <Icon name="receipt-text" className="text-muted" />
                  <span className="truncate">Bills &amp; Warranties</span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {expiringBillsCount > 0 && (
                    <span className="rounded-full bg-danger/15 px-2 py-0.5 text-xs font-semibold text-danger tabular-nums">
                      {expiringBillsCount} soon
                    </span>
                  )}
                  <Icon name="chevron-right" className="text-muted" />
                </span>
              </button>
            </li>
            <li>
              <button type="button" className={ITEM} onClick={goExport}>
                <span className="flex min-w-0 items-center gap-2.5">
                  <Icon name="trending-up" className="text-muted" />
                  <span className="truncate">Export Data</span>
                </span>
                <Icon name="chevron-right" className="text-muted" />
              </button>
            </li>
          </ul>

          <p className={SECTION_TITLE}>Capture &amp; Accounts</p>
          <ul className="divide-y divide-line border-y border-line">
            <li>
              <button type="button" className={ITEM} onClick={goSheet('sms')}>
                <span className="flex min-w-0 items-center gap-2.5">
                  <span
                    aria-hidden="true"
                    className={`size-2 shrink-0 rounded-full ${captureActive ? 'bg-positive' : 'bg-muted/50'}`}
                  />
                  <span className="truncate">{isNativeApp() ? 'Auto-Capture' : 'Auto-Capture & Phones'}</span>
                </span>
                <Icon name="chevron-right" className="text-muted" />
              </button>
            </li>
            <li>
              <button type="button" className={ITEM} onClick={goSheet('profile')}>
                <span className="flex min-w-0 items-center gap-2.5">
                  <Icon name="landmark" className="text-muted" />
                  <span className="truncate">Your Accounts &amp; UPI ID</span>
                </span>
                <Icon name="chevron-right" className="text-muted" />
              </button>
            </li>
          </ul>

          <p className={SECTION_TITLE}>App</p>
          <ul className="divide-y divide-line border-y border-line">
            <li>
              <button type="button" className={ITEM} onClick={goSheet('settings')}>
                <span>Settings</span>
                <Icon name="chevron-right" className="text-muted" />
              </button>
            </li>
            <li>
              <button type="button" className={ITEM} onClick={goSheet('privacy')}>
                <span>Privacy &amp; On-Device Parsing</span>
                <Icon name="chevron-right" className="text-muted" />
              </button>
            </li>
            {pendingCount > 0 && (
              <li>
                <button type="button" className={ITEM} onClick={goSheet('unsaved')}>
                  <span>Waiting to sync ({pendingCount})</span>
                  <Icon name="chevron-right" className="text-muted" />
                </button>
              </li>
            )}
            <li>
              <button type="button" className={ITEM} onClick={goSheet('speed')}>
                <span>Sync, Speed &amp; Diagnostics</span>
                <Icon name="chevron-right" className="text-muted" />
              </button>
            </li>
            {admin && (
              <li>
                <button
                  type="button"
                  className={`${ITEM} bg-accent/8 font-medium text-accent active:bg-accent/15`}
                  onClick={goSheet('members')}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <Icon name="users" className="text-accent" />
                    <span className="truncate">Admin · Members &amp; Invites</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[0.6875rem] font-semibold text-accent">
                      Admin
                    </span>
                    <Icon name="chevron-right" className="text-accent" />
                  </span>
                </button>
              </li>
            )}
            <li>
              <button type="button" className={`${ITEM} text-danger`} onClick={goSheet('delete')}>
                <span>Delete my account</span>
              </button>
            </li>
            <li>
              <button
                type="button"
                className={ITEM}
                onClick={() => {
                  onClose()
                  signOut()
                }}
              >
                <span>Sign out</span>
                <Icon name="log-out" className="text-muted" />
              </button>
            </li>
          </ul>
        </nav>

        <footer className="border-t border-line px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] text-xs text-muted">
          <button type="button" className="text-left underline-offset-2 hover:underline" onClick={goSheet('speed')}>
            {__VERSION_LINE__}
            {__VERSION_CODE__ ? ` · #${__VERSION_CODE__}` : ''}
          </button>
        </footer>
      </aside>
    </div>
  )
}
