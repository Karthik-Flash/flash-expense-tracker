import { useState } from 'react'

import type { Snapshot, Split, SplitShare, Txn } from '../api/types.ts'
import { actions, enqueue, useOutbox } from '../data/outbox.ts'
import { usePeople, useSnapshot } from '../data/store.ts'
import { dayLabel } from '../lib/dates.ts'
import { parsePaise, rupees } from '../lib/money.ts'
import {
  buildFriendNudgeText,
  buildGroupWhatsAppText,
  cleanSplitTitle,
  cleanVpa,
  currentUpiVpa,
  formatUpiAmount,
  isValidVpa,
  openWhatsApp,
  rebalanceLockedShares,
  suggestSplitParticipants,
} from '../lib/splits.ts'
import { Button, Money } from '../ui.tsx'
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

const FIELD = 'min-h-10 w-full rounded-lg border border-line bg-bg px-3 text-sm text-ink'
const PILL = 'min-h-9 rounded-full border border-line bg-bg px-3 text-xs font-medium text-ink active:bg-press'

const AVATAR_TONES = [
  'bg-blue-500/15 text-blue-400',
  'bg-emerald-500/15 text-emerald-400',
  'bg-amber-500/15 text-amber-400',
  'bg-violet-500/15 text-violet-400',
  'bg-rose-500/15 text-rose-400',
  'bg-cyan-500/15 text-cyan-400',
]

function Avatar({ name, size = 'md' }: { name: string; size?: 'sm' | 'md' }) {
  const ch = (name.trim()[0] || '?').toUpperCase()
  const tone = AVATAR_TONES[ch.charCodeAt(0) % AVATAR_TONES.length]
  const dim = size === 'sm' ? 'size-6 text-[0.6875rem]' : 'size-8 text-xs'
  return (
    <span aria-hidden="true" className={`flex shrink-0 items-center justify-center rounded-full font-semibold ${dim} ${tone}`}>
      {ch}
    </span>
  )
}

function WhatsAppIcon({ className = 'size-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`shrink-0 ${className}`} fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 11.5a8.5 8.5 0 0 1-12.4 7.5L3 20.5l1.6-5.2A8.5 8.5 0 1 1 21 11.5Z" />
      <path d="M9.5 9.2c.2-.5.5-.5.8-.5h.5c.2 0 .4.1.5.4l.7 1.6c.1.3 0 .5-.1.7l-.5.6c.5.9 1.2 1.6 2.1 2.1l.6-.5c.2-.2.4-.2.7-.1l1.6.7c.3.1.4.3.4.5v.5c0 .3 0 .6-.5.8-.6.3-1.9.4-3.7-.4-1.8-.8-3.2-2.2-4-4-.8-1.8-.7-3.1-.4-3.7Z" />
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

/** Streamlined 3-tap Split manager rendered inside TxnSheet (step = 'split', D-173, D-175). */
export function SplitView({ txn, split, onBack }: { txn: Txn; split?: Split; onBack: () => void }) {
  const [load] = useSnapshot()
  const { people } = usePeople()
  const { ops } = useOutbox()
  const snap = load.status === 'ready' ? load.data : null
  const upiVpa = currentUpiVpa(snap?.profile?.settings?.upi_vpa, ops)
  const ownerName = snap?.profile?.names?.[0] ?? null
  const defaultTitle = cleanSplitTitle(split?.note, nameOf(txn))

  const [editing, setEditing] = useState(!split)
  const [mode, setMode] = useState<UiSplitMode>(split?.mode === 'itemized' ? 'itemized' : 'equal')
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
  const [newFriendName, setNewFriendName] = useState('')
  const [vpaDraft, setVpaDraft] = useState(upiVpa ?? '')
  const [copied, setCopied] = useState(false)
  const [settlingShareId, setSettlingShareId] = useState<number | null>(null)

  // Strictly clean human suggestions: zero `*7008@ybl` or raw `@` handles (D-175).
  const suggestions = suggestSplitParticipants(people, snap?.splits ?? [], 8)
  const headcount = friends.length + 1

  const balance =
    mode === 'itemized'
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
  const computedShares = friends.map((f, i) => ({
    participant_name: f.name.trim() || `Friend ${i + 1}`,
    share_paise: balance.friendPaise[i] ?? 0,
    person_id: f.personId,
  }))
  const allEqual =
    mode === 'equal' &&
    !ownerLocked &&
    friends.every((f) => !f.locked)

  const canSave =
    computedShares.length >= 1 &&
    computedShares.every((s) => s.share_paise > 0) &&
    computedOwnerShare >= 0 &&
    balance.remainingPaise === 0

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
        f.id === id
          ? { ...f, amountText: raw, locked: raw.trim() !== '', paise: parsed ?? 0 }
          : f,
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
        shares: computedShares.map((s) => ({
          participant_name: s.participant_name,
          share_paise: s.share_paise,
          pending_paise: s.share_paise,
          status: 'pending',
        })),
        vpa: upiVpa,
        ownerName,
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
        ownerName,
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
      ownerName,
    })
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  const summaryPill = allEqual
    ? `${rupees(balance.friendPaise[0] ?? computedOwnerShare, true)} / person`
    : balance.remainingPaise === 0
      ? '₹0 left to assign'
      : balance.remainingPaise > 0
        ? `${rupees(balance.remainingPaise, true)} left`
        : `${rupees(-balance.remainingPaise, true)} over`

  return (
    <div className="flex flex-col text-sm">
      <div className="space-y-4 px-4 py-4">
        <div className="flex items-center justify-between gap-2">
          <button type="button" onClick={onBack} className="min-h-10 text-sm font-medium text-accent">
            ← Back
          </button>
          <span
            className={`rounded-full border px-2.5 py-1 text-xs font-medium tabular-nums ${
              balance.remainingPaise < 0
                ? 'border-danger/40 bg-danger/10 text-danger'
                : 'border-line bg-bg text-muted'
            }`}
          >
            {editing ? summaryPill : split && split.pending_paise === 0 ? 'All settled ✅' : `${rupees(split?.pending_paise ?? 0, true)} owed`}
          </span>
        </div>

        <div className="flex items-baseline justify-between gap-3 rounded-xl border border-line bg-bg px-3.5 py-3">
          {editing ? (
            <input
              maxLength={80}
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              aria-label="Split title"
              placeholder="Dinner, Cab, Trip..."
              className="min-w-0 flex-1 bg-transparent text-base font-semibold text-ink outline-none"
            />
          ) : (
            <span className="min-w-0 flex-1 truncate text-base font-semibold">{defaultTitle}</span>
          )}
          <span className="shrink-0 text-lg font-bold tabular-nums">{rupees(txn.amount_paise, true)}</span>
        </div>

        {!upiVpa && (
          <div className="rounded-xl border border-line bg-bg p-3">
            <p className="text-xs font-medium">Add your UPI ID for 1-tap settle links</p>
            <form
              className="mt-2 flex gap-2"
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
          <div className="space-y-3">
            <div className="flex items-center justify-between rounded-xl border border-line bg-bg px-3.5 py-2.5">
              <div className="flex items-center gap-2.5">
                <Avatar name={ownerName || 'You'} />
                <div>
                  <p className="font-medium">You</p>
                  <p className="text-xs text-positive">Paid bill</p>
                </div>
              </div>
              <span className="font-semibold tabular-nums">{rupees(split.owner_share_paise, true)}</span>
            </div>

            <ul className="space-y-2">
              {split.shares.map((sh) => {
                const settled = sh.status === 'settled'
                const isPicking = settlingShareId === sh.id
                const candidates = isPicking && snap ? matchingCredits(snap.transactions, txn, sh) : []
                return (
                  <li key={sh.id} className="rounded-xl border border-line bg-bg p-3">
                    <div className="flex items-center justify-between gap-2.5">
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <Avatar name={sh.participant_name} />
                        <div className="min-w-0">
                          <p className="truncate font-medium">{sh.participant_name}</p>
                          <p className={`text-xs ${settled ? 'font-medium text-positive' : 'text-muted'}`}>
                            {settled ? 'Settled ✅' : sh.status === 'partial' ? `${rupees(sh.pending_paise, true)} left` : 'Pending'}
                          </p>
                        </div>
                      </div>
                      <Money paise={sh.share_paise} exact />
                    </div>
                    <div className="mt-2.5 flex flex-wrap justify-end gap-1.5">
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
                                  ownerName,
                                }),
                              )
                            }
                          >
                            <WhatsAppIcon className="size-3.5" />
                            <span>DM</span>
                          </button>
                          <button
                            type="button"
                            className="min-h-9 rounded-full bg-accent px-3.5 text-xs font-medium text-on-accent"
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
                          Mark unpaid
                        </button>
                      )}
                    </div>
                    {isPicking && (
                      <div className="mt-2.5 space-y-1.5 border-t border-line pt-2.5">
                        <p className="text-xs text-muted">Link an incoming payment or settle in cash:</p>
                        {candidates.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => {
                              void enqueue(actions.settleShare(split.id, sh.id, txn.id, sh.participant_name, { settled_txn_id: c.id }))
                              setSettlingShareId(null)
                            }}
                            className="flex min-h-10 w-full items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-1.5 text-left text-xs active:bg-press"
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
                <button type="button" className={PILL} onClick={() => setEditing(true)}>Edit</button>
              </div>
              <button
                type="button"
                onClick={() => {
                  void enqueue(actions.deleteSplit(txn.id, nameOf(txn)))
                  onBack()
                }}
                className="min-h-9 px-1 text-xs font-medium text-danger"
              >
                Remove split
              </button>
            </div>
          </div>
        )}

        {editing && (
          <div className="space-y-3.5">
            <div className="grid grid-cols-3 gap-1 rounded-xl border border-line bg-bg p-1" role="group" aria-label="Split mode">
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
                    if (m === 'equal') unlockAll()
                    else setMode(m)
                  }}
                  className={`min-h-9 rounded-lg text-xs font-semibold transition ${mode === m ? 'bg-surface text-ink shadow-xs' : 'text-muted'}`}
                >
                  {label}
                </button>
              ))}
            </div>

            {mode === 'equal' && (
              <div className="flex items-center justify-between rounded-xl border border-line bg-bg px-3.5 py-2.5">
                <div>
                  <p className="font-medium">Split {headcount} ways</p>
                  <p className="text-xs text-muted tabular-nums">
                    You + {friends.length} {friends.length === 1 ? 'friend' : 'friends'}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    aria-label="Fewer people"
                    onClick={() => setHeadcount(headcount - 1)}
                    disabled={headcount <= 2}
                    className="flex size-9 items-center justify-center rounded-full border border-line bg-surface text-base disabled:opacity-40"
                  >
                    −
                  </button>
                  <span className="w-6 text-center font-semibold tabular-nums">{headcount}</span>
                  <button
                    type="button"
                    aria-label="More people"
                    onClick={() => setHeadcount(headcount + 1)}
                    disabled={headcount >= 20}
                    className="flex size-9 items-center justify-center rounded-full border border-line bg-surface text-base disabled:opacity-40"
                  >
                    +
                  </button>
                </div>
              </div>
            )}

            {suggestions.length > 0 && (
              <div>
                <p className="mb-1.5 text-xs text-muted">Suggested people</p>
                <div className="flex gap-1.5 overflow-x-auto pb-1">
                  {suggestions.map((s) => (
                    <button
                      key={`${s.key ?? 'n'}:${s.name}`}
                      type="button"
                      onClick={() => addFriend(s.name, s.key)}
                      className="flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border border-line bg-bg py-1 pr-3 pl-1.5 text-xs font-medium text-ink active:bg-press"
                    >
                      <Avatar name={s.name} size="sm" />
                      <span>{s.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-xs font-medium text-muted">Participants ({headcount})</p>
                {(ownerLocked || friends.some((f) => f.locked)) && (
                  <button type="button" onClick={unlockAll} className="text-xs font-medium text-accent">
                    Reset equal
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2.5 rounded-xl border border-line bg-bg px-3 py-2">
                <Avatar name={ownerName || 'You'} />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">You</p>
                  <p className="text-[0.6875rem] text-muted">{ownerLocked ? 'Locked share' : 'Auto-balanced'}</p>
                </div>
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
                  className="min-h-9 w-24 rounded-lg border border-line bg-surface px-2.5 text-right text-sm font-medium tabular-nums"
                />
              </div>

              {friends.map((f, idx) => (
                <div key={f.id} className="flex items-center gap-2.5 rounded-xl border border-line bg-bg px-3 py-2">
                  <Avatar name={f.name || `F${idx + 1}`} />
                  <input
                    value={f.name}
                    onChange={(e) =>
                      setFriends((prev) =>
                        prev.map((row) => (row.id === f.id ? { ...row, name: e.target.value, personId: null } : row)),
                      )
                    }
                    placeholder={`Friend ${idx + 1}`}
                    className="min-h-9 min-w-0 flex-1 bg-transparent text-sm font-medium text-ink outline-none"
                  />
                  <input
                    inputMode="decimal"
                    aria-label={`${f.name || `Friend ${idx + 1}`} share in rupees`}
                    value={f.locked || mode === 'itemized' ? f.amountText : formatUpiAmount(balance.friendPaise[idx] ?? 0)}
                    onChange={(e) => editFriendAmount(f.id, e.target.value)}
                    placeholder="0"
                    className={`min-h-9 w-24 rounded-lg border px-2.5 text-right text-sm font-medium tabular-nums ${
                      f.locked ? 'border-accent bg-surface' : 'border-line bg-surface'
                    }`}
                  />
                  {friends.length > 1 && (
                    <button
                      type="button"
                      aria-label="Remove friend"
                      onClick={() => setFriends((prev) => prev.filter((row) => row.id !== f.id))}
                      className="flex size-8 shrink-0 items-center justify-center rounded-lg text-xs text-muted"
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

            <p className="text-xs text-muted">
              Spent stays {rupees(txn.amount_paise, true)}. Linked friend paybacks lower your Net once settled.
            </p>
            {split && (
              <button type="button" onClick={() => setEditing(false)} className="min-h-9 text-xs text-muted">
                Cancel editing
              </button>
            )}
          </div>
        )}
      </div>

      <div className="sticky bottom-0 border-t border-line bg-surface px-4 py-3">
        {split && !editing ? (
          <Button kind="primary" className="w-full" onClick={shareExistingGroup}>
            <span className="inline-flex items-center justify-center gap-2">
              <WhatsAppIcon />
              <span>Share on WhatsApp</span>
            </span>
          </Button>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            <Button disabled={!canSave} onClick={() => saveSplit(false)}>
              Save Split
            </Button>
            <Button kind="primary" disabled={!canSave} onClick={() => saveSplit(true)}>
              <span className="inline-flex items-center justify-center gap-1.5">
                <WhatsAppIcon />
                <span>WhatsApp</span>
              </span>
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

/** Banner for Home > People ledger showing total owed across all pending splits with 1-tap DM/Settle. */
export function OwedSplitsBanner({ snapshot }: { snapshot: Snapshot }) {
  const { ops } = useOutbox()
  const splits = snapshot.splits ?? []
  const upiVpa = currentUpiVpa(snapshot.profile?.settings?.upi_vpa, ops)
  const ownerName = snapshot.profile?.names?.[0] ?? null
  const pendingRows = splits.flatMap((sp) => {
    const txn = snapshot.transactions.find((t) => t.id === sp.transaction_id)
    const label = cleanSplitTitle(sp.note, txn ? nameOf(txn) : null)
    return sp.shares
      .filter((sh) => sh.status !== 'settled' && sh.pending_paise > 0)
      .map((sh) => ({ sp, sh, label }))
  })
  const totalOwed = pendingRows.reduce((sum, r) => sum + r.sh.pending_paise, 0)
  if (!pendingRows.length) return null
  return (
    <div className="mx-4 mt-3 rounded-xl border border-line bg-surface p-3.5">
      <div className="flex items-baseline justify-between gap-2">
        <div>
          <p className="text-xs font-semibold tracking-wide text-muted uppercase">Owed to you (splits)</p>
          <p className="mt-0.5 text-xs text-muted">
            {pendingRows.length} {pendingRows.length === 1 ? 'share' : 'shares'} pending
          </p>
        </div>
        <span className="text-lg font-semibold text-positive tabular-nums">{rupees(totalOwed, true)}</span>
      </div>
      <ul className="mt-3 space-y-2 border-t border-line pt-2.5">
        {pendingRows.slice(0, 6).map(({ sp, sh, label }) => (
          <li key={sh.id} className="flex items-center justify-between gap-2 text-sm">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Avatar name={sh.participant_name} size="sm" />
              <div className="min-w-0">
                <p className="truncate font-medium">{sh.participant_name}</p>
                <p className="truncate text-xs text-muted">
                  {label} · {rupees(sh.pending_paise, true)}
                </p>
              </div>
            </div>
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
                      ownerName,
                    }),
                  )
                }
              >
                <WhatsAppIcon className="size-3.5" />
                <span>DM</span>
              </button>
              <button
                type="button"
                className="min-h-9 rounded-full bg-accent px-3 text-xs font-medium text-on-accent"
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
  const splits = snapshot.splits ?? []
  const upiVpa = currentUpiVpa(snapshot.profile?.settings?.upi_vpa, ops)
  const ownerName = snapshot.profile?.names?.[0] ?? null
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
    <div className="mx-4 mt-3 rounded-xl border border-line bg-bg p-3">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-semibold tracking-wide text-muted uppercase">Owes you from splits</span>
        <span className="text-sm font-semibold text-positive tabular-nums">{rupees(owed, true)}</span>
      </div>
      <ul className="mt-2 space-y-2">
        {mine.map(({ sp, sh, label }) => (
          <li key={sh.id} className="flex items-center justify-between gap-2 text-xs">
            <span className="min-w-0 flex-1 truncate">
              {label} · <span className="font-medium tabular-nums">{rupees(sh.pending_paise, true)}</span>
            </span>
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
                      ownerName,
                    }),
                  )
                }
              >
                <WhatsAppIcon className="size-3.5" />
                <span>DM</span>
              </button>
              <button
                type="button"
                className="min-h-9 rounded-full bg-accent px-3 text-xs font-medium text-on-accent"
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
