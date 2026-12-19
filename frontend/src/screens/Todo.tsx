import { useState } from 'react'

import type { Category, PartyKind, Sender, Snapshot, Suggestion, Transfer, Txn } from '../api/types.ts'
import { actions, checksView, enqueue, mergedAttachments, personMark, senderMark, shownName, todoView, useOutbox, type Op } from '../data/outbox.ts'
import { usePeople, useSnapshot } from '../data/store.ts'
import { todoExpiringBills, type ExpiringTodoBill } from '../lib/bills.ts'
import { dayLabel, istTime, monthOf, timeLabel, today, txnClockTime } from '../lib/dates.ts'
import { Button, CategoryChips, Freshness, Header, Icon, Loaded, Money } from '../ui.tsx'
import { seePayments, seeTransactions, useNav } from '../state.tsx'
import { isCredit, nameOf } from './common.ts'
import { identifiersText, labelName, paymentsText, topCategories } from './derive.ts'
import { AnswerButtons, type AnswerKey } from './Answers.tsx'
import { Pending } from './Transactions.tsx'

type TodoFilter = 'all' | 'paybacks' | 'categories' | 'checks'

const CARD = 'mx-4 mt-2.5 rounded-xl border border-line bg-surface px-3.5 py-3'
const TAG = 'inline-flex items-center rounded-full border border-line bg-bg px-2 py-0.5 text-[0.6875rem] font-medium text-muted'
const QUIET = 'min-h-10 px-1 text-xs font-medium text-accent'

const DISMISSED_BILLS_KEY = 'flash-dismissed-bill-reminders'

function loadDismissedBills(): Set<number> {
  try {
    const raw = localStorage.getItem(DISMISSED_BILLS_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is number => typeof x === 'number') : [])
  } catch {
    return new Set()
  }
}

export function TodoScreen() {
  const [load, retry] = useSnapshot()
  const { ops } = useOutbox()
  const { open } = useNav()
  const [filter, setFilter] = useState<TodoFilter>('all')
  const [showAnswered, setShowAnswered] = useState(false)
  const [dismissedBills, setDismissedBills] = useState<Set<number>>(loadDismissedBills)
  const dismissBill = (id: number) => {
    setDismissedBills((prev) => {
      const next = new Set(prev)
      next.add(id)
      try {
        localStorage.setItem(DISMISSED_BILLS_KEY, JSON.stringify([...next]))
      } catch {
        // private mode
      }
      return next
    })
  }
  return (
    <>
      <Header title="To-do" />
      <Freshness />
      <Loaded load={load} retry={retry}>
        {({ todo, categories, transactions, attachments }) => {
          // An item with an answer in the outbox leaves its list at once (D-093).
          const t = todoView(todo, ops)
          const checks = checksView(transactions, ops)
          const expiringBills = todoExpiringBills(mergedAttachments(attachments, ops), today(), dismissedBills)
          const chips = topCategories(transactions, categories)
          const personOf = (txnId: number) => transactions.find((x) => x.id === txnId)?.person_id ?? null
          const warnFor = (key: string | null | undefined): PartyKind | undefined =>
            (todo.suggestions ?? []).find((x) => x.key === key)?.kind

          const paybackCount = t.senders.length
          const categoryCount = t.merchants.length
          const checkCount = checks.length + t.transfers.length + t.suggestions.length + expiringBills.length
          const openTotal = paybackCount + categoryCount + checkCount

          const activeFilter: TodoFilter =
            (filter === 'paybacks' && paybackCount === 0) ||
            (filter === 'categories' && categoryCount === 0) ||
            (filter === 'checks' && checkCount === 0)
              ? 'all'
              : filter

          const buckets: [TodoFilter, string, number][] = [
            ['all', 'All', openTotal],
            ['paybacks', 'Paybacks', paybackCount],
            ['categories', 'Categories', categoryCount],
            ['checks', 'Checks', checkCount],
          ]
          const nonEmptyBuckets = buckets.filter(([k, , n]) => k !== 'all' && n > 0)

          return (
            <div className="pb-4">
              {openTotal === 0 && t.waiting.length === 0 ? (
                <AllCaughtUp />
              ) : (
                <div className="mx-4 mt-2 space-y-2.5">
                  <div className="flex items-center justify-between rounded-xl border border-line bg-surface px-3.5 py-2.5">
                    <div className="flex items-center gap-2.5">
                      <span className="flex size-8 items-center justify-center rounded-full bg-bg text-accent">
                        <Icon name="list-checks" className="size-4" />
                      </span>
                      <div>
                        <p className="text-sm font-semibold tabular-nums">
                          {openTotal === 0 ? 'Syncing your answers' : `${openTotal} ${openTotal === 1 ? 'item' : 'items'} to review`}
                        </p>
                        <p className="text-xs text-muted">One tap resolves and teaches Flash</p>
                      </div>
                    </div>
                  </div>

                  {nonEmptyBuckets.length >= 2 && (
                    <div className="flex gap-1.5 overflow-x-auto pb-0.5" role="tablist" aria-label="Filter to-do items">
                      {buckets
                        .filter(([k, , n]) => k === 'all' || n > 0)
                        .map(([k, label, n]) => {
                          const on = activeFilter === k
                          return (
                            <button
                              key={k}
                              type="button"
                              role="tab"
                              aria-selected={on}
                              onClick={() => setFilter(k)}
                              className={`min-h-9 shrink-0 rounded-full border px-3 text-xs font-medium tabular-nums transition ${
                                on ? 'border-accent bg-accent text-on-accent' : 'border-line bg-surface text-muted'
                              }`}
                            >
                              {label} · {n}
                            </button>
                          )
                        })}
                    </div>
                  )}
                </div>
              )}

              {t.waiting.length > 0 && (
                <GroupHeading title="Saved on phone" count={t.waiting.length}>
                  {t.waiting.map((op) => <WaitingRow key={op.seq} op={op} />)}
                </GroupHeading>
              )}

              {(activeFilter === 'all' || activeFilter === 'checks') && (
                <>
                  {expiringBills.length > 0 && (
                    <GroupHeading title="Returns & warranties expiring" count={expiringBills.length}>
                      {expiringBills.map((b) => (
                        <ExpiringBillCard
                          key={b.attachment.id}
                          item={b}
                          txn={transactions.find((x) => x.id === b.attachment.transaction_id)}
                          onOpen={() => open({ sheet: 'bills' })}
                          onDismiss={() => dismissBill(b.attachment.id)}
                        />
                      ))}
                    </GroupHeading>
                  )}
                  {(['self', 'investment'] as const).map((kind) => {
                    const mine = t.suggestions.filter((x) => x.kind === kind)
                    return (
                      mine.length > 0 && (
                        <GroupHeading key={kind} title={kind === 'self' ? 'Is this you?' : 'Is this an investment?'} count={mine.length}>
                          {mine.map((x) => <SuggestionRow key={`${kind}:${x.key}`} x={x} />)}
                        </GroupHeading>
                      )
                    )
                  })}
                  {t.transfers.length > 0 && (
                    <GroupHeading title="Moved between your accounts?" count={t.transfers.length}>
                      {t.transfers.map((x) => <TransferRow key={`${x.debit}:${x.credit}`} t={x} />)}
                    </GroupHeading>
                  )}
                  {checks.length > 0 && (
                    <GroupHeading title="Check these payments" count={checks.length}>
                      {checks.map((c) => <CheckRow key={c.id} t={c} />)}
                    </GroupHeading>
                  )}
                </>
              )}

              {(activeFilter === 'all' || activeFilter === 'paybacks') && t.senders.length > 0 && (
                <GroupHeading title="Who sent you money?" count={t.senders.length}>
                  {t.senders.map((s) => <SenderRow key={s.id} s={s} warn={warnFor(s.person_id)} />)}
                </GroupHeading>
              )}

              {(activeFilter === 'all' || activeFilter === 'categories') && t.merchants.length > 0 && (
                <GroupHeading title="Pick a category" count={t.merchants.length}>
                  {t.merchants.map((m) => (
                    <MerchantRow key={m.name} m={m} cats={categories} chips={chips} who={personOf(m.txn_id)} />
                  ))}
                </GroupHeading>
              )}

              {todo.unnamed > 0 && (
                <p className="mx-4 mt-3 text-xs text-muted">
                  {todo.unnamed} uncategorised {todo.unnamed === 1 ? 'payment has' : 'payments have'} no name. Set them in Transactions.
                </p>
              )}

              {t.answered.length > 0 && (
                <div className="mx-4 mt-5">
                  <button
                    type="button"
                    aria-expanded={showAnswered}
                    onClick={() => setShowAnswered((v) => !v)}
                    className="flex min-h-11 w-full items-center justify-between rounded-xl border border-line bg-surface px-3.5 text-sm font-medium text-muted"
                  >
                    <span>Answered ({t.answered.length})</span>
                    <Icon name="chevron-right" className={`size-4 transition-transform ${showAnswered ? 'rotate-90' : ''}`} />
                  </button>
                  {showAnswered && (
                    <div className="-mx-4 mt-1">
                      {t.answered.map((s) => <SenderRow key={s.id} s={s} answered warn={warnFor(s.person_id)} />)}
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        }}
      </Loaded>
    </>
  )
}

function AllCaughtUp() {
  return (
    <div className="mx-4 mt-8 rounded-2xl border border-line bg-surface px-6 py-10 text-center">
      <div className="mx-auto flex size-12 items-center justify-center rounded-full border border-line bg-bg text-positive">
        <Icon name="list-checks" className="size-6" />
      </div>
      <p className="mt-3 text-base font-semibold">All caught up</p>
      <p className="mt-1 text-sm text-muted">Every payment is categorised and confirmed. New questions will show up here.</p>
    </div>
  )
}

function GroupHeading({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  return (
    <section className="mt-4">
      <div className="flex items-center justify-between px-4">
        <h2 className="text-xs font-semibold tracking-wide text-muted uppercase">{title}</h2>
        <span className="text-xs text-muted tabular-nums">{count}</span>
      </div>
      {children}
    </section>
  )
}

function WaitingRow({ op }: { op: Op }) {
  return (
    <div className={CARD}>
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-medium">{op.item}</span>
        <span className={TAG}>Syncing</span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 text-sm text-muted">
        <span className="min-w-0 truncate">{op.choice}</span>
        <Pending op={op} />
      </div>
      {op.state === 'failed' && op.message && <p className="mt-1 text-xs text-danger wrap-break-word">{op.message}</p>}
    </div>
  )
}

function SuggestionRow({ x }: { x: Suggestion }) {
  const who = { key: x.key, txn_id: x.txn_id, name: x.name }
  return (
    <div className={CARD}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate font-medium">{x.name ?? 'Person'}</p>
          <p className="mt-0.5 text-xs text-muted">{paymentsText(x.count)}</p>
        </div>
        <span className={TAG}>{x.kind === 'self' ? 'Own account?' : 'Investment?'}</span>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button className="flex-1 rounded-full" kind="primary" onClick={() => void enqueue(actions.setKind(who, x.kind))}>
          {x.kind === 'self' ? "Yes, it's me" : 'Yes, an investment'}
        </Button>
        <Button className="flex-1 rounded-full" onClick={() => void enqueue(actions.dismissSuggestion(who, x.kind))}>No</Button>
      </div>
      <p className="mt-2 text-xs text-muted">
        {x.kind === 'self' ? 'Yes: money to and from it is a transfer, in no total.' : 'Yes: money to and from it is not spending and not income.'}
      </p>
    </div>
  )
}

function TransferRow({ t }: { t: Transfer }) {
  const item = `${t.from_bank} to ${t.to_bank}`
  const answer = (same: boolean) => void enqueue(actions.answerTransfer(t, same, item))
  return (
    <div className={CARD}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 flex-1 truncate font-medium">{item}</span>
        <Money paise={t.amount_paise} exact />
      </div>
      <p className="mt-0.5 text-xs text-muted tabular-nums">
        {istTime(Date.parse(t.debit_time_utc))} out · {timeLabel(t.credit_time_utc)} in
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button className="flex-1 rounded-full" kind="primary" onClick={() => answer(true)}>Yes, my accounts</Button>
        <Button className="flex-1 rounded-full" onClick={() => answer(false)}>No</Button>
      </div>
      <p className="mt-2 text-xs text-muted">Yes: neither counts as spending or money in.</p>
    </div>
  )
}

function CheckRow({ t }: { t: Txn }) {
  const item = nameOf(t)
  const clock = txnClockTime(t.time_utc, { timeInferred: t.time_inferred, statement: t.statement })
  return (
    <div className={CARD}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 flex-1 truncate font-medium">{item}</span>
        <Money paise={t.amount_paise} credit={isCredit(t)} exact />
      </div>
      <p className="mt-0.5 text-xs wrap-break-word text-muted">
        {dayLabel(t.time_utc)}{clock ? ` · ${clock}` : ''} · {t.statement ? 'Read from bank statement' : 'Read automatically'}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button className="flex-1 rounded-full" kind="primary" onClick={() => void enqueue(actions.looksRight(t, item))}>Looks right</Button>
        <Button className="flex-1 rounded-full" onClick={() => void enqueue(actions.notAPayment(t, item))}>Not a payment</Button>
      </div>
    </div>
  )
}

function answerText(s: Sender): string {
  if (s.status === 'left') return 'Left as is: not asked'
  if (s.role === 'payback') return 'Friend: counts as paid back'
  if (s.role === 'income') return `Income: ${s.income_label ?? 'no label'}`
  if (s.role === 'ignored') return 'Ignored: not counted'
  return 'Not answered'
}

function SenderRow({ s, answered = false, warn }: { s: Sender; answered?: boolean; warn?: PartyKind }) {
  const [mode, setMode] = useState<'answer' | 'family' | 'shown'>(answered ? 'shown' : 'answer')
  const [family, setFamily] = useState(s.income_label ?? 'Family')
  const who = { key: s.person_id ?? `s:${s.id}`, txn_id: s.txn_id ?? 0, name: s.display_name }
  const pick = (a: AnswerKey) => {
    if (a === 'friend' || a === 'ignore') answer({ answer: a })
    else if (a === 'family' || a === 'income') {
      setFamily(a === 'family' ? (s.income_label ?? 'Family') : 'Income')
      setMode('family')
    } else if (s.txn_id) void enqueue(actions.setKind(who, a))
  }
  const rule = labelName(family, [])
  const answer = (a: Parameters<typeof actions.answerSender>[1]) => void enqueue(actions.answerSender(s, a))
  const { ops } = useOutbox()
  const { open } = useNav()
  const person = usePeople().find(s.person_id)
  const mark = (person && personMark(ops, person.key)) || failedOf(senderMark(ops, [s.id]))
  const under = identifiersText(person)
  const clock = txnClockTime(s.last_time_utc)
  return (
    <div className={CARD}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 flex-1 truncate font-medium">
          {person ? shownName(ops, person, s.display_name ?? 'Bank transfer in') : (s.display_name ?? 'Bank transfer in')}
        </span>
        <Money paise={s.total_paise} credit />
      </div>
      {under && <p className="mt-0.5 text-xs wrap-break-word text-muted">{under}</p>}
      <p className="mt-0.5 text-xs wrap-break-word text-muted tabular-nums">
        {s.count} {s.count === 1 ? 'credit' : 'credits'} · last {dayLabel(s.last_time_utc)}{clock ? ` at ${clock}` : ''}
      </p>
      {mark && (
        <p className="mt-1 text-sm">
          {mark.choice} <Pending op={mark} />
        </p>
      )}
      {mode === 'shown' && (
        <div className="mt-2.5 flex items-center justify-between gap-3 border-t border-line pt-2">
          <span className="min-w-0 flex-1 text-xs text-muted wrap-break-word">{answerText(s)}</span>
          <Button className="rounded-full" onClick={() => setMode('answer')}>Change</Button>
        </div>
      )}
      {mode === 'answer' && (
        <>
          <div className="mt-3">
            <AnswerButtons label={`Who is ${s.display_name ?? 'this sender'}?`} warn={warn} onAnswer={pick} />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 border-t border-line pt-1">
            {person && (
              <>
                <button type="button" className={QUIET} onClick={() => open({ person: person.key, act: null })}>Person</button>
                <button type="button" className={QUIET} onClick={() => open({ person: person.key, act: 'name' })}>Name</button>
                <button type="button" className={QUIET} onClick={() => open({ person: person.key, act: 'join' })}>Same as…</button>
              </>
            )}
            {s.person_id && <button type="button" className={QUIET} onClick={() => seePayments(s.person_id!)}>See payments</button>}
            {s.txn_id && (
              <button type="button" className={QUIET} onClick={() => void enqueue(actions.leaveQuestion({ id: s.txn_id! }, 'sender', s.display_name ?? 'Bank transfer in', { senders: [s.id] }))}>Leave as is</button>
            )}
            {s.txn_id && s.count > 1 && (
              <button type="button" className={QUIET} onClick={() => seeTransactions({ month: monthOf(s.last_time_utc), txn: s.txn_id })}>Answer one</button>
            )}
          </div>
          {answered && (
            <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3">
              <button type="button" className="min-h-10 text-xs font-medium text-accent" onClick={() => void enqueue(actions.resetSender(s))}>
                Ask me again later
              </button>
              <button type="button" className="min-h-10 text-xs text-muted" onClick={() => setMode('shown')}>Cancel</button>
            </div>
          )}
        </>
      )}
      {mode === 'family' && (
        <form
          className="mt-3"
          onSubmit={(e) => {
            e.preventDefault()
            if (!rule.error) answer({ answer: 'income', label: rule.name })
          }}
        >
          <label className="block text-xs text-muted" htmlFor={`family-${s.id}`}>Income / Received label (1 to 30 characters)</label>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {(['Income', 'Salary', 'Family', 'Gift'] as const).map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setFamily(preset)}
                className={`min-h-8 rounded-full border px-2.5 text-xs ${family === preset ? 'border-accent bg-press font-medium text-accent' : 'border-line bg-bg text-muted'}`}
              >
                {preset}
              </button>
            ))}
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            <input
              id={`family-${s.id}`}
              value={family}
              onChange={(e) => setFamily(e.target.value)}
              aria-invalid={Boolean(rule.error)}
              className="min-h-11 min-w-32 flex-1 rounded-lg border border-line bg-bg px-3 text-sm"
            />
            <Button type="submit" kind="primary" disabled={Boolean(rule.error)}>Save</Button>
            <Button onClick={() => setMode(answered ? 'shown' : 'answer')}>Cancel</Button>
          </div>
          {rule.error && <p className="pt-1 text-xs text-danger" aria-live="polite">{rule.error}</p>}
        </form>
      )}
    </div>
  )
}

const failedOf = (op: Op | undefined) => (op?.state === 'failed' ? op : undefined)

function MerchantRow({ m, cats, chips, who }: { m: Snapshot['todo']['merchants'][number]; cats: Category[]; chips: Category[]; who: string | null }) {
  const when = paymentsText(m.count, m.last_time_utc)
  const pick = (c: Category) => void enqueue(actions.setCategory({ id: m.txn_id, display_name: m.name }, c, 'merchant', m.name))
  const failed = useOutbox().ops.filter((o) => o.state === 'failed' && o.targets.merchants?.includes(m.name)).at(-1)
  return (
    <div className={CARD}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 flex-1 truncate font-medium">{m.name}</span>
        <Money paise={m.total_paise} />
      </div>
      <p className="mt-0.5 text-xs wrap-break-word text-muted">{when}</p>
      {failed && (
        <p className="mt-1 text-sm">
          {failed.choice} <Pending op={failed} />
        </p>
      )}
      <div className="mt-2.5">
        <CategoryChips chips={chips} cats={cats} onPick={pick} label={`${m.name}, ${when}`} />
      </div>
      <div className="mt-2 flex flex-wrap justify-end gap-x-3 border-t border-line pt-1">
        <button type="button" className={QUIET} onClick={() => void enqueue(actions.leaveQuestion({ id: m.txn_id }, 'category', m.name, { merchants: [m.name] }))}>Leave as is</button>
        {who && <button type="button" className={QUIET} onClick={() => seePayments(who)}>See payments</button>}
      </div>
    </div>
  )
}

function ExpiringBillCard({
  item,
  txn,
  onOpen,
  onDismiss,
}: {
  item: ExpiringTodoBill
  txn?: Txn
  onOpen: () => void
  onDismiss: () => void
}) {
  const title = item.attachment.merchant_note || (txn ? nameOf(txn) : item.attachment.label)
  return (
    <div className={CARD}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">{title}</p>
          <p className="mt-0.5 text-xs text-danger font-medium">{item.badge.text}</p>
        </div>
        {txn && <Money paise={txn.amount_paise} exact />}
      </div>
      <div className="mt-2.5 flex justify-end gap-2">
        <button
          type="button"
          onClick={onDismiss}
          className="min-h-9 rounded-full border border-line bg-bg px-3 text-xs font-medium text-muted"
        >
          Dismiss
        </button>
        <button
          type="button"
          onClick={onOpen}
          className="min-h-9 rounded-full bg-accent px-3.5 text-xs font-semibold text-on-accent"
        >
          Open bill
        </button>
      </div>
    </div>
  )
}
