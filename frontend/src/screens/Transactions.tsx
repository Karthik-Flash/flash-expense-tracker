import { useEffect, useState } from 'react'

import type { CreditAnswer, Sender, Txn } from '../api/types.ts'
import { actions, cancelOrDeleteManualCreate, creditMark, deletedTxnIds, discard, enqueue, isStuck, markFor, markText, mergedAttachments, pendingManualTxns, personMark, retry, senderMark, shownName, STUCK_MS, timing, undo, useOutbox, waitingLabels, type Op } from '../data/outbox.ts'
import { OpSheet } from './Sync.tsx'
import { usePeople, useSnapshot } from '../data/store.ts'
import { currentMonth, dayKey, dayLabel, fullLabel, today, txnClockTime } from '../lib/dates.ts'
import { rupees } from '../lib/money.ts'
import { deleteLocalBillRef } from '../native/ocr.ts'
import { provisionalTxn, takeCategoryOpen } from '../provisional.ts'
import { requestScrollTop, useNav } from '../state.tsx'
import { Button, CategoryTile, Empty, Freshness, Header, Icon, Loaded, Money, MonthSwitcher, RowButton, Section, Sheet } from '../ui.tsx'
import { asksPaidBack, countsInSpent, inCategory, investmentTag, labelName, leftFor, matches, monthTxns, partyWord, paybackLines, personKey, senderOfCredit } from './derive.ts'
import { isCredit, nameOf, roleText, subtitle } from './common.ts'
import { daysUntil, formatCountdown } from '../lib/bills.ts'
import { computeCategoryImpact } from '../lib/categoryScope.ts'
import { takeSplitOpen } from '../lib/splits.ts'
import { InlineSplitBillCard } from './BillPreview.tsx'
import { AttachBillView } from './Bills.tsx'
import { SplitView } from './Split.tsx'

export function Transactions() {
  const { view, month, replace } = useNav()
  const [load, retry] = useSnapshot()
  const cats = load.status === 'ready' ? load.data.categories : []
  const labels = load.status === 'ready' ? load.data.labels : []
  const field = 'min-h-11 w-full min-w-0 rounded-lg border border-line bg-surface px-3 text-sm text-ink'
  const { find } = usePeople()
  const { ops } = useOutbox()
  // "See payments" (4E): one person, every month; Back returns to where it was opened.
  const who = view.who
  const whoPerson = find(who)
  const whoTxn = who && load.status === 'ready' ? load.data.transactions.find((t) => personKey(t) === who) : undefined
  const whoName = whoPerson ? shownName(ops, whoPerson) : whoTxn ? nameOf(whoTxn) : 'Person'
  return (
    <>
      {who ? (
        <div className="pt-2">
          <div className="flex min-h-11 items-center gap-3 px-4">
            <h1 className="min-w-0 flex-1 truncate font-medium">Payments with {whoName}</h1>
            <button type="button" className="min-h-11 shrink-0 px-1 text-sm text-accent" onClick={() => replace({ who: null })}>Show all</button>
          </div>
          <Freshness />
        </div>
      ) : (
        <>
          <Header title="Transactions" />
          <MonthSwitcher month={month} setMonth={(m) => replace({ month: m })} latest={currentMonth()} />
          <Freshness />
        </>
      )}
      <div className="space-y-2 px-4 pt-2">
        <label className="relative block">
          <span className="sr-only">Search names</span>
          <Icon name="search" className="pointer-events-none absolute top-3 left-3 text-muted" />
          <input
            type="search"
            value={view.q}
            onChange={(e) => replace({ q: e.target.value })}
            placeholder="Search names"
            className={`${field} pl-10`}
          />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="min-w-0 text-xs text-muted">
            Category
            <select className={field} value={view.category ?? ''} onChange={(e) => replace({ category: e.target.value || null })}>
              <option value="">All</option>
              {cats.map((c) => <option key={c.slug} value={c.slug}>{c.name}</option>)}
            </select>
          </label>
          <label className="min-w-0 text-xs text-muted">
            Label
            <select
              className={field}
              value={view.label ?? ''}
              onChange={(e) => replace({ label: e.target.value ? Number(e.target.value) : null })}
            >
              <option value="">All</option>
              {labels.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </label>
        </div>
      </div>
      <Loaded load={load} retry={retry}>
        {(s) => {
          const gone = deletedTxnIds(ops)
          const pending = who
            ? []
            : pendingManualTxns(ops, cats, labels)
                .map((x) => x.txn)
                .filter((t) => dayKey(t.time_utc).startsWith(month))
          const base = who ? s.transactions.filter((t) => personKey(t) === who) : monthTxns(s, month)
          const merged = [...pending, ...base.filter((t) => !gone.has(t.id))]
          return (
            <TxnList
              txns={merged.filter(
                (t) =>
                  inCategory(t, view.category) &&
                  (view.label === null || t.label?.id === view.label) &&
                  matches(t, view.q),
              )}
              empty={view.q.trim() ? `No names match "${view.q.trim()}".` : undefined}
            />
          )
        }}
      </Loaded>
    </>
  )
}

/**
 * Transactions grouped by IST day under sticky day headers, or one titled list (`title`).
 * A row opens its sheet; the open sheet is in the URL (?txn=).
 */
export function TxnList({ txns, title, empty = 'No transactions.' }: { txns: Txn[]; title?: string; empty?: string }) {
  const { view, open, back } = useNav()
  const [load] = useSnapshot()
  const { ops } = useOutbox()
  // A deep link to a transaction that is not in this list finds it in the whole snapshot.
  const all = load.status === 'ready' ? load.data.transactions : []
  const splitByTxn = new Map((load.status === 'ready' ? (load.data.splits ?? []) : []).map((sp) => [sp.transaction_id, sp]))
  // 5G-A: a payment a notification just announced is not in the phone's copy yet: its sheet
  // opens from the notification's basics until the refresh brings the full row.
  const current = view.txn === null ? undefined : (txns.find((t) => t.id === view.txn) ?? all.find((t) => t.id === view.txn) ?? provisionalTxn(view.txn))
  const sheet =
    view.txn !== null &&
    (current ? (
      <TxnSheet txn={current} onClose={back} />
    ) : (
      <Sheet title="Transaction" onClose={back}>
        <Empty>This transaction is not in your data.</Empty>
      </Sheet>
    ))
  if (!txns.length) {
    return (
      <>
        <Empty>{empty}</Empty>
        {sheet}
      </>
    )
  }
  const days: [string, Txn[]][] = []
  if (title) days.push([title, txns])
  else {
    for (const t of txns) {
      const key = dayKey(t.time_utc)
      if (days.at(-1)?.[0] === key) days.at(-1)![1].push(t)
      else days.push([key, [t]])
    }
  }
  return (
    <>
      {days.map(([key, rows]) => (
        <Section key={key} title={title ?? dayLabel(rows[0].time_utc)} sticky={!title}>
          {rows.map((t) => {
            // A choice waiting in the outbox shows on the row; the amount and totals do not move.
            const mark = markFor(ops, t)
            const pendingCreate = t.id < 0 ? ops.find((o) => o.seq === -t.id) : undefined
            const shown = mark.category ? { ...t, category: mark.category.slug ?? t.category, category_name: mark.category.choice } : t
            const label = mark.label ? (mark.label.choice === 'No label' ? '' : mark.label.choice) : t.label?.name
            const note = pendingCreate ? markText(pendingCreate) : [mark.category, mark.label, mark.counted, mark.failed].map((m) => m && markText(m)).find(Boolean)
            const clock = txnClockTime(t.time_utc, { timeInferred: t.time_inferred, statement: t.statement })
            const sp = splitByTxn.get(t.id)
            const splitTag = sp ? (sp.pending_paise > 0 ? `Split · ${rupees(sp.pending_paise)} owed` : 'Split · Settled') : ''
            return (
            <RowButton key={t.id} onClick={() => { if (t.id > 0) open({ txn: t.id }) }}>
              <CategoryTile slug={shown.category} />
              <span className="min-w-[min(6rem,35vw)] flex-1">
                <span className="block wrap-break-word">{nameOf(t)}</span>
                <span className="block text-xs wrap-break-word text-muted tabular-nums">
                  {t.identifier && `${t.identifier} · `}
                  {title && `${dayLabel(t.time_utc)} · `}
                  {clock && `${clock} · `}
                  {subtitle(shown)}
                  {splitTag && ` · ${splitTag}`}
                  {investmentTag(t) && ` · ${investmentTag(t)}`}
                  {label && ` · ${label}`}
                  {note && ` · ${note}`}
                </span>
              </span>
              <Money
                paise={t.amount_paise}
                credit={isCredit(t)}
                exact
                className={t.role === 'duplicate' || t.role === 'ignored' || t.role === 'self_transfer' ? 'text-muted line-through' : ''}
              />
            </RowButton>
            )
          })}
        </Section>
      ))}
      {sheet}
    </>
  )
}

type Step = { kind: 'detail' } | { kind: 'category' } | { kind: 'scope'; slug: string } | { kind: 'label' } | { kind: 'split' } | { kind: 'bill' }

function TxnSheet({ txn, onClose }: { txn: Txn; onClose: () => void }) {
  // "Change category" on a payment notification opens at the category list (5B-2, D-142);
  // tapping a split row in Splits & People opens directly at SplitView (D-178).
  const [step, setStep] = useState<Step>(() => {
    if (takeSplitOpen(txn.id) && txn.direction === 'debit') return { kind: 'split' }
    if (takeCategoryOpen(txn.id) && countsInSpent(txn)) return { kind: 'category' }
    return { kind: 'detail' }
  })
  const [newLabel, setNewLabel] = useState('')
  const [load] = useSnapshot()
  const { ops } = useOutbox()
  const cats = load.status === 'ready' ? load.data.categories : []
  const labels = load.status === 'ready' ? load.data.labels : []
  // A label made on the phone can be picked before it syncs (D-110): by name, as new_label.
  const madeHere = waitingLabels(ops, labels.map((l) => l.name))
  const rule = labelName(newLabel, [...labels.map((l) => l.name), ...madeHere])
  const counts = countsInSpent(txn)
  const mark = markFor(ops, txn)
  const item = nameOf(txn)
  const { open } = useNav()
  const person = usePeople().find(txn.person_id)
  const personNote = person && personMark(ops, person.key)
  const here = person?.identifiers.find((i) => i.txn_id === txn.id || i.name === (txn.identifier ?? txn.display_name))
  // 5B-1 (D-134): a credit from a person asks "Paid back?"; a payment lists its paybacks.
  const sender = load.status === 'ready' ? senderOfCredit(txn, load.data.todo) : undefined
  const paybacks = load.status === 'ready' && txn.direction === 'debit' ? paybackLines(txn, load.data, nameOf) : []
  const txnSplit = load.status === 'ready' ? (load.data.splits ?? []).find((sp) => sp.transaction_id === txn.id) : undefined
  const txnBills = load.status === 'ready' ? mergedAttachments(load.data.attachments, ops).filter((a) => a.transaction_id === txn.id) : []
  const primaryBill = txnBills.find((b) => (b.line_items?.length ?? 0) > 0 || b.local_ref_key) ?? txnBills[0]
  const left = load.status === 'ready' ? leftFor(txn, load.data.todo) : undefined
  // Not a payment (D-103) as it will be once a waiting action syncs.
  const pendingCount = mark.counted && mark.counted.kind !== 'Looks right' ? mark.counted : undefined
  const ignoredNow = pendingCount ? pendingCount.kind === 'Not a payment' : txn.role === 'ignored'

  // Saved on the phone at once and sent in the background (D-091): the sheet just closes.
  const save = (change: Parameters<typeof enqueue>[0]) => {
    void enqueue(change)
    onClose()
  }
  const choice = 'flex min-h-12 w-full flex-wrap items-center justify-between gap-x-3 px-4 py-2 text-left active:bg-press'
  const how = txn.category_basis === 'owner' ? 'set by you' : txn.category_guessed ? 'guessed from the name' : 'automatic'
  const category = mark.category ? mark.category.choice : `${txn.category_name} · ${how}`
  const label = mark.label ? mark.label.choice : (txn.label?.name ?? 'None')

  return (
    <Sheet
      title={step.kind === 'split' ? 'Split bill' : step.kind === 'bill' ? 'Bill & warranty' : item}
      tall={step.kind === 'split' || step.kind === 'bill'}
      onClose={onClose}
    >
      {step.kind === 'detail' && (
        <div className="px-4 py-4">
          <p className="text-[min(1.875rem,11vw)] font-semibold whitespace-nowrap">
            <Money paise={txn.amount_paise} credit={isCredit(txn)} exact />
          </p>
          {txn.generic && <p className="mt-1 text-xs text-muted">Read automatically</p>}
          {txn.statement && <p className="mt-1 text-xs text-muted">Read from the bank statement</p>}
          {mark.failed && (
            <p className="mt-2 text-sm wrap-break-word">
              {mark.failed.kind} <Pending op={mark.failed} />
            </p>
          )}
          <dl className="mt-4 space-y-3 text-sm">
            <Item term="When" value={fullLabel(txn.time_utc)} />
            {investmentTag(txn) && <Item term="Investment" value={txn.investment === 'confirmed' ? 'Yes, you said so' : 'To confirm in To-do'} />}
            <Item term="Counted" value={mark.counted ? mark.counted.choice : roleText(txn)} mark={mark.counted} />
            <Item term="Category" value={category} mark={mark.category} />
            <Item term="Label" value={label} mark={mark.label} />
            {txnSplit && (
              <Item
                term="Split"
                value={
                  txnSplit.pending_paise > 0
                    ? `${rupees(txnSplit.pending_paise, true)} owed · ${txnSplit.shares.length} ${txnSplit.shares.length === 1 ? 'friend' : 'friends'}`
                    : `Settled · ${txnSplit.shares.length} ${txnSplit.shares.length === 1 ? 'friend' : 'friends'}`
                }
              />
            )}
            {person && (
              <Item
                term={partyWord(txn, person)}
                value={`${shownName(ops, person)}${txn.identifier ? ` (${txn.identifier})` : ''}`}
                mark={personNote}
              />
            )}
          </dl>
          {((sender && asksPaidBack(txn, sender)) || (txn.direction === 'credit' && txn.id > 0 && ['payback', 'uncertain', 'income', 'ignored', 'self_transfer'].includes(txn.role))) && (
            <PaidBack s={sender} txn={txn} server={load.status === 'ready' ? load.data.profile?.credit_answers?.[String(txn.id)] : undefined} />
          )}
          {paybacks.length > 0 && (
            <ul className="mt-3 space-y-1 text-sm" aria-label="Paid back">
              {paybacks.map((line) => <li key={line} className="wrap-break-word">{line}</li>)}
            </ul>
          )}
          {person && (
            <div className="mt-2 flex flex-wrap justify-end gap-x-3">
              <button type="button" className="min-h-11 px-1 text-sm text-accent" onClick={() => open({ person: person.key, act: null })}>
                {partyWord(txn, person)}
              </button>
              <button type="button" className="min-h-11 px-1 text-sm text-accent" onClick={() => open({ person: person.key, act: 'name' })}>
                {person.named ? 'Rename' : 'Name'}
              </button>
              <button type="button" className="min-h-11 px-1 text-sm text-accent" onClick={() => open({ person: person.key, act: 'join' })}>
                Same as…
              </button>
              {person.identifiers.length > 1 && here && !here.from_file && (
                <button type="button" className="min-h-11 px-1 text-sm text-accent" onClick={() => save(actions.separate({ ...person, name: shownName(ops, person) }, { name: here.name, txn_id: txn.id }))}>
                  Separate
                </button>
              )}
            </div>
          )}
          {left && (
            <p className="mt-3 text-sm text-muted">
              {left.category && left.sender ? 'To-do does not ask about this payee.' : left.category ? 'To-do does not ask a category for this payee.' : 'To-do does not ask who sent this money.'}{' '}
              <button type="button" className="inline-flex min-h-11 items-center text-accent" onClick={() => save(actions.askAgain(txn, item))}>Ask again</button>
            </p>
          )}
          {primaryBill?.local_ref_key && (
            <div className="mt-4">
              <InlineSplitBillCard bill={primaryBill} isFood={txn.category === 'food_drinks'} />
            </div>
          )}
          <div className="mt-5 grid grid-cols-2 gap-2">
            <Button onClick={() => setStep({ kind: 'category' })} disabled={!counts}>Change category</Button>
            <Button onClick={() => setStep({ kind: 'label' })}>Label</Button>
            {txn.direction === 'debit' && txn.id > 0 && (
              <>
                <Button className="col-span-2" kind={txnSplit ? 'primary' : 'plain'} onClick={() => setStep({ kind: 'split' })}>
                  {txnSplit ? `Manage split (${txnSplit.pending_paise > 0 ? `${rupees(txnSplit.pending_paise, true)} owed` : 'Settled'})` : 'Split bill'}
                </Button>
                <Button className="col-span-2" onClick={() => setStep({ kind: 'bill' })}>
                  {txnBills.length === 0 ? (
                    'Attach bill / warranty'
                  ) : txnBills.length >= 2 ? (
                    `Edit bills & warranty (${txnBills.length})`
                  ) : (() => {
                    const b = primaryBill
                    const hasDates = Boolean(b?.return_until_date || b?.warranty_until_date)
                    if (!hasDates) return 'Add return / warranty'
                    const tIso = today()
                    const rd = daysUntil(b?.return_until_date, tIso)
                    const wd = daysUntil(b?.warranty_until_date, tIso)
                    const badges = [
                      rd !== null && rd >= 0 ? formatCountdown(rd, 'return').text.replace('Return ends in ', '').replace('Return ', '') : null,
                      wd !== null && wd >= 0 ? formatCountdown(wd, 'warranty').text.replace('Warranty · ', '') : null,
                    ].filter(Boolean)
                    return badges.length > 0
                      ? `Edit return & warranty · ${badges.join(' · ')}`
                      : 'Edit return & warranty'
                  })()}
                </Button>
              </>
            )}
          </div>
          {!counts && <p className="mt-2 text-xs text-muted">Only spending has a category to change.</p>}
          <div className="mt-2 flex flex-wrap justify-end gap-x-3">
            {txn.manual && (
              <button
                type="button"
                className="min-h-11 px-1 text-sm text-danger"
                onClick={() => {
                  for (const b of txnBills) {
                    if (b.local_ref_key) void deleteLocalBillRef(b.local_ref_key)
                  }
                  requestScrollTop()
                  if (txn.id < 0) {
                    void cancelOrDeleteManualCreate(-txn.id, item)
                    onClose()
                  } else {
                    save(actions.deleteManualTxn(txn, item))
                  }
                }}
              >
                Delete manual payment
              </button>
            )}
            {txn.check && !mark.counted && (
              <button type="button" className="min-h-11 px-1 text-sm text-accent" onClick={() => save(actions.looksRight(txn, item))}>
                Looks right
              </button>
            )}
            {ignoredNow ? (
              <button type="button" className="min-h-11 px-1 text-sm text-accent" onClick={() => save(actions.countAgain(txn, item))}>
                Count it again
              </button>
            ) : (
              txn.role !== 'duplicate' && (
                <button type="button" className="min-h-11 px-1 text-sm text-accent" onClick={() => save(actions.notAPayment(txn, item))}>
                  Not a payment
                </button>
              )
            )}
          </div>
        </div>
      )}
      {step.kind === 'split' && <SplitView txn={txn} split={txnSplit} bill={primaryBill} onBack={() => setStep({ kind: 'detail' })} />}
      {step.kind === 'bill' && <AttachBillView txn={txn} existing={txnBills} onBack={() => setStep({ kind: 'detail' })} />}
      {step.kind === 'category' && (
        <ul aria-label="Categories" className="divide-y divide-line">
          {cats.map((c) => (
            <li key={c.slug}>
              <button type="button" className={choice} onClick={() => setStep({ kind: 'scope', slug: c.slug })}>
                <CategoryTile slug={c.slug} />
                <span className="min-w-[min(6rem,35vw)] flex-1 truncate">{c.name}</span>
                {c.slug === (mark.category?.slug ?? txn.category) && <span className="shrink-0 text-sm text-muted">current</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {step.kind === 'scope' && (() => {
        const picked = cats.find((c) => c.slug === step.slug)
        if (!picked) return null
        const gone = deletedTxnIds(ops)
        const allTxns = load.status === 'ready' ? load.data.transactions.filter((t) => !gone.has(t.id)) : []
        return (
          <CategoryScopeStep
            txn={txn}
            picked={picked}
            item={item}
            person={person ? { key: person.key, name: shownName(ops, person) } : undefined}
            allTxns={allTxns}
            onBack={() => setStep({ kind: 'category' })}
            onPick={(scope) =>
              save(
                actions.setCategory(
                  txn,
                  picked,
                  scope,
                  item,
                  person ? { key: person.key, name: shownName(ops, person) } : undefined,
                ),
              )
            }
          />
        )
      })()}
      {step.kind === 'label' && (
        <div>
          <ul aria-label="Labels" className="divide-y divide-line">
            {(mark.label ? mark.label.choice !== 'No label' : txn.label) && (
              <li>
                <button type="button" className={choice} onClick={() => save(actions.clearLabel(txn, item))}>No label</button>
              </li>
            )}
            {labels.map((l) => (
              <li key={l.id}>
                <button type="button" className={choice} onClick={() => save(actions.setLabel(txn, l, item))}>
                  <span className="min-w-0 truncate">{l.name}</span>
                  {(mark.label?.choice ?? txn.label?.name) === l.name && <span className="shrink-0 text-sm text-muted">current</span>}
                </button>
              </li>
            ))}
            {madeHere.map((name) => (
              <li key={`new:${name}`}>
                <button type="button" className={choice} onClick={() => save(actions.setLabel(txn, { new: name }, item))}>
                  <span className="min-w-0 truncate">{name}</span>
                  <span className="shrink-0 text-xs text-muted">{mark.label?.choice === name ? 'current · ' : ''}saved on phone</span>
                </button>
              </li>
            ))}
          </ul>
          <form
            className="flex gap-2 border-t border-line px-4 pt-3"
            onSubmit={(e) => {
              e.preventDefault()
              if (!rule.error) save(actions.setLabel(txn, { new: rule.name }, item))
            }}
          >
            <input
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
              placeholder="New label"
              aria-label="New label"
              aria-invalid={Boolean(newLabel && rule.error)}
              aria-describedby="new-label-rule"
              className="min-h-11 min-w-0 flex-1 rounded-lg border border-line bg-surface px-3"
            />
            <Button type="submit" kind="primary" disabled={Boolean(rule.error)}>Add</Button>
          </form>
          <p id="new-label-rule" className="px-4 pt-1 text-xs text-danger" aria-live="polite">{newLabel && rule.error}</p>
        </div>
      )}
    </Sheet>
  )
}

/** "Saved on phone · syncing" beside a choice still in the outbox, with Undo while it can be
 *  undone; "Synced" a moment once it is on the server. After 2 minutes it says why, and a tap
 *  opens its details (D-107). One the server refused says "Not saved" on its item, with Try
 *  again and Discard (4H). */
export function Pending({ op }: { op: Op }) {
  const [details, setDetails] = useState(false)
  const [, setNow] = useState(0)
  useEffect(() => {
    // Re-render when "syncing" turns into "not synced yet", and when "Synced" goes.
    const due = op.state === 'confirmed' ? timing.syncedMs : STUCK_MS - (Date.now() - Date.parse(op.created_at))
    if (op.state === 'failed' || due < 0) return
    const timer = setTimeout(() => setNow(Date.now()), due + 50)
    return () => clearTimeout(timer)
  }, [op.state, op.created_at])
  const text = markText(op)
  if (!text) return null
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 text-xs text-muted">
      {isStuck(op) ? (
        <button type="button" className="min-h-11 text-left text-xs text-muted underline" onClick={() => setDetails(true)}>
          {text}
        </button>
      ) : (
        text
      )}
      {details && <OpSheet op={op} onClose={() => setDetails(false)} />}
      {op.state === 'pending' && (
        <button type="button" className="min-h-11 px-1 text-sm text-accent" onClick={() => void undo(op)}>
          Undo
        </button>
      )}
      {op.state === 'failed' && (
        <>
          <button type="button" className="min-h-11 px-1 text-sm text-accent" onClick={() => void retry(op)}>
            Try again
          </button>
          <button type="button" className="min-h-11 px-1 text-sm text-accent" onClick={() => void discard(op)}>
            Discard
          </button>
        </>
      )}
    </span>
  )
}

/** 3-way credit classification (D-134, D-149, D-192):
 *  - Paid back (`paid_back` / `friend`): offsets Spent (`Net = Spent - Paid back`)
 *  - Income / Received (`income`): counted cleanly in Income / Received (NOT crossed out)
 *  - Ignore / Self-transfer (`not_paid_back` / `ignore`): excluded & crossed out as Not counted */
function PaidBack({ s, txn, server }: { s: Sender | undefined; txn: Txn; server: CreditAnswer | undefined }) {
  const { ops } = useOutbox()
  const mark = s ? senderMark(ops, [s.id]) : undefined
  const one = creditMark(ops, txn.id)
  const waiting = mark && mark.state !== 'failed' ? (mark.body as { answer?: string } | null)?.answer : undefined
  const person = s
    ? (waiting ?? (s.status === 'to_confirm' ? null : s.role === 'payback' ? 'friend' : s.role === 'ignored' ? 'ignore' : s.role))
    : txn.role === 'payback'
      ? 'friend'
      : txn.role === 'income'
        ? 'income'
        : txn.role === 'ignored' || txn.role === 'self_transfer'
          ? 'ignore'
          : null
  const pending = one && one.state !== 'failed' ? ((one.body as { answer?: CreditAnswer } | null)?.answer ?? null) : undefined
  const mine = pending === undefined ? (server ?? null) : pending
  const now = mine === 'paid_back' ? 'friend' : mine === 'not_paid_back' ? 'ignore' : mine === 'income' ? 'income' : person
  const [asking, setAsking] = useState<'friend' | 'ignore' | 'income' | null>(null)
  const who = s?.display_name ?? nameOf(txn)
  const item = nameOf(txn)
  const justThis = (a: 'friend' | 'ignore' | 'income') => {
    setAsking(null)
    void enqueue(actions.answerCredit(txn, a === 'friend' ? 'paid_back' : a === 'income' ? 'income' : 'not_paid_back', item))
  }
  const always = (a: 'friend' | 'ignore' | 'income') => {
    setAsking(null)
    if (!s) return justThis(a)
    void enqueue(actions.answerSender(s, a === 'income' ? { answer: 'income', label: 'Income' } : { answer: a }))
  }
  const tap = (a: 'friend' | 'ignore' | 'income') => (s ? setAsking(a) : justThis(a))
  const words = { friend: 'Paid back', income: 'Income / Received', ignore: 'Ignore / Self-transfer' }
  const pressed = 'aria-pressed:border-accent aria-pressed:bg-press aria-pressed:font-medium aria-pressed:text-accent'
  const others = s ? (s.count === 1 ? `the 1 credit from ${who}` : `all ${s.count} credits from ${who}`) : ''
  return (
    <div className="mt-4 text-sm">
      <p className="text-muted">How should this money in be counted?</p>
      <div className="mt-2 grid grid-cols-2 gap-2" role="group" aria-label="How should this money in be counted?">
        <button type="button" aria-pressed={now === 'friend'} className={`min-h-11 rounded-lg border border-line bg-surface px-3 ${pressed}`} onClick={() => tap('friend')}>Paid back</button>
        <button type="button" aria-pressed={now === 'income'} className={`min-h-11 rounded-lg border border-line bg-surface px-3 ${pressed}`} onClick={() => tap('income')}>Income / Received</button>
        <button type="button" aria-pressed={now === 'ignore'} className={`col-span-2 min-h-11 rounded-lg border border-line bg-surface px-3 ${pressed}`} onClick={() => tap('ignore')}>Ignore / Self-transfer</button>
      </div>
      {mine && s ? (
        <p className="mt-1 text-xs text-muted">
          Answered for this credit only.{' '}
          <button type="button" className="min-h-11 text-accent underline underline-offset-2" onClick={() => void enqueue(actions.answerCredit(txn, null, item))}>Use the answer for {who}</button>
        </p>
      ) : (
        now === 'income' && (
          <p className="mt-1 text-xs text-muted">
            Counted in Income / Received{s?.income_label ? ` (${s.income_label})` : ''}; does not change Spent or Paid back.
          </p>
        )
      )}
      {asking && s && (
        <div className="mt-2 rounded-lg border border-line px-3 py-2" role="alert">
          <p>{words[asking]}: for which credits?</p>
          <div className="mt-2 grid gap-2">
            <Button onClick={() => justThis(asking)}>Just this one</Button>
            <Button kind="primary" onClick={() => always(asking)}>{asking === 'income' ? `Always from ${who}` : `Always for ${who}`}</Button>
            <Button onClick={() => setAsking(null)}>Cancel</Button>
          </div>
          <p className="mt-1 text-xs text-muted">"Always" covers {others} and new ones; a "Just this one" answer stays as it is.</p>
        </div>
      )}
      {one && <Pending op={one} />}
      {mark && <Pending op={mark} />}
    </div>
  )
}

/** Category scope picker with live local impact preview & safe smart defaults (D-193). */
function CategoryScopeStep({
  txn,
  picked,
  item,
  person,
  allTxns,
  onBack,
  onPick,
}: {
  txn: Txn
  picked: { slug: string; name: string }
  item: string
  person?: { key: string; name: string }
  allTxns: Txn[]
  onBack: () => void
  onPick: (scope: 'transaction' | 'future' | 'merchant') => void
}) {
  const [expanded, setExpanded] = useState(false)
  const payeeName = person?.name || txn.display_name || item
  const canRule = Boolean(txn.display_name || txn.person_id)
  const impact = computeCategoryImpact(txn, allTxns, picked.slug)
  const mixed = impact.layout === 'safe_first'
  const catsPreview =
    impact.existingCategories.length <= 3
      ? impact.existingCategories.join(', ')
      : `${impact.existingCategories.slice(0, 3).join(', ')} +${impact.existingCategories.length - 3}`

  return (
    <div className="space-y-3.5 px-4 py-4 text-sm">
      <div className="flex items-center justify-between gap-2">
        <button type="button" onClick={onBack} className="min-h-10 text-sm font-medium text-accent">
          ← Categories
        </button>
        <div className="flex items-center gap-2">
          <CategoryTile slug={picked.slug} />
          <span className="font-semibold">{picked.name}</span>
        </div>
      </div>

      {canRule && impact.others.length > 0 && (
        <div className="rounded-xl border border-line bg-bg p-3">
          <p className="text-xs leading-relaxed text-ink">
            <span className="font-semibold">
              {impact.others.length} other {impact.others.length === 1 ? 'payment' : 'payments'}
            </span>{' '}
            to {payeeName} ({rupees(impact.othersTotalPaise, true)}
            {catsPreview ? ` · currently ${catsPreview}` : ''})
          </p>
          {mixed && (
            <p className="mt-1 text-xs text-muted">
              Past payments to {payeeName} span multiple categories. Choose &ldquo;Just this&rdquo; or &ldquo;This + upcoming&rdquo; to keep past history intact.
            </p>
          )}
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="mt-1.5 min-h-9 text-xs font-medium text-accent"
          >
            {expanded ? 'Hide affected payments ▴' : 'Show affected payments ▾'}
          </button>
          {expanded && (
            <ul className="mt-2 divide-y divide-line border-t border-line pt-1 text-xs">
              {impact.sample.map((o) => (
                <li key={o.id} className="flex items-center justify-between gap-2 py-1.5">
                  <span className="min-w-0 flex-1 truncate text-muted">
                    {dayLabel(o.time_utc)} · {o.category_name} → <span className="font-medium text-ink">{picked.name}</span>
                  </span>
                  <span className="shrink-0 font-medium tabular-nums">{rupees(o.amount_paise, true)}</span>
                </li>
              ))}
              {impact.extraCount > 0 && (
                <li className="pt-1.5 text-muted">and {impact.extraCount} more</li>
              )}
            </ul>
          )}
        </div>
      )}

      {!canRule ? (
        <div className="grid gap-2">
          <Button kind="primary" onClick={() => onPick('transaction')}>Just this payment</Button>
        </div>
      ) : mixed ? (
        <div className="grid gap-2">
          <Button kind="primary" onClick={() => onPick('transaction')}>Just this payment</Button>
          <Button kind="primary" onClick={() => onPick('future')}>
            This + upcoming payments
          </Button>
          {impact.olderOthers.length > 0 && (
            <p className="-mt-1 px-1 text-xs text-muted">
              Keeps {impact.olderOthers.length} older {impact.olderOthers.length === 1 ? 'payment' : 'payments'} as {impact.olderOthers.length === 1 ? 'it is' : 'they are'}.
            </p>
          )}
          <Button onClick={() => onPick('merchant')}>
            All {impact.totalCount} payments (overwrites past)
          </Button>
        </div>
      ) : (
        <div className="grid gap-2">
          <Button kind="primary" onClick={() => onPick('future')}>
            This + upcoming payments
          </Button>
          <Button kind="primary" onClick={() => onPick('merchant')}>
            {impact.others.length > 0 ? `All ${impact.totalCount} payments to ${payeeName}` : `All payments to ${payeeName}`}
          </Button>
          <Button onClick={() => onPick('transaction')}>Just this payment</Button>
        </div>
      )}

      {canRule && (
        <p className="text-xs text-muted">
          Undo any payee rule anytime in Insights → Your rules.
        </p>
      )}
    </div>
  )
}

function Item({ term, value, mark }: { term: string; value: string; mark?: Op }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="shrink-0 text-muted">{term}</dt>
      <dd className="min-w-0 text-right wrap-anywhere">
        {value}
        {mark && (
          <span className="block">
            <Pending op={mark} />
          </span>
        )}
      </dd>
    </div>
  )
}
