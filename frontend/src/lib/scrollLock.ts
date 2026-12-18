// Reference-counted background scroll lock for sheets, drawers, and lightboxes (D-189).
// Preserves exact window.scrollY across nested overlays and restores it on final unlock,
// unless `forceScrollTopOnUnlock()` was called (e.g. right after deleting a payment or bill).

let locks = 0
let savedY = 0
let resetTop = false

/** Lock body scrolling; returns an idempotent release callback. */
export function lockScroll(): () => void {
  let active = true
  const hasDom = typeof document !== 'undefined' && typeof window !== 'undefined'
  if (hasDom && locks === 0) {
    savedY = window.scrollY || window.pageYOffset || 0
    const s = document.body.style
    s.position = 'fixed'
    s.top = `-${savedY}px`
    s.left = '0'
    s.right = '0'
    s.width = '100%'
    s.overflow = 'hidden'
  }
  locks += 1
  return () => {
    if (!active) return
    active = false
    locks = Math.max(0, locks - 1)
    if (hasDom && locks === 0) {
      const s = document.body.style
      s.position = ''
      s.top = ''
      s.left = ''
      s.right = ''
      s.width = ''
      s.overflow = ''
      const target = resetTop ? 0 : savedY
      resetTop = false
      savedY = 0
      window.scrollTo({ top: target, behavior: 'instant' })
    }
  }
}

/** Ensure the next final unlock (or immediate scroll if unlocked) lands cleanly at top: 0. */
export function forceScrollTopOnUnlock(): void {
  resetTop = true
  if (locks === 0 && typeof window !== 'undefined') {
    resetTop = false
    window.scrollTo({ top: 0, behavior: 'instant' })
  }
}

/** Whether any sheet, drawer, or lightbox currently holds a background scroll lock. */
export const isScrollLocked = (): boolean => locks > 0

/** True page Y offset even while `document.body` is position-fixed by an open overlay. */
export const currentScrollY = (): number =>
  locks > 0 ? savedY : typeof window !== 'undefined' ? window.scrollY || window.pageYOffset || 0 : 0
