import { useState } from 'react'

import type { Snapshot, Split, SplitShare, Txn } from '../api/types.ts'
import { actions, enqueue, useOutbox } from '../data/outbox.ts'
import { usePeople, useSnapshot } from '../data/store.ts'
import { dayLabel } from '../lib/dates.ts'
import { parsePaise, rupees } from '../lib/money.ts'
import {
  buildFriendNudgeText,
  buildGroupWhatsAppText,
  cleanVpa,
  currentUpiVpa,
  equalSplitPaise,
  isValidVpa,
  openWhatsApp,
} from '../lib/splits.ts'
import { Button, Money } from '../ui.tsx'
import { nameOf } from './common.ts'

interface DraftFriend {
  id: number
  name: string
  personId: string | null
  amountText: string
}

const FIELD = 'min-h-11 w-full rounded-lg border border-line bg-bg px-3 text-sm text-ink'
const PILL = 'min-h-9 rounded-full border border-line bg-bg px-3 text-xs font-medium text-ink active:bg-press'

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

/** Inline Split manager rendered inside TxnSheet (step = 'split', D-173). */
export function SplitView({ txn, split, onBack }: { txn: Txn; split?: Split; onBack: () => void }) {
  const [load] = useSnapshot()
  const { people } = usePeople()
  const { ops } = useOutbox()
  const snap = load.status === 'ready' ? load.data : null
  const upiVpa = currentUpiVpa(snap?.profile?.settings?.upi_vpa, ops)
  const ownerName = snap?.profile?.names?.[0] ?? null
  const title = split?.note || nameOf(txn)

  const [editing, setEditing] = useState(!split)
  const [mode, setMode] = useState<'equal' | 'itemized'>(split?.mode ?? 'equal')
  const [note, setNote] = useState(split?.note ?? '')
  const [headcount, setHeadcount] = useState(() => (split ? split.shares.length + 1 : 2))
  const [friends, setFriends] = useState<DraftFriend[]>(() =>
    split
      ? split.shares.map((s, i) => ({
          id: i + 1,
          name: s.participant_name,
          personId: s.person_id,
          amountText: (s.share_paise / 100).toFixed(s.share_paise % 100 === 0 ? 0 : 2),
        }))
      : [{ id: 1, name: '', personId: null, amountText: '' }],
  )
  const [vpaDraft, setVpaDraft] = useState(upiVpa ?? '')
  const [copied, setCopied] = useState(false)
  const [settlingShareId, setSettlingShareId] = useState<number | null>(null)

  const friendPeople = people.filter((p) => p.role === 'friend' || p.named).slice(0, 8)
  const friendCount = mode === 'equal' ? Math.max(1, headcount - 1) : friends.length

  const syncFriendSlots = (nextHeadcount: number) => {
    const clamped = Math.max(2, Math.min(20, nextHeadcount))
    setHeadcount(clamped)
    const need = clamped - 1
    setFriends((prev) => {
      if (prev.length >= need) return prev.slice(0, need)
      const next = [...prev]
      let nextId = (prev.at(-1)?.id ?? 0) + 1
      while (next.length < need) {
        next.push({ id: nextId++, name: '', personId: null, amountText: '' })
      }
      return next
    })
  }

  const parts = equalSplitPaise(txn.amount_paise, Math.max(2, headcount))
  const equalOwnerShare = parts[0] ?? 0

  const itemizedShares = friends.map((f) => ({
    ...f,
    paise: parsePaise(f.amountText) ?? 0,
  }))
  const itemizedFriendsTotal = itemizedShares.reduce((sum, f) => sum + f.paise, 0)
  const itemizedOwnerShare = txn.amount_paise - itemizedFriendsTotal

  const computedOwnerShare = mode === 'equal' ? equalOwnerShare : itemizedOwnerShare
  const computedShares =
    mode === 'equal'
      ? friends.slice(0, friendCount).map((f, i) => ({
          participant_name: f.name.trim() || `Friend ${i + 1}`,
          share_paise: parts[i + 1] ?? 0,
          person_id: f.personId,
        }))
      : itemizedShares.map((f, i) => ({
          participant_name: f.name.trim() || `Friend ${i + 1}`,
          share_paise: f.paise,
          person_id: f.personId,
        }))

  const canSave =
    computedShares.length >= 1 &&
    computedShares.every((s) => s.share_paise > 0) &&
    computedOwnerShare >= 0 &&
    computedOwnerShare + computedShares.reduce((acc, s) => acc + s.share_paise, 0) === txn.amount_paise

  const addPersonChip = (pName: string, pKey: string) => {
    const emptyIdx = friends.findIndex((f) => !f.name.trim())
    if (emptyIdx >= 0) {
      setFriends((prev) => prev.map((f, i) => (i === emptyIdx ? { ...f, name: pName, personId: pKey } : f)))
      return
    }
    if (friends.some((f) => f.personId === pKey || f.name.toLowerCase() === pName.toLowerCase())) return
    if (friends.length >= 19) return
    const nextId = (friends.at(-1)?.id ?? 0) + 1
    setFriends((prev) => [...prev, { id: nextId, name: pName, personId: pKey, amountText: '' }])
    if (mode === 'equal') setHeadcount((h) => Math.min(20, h + 1))
  }

  const saveSplit = (shareAfter: boolean) => {
    if (!canSave) return
    const cleanNote = note.trim() || null
    void enqueue(
      actions.saveSplit(txn.id, nameOf(txn), {
        mode,
        owner_share_paise: computedOwnerShare,
        note: cleanNote,
        shares: computedShares,
      }),
    )
    if (shareAfter) {
      const text = buildGroupWhatsAppText({
        title: cleanNote || nameOf(txn),
        totalPaise: txn.amount_paise,
        ownerSharePaise: computedOwnerShare,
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
    const text = buildGroupWhatsAppText({
      title,
      totalPaise: split.total_paise,
      ownerSharePaise: split.owner_share_paise,
      shares: split.shares,
      vpa: upiVpa,
      ownerName,
    })
    openWhatsApp(text)
  }

  const copySummary = () => {
    const sharesForText = split
      ? split.shares
      : computedShares.map((s) => ({
          participant_name: s.participant_name,
          share_paise: s.share_paise,
          pending_paise: s.share_paise,
          status: 'pending' as const,
        }))
    const text = buildGroupWhatsAppText({
      title: (note.trim() || title),
      totalPaise: txn.amount_paise,
      ownerSharePaise: split ? split.owner_share_paise : computedOwnerShare,
      shares: sharesForText,
      vpa: upiVpa,
      ownerName,
    })
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  return (
    <div className="space-y-4 px-4 py-4 text-sm">
      <div className="flex items-center justify-between gap-3">
        <button type="button" onClick={onBack} className="min-h-10 text-sm font-medium text-accent">
          ← Back to payment
        </button>
        <span className="font-semibold tabular-nums">{rupees(txn.amount_paise, true)}</span>
      </div>

      {!upiVpa && (
        <div className="rounded-xl border border-line bg-bg p-3">
          <p className="text-xs font-medium">Add your UPI ID for clickable settle links</p>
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
          <div className="rounded-xl border border-line bg-bg p-3.5">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-xs text-muted uppercase">{split.mode === 'equal' ? 'Equal split' : 'Itemized split'}</span>
              <span className={`text-xs font-semibold ${split.pending_paise === 0 ? 'text-positive' : 'text-accent'}`}>
                {split.pending_paise === 0 ? 'All settled' : `${rupees(split.pending_paise, true)} owed`}
              </span>
            </div>
            <p className="mt-1 text-xs text-muted">
              Your share: <span className="font-medium text-ink tabular-nums">{rupees(split.owner_share_paise, true)}</span>
              {split.note ? ` · ${split.note}` : ''}
            </p>
          </div>

          <ul className="space-y-2">
            {split.shares.map((sh) => {
              const settled = sh.status === 'settled'
              const isPicking = settlingShareId === sh.id
              const candidates = isPicking && snap ? matchingCredits(snap.transactions, txn, sh) : []
              return (
                <li key={sh.id} className="rounded-xl border border-line bg-bg p-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate font-medium">{sh.participant_name}</span>
                    <Money paise={sh.share_paise} exact />
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                    <span className={`text-xs ${settled ? 'font-medium text-positive' : 'text-muted'}`}>
                      {settled ? 'Settled' : sh.status === 'partial' ? `${rupees(sh.pending_paise, true)} left` : 'Pending'}
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {!settled && (
                        <>
                          <button
                            type="button"
                            className={PILL}
                            onClick={() =>
                              openWhatsApp(
                                buildFriendNudgeText({
                                  title,
                                  friendName: sh.participant_name,
                                  pendingPaise: sh.pending_paise,
                                  vpa: upiVpa,
                                  ownerName,
                                }),
                              )
                            }
                          >
                            Nudge
                          </button>
                          <button
                            type="button"
                            className="min-h-9 rounded-full bg-accent px-3 text-xs font-medium text-on-accent"
                            onClick={() => setSettlingShareId(isPicking ? null : sh.id)}
                          >
                            {isPicking ? 'Close' : 'Settle'}
                          </button>
                        </>
                      )}
                      {settled && (
                        <button
                          type="button"
                          className={PILL}
                          onClick={() => void enqueue(actions.unsettleShare(split.id, sh.id, txn.id, sh.participant_name))}
                        >
                          Undo
                        </button>
                      )}
                    </div>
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

          <div className="grid gap-2 pt-1">
            <Button kind="primary" onClick={shareExistingGroup}>
              Share group breakdown on WhatsApp
            </Button>
            <div className="grid grid-cols-2 gap-2">
              <Button onClick={copySummary}>{copied ? 'Copied!' : 'Copy summary'}</Button>
              <Button onClick={() => setEditing(true)}>Edit split</Button>
            </div>
            <button
              type="button"
              onClick={() => {
                void enqueue(actions.deleteSplit(txn.id, nameOf(txn)))
                onBack()
              }}
              className="min-h-10 text-xs font-medium text-danger"
            >
              Remove split
            </button>
          </div>
        </div>
      )}

      {editing && (
        <div className="space-y-3.5">
          <div className="grid grid-cols-2 gap-1 rounded-xl border border-line bg-bg p-1" role="group" aria-label="Split mode">
            {(['equal', 'itemized'] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={mode === m}
                onClick={() => setMode(m)}
                className={`min-h-10 rounded-lg text-sm font-medium ${mode === m ? 'bg-surface text-ink shadow-xs' : 'text-muted'}`}
              >
                {m === 'equal' ? 'Equal' : 'Itemized'}
              </button>
            ))}
          </div>

          {mode === 'equal' && (
            <div className="flex items-center justify-between rounded-xl border border-line bg-bg px-3.5 py-2.5">
              <div>
                <p className="font-medium">Split {headcount} ways</p>
                <p className="text-xs text-muted tabular-nums">
                  Your share {rupees(equalOwnerShare, true)} · Friends {rupees(parts[1] ?? 0, true)} each
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  aria-label="Fewer people"
                  onClick={() => syncFriendSlots(headcount - 1)}
                  disabled={headcount <= 2}
                  className="flex size-10 items-center justify-center rounded-full border border-line bg-surface text-base disabled:opacity-40"
                >
                  −
                </button>
                <span className="w-6 text-center font-semibold tabular-nums">{headcount}</span>
                <button
                  type="button"
                  aria-label="More people"
                  onClick={() => syncFriendSlots(headcount + 1)}
                  disabled={headcount >= 20}
                  className="flex size-10 items-center justify-center rounded-full border border-line bg-surface text-base disabled:opacity-40"
                >
                  +
                </button>
              </div>
            </div>
          )}

          {friendPeople.length > 0 && (
            <div>
              <p className="mb-1.5 text-xs text-muted">Quick pick from People</p>
              <div className="flex flex-wrap gap-1.5">
                {friendPeople.map((p) => {
                  const pName = p.name ?? p.identifiers[0]?.name ?? 'Friend'
                  return (
                    <button key={p.key} type="button" className={PILL} onClick={() => addPersonChip(pName, p.key)}>
                      + {pName}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-xs font-medium text-muted">Friends ({friendCount})</p>
              {mode === 'itemized' && (
                <button
                  type="button"
                  onClick={() => {
                    const nextId = (friends.at(-1)?.id ?? 0) + 1
                    setFriends((prev) => [...prev, { id: nextId, name: '', personId: null, amountText: '' }])
                  }}
                  className="text-xs font-medium text-accent"
                >
                  + Add friend
                </button>
              )}
            </div>
            {friends.slice(0, friendCount).map((f, idx) => (
              <div key={f.id} className="flex items-center gap-2">
                <input
                  value={f.name}
                  onChange={(e) =>
                    setFriends((prev) =>
                      prev.map((row) => (row.id === f.id ? { ...row, name: e.target.value, personId: null } : row)),
                    )
                  }
                  placeholder={`Friend ${idx + 1}`}
                  className={`${FIELD} flex-1`}
                />
                {mode === 'equal' ? (
                  <span className="w-20 text-right text-xs font-medium text-muted tabular-nums">
                    {rupees(parts[idx + 1] ?? 0, true)}
                  </span>
                ) : (
                  <>
                    <input
                      inputMode="decimal"
                      value={f.amountText}
                      onChange={(e) =>
                        setFriends((prev) =>
                          prev.map((row) => (row.id === f.id ? { ...row, amountText: e.target.value } : row)),
                        )
                      }
                      placeholder="₹0"
                      className={`${FIELD} w-24 text-right tabular-nums`}
                    />
                    {friends.length > 1 && (
                      <button
                        type="button"
                        aria-label="Remove friend"
                        onClick={() => setFriends((prev) => prev.filter((row) => row.id !== f.id))}
                        className="flex size-10 shrink-0 items-center justify-center rounded-lg text-muted"
                      >
                        ✕
                      </button>
                    )}
                  </>
                )}
              </div>
            ))}
          </div>

          {mode === 'itemized' && (
            <p className={`text-xs tabular-nums ${itemizedOwnerShare < 0 ? 'text-danger' : 'text-muted'}`}>
              {itemizedOwnerShare < 0
                ? `Over by ${rupees(-itemizedOwnerShare, true)}`
                : `Your share: ${rupees(itemizedOwnerShare, true)} · Friends: ${rupees(itemizedFriendsTotal, true)}`}
            </p>
          )}

          <label className="block text-xs text-muted">
            Note (optional)
            <input
              maxLength={80}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. Dinner, Cab, Movie tickets"
              className={`mt-1 ${FIELD}`}
            />
          </label>

          <p className="text-xs text-muted">
            Your Spent stays {rupees(txn.amount_paise, true)}. Once friends pay you back, Paid back lowers your Net.
          </p>

          <div className="grid gap-2 pt-1">
            <Button kind="primary" disabled={!canSave} onClick={() => saveSplit(true)}>
              Save &amp; share on WhatsApp
            </Button>
            <Button disabled={!canSave} onClick={() => saveSplit(false)}>
              Save split only
            </Button>
            {split && (
              <button type="button" onClick={() => setEditing(false)} className="min-h-10 text-xs text-muted">
                Cancel editing
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/** Banner for Home > People ledger showing total owed across all pending splits with 1-tap Nudge/Settle. */
export function OwedSplitsBanner({ snapshot }: { snapshot: Snapshot }) {
  const { ops } = useOutbox()
  const splits = snapshot.splits ?? []
  const upiVpa = currentUpiVpa(snapshot.profile?.settings?.upi_vpa, ops)
  const ownerName = snapshot.profile?.names?.[0] ?? null
  const pendingRows = splits.flatMap((sp) => {
    const txn = snapshot.transactions.find((t) => t.id === sp.transaction_id)
    const label = sp.note || (txn ? nameOf(txn) : 'Bill split')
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
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{sh.participant_name}</p>
              <p className="truncate text-xs text-muted">
                {label} · {rupees(sh.pending_paise, true)}
              </p>
            </div>
            <div className="flex shrink-0 gap-1.5">
              <button
                type="button"
                className={PILL}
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
                Nudge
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
    const label = sp.note || (txn ? nameOf(txn) : 'Bill split')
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
                className={PILL}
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
                Nudge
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
