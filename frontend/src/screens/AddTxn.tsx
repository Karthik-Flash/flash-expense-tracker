import { useState } from 'react'

import { actions, enqueue } from '../data/outbox.ts'
import { useSnapshot } from '../data/store.ts'
import { today } from '../lib/dates.ts'
import { parsePaise } from '../lib/money.ts'
import { Button, Sheet } from '../ui.tsx'

type Channel = 'cash' | 'upi' | 'card' | 'bank_transfer' | 'other'
const CHANNELS: [Channel, string][] = [
  ['cash', 'Cash'],
  ['upi', 'UPI'],
  ['card', 'Card'],
  ['bank_transfer', 'Bank'],
  ['other', 'Other'],
]

/** Build an ISO UTC timestamp for the chosen IST date (keeps current time of day when today). */
function toTxnUtc(dateIst: string): string {
  const now = new Date()
  if (dateIst === today()) return now.toISOString()
  // Noon IST (06:30 UTC) keeps the chosen IST calendar date unambiguous across every timezone.
  return `${dateIst}T06:30:00.000Z`
}

/** Fast offline-safe manual entry sheet (?add, UpgradePhase 2). */
export function AddTxnSheet({ onClose }: { onClose: () => void }) {
  const [load] = useSnapshot()
  const cats = load.status === 'ready' ? load.data.categories.filter((c) => c.slug !== 'uncategorised') : []
  const labels = load.status === 'ready' ? load.data.labels : []

  const [direction, setDirection] = useState<'debit' | 'credit'>('debit')
  const [amount, setAmount] = useState('')
  const [payee, setPayee] = useState('')
  const [category, setCategory] = useState<string>('food_drinks')
  const [labelId, setLabelId] = useState<string>('')
  const [dateIst, setDateIst] = useState<string>(today())
  const [channel, setChannel] = useState<Channel>('cash')

  const paise = parsePaise(amount)
  const field = 'mt-1 min-h-11 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink'

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!paise) return
    const catSlug = direction === 'debit' ? category : null
    const catName = cats.find((c) => c.slug === catSlug)?.name
    void enqueue(
      actions.createManualTxn({
        direction,
        amount_paise: paise,
        counterparty: payee.trim() || null,
        txn_time_utc: toTxnUtc(dateIst),
        category: catSlug,
        category_name: catName,
        label_id: labelId ? Number(labelId) : null,
        channel,
      }),
    )
    onClose()
  }

  return (
    <Sheet title="Add payment" onClose={onClose}>
      <form className="space-y-3 px-4 py-4 text-sm" onSubmit={submit}>
        <div role="group" aria-label="Type" className="grid grid-cols-2 gap-1 rounded-lg border border-line bg-surface p-1">
          {(['debit', 'credit'] as const).map((d) => (
            <button
              key={d}
              type="button"
              aria-pressed={direction === d}
              onClick={() => setDirection(d)}
              className={`min-h-10 rounded-md font-medium ${direction === d ? 'bg-press text-ink' : 'text-muted'}`}
            >
              {d === 'debit' ? 'Spent (Debit)' : 'Received (Credit)'}
            </button>
          ))}
        </div>

        <label className="block text-xs text-muted">
          Amount (₹)
          <input
            type="text"
            inputMode="decimal"
            autoFocus
            required
            placeholder="0"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="mt-1 min-h-14 w-full rounded-lg border border-line bg-surface px-3 text-2xl font-semibold tabular-nums text-ink"
          />
        </label>

        <label className="block text-xs text-muted">
          {direction === 'debit' ? 'Paid to / note' : 'Received from / note'}
          <input
            type="text"
            maxLength={120}
            placeholder={direction === 'debit' ? 'e.g. Auto rickshaw, Tea stall' : 'e.g. Friend cash'}
            value={payee}
            onChange={(e) => setPayee(e.target.value)}
            className={field}
          />
        </label>

        {direction === 'debit' && cats.length > 0 && (
          <label className="block text-xs text-muted">
            Category
            <select className={field} value={category} onChange={(e) => setCategory(e.target.value)}>
              {cats.map((c) => (
                <option key={c.slug} value={c.slug}>{c.name}</option>
              ))}
            </select>
          </label>
        )}

        <div className="grid grid-cols-2 gap-2">
          <label className="block text-xs text-muted">
            Date
            <input type="date" max={today()} value={dateIst} onChange={(e) => setDateIst(e.target.value)} className={field} />
          </label>
          <label className="block text-xs text-muted">
            Mode
            <select className={field} value={channel} onChange={(e) => setChannel(e.target.value as Channel)}>
              {CHANNELS.map(([v, name]) => (
                <option key={v} value={v}>{name}</option>
              ))}
            </select>
          </label>
        </div>

        {labels.length > 0 && (
          <label className="block text-xs text-muted">
            Label (optional)
            <select className={field} value={labelId} onChange={(e) => setLabelId(e.target.value)}>
              <option value="">None</option>
              {labels.map((l) => (
                <option key={l.id} value={l.id}>{l.name}</option>
              ))}
            </select>
          </label>
        )}

        <div className="flex items-center gap-2 pt-1">
          <Button type="submit" kind="primary" disabled={!paise} className="flex-1">
            Save {direction === 'debit' ? 'expense' : 'credit'}
          </Button>
          <Button type="button" onClick={onClose}>Cancel</Button>
        </div>
        <p className="text-xs text-muted">Works offline: saved on this phone first and synced automatically.</p>
      </form>
    </Sheet>
  )
}
