import { useEffect, useRef } from 'react'

import { pushBack } from '../back.ts'
import { unsynced, useOutbox } from '../data/outbox.ts'
import { useSnapshot } from '../data/store.ts'
import { isNativeApp } from '../native/sms.ts'
import { useApp, useNav } from '../state.tsx'
import { Icon } from '../ui.tsx'
import type { SheetName } from '../view.ts'

const ITEM = 'flex min-h-11 w-full items-center justify-between gap-3 px-4 text-left text-sm text-ink active:bg-press'

/** Right-side slide-out drawer (UpgradePhase 2.1). Registers on the back stack so pressing
 *  or swiping Android Back closes the drawer first before leaving the app. */
export function Drawer({ onClose }: { onClose: () => void }) {
  const { open } = useNav()
  const { signOut } = useApp()
  const [load] = useSnapshot()
  const { ops } = useOutbox()
  const start = useRef<{ x: number; y: number } | null>(null)

  const admin = load.status === 'ready' && load.data.account?.role === 'admin'
  const email = load.status === 'ready' ? load.data.account?.email : null
  const pendingCount = unsynced(ops)

  useEffect(() => pushBack(onClose), [onClose])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const go = (sheet: SheetName) => () => {
    onClose()
    open({ sheet })
  }

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-ink/40"
      role="dialog"
      aria-modal="true"
      aria-label="Menu"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <aside
        className="flex h-full w-[min(20rem,84vw)] flex-col bg-surface shadow-xl"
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
          if (dx >= 56 && Math.abs(dx) > Math.abs(dy) * 1.4) onClose()
        }}
      >
        <div className="flex min-h-14 items-center justify-between border-b border-line px-4 pt-[env(safe-area-inset-top)]">
          <div className="min-w-0">
            <p className="truncate font-semibold">Flash: Expense Tracker</p>
            {email && <p className="truncate text-xs text-muted">{email}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close menu"
            className="-mr-2 flex size-11 shrink-0 items-center justify-center rounded-lg text-lg text-muted"
          >
            ✕
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto py-2" aria-label="App menu">
          <ul className="divide-y divide-line">
            <li>
              <button type="button" className={ITEM} onClick={go('profile')}>
                <span>Profile & Own Accounts</span>
                <Icon name="chevron-right" className="text-muted" />
              </button>
            </li>
            <li>
              <button type="button" className={ITEM} onClick={go('sms')}>
                <span>{isNativeApp() ? 'Auto-Capture (Notifications & SMS)' : 'Auto-Capture & Phones'}</span>
                <Icon name="chevron-right" className="text-muted" />
              </button>
            </li>
            <li>
              <button type="button" className={ITEM} onClick={go('settings')}>
                <span>Settings</span>
                <Icon name="chevron-right" className="text-muted" />
              </button>
            </li>
            <li>
              <button type="button" className={ITEM} onClick={go('privacy')}>
                <span>What Flash stores (Privacy)</span>
                <Icon name="chevron-right" className="text-muted" />
              </button>
            </li>
            <li>
              <button type="button" className={ITEM} onClick={go('speed')}>
                <span>Speed, Sync & Diagnostics</span>
                <Icon name="chevron-right" className="text-muted" />
              </button>
            </li>
            {pendingCount > 0 && (
              <li>
                <button type="button" className={ITEM} onClick={go('unsaved')}>
                  <span>Waiting to sync ({pendingCount})</span>
                  <Icon name="chevron-right" className="text-muted" />
                </button>
              </li>
            )}
            {admin && (
              <li>
                <button type="button" className={ITEM} onClick={go('members')}>
                  <span>Admin · People who use Flash</span>
                  <Icon name="chevron-right" className="text-muted" />
                </button>
              </li>
            )}
            <li>
              <button type="button" className={`${ITEM} text-danger`} onClick={go('delete')}>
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
          <button type="button" className="text-left underline-offset-2 hover:underline" onClick={go('speed')}>
            {__VERSION_LINE__}
            {__VERSION_CODE__ ? ` · #${__VERSION_CODE__}` : ''}
          </button>
        </footer>
      </aside>
    </div>
  )
}
