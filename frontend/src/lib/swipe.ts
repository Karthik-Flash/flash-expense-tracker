// Pure horizontal swipe navigation rules for the 4-tab shell + left drawer (D-174).

export const SWIPE_TABS = ['home', 'transactions', 'insights', 'todo'] as const
export type SwipeTab = (typeof SWIPE_TABS)[number]

export type SwipeDecision =
  | { kind: 'none' }
  | { kind: 'drawer' }
  | { kind: 'tab'; tab: SwipeTab }

export const SWIPE_EDGE_PX = 28
export const SWIPE_MIN_DX = 55
export const SWIPE_RATIO = 1.5

/** Decide what a horizontal finger swipe means on the 4-tab shell:
 *  - Swipe left (dx < -55): advance to next tab (Home -> Transactions -> Insights -> To-do).
 *  - Swipe right (dx > 55) on Home: open the Left Drawer.
 *  - Swipe right (dx > 55) on other tabs: move back to previous tab.
 *  Ignores touches starting inside the outer 28 px Android Predictive Back edge zone. */
export function decideSwipe(input: {
  tab: string
  atRoot: boolean
  modalOpen: boolean
  startX: number
  viewportWidth: number
  dx: number
  dy: number
}): SwipeDecision {
  if (input.modalOpen || !input.atRoot) return { kind: 'none' }
  if (input.startX <= SWIPE_EDGE_PX || input.startX >= input.viewportWidth - SWIPE_EDGE_PX) {
    return { kind: 'none' }
  }
  const adx = Math.abs(input.dx)
  const ady = Math.abs(input.dy)
  if (adx <= SWIPE_MIN_DX || adx <= ady * SWIPE_RATIO) return { kind: 'none' }

  const idx = (SWIPE_TABS as readonly string[]).indexOf(input.tab)
  if (idx < 0) return { kind: 'none' }

  if (input.dx < 0) {
    const next = SWIPE_TABS[idx + 1]
    return next ? { kind: 'tab', tab: next } : { kind: 'none' }
  }
  if (idx === 0) return { kind: 'drawer' }
  return { kind: 'tab', tab: SWIPE_TABS[idx - 1] }
}
