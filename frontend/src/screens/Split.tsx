import { useEffect, useRef, useState } from 'react'

import type { Attachment, Snapshot, Split, SplitShare, Txn } from '../api/types.ts'
import { actions, deletedTxnIds, enqueue, useOutbox } from '../data/outbox.ts'
import { usePeople, useSnapshot } from '../data/store.ts'
import { dayLabel } from '../lib/dates.ts'
import { parsePaise, rupees } from '../lib/money.ts'
import {
  buildFriendNudgeText,
  buildGroupWhatsAppText,
  cleanSplitTitle,
  cleanVpa,
  computeDishSplit,
  currentUpiVpa,
  formatOwnerDisplayName,
  formatUpiAmount,
  isValidVpa,
  openWhatsApp,
  rebalanceLockedShares,
  requestSplitOpen,
  suggestSplitParticipants,
} from '../lib/splits.ts'
import { useNav } from '../state.tsx'
import { Button, Money } from '../ui.tsx'
import { InlineSplitBillCard } from './BillPreview.tsx'
import { nameOf } from './common.ts'

type UiSplitMode = 'equal' | 'exact' | 'itemized'

interface DraftFriend {
  id: number
  name: string
  personId: string | null
  locked: boolean
  amountText: string
  paise: number
}

interface DraftDish {
  id: number
  name: string
  qty: number
  amountText: string
  paise: number
  eaterIds: string[]
}

const FIELD = 'min-h-11 w-full rounded-xl border border-line bg-bg px-3.5 text-sm text-ink'
const PILL = 'min-h-9 rounded-full border border-line bg-bg px-3.5 text-xs font-medium text-ink active:bg-press'

const AVATAR_TONES = [
  'bg-blue-500/15 text-blue-400',
  'bg-emerald-500/15 text-emerald-400',
  'bg-amber-500/15 text-amber-400',
  'bg-violet-500/15 text-violet-400',
  'bg-rose-500/15 text-rose-400',
  'bg-cyan-500/15 text-cyan-400',
]

function Avatar({ name, size = 'md' }: { name: string; size?: 'sm' | 'md' | 'lg' }) {
  const ch = (name.trim()[0] || '?').toUpperCase()
  const tone = AVATAR_TONES[ch.charCodeAt(0) % AVATAR_TONES.length]
  const dim = size === 'sm' ? 'size-6 text-[0.6875rem]' : size === 'lg' ? 'size-10 text-sm' : 'size-9 text-xs'
  return (
    <span aria-hidden="true" className={`flex shrink-0 items-center justify-center rounded-full font-semibold ${dim} ${tone}`}>
      {ch}
    </span>
  )
}

/** Crisp single-path filled WhatsApp icon (`viewBox="0 0 24 24"`). */
export function WhatsAppIcon({ className = 'size-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`shrink-0 ${className}`} fill="currentColor" aria-hidden="true">
      <path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38c1.45.79 3.08 1.21 4.74 1.21 5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.82 9.82 0 0 0 12.04 2Zm5.78 14.01c-.24.68-1.41 1.3-1.95 1.38-.5.07-1.13.1-1.82-.11-.42-.13-.96-.31-1.65-.61-2.9-1.25-4.79-4.17-4.94-4.36-.14-.2-1.18-1.57-1.18-3s.75-2.12 1.01-2.41c.27-.29.58-.36.77-.36h.56c.18 0 .42-.07.66.5.24.58.82 2.01.89 2.16.07.14.12.31.02.5-.09.2-.14.31-.29.48-.14.17-.3.38-.43.51-.14.14-.29.3-.13.59.17.29.75 1.24 1.61 2.01 1.11.99 2.04 1.29 2.33 1.44.29.14.46.12.63-.07.17-.2.73-.85.92-1.14.19-.29.39-.24.65-.14.27.1 1.69.8 1.98.94.29.14.48.22.56.34.07.12.07.7-.17 1.38Z" />
    </svg>
  )
}

/** Recent incoming credits that could be a payback for a given friend share. */
function matchingCredits(transactions: Txn[], txn: Txn | undefined, share: SplitShare): Txn[] {
  const txnMs = txn ? Date.parse(txn.time_utc) : 0
  const friendLower = share.participant_name.toLowerCase()
  return transactions
    .filter((t) => {
      if (t.direction !== 'credit' || t.role === 'self_transfer' || t.role === 'duplicate') return false
      if (txnMs && Date.parse(t.time_utc) < txnMs - 24 * 3600_000) return false
      const exactAmt = t.amount_paise === share.share_paise || t.amount_paise === share.pending_paise
      const samePerson = Boolean(share.person_id && t.person_id === share.person_id)
      const nameHit = (t.display_name ?? '').toLowerCase().includes(friendLower)
      return exactAmt || samePerson || nameHit
    })
    .slice(0, 5)
}

/** Spacious Splitwise-style Split manager inside TxnSheet (D-173, D-175, D-178, D-184). */
export function SplitView({
  txn,
  split,
  bill,
  onBack,
}: {
  txn: Txn
  split?: Split
  bill?: Attachment
  onBack: () => void
}) {
  const [load] = useSnapshot()
  const { people } = usePeople()
  const { ops } = useOutbox()
  const snap = load.status === 'ready' ? load.data : null
  const upiVpa = currentUpiVpa(snap?.profile?.settings?.upi_vpa, ops)
  const ownerDisplayName = formatOwnerDisplayName(snap?.profile?.names)
  const ownerParam = ownerDisplayName === 'Me' ? null : ownerDisplayName
  const defaultTitle = cleanSplitTitle(split?.note, nameOf(txn))
  const scannedItems = bill?.line_items ?? []
  const isFood = txn.category === 'food_drinks'
  const itemLabelPlural = isFood ? 'dishes' : 'items'
  const itemLabelSingular = isFood ? 'dish' : 'item'

  const [editing, setEditing] = useState(!split)
  const [mode, setMode] = useState<UiSplitMode>(split?.mode === 'itemized' ? 'itemized' : 'equal')
  const [dishesOpen, setDishesOpen] = useState(false)
  const [titleDraft, setTitleDraft] = useState(defaultTitle)
  const [ownerLocked, setOwnerLocked] = useState(false)
  const [ownerText, setOwnerText] = useState(() => (split ? formatUpiAmount(split.owner_share_paise) : ''))
  const [ownerPaise, setOwnerPaise] = useState(() => (split ? split.owner_share_paise : Math.ceil(txn.amount_paise / 2)))
  const [friends, setFriends] = useState<DraftFriend[]>(() =>
    split
      ? split.shares.map((s, i) => ({
          id: i + 1,
          name: s.participant_name,
          personId: s.person_id,
          locked: split.mode === 'itemized',
          amountText: formatUpiAmount(s.share_paise),
          paise: s.share_paise,
        }))
      : [{ id: 1, name: '', personId: null, locked: false, amountText: '', paise: Math.floor(txn.amount_paise / 2) }],
  )
  const [dishes, setDishes] = useState<DraftDish[]>(() =>
    scannedItems.map((it, idx) => ({
      id: idx + 1,
      name: it.name,
      qty: it.qty,
      amountText: formatUpiAmount(it.amount_paise),
      paise: it.amount_paise,
      eaterIds: [],
    })),
  )
  const [newFriendName, setNewFriendName] = useState('')
  const [vpaDraft, setVpaDraft] = useState(upiVpa ?? '')
  const [copied, setCopied] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [settlingShareId, setSettlingShareId] = useState<number | null>(null)

  const suggestions = suggestSplitParticipants(people, snap?.splits ?? [], 8)
  const headcount = friends.length + 1
  const friendSlotIds = friends.map((f) => `f:${f.id}`)
  const allSlotIds = ['owner', ...friendSlotIds]
  const usingDishes = mode === 'itemized' && dishesOpen && dishes.length > 0

  const dishCalc = usingDishes
    ? computeDishSplit(
        txn.amount_paise,
        friendSlotIds,
        dishes.map((d) => ({ name: d.name, amountPaise: d.paise, eaterIds: d.eaterIds })),
      )
    : null

  const balance = dishCalc
    ? {
        ownerPaise: dishCalc.ownerPaise,
        friendPaise: dishCalc.friendPaise,
        remainingPaise: dishCalc.remainingPaise,
      }
    : mode === 'itemized'
      ? (() => {
          const fPaise = friends.map((f) => parsePaise(f.amountText) ?? 0)
          const fSum = fPaise.reduce((a, b) => a + b, 0)
          const oPaise = ownerLocked ? (parsePaise(ownerText) ?? 0) : Math.max(0, txn.amount_paise - fSum)
          return {
            ownerPaise: oPaise,
            friendPaise: fPaise,
            remainingPaise: txn.amount_paise - (oPaise + fSum),
          }
        })()
      : rebalanceLockedShares(
          txn.amount_paise,
          { locked: ownerLocked, paise: ownerPaise },
          friends.map((f) => ({ locked: f.locked, paise: f.paise })),
        )

  const computedOwnerShare = balance.ownerPaise
  const rawComputedShares = friends.map((f, i) => ({
    participant_name: f.name.trim() || `Friend ${i + 1}`,
    share_paise: balance.friendPaise[i] ?? 0,
    person_id: f.personId,
  }))
  // In dish mode, skip friends who ate nothing (₹0) so backend share_paise > 0 holds cleanly.
  const computedShares = usingDishes ? rawComputedShares.filter((s) => s.share_paise > 0) : rawComputedShares
  const allEqual = mode === 'equal' && !ownerLocked && friends.every((f) => !f.locked)

  const canSave =
    computedShares.length >= 1 &&
    computedShares.every((s) => s.share_paise > 0) &&
    computedOwnerShare >= 0 &&
    balance.remainingPaise === 0 &&
    (!dishCalc || (dishCalc.unassignedCount === 0 && dishCalc.subtotalPaise > 0))

  const toggleDishEater = (dishId: number, slotId: string) => {
    setDishes((prev) =>
      prev.map((d) => {
        if (d.id !== dishId) return d
        const has = d.eaterIds.includes(slotId)
        return { ...d, eaterIds: has ? d.eaterIds.filter((x) => x !== slotId) : [...d.eaterIds, slotId] }
      }),
    )
  }

  const toggleDishAll = (dishId: number) => {
    setDishes((prev) =>
      prev.map((d) => {
        if (d.id !== dishId) return d
        const everyone = allSlotIds.every((id) => d.eaterIds.includes(id))
        return { ...d, eaterIds: everyone ? [] : [...allSlotIds] }
      }),
    )
  }

  const addDish = () => {
    setDishesOpen(true)
    setDishes((prev) => {
      const nextId = (prev.at(-1)?.id ?? 0) + 1
      return [...prev, { id: nextId, name: '', qty: 1, amountText: '', paise: 0, eaterIds: [] }]
    })
  }

  const setHeadcount = (nextCount: number) => {
    const clamped = Math.max(2, Math.min(20, nextCount))
    const need = clamped - 1
    setFriends((prev) => {
      if (prev.length >= need) return prev.slice(0, need)
      const next = [...prev]
      let nextId = (prev.at(-1)?.id ?? 0) + 1
      while (next.length < need) {
        next.push({ id: nextId++, name: '', personId: null, locked: false, amountText: '', paise: 0 })
      }
      return next
    })
  }

  const addFriend = (name: string, personId: string | null = null) => {
    const clean = name.trim().replace(/\s+/g, ' ')
    if (!clean) return
    const emptyIdx = friends.findIndex((f) => !f.name.trim())
    if (emptyIdx >= 0) {
      setFriends((prev) => prev.map((f, i) => (i === emptyIdx ? { ...f, name: clean, personId } : f)))
      return
    }
    if (friends.some((f) => (personId && f.personId === personId) || f.name.toLowerCase() === clean.toLowerCase())) return
    if (friends.length >= 19) return
    const nextId = (friends.at(-1)?.id ?? 0) + 1
    setFriends((prev) => [...prev, { id: nextId, name: clean, personId, locked: false, amountText: '', paise: 0 }])
  }

  const editFriendAmount = (id: number, raw: string) => {
    const parsed = parsePaise(raw)
    setFriends((prev) =>
      prev.map((f) =>
        f.id === id ? { ...f, amountText: raw, locked: raw.trim() !== '', paise: parsed ?? 0 } : f,
      ),
    )
    if (mode === 'equal' && raw.trim() !== '') setMode('exact')
  }

  const unlockAll = () => {
    setOwnerLocked(false)
    setOwnerText('')
    setFriends((prev) => prev.map((f) => ({ ...f, locked: false, amountText: '' })))
    setMode('equal')
  }

  const resolvedTitle = titleDraft.trim() || defaultTitle
  const wireMode: 'equal' | 'itemized' = allEqual ? 'equal' : 'itemized'

  const saveSplit = (shareAfter: boolean) => {
    if (!canSave) return
    const cleanNote = resolvedTitle === cleanSplitTitle(null, nameOf(txn)) ? (split?.note ?? null) : resolvedTitle
    void enqueue(
      actions.saveSplit(txn.id, nameOf(txn), {
        mode: wireMode,
        owner_share_paise: computedOwnerShare,
        note: cleanNote ?? resolvedTitle,
        shares: computedShares,
      }),
    )
    if (shareAfter) {
      const text = buildGroupWhatsAppText({
        title: resolvedTitle,
        totalPaise: txn.amount_paise,
        ownerSharePaise: computedOwnerShare,
        mode: allEqual ? 'equal' : mode,
        dishLines: usingDishes
          ? dishes
              .filter((d) => d.paise > 0)
              .map((d) => ({ name: d.name.trim() || 'Item', qty: d.qty, amountPaise: d.paise }))
          : undefined,
        adjustmentPaise: dishCalc?.adjustmentPaise,
        shares: computedShares.map((s) => ({
          participant_name: s.participant_name,
          share_paise: s.share_paise,
          pending_paise: s.share_paise,
          status: 'pending',
        })),
        vpa: upiVpa,
        ownerName: ownerParam,
      })
      openWhatsApp(text)
    }
    onBack()
  }

  const shareExistingGroup = () => {
    if (!split) return
    openWhatsApp(
      buildGroupWhatsAppText({
        title: defaultTitle,
        totalPaise: split.total_paise,
        ownerSharePaise: split.owner_share_paise,
        mode: split.mode,
        shares: split.shares,
        vpa: upiVpa,
        ownerName: ownerParam,
      }),
    )
  }

  const copySummary = () => {
    const text = buildGroupWhatsAppText({
      title: resolvedTitle,
      totalPaise: txn.amount_paise,
      ownerSharePaise: split && !editing ? split.owner_share_paise : computedOwnerShare,
      mode: split && !editing ? split.mode : allEqual ? 'equal' : mode,
      shares:
        split && !editing
          ? split.shares
          : computedShares.map((s) => ({
              participant_name: s.participant_name,
              share_paise: s.share_paise,
              pending_paise: s.share_paise,
              status: 'pending' as const,
            })),
      vpa: upiVpa,
      ownerName: ownerParam,
    })
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  const summaryPill = dishCalc
    ? dishCalc.unassignedCount > 0
      ? `${dishCalc.unassignedCount} ${dishCalc.unassignedCount === 1 ? itemLabelSingular : itemLabelPlural} unassigned`
      : computedShares.length === 0
        ? `Assign ${isFood ? 'a dish' : 'an item'} to a friend`
        : `All ${itemLabelPlural} assigned ✓`
    : allEqual
      ? `${rupees(balance.friendPaise[0] ?? computedOwnerShare, true)} / person`
      : balance.remainingPaise === 0
        ? '₹0 left to assign'
        : balance.remainingPaise > 0
          ? `${rupees(balance.remainingPaise, true)} left`
          : `${rupees(-balance.remainingPaise, true)} over`

  return (
    <div className="flex min-h-[70dvh] flex-col text-sm">
      <div className="flex-1 space-y-5 px-4 py-4">
        <div className="flex items-center justify-between gap-2">
          <button type="button" onClick={onBack} className="min-h-10 text-sm font-medium text-accent">
            ← Back
          </button>
          <span
            className={`rounded-full border px-3 py-1 text-xs font-semibold tabular-nums ${
              balance.remainingPaise < 0
                ? 'border-danger/40 bg-danger/10 text-danger'
                : 'border-line bg-bg text-muted'
            }`}
          >
            {editing ? summaryPill : split && split.pending_paise === 0 ? 'All settled ✅' : `${rupees(split?.pending_paise ?? 0, true)} owed`}
          </span>
        </div>

        {/* Hero title + bold total card */}
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-line bg-bg px-4 py-4">
          {editing ? (
            <input
              maxLength={80}
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              aria-label="Split title"
              placeholder="Dinner, Cab, Trip..."
              className="min-w-0 flex-1 bg-transparent text-lg font-semibold text-ink outline-none"
            />
          ) : (
            <div className="min-w-0 flex-1">
              <p className="truncate text-lg font-semibold">{defaultTitle}</p>
              <p className="mt-0.5 text-xs text-muted">{dayLabel(txn.time_utc)}</p>
            </div>
          )}
          <span className="shrink-0 text-xl font-bold tabular-nums">{rupees(txn.amount_paise, true)}</span>
        </div>

        {bill?.local_ref_key && <InlineSplitBillCard bill={bill} isFood={isFood} />}

        {!upiVpa && (
          <div className="rounded-2xl border border-line bg-bg p-3.5">
            <p className="text-xs font-medium">Add your UPI ID for 1-tap settle links</p>
            <form
              className="mt-2.5 flex gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                if (!isValidVpa(vpaDraft)) return
                void enqueue(actions.setUpiVpa(cleanVpa(vpaDraft)))
              }}
            >
              <input
                value={vpaDraft}
                onChange={(e) => setVpaDraft(e.target.value)}
                placeholder="name@okhdfcbank"
                autoCapitalize="none"
                autoCorrect="off"
                className={`${FIELD} flex-1`}
              />
              <Button type="submit" kind="primary" disabled={!isValidVpa(vpaDraft)}>
                Save
              </Button>
            </form>
          </div>
        )}

        {split && !editing && (
          <div className="space-y-3.5">
            <div className="flex min-h-[60px] items-center justify-between rounded-2xl border border-line bg-bg px-4 py-3">
              <div className="flex items-center gap-3">
                <Avatar name={ownerDisplayName} size="lg" />
                <div>
                  <p className="text-base font-medium">{ownerDisplayName}</p>
                  <p className="text-xs text-positive">Paid the bill</p>
                </div>
              </div>
              <span className="text-base font-semibold tabular-nums">{rupees(split.owner_share_paise, true)}</span>
            </div>

            <ul className="space-y-2.5">
              {split.shares.map((sh) => {
                const settled = sh.status === 'settled'
                const isPicking = settlingShareId === sh.id
                const candidates = isPicking && snap ? matchingCredits(snap.transactions, txn, sh) : []
                return (
                  <li key={sh.id} className="rounded-2xl border border-line bg-bg p-4">
                    <div className="flex min-h-[44px] items-center justify-between gap-3">
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <Avatar name={sh.participant_name} size="lg" />
                        <div className="min-w-0">
                          <p className="truncate text-base font-medium">{sh.participant_name}</p>
                          <p className={`text-xs ${settled ? 'font-medium text-positive' : 'text-muted'}`}>
                            {settled ? 'Settled ✅' : sh.status === 'partial' ? `${rupees(sh.pending_paise, true)} left` : 'Pending'}
                          </p>
                        </div>
                      </div>
                      <span className="text-base font-semibold">
                        <Money paise={sh.share_paise} exact />
                      </span>
                    </div>
                    <div className="mt-3 flex flex-wrap justify-end gap-2">
                      {!settled ? (
                        <>
                          <button
                            type="button"
                            className={`inline-flex items-center gap-1.5 ${PILL}`}
                            onClick={() =>
                              openWhatsApp(
                                buildFriendNudgeText({
                                  title: defaultTitle,
                                  friendName: sh.participant_name,
                                  pendingPaise: sh.pending_paise,
                                  vpa: upiVpa,
                                  ownerName: ownerParam,
                                }),
                              )
                            }
                          >
                            <WhatsAppIcon className="size-4" />
                            <span>DM</span>
                          </button>
                          <button
                            type="button"
                            className="min-h-9 rounded-full bg-accent px-4 text-xs font-semibold text-on-accent"
                            onClick={() => setSettlingShareId(isPicking ? null : sh.id)}
                          >
                            {isPicking ? 'Close' : 'Settle'}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className={PILL}
                          onClick={() => void enqueue(actions.unsettleShare(split.id, sh.id, txn.id, sh.participant_name))}
                        >
                          Undo settle
                        </button>
                      )}
                    </div>
                    {isPicking && (
                      <div className="mt-3 space-y-2 border-t border-line pt-3">
                        <p className="text-xs text-muted">Link an incoming payment or settle in cash:</p>
                        {candidates.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => {
                              void enqueue(actions.settleShare(split.id, sh.id, txn.id, sh.participant_name, { settled_txn_id: c.id }))
                              setSettlingShareId(null)
                            }}
                            className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl border border-line bg-surface px-3.5 py-2 text-left text-xs active:bg-press"
                          >
                            <span className="truncate">
                              {nameOf(c)} · {dayLabel(c.time_utc)}
                            </span>
                            <Money paise={c.amount_paise} credit exact />
                          </button>
                        ))}
                        <Button
                          className="w-full"
                          onClick={() => {
                            void enqueue(actions.settleShare(split.id, sh.id, txn.id, sh.participant_name))
                            setSettlingShareId(null)
                          }}
                        >
                          Mark settled (cash / other)
                        </Button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex gap-2">
                <button type="button" className={PILL} onClick={copySummary}>{copied ? 'Copied!' : 'Copy text'}</button>
                <button type="button" className={PILL} onClick={() => setEditing(true)}>Edit split</button>
              </div>
              {!confirmDelete ? (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="min-h-9 rounded-full border border-danger/35 px-3.5 text-xs font-medium text-danger active:bg-danger/10"
                >
                  Delete split
                </button>
              ) : (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      void enqueue(actions.deleteSplit(txn.id, nameOf(txn)))
                      onBack()
                    }}
                    className="min-h-9 rounded-full bg-danger px-3.5 text-xs font-semibold text-white"
                  >
                    Confirm delete
                  </button>
                  <button type="button" className={PILL} onClick={() => setConfirmDelete(false)}>
                    Cancel
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {editing && (
          <div className="space-y-4">
            <div className="grid grid-cols-3 gap-1.5 rounded-2xl border border-line bg-bg p-1.5" role="group" aria-label="Split mode">
              {(
                [
                  ['equal', 'Equal'],
                  ['exact', 'Exact ₹'],
                  ['itemized', 'Itemized'],
                ] as const
              ).map(([m, label]) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={mode === m}
                  onClick={() => {
                    if (m === 'equal') {
                      setDishesOpen(false)
                      unlockAll()
                    } else if (m === 'exact') {
                      setDishesOpen(false)
                      setMode('exact')
                    } else {
                      setMode('itemized')
                      if (dishes.length > 0) setDishesOpen(true)
                    }
                  }}
                  className={`min-h-11 rounded-xl text-xs font-semibold transition ${mode === m ? 'bg-surface text-ink shadow-xs' : 'text-muted'}`}
                >
                  {label}
                </button>
              ))}
            </div>

            {dishes.length > 0 && (
              <button
                type="button"
                aria-expanded={usingDishes}
                onClick={() => {
                  if (usingDishes) {
                    setDishesOpen(false)
                    unlockAll()
                  } else {
                    setMode('itemized')
                    setDishesOpen(true)
                  }
                }}
                className={`flex min-h-11 w-full items-center justify-between rounded-2xl border px-4 text-xs font-semibold transition ${
                  usingDishes
                    ? 'border-accent/45 bg-accent/8 text-accent'
                    : 'border-line bg-bg text-ink active:bg-press'
                }`}
              >
                <span>
                  Split by {itemLabelPlural} ({dishes.length})
                </span>
                <span aria-hidden="true">{usingDishes ? '▴' : '▾'}</span>
              </button>
            )}

            {mode === 'equal' && (
              <div className="flex min-h-[60px] items-center justify-between rounded-2xl border border-line bg-bg px-4 py-3">
                <div>
                  <p className="text-base font-medium">Split {headcount} ways</p>
                  <p className="text-xs text-muted tabular-nums">
                    {ownerDisplayName} + {friends.length} {friends.length === 1 ? 'friend' : 'friends'}
                  </p>
                </div>
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    aria-label="Fewer people"
                    onClick={() => setHeadcount(headcount - 1)}
                    disabled={headcount <= 2}
                    className="flex size-10 items-center justify-center rounded-full border border-line bg-surface text-lg disabled:opacity-40"
                  >
                    −
                  </button>
                  <span className="w-7 text-center text-base font-semibold tabular-nums">{headcount}</span>
                  <button
                    type="button"
                    aria-label="More people"
                    onClick={() => setHeadcount(headcount + 1)}
                    disabled={headcount >= 20}
                    className="flex size-10 items-center justify-center rounded-full border border-line bg-surface text-lg disabled:opacity-40"
                  >
                    +
                  </button>
                </div>
              </div>
            )}

            {suggestions.length > 0 && (
              <div>
                <p className="mb-2 text-xs font-medium text-muted">Suggested people</p>
                <div className="flex gap-2 overflow-x-auto pb-1">
                  {suggestions.map((s) => (
                    <button
                      key={`${s.key ?? 'n'}:${s.name}`}
                      type="button"
                      onClick={() => addFriend(s.name, s.key)}
                      className="flex min-h-10 shrink-0 items-center gap-2 rounded-full border border-line bg-bg py-1.5 pr-3.5 pl-2 text-xs font-medium text-ink active:bg-press"
                    >
                      <Avatar name={s.name} size="sm" />
                      <span>{s.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <p className="text-xs font-medium text-muted">Participants ({headcount})</p>
                {(ownerLocked || friends.some((f) => f.locked)) && (
                  <button type="button" onClick={unlockAll} className="text-xs font-medium text-accent">
                    Reset equal
                  </button>
                )}
              </div>

              <div className="flex min-h-[56px] items-center gap-3 rounded-2xl border border-line bg-bg px-3.5 py-2.5">
                <Avatar name={ownerDisplayName} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-base font-medium">{ownerDisplayName}</p>
                  <p className="text-xs text-muted">
                    {usingDishes ? `From assigned ${itemLabelPlural}` : ownerLocked ? 'Locked share' : 'Auto-balanced'}
                  </p>
                </div>
                {usingDishes ? (
                  <span className="min-w-20 text-right text-base font-semibold tabular-nums text-ink">
                    {rupees(computedOwnerShare, true)}
                  </span>
                ) : (
                  <input
                    inputMode="decimal"
                    aria-label="Your share in rupees"
                    value={ownerLocked ? ownerText : formatUpiAmount(computedOwnerShare)}
                    onChange={(e) => {
                      const v = e.target.value
                      setOwnerText(v)
                      setOwnerLocked(v.trim() !== '')
                      setOwnerPaise(parsePaise(v) ?? 0)
                      if (mode === 'equal' && v.trim() !== '') setMode('exact')
                    }}
                    className="min-h-11 w-28 rounded-xl border border-line bg-surface px-3 text-right text-base font-semibold tabular-nums"
                  />
                )}
              </div>

              {friends.map((f, idx) => (
                <div key={f.id} className="flex min-h-[56px] items-center gap-3 rounded-2xl border border-line bg-bg px-3.5 py-2.5">
                  <Avatar name={f.name || `F${idx + 1}`} />
                  <input
                    value={f.name}
                    onChange={(e) =>
                      setFriends((prev) =>
                        prev.map((row) => (row.id === f.id ? { ...row, name: e.target.value, personId: null } : row)),
                      )
                    }
                    placeholder={`Friend ${idx + 1}`}
                    className="min-h-11 min-w-0 flex-1 bg-transparent text-base font-medium text-ink outline-none"
                  />
                  {usingDishes ? (
                    <span className="min-w-20 text-right text-base font-semibold tabular-nums text-ink">
                      {rupees(balance.friendPaise[idx] ?? 0, true)}
                    </span>
                  ) : (
                    <input
                      inputMode="decimal"
                      aria-label={`${f.name || `Friend ${idx + 1}`} share in rupees`}
                      value={f.locked || mode === 'itemized' ? f.amountText : formatUpiAmount(balance.friendPaise[idx] ?? 0)}
                      onChange={(e) => editFriendAmount(f.id, e.target.value)}
                      placeholder="0"
                      className={`min-h-11 w-28 rounded-xl border px-3 text-right text-base font-semibold tabular-nums ${
                        f.locked ? 'border-accent bg-surface' : 'border-line bg-surface'
                      }`}
                    />
                  )}
                  {friends.length > 1 && (
                    <button
                      type="button"
                      aria-label="Remove friend"
                      onClick={() => setFriends((prev) => prev.filter((row) => row.id !== f.id))}
                      className="flex size-9 shrink-0 items-center justify-center rounded-xl text-sm text-muted active:bg-press"
                    >
                      ✕
                    </button>
                  )}
                </div>
              ))}

              <form
                className="flex gap-2 pt-1"
                onSubmit={(e) => {
                  e.preventDefault()
                  addFriend(newFriendName)
                  setNewFriendName('')
                }}
              >
                <input
                  value={newFriendName}
                  onChange={(e) => setNewFriendName(e.target.value)}
                  placeholder="+ Add friend by name"
                  className={`${FIELD} flex-1`}
                />
                <Button type="submit" disabled={!newFriendName.trim()}>
                  Add
                </Button>
              </form>
            </div>

            {mode === 'itemized' && (dishesOpen || dishes.length === 0) && (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-semibold tracking-wide text-muted uppercase">
                    {dishes.length > 0 ? `Tap who had each ${itemLabelSingular}` : `Split by ${itemLabelSingular} (optional)`}
                  </p>
                  <button
                    type="button"
                    onClick={addDish}
                    className="min-h-9 rounded-full border border-line bg-bg px-3 text-xs font-medium text-accent active:bg-press"
                  >
                    + Add {itemLabelSingular}
                  </button>
                </div>

                {dishes.map((dish, dIdx) => {
                  const everyone = allSlotIds.every((id) => dish.eaterIds.includes(id))
                  const unassigned = dish.paise > 0 && dish.eaterIds.length === 0
                  return (
                    <div
                      key={dish.id}
                      className={`rounded-2xl border p-3.5 ${
                        unassigned ? 'border-accent/45 bg-bg' : 'border-line bg-bg'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <input
                          value={dish.name}
                          onChange={(e) =>
                            setDishes((prev) =>
                              prev.map((row) => (row.id === dish.id ? { ...row, name: e.target.value } : row)),
                            )
                          }
                          placeholder={`Dish ${dIdx + 1}`}
                          aria-label={`Dish ${dIdx + 1} name`}
                          className="min-h-10 min-w-0 flex-1 bg-transparent text-sm font-semibold text-ink outline-none"
                        />
                        {dish.qty > 1 && (
                          <span className="shrink-0 rounded-md bg-surface px-1.5 py-0.5 text-[0.6875rem] font-medium text-muted">
                            ×{dish.qty}
                          </span>
                        )}
                        <input
                          inputMode="decimal"
                          value={dish.amountText}
                          onChange={(e) => {
                            const raw = e.target.value
                            setDishes((prev) =>
                              prev.map((row) =>
                                row.id === dish.id ? { ...row, amountText: raw, paise: parsePaise(raw) ?? 0 } : row,
                              ),
                            )
                          }}
                          placeholder="0"
                          aria-label={`${dish.name || `Dish ${dIdx + 1}`} price in rupees`}
                          className="min-h-10 w-24 rounded-xl border border-line bg-surface px-2.5 text-right text-sm font-semibold tabular-nums"
                        />
                        <button
                          type="button"
                          aria-label="Remove dish"
                          onClick={() => setDishes((prev) => prev.filter((row) => row.id !== dish.id))}
                          className="flex size-8 shrink-0 items-center justify-center rounded-lg text-xs text-muted active:bg-press"
                        >
                          ✕
                        </button>
                      </div>
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          aria-pressed={everyone}
                          onClick={() => toggleDishAll(dish.id)}
                          className={`min-h-8 rounded-full border px-2.5 text-xs font-medium transition ${
                            everyone
                              ? 'border-accent bg-accent text-on-accent'
                              : 'border-line bg-surface text-muted'
                          }`}
                        >
                          All
                        </button>
                        {[
                          { id: 'owner', label: ownerDisplayName },
                          ...friends.map((f, i) => ({ id: `f:${f.id}`, label: f.name.trim() || `Friend ${i + 1}` })),
                        ].map((p) => {
                          const picked = dish.eaterIds.includes(p.id)
                          return (
                            <button
                              key={p.id}
                              type="button"
                              aria-pressed={picked}
                              onClick={() => toggleDishEater(dish.id, p.id)}
                              className={`min-h-8 rounded-full border px-3 text-xs font-medium transition ${
                                picked
                                  ? 'border-accent bg-accent/15 text-accent'
                                  : 'border-line bg-surface text-ink'
                              }`}
                            >
                              {p.label}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )
                })}

                {dishCalc && dishCalc.adjustmentPaise !== 0 && (
                  <div className="flex items-center justify-between rounded-xl border border-line bg-surface px-3.5 py-2.5 text-xs">
                    <span className="text-muted">
                      {dishCalc.adjustmentPaise > 0
                        ? 'Tax / charges split proportionally'
                        : 'Discount split proportionally'}
                    </span>
                    <span className={`font-semibold tabular-nums ${dishCalc.adjustmentPaise > 0 ? 'text-ink' : 'text-positive'}`}>
                      {dishCalc.adjustmentPaise > 0
                        ? `+${rupees(dishCalc.adjustmentPaise, true)}`
                        : `-${rupees(-dishCalc.adjustmentPaise, true)}`}
                    </span>
                  </div>
                )}
              </div>
            )}

            <p className="text-xs text-muted">
              Spent stays {rupees(txn.amount_paise, true)}. Linked friend paybacks lower your Net once settled.
            </p>
            {split && (
              <div className="flex items-center justify-between gap-2 pt-1">
                <button type="button" onClick={() => setEditing(false)} className="min-h-10 text-xs font-medium text-muted">
                  Cancel editing
                </button>
                {!confirmDelete ? (
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(true)}
                    className="min-h-9 rounded-full border border-danger/35 px-3.5 text-xs font-medium text-danger"
                  >
                    Delete split
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      void enqueue(actions.deleteSplit(txn.id, nameOf(txn)))
                      onBack()
                    }}
                    className="min-h-9 rounded-full bg-danger px-3.5 text-xs font-semibold text-white"
                  >
                    Confirm delete
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="sticky bottom-0 border-t border-line bg-surface px-4 py-3.5">
        {split && !editing ? (
          <Button kind="primary" className="w-full" onClick={shareExistingGroup}>
            <span className="inline-flex items-center justify-center gap-2">
              <WhatsAppIcon className="size-4" />
              <span>Share on WhatsApp</span>
            </span>
          </Button>
        ) : (
          <div className="grid grid-cols-2 gap-2.5">
            <Button disabled={!canSave} onClick={() => saveSplit(false)}>
              Save Split
            </Button>
            <Button kind="primary" disabled={!canSave} onClick={() => saveSplit(true)}>
              <span className="inline-flex items-center justify-center gap-2">
                <WhatsAppIcon className="size-4" />
                <span>Share on WA</span>
              </span>
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

interface UndoToastState {
  splitId: number
  shareId: number
  txnId: number
  friendName: string
  amountPaise: number
}

/** Full split manager in Home > People: tap any row to Edit split, 5s Undo toast on Settle,
 *  and collapsible "Recently settled" list with Edit + Undo (D-178). */
export function OwedSplitsBanner({ snapshot }: { snapshot: Snapshot }) {
  const { ops } = useOutbox()
  const { open } = useNav()
  const goneTxns = deletedTxnIds(ops)
  const goneSplits = new Set(
    ops
      .filter((o) => o.method === 'DELETE' && /^\/transactions\/\d+\/split$/.test(o.path) && o.state !== 'failed')
      .map((o) => Number(o.path.slice('/transactions/'.length).split('/', 1)[0])),
  )
  const splits = (snapshot.splits ?? []).filter(
    (sp) => !goneTxns.has(sp.transaction_id) && !goneSplits.has(sp.transaction_id),
  )
  const upiVpa = currentUpiVpa(snapshot.profile?.settings?.upi_vpa, ops)
  const ownerDisplayName = formatOwnerDisplayName(snapshot.profile?.names)
  const ownerParam = ownerDisplayName === 'Me' ? null : ownerDisplayName

  const [showSettled, setShowSettled] = useState(false)
  const [undoToast, setUndoToast] = useState<UndoToastState | null>(null)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  // Optimistic local state from pending outbox settle/unsettle ops so shares move immediately.
  const optimisticStatus = (spId: number, sh: SplitShare): 'pending' | 'partial' | 'settled' => {
    const match = ops
      .filter((o) => o.state !== 'failed' && o.path === `/splits/${spId}/shares/${sh.id}/settle`)
      .at(-1)
    if (!match) return sh.status
    return match.method === 'PUT' ? 'settled' : 'pending'
  }

  const pendingRows = splits.flatMap((sp) => {
    const txn = snapshot.transactions.find((t) => t.id === sp.transaction_id)
    const label = cleanSplitTitle(sp.note, txn ? nameOf(txn) : null)
    return sp.shares
      .filter((sh) => {
        const st = optimisticStatus(sp.id, sh)
        return st !== 'settled' && (sh.pending_paise > 0 || st === 'pending')
      })
      .map((sh) => ({ sp, sh, label, displayPaise: sh.pending_paise > 0 ? sh.pending_paise : sh.share_paise }))
  })

  const settledRows = splits.flatMap((sp) => {
    const txn = snapshot.transactions.find((t) => t.id === sp.transaction_id)
    const label = cleanSplitTitle(sp.note, txn ? nameOf(txn) : null)
    return sp.shares
      .filter((sh) => optimisticStatus(sp.id, sh) === 'settled')
      .map((sh) => ({ sp, sh, label }))
  })

  const totalOwed = pendingRows.reduce((sum, r) => sum + r.displayPaise, 0)
  if (!pendingRows.length && !settledRows.length) return null

  const openEditSplit = (txnId: number) => {
    requestSplitOpen(txnId)
    open({ txn: txnId })
  }

  const settleWithUndo = (sp: Split, sh: SplitShare, amountPaise: number) => {
    void enqueue(actions.settleShare(sp.id, sh.id, sp.transaction_id, sh.participant_name))
    setUndoToast({
      splitId: sp.id,
      shareId: sh.id,
      txnId: sp.transaction_id,
      friendName: sh.participant_name,
      amountPaise,
    })
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setUndoToast(null), 5000)
  }

  const undoSettle = () => {
    if (!undoToast) return
    void enqueue(actions.unsettleShare(undoToast.splitId, undoToast.shareId, undoToast.txnId, undoToast.friendName))
    setUndoToast(null)
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
  }

  return (
    <div className="mx-4 mt-3 space-y-2.5">
      <div className="rounded-2xl border border-line bg-surface p-4">
        <div className="flex items-baseline justify-between gap-2">
          <div>
            <p className="text-xs font-semibold tracking-wide text-muted uppercase">Owed to you (splits)</p>
            <p className="mt-0.5 text-xs text-muted">
              {pendingRows.length > 0
                ? `${pendingRows.length} ${pendingRows.length === 1 ? 'share' : 'shares'} pending · tap a row to edit`
                : 'All splits settled'}
            </p>
          </div>
          <span className="text-lg font-bold text-positive tabular-nums">{rupees(totalOwed, true)}</span>
        </div>

        {pendingRows.length > 0 && (
          <ul className="mt-3 divide-y divide-line border-t border-line">
            {pendingRows.map(({ sp, sh, label, displayPaise }) => (
              <li key={`${sp.id}:${sh.id}`} className="flex min-h-[56px] items-center justify-between gap-2 py-2.5 text-sm">
                <button
                  type="button"
                  onClick={() => openEditSplit(sp.transaction_id)}
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left active:opacity-75"
                >
                  <Avatar name={sh.participant_name} size="md" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{sh.participant_name}</p>
                    <p className="truncate text-xs text-muted">
                      {label} · <span className="font-medium text-ink tabular-nums">{rupees(displayPaise, true)}</span>
                    </p>
                  </div>
                </button>
                <div className="flex shrink-0 gap-1.5">
                  <button
                    type="button"
                    className={`inline-flex items-center gap-1.5 ${PILL}`}
                    onClick={() =>
                      openWhatsApp(
                        buildFriendNudgeText({
                          title: label,
                          friendName: sh.participant_name,
                          pendingPaise: displayPaise,
                          vpa: upiVpa,
                          ownerName: ownerParam,
                        }),
                      )
                    }
                  >
                    <WhatsAppIcon className="size-4" />
                    <span>DM</span>
                  </button>
                  <button
                    type="button"
                    className="min-h-9 rounded-full bg-accent px-3.5 text-xs font-semibold text-on-accent"
                    onClick={() => settleWithUndo(sp, sh, displayPaise)}
                  >
                    Settle
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {undoToast && (
          <div
            role="status"
            aria-live="polite"
            className="mt-3 flex items-center justify-between gap-3 rounded-xl border border-accent/35 bg-accent/10 px-3.5 py-2.5 text-xs"
          >
            <span className="truncate font-medium">
              Settled {undoToast.friendName} ({rupees(undoToast.amountPaise, true)})
            </span>
            <button
              type="button"
              onClick={undoSettle}
              className="min-h-8 shrink-0 rounded-full bg-accent px-3 font-semibold text-on-accent"
            >
              Undo
            </button>
          </div>
        )}

        {settledRows.length > 0 && (
          <div className="mt-3 border-t border-line pt-2.5">
            <button
              type="button"
              aria-expanded={showSettled}
              onClick={() => setShowSettled((v) => !v)}
              className="flex min-h-9 w-full items-center justify-between text-xs font-medium text-muted"
            >
              <span>Recently settled ({settledRows.length})</span>
              <span>{showSettled ? 'Hide ▴' : 'Show ▾'}</span>
            </button>
            {showSettled && (
              <ul className="mt-2 divide-y divide-line">
                {settledRows.slice(0, 12).map(({ sp, sh, label }) => (
                  <li key={`settled:${sp.id}:${sh.id}`} className="flex min-h-[50px] items-center justify-between gap-2 py-2 text-xs">
                    <button
                      type="button"
                      onClick={() => openEditSplit(sp.transaction_id)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left active:opacity-75"
                    >
                      <Avatar name={sh.participant_name} size="sm" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-muted">{sh.participant_name} ✅</p>
                        <p className="truncate text-xs text-muted">
                          {label} · {rupees(sh.share_paise, true)}
                        </p>
                      </div>
                    </button>
                    <div className="flex shrink-0 gap-1.5">
                      <button type="button" className={PILL} onClick={() => openEditSplit(sp.transaction_id)}>
                        Edit
                      </button>
                      <button
                        type="button"
                        className={PILL}
                        onClick={() => void enqueue(actions.unsettleShare(sp.id, sh.id, sp.transaction_id, sh.participant_name))}
                      >
                        Undo
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/** Pending split shares for one specific person inside PersonSheet. */
export function PersonSplitsSection({
  personKey,
  personName,
  snapshot,
}: {
  personKey: string
  personName: string
  snapshot: Snapshot
}) {
  const { ops } = useOutbox()
  const { open } = useNav()
  const goneTxns = deletedTxnIds(ops)
  const goneSplits = new Set(
    ops
      .filter((o) => o.method === 'DELETE' && /^\/transactions\/\d+\/split$/.test(o.path) && o.state !== 'failed')
      .map((o) => Number(o.path.slice('/transactions/'.length).split('/', 1)[0])),
  )
  const splits = (snapshot.splits ?? []).filter(
    (sp) => !goneTxns.has(sp.transaction_id) && !goneSplits.has(sp.transaction_id),
  )
  const upiVpa = currentUpiVpa(snapshot.profile?.settings?.upi_vpa, ops)
  const ownerDisplayName = formatOwnerDisplayName(snapshot.profile?.names)
  const ownerParam = ownerDisplayName === 'Me' ? null : ownerDisplayName
  const lower = personName.trim().toLowerCase()
  const mine = splits.flatMap((sp) => {
    const txn = snapshot.transactions.find((t) => t.id === sp.transaction_id)
    const label = cleanSplitTitle(sp.note, txn ? nameOf(txn) : null)
    return sp.shares
      .filter(
        (sh) =>
          sh.status !== 'settled' &&
          sh.pending_paise > 0 &&
          (sh.person_id === personKey || (lower.length >= 2 && sh.participant_name.toLowerCase() === lower)),
      )
      .map((sh) => ({ sp, sh, label }))
  })
  if (!mine.length) return null
  const owed = mine.reduce((sum, r) => sum + r.sh.pending_paise, 0)
  return (
    <div className="mx-4 mt-3 rounded-2xl border border-line bg-bg p-3.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-semibold tracking-wide text-muted uppercase">Owes you from splits</span>
        <span className="text-sm font-semibold text-positive tabular-nums">{rupees(owed, true)}</span>
      </div>
      <ul className="mt-2.5 space-y-2">
        {mine.map(({ sp, sh, label }) => (
          <li key={sh.id} className="flex items-center justify-between gap-2 text-xs">
            <button
              type="button"
              onClick={() => {
                requestSplitOpen(sp.transaction_id)
                open({ person: null, txn: sp.transaction_id })
              }}
              className="min-w-0 flex-1 truncate text-left active:opacity-75"
            >
              {label} · <span className="font-medium tabular-nums">{rupees(sh.pending_paise, true)}</span>
            </button>
            <div className="flex shrink-0 gap-1.5">
              <button
                type="button"
                className={`inline-flex items-center gap-1 ${PILL}`}
                onClick={() =>
                  openWhatsApp(
                    buildFriendNudgeText({
                      title: label,
                      friendName: sh.participant_name,
                      pendingPaise: sh.pending_paise,
                      vpa: upiVpa,
                      ownerName: ownerParam,
                    }),
                  )
                }
              >
                <WhatsAppIcon className="size-4" />
                <span>DM</span>
              </button>
              <button
                type="button"
                className="min-h-9 rounded-full bg-accent px-3 text-xs font-semibold text-on-accent"
                onClick={() => void enqueue(actions.settleShare(sp.id, sh.id, sp.transaction_id, sh.participant_name))}
              >
                Settle
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}
