import { useState } from 'react'

import type { OwnAccountItem } from '../api/types.ts'
import { actions, enqueue, useOutbox } from '../data/outbox.ts'
import { useSnapshot } from '../data/store.ts'
import { cleanVpa, currentUpiVpa, isValidVpa } from '../lib/splits.ts'
import { Button, Sheet } from '../ui.tsx'
import { Pending } from './Transactions.tsx'

const MAX = 6
const BANKS = ['HDFC', 'SBI', 'ICICI', 'AXIS', 'KOTAK', 'YES', 'IDFC', 'INDUSIND', 'PNB', 'BOB', 'CANARA', 'FEDERAL', 'RBL', 'AMEX', 'ONECARD', 'OTHER']

/** "Your name & bank accounts" (?profile, D-117, UpgradePhase 2):
 *  - Owner's name variants ("Is this you?").
 *  - Own bank accounts & credit cards (last 4 digits, bank, kind) for automatic self-transfer
 *    and credit-card bill payment detection without CLI owner.json. */
export function ProfileSheet({ onClose }: { onClose: () => void }) {
  const [load] = useSnapshot()
  const { ops } = useOutbox()
  const waiting = ops.filter((o) => o.path === '/profile/names' && o.state !== 'failed').at(-1)
  const saved = waiting ? (waiting.body as { names: string[] }).names : (load.status === 'ready' ? (load.data.profile?.names ?? []) : [])
  const accounts: OwnAccountItem[] = load.status === 'ready' ? (load.data.profile?.accounts ?? []) : []
  const acctOps = ops.filter((o) => o.path.startsWith('/profile/accounts') && o.state !== 'failed')
  const savedVpa = currentUpiVpa(load.status === 'ready' ? load.data.profile?.settings?.upi_vpa : null, ops)
  const vpaOp = ops.filter((o) => o.path === '/profile/settings' && o.state !== 'failed' && typeof (o.body as { upi_vpa?: unknown })?.upi_vpa === 'string').at(-1)

  const [names, setNames] = useState<string[]>(saved)
  const [draft, setDraft] = useState('')
  const [vpaInput, setVpaInput] = useState(savedVpa ?? '')
  const [bank, setBank] = useState('HDFC')
  const [kind, setKind] = useState<'bank' | 'credit_card'>('bank')
  const [last4, setLast4] = useState('')
  const [acctLabel, setAcctLabel] = useState('')

  const text = draft.trim().replace(/\s+/g, ' ')
  const error = !text ? '' : text.length < 2 || text.length > 60 ? 'Use 2 to 60 characters.' : names.some((n) => n.toLowerCase() === text.toLowerCase()) ? 'Already in the list.' : ''
  const changed = names.join('\n') !== saved.join('\n')

  const cleanLast4 = last4.replace(/\D/g, '').slice(0, 4)
  const resolvedLabel = acctLabel.trim() || `${bank} ${kind === 'credit_card' ? 'Card' : 'Account'} ${cleanLast4}`
  const canAddAccount = cleanLast4.length === 4 && resolvedLabel.length >= 2
  const vpaClean = cleanVpa(vpaInput)
  const vpaValid = !vpaClean || isValidVpa(vpaClean)
  const vpaChanged = vpaClean !== (savedVpa ?? '')
  const field = 'min-h-11 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink'

  return (
    <Sheet title="Your profile & accounts" onClose={onClose}>
      <div className="space-y-5 px-4 py-4 text-sm">
        <section className="space-y-2.5">
          <h3 className="text-xs font-medium text-muted">Your UPI ID (for bill splits)</h3>
          <p className="text-muted">Included on WhatsApp bill-split links so friends can tap once to pay you via GPay, PhonePe, or Paytm.</p>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              if (!vpaValid || !vpaChanged) return
              void enqueue(actions.setUpiVpa(vpaClean || null))
            }}
          >
            <input
              value={vpaInput}
              onChange={(e) => setVpaInput(e.target.value)}
              placeholder="name@okhdfcbank"
              autoCapitalize="none"
              autoCorrect="off"
              className={`${field} flex-1`}
            />
            <Button type="submit" kind="primary" disabled={!vpaValid || !vpaChanged}>Save</Button>
          </form>
          {!vpaValid && <p className="text-xs text-danger">Enter a valid UPI ID like name@okhdfcbank.</p>}
          {vpaOp && <Pending op={vpaOp} />}
        </section>

        <section className="space-y-3 border-t border-line pt-4">
          <h3 className="text-xs font-medium text-muted">Your bank accounts & cards</h3>
          <p className="text-muted">Add your own accounts and credit cards (last 4 digits) so transfers between your accounts and card bill payments are detected automatically.</p>
          {accounts.length > 0 && (
            <ul className="divide-y divide-line rounded-lg border border-line">
              {accounts.map((a) => (
                <li key={a.id} className="flex min-h-11 items-center gap-x-3 px-3 py-1.5">
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium wrap-anywhere">{a.label}</span>
                    <span className="block text-xs text-muted">
                      {[a.bank, a.kind === 'credit_card' ? 'Credit card' : 'Bank account', a.last4.length ? `••${a.last4.join(', ')}` : ''].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                  {a.source !== 'file' && (
                    <button type="button" className="min-h-11 px-1 text-sm text-accent" onClick={() => void enqueue(actions.deleteOwnAccount(a.id, a.label))}>
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          <form
            className="space-y-2 rounded-lg border border-line p-3"
            onSubmit={(e) => {
              e.preventDefault()
              if (!canAddAccount) return
              void enqueue(actions.upsertOwnAccount({ label: resolvedLabel, bank, kind, last4: cleanLast4 }))
              setLast4('')
              setAcctLabel('')
            }}
          >
            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs text-muted">
                Bank
                <select className={`mt-1 ${field}`} value={bank} onChange={(e) => setBank(e.target.value)}>
                  {BANKS.map((b) => <option key={b} value={b}>{b}</option>)}
                </select>
              </label>
              <label className="text-xs text-muted">
                Type
                <select className={`mt-1 ${field}`} value={kind} onChange={(e) => setKind(e.target.value as 'bank' | 'credit_card')}>
                  <option value="bank">Bank account</option>
                  <option value="credit_card">Credit card</option>
                </select>
              </label>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs text-muted">
                Last 4 digits
                <input
                  inputMode="numeric"
                  maxLength={4}
                  placeholder="1234"
                  value={cleanLast4}
                  onChange={(e) => setLast4(e.target.value)}
                  className={`mt-1 ${field} tabular-nums`}
                />
              </label>
              <label className="text-xs text-muted">
                Nickname (optional)
                <input
                  maxLength={80}
                  placeholder="e.g. Salary HDFC"
                  value={acctLabel}
                  onChange={(e) => setAcctLabel(e.target.value)}
                  className={`mt-1 ${field}`}
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button type="submit" kind="primary" disabled={!canAddAccount}>Add account</Button>
              {acctOps.at(-1) && <Pending op={acctOps.at(-1)!} />}
            </div>
          </form>
        </section>

        <section className="space-y-3 border-t border-line pt-4">
          <h3 className="text-xs font-medium text-muted">Your name as banks show it</h3>
          <p className="text-muted">Your name as banks show it, for example on a transfer to your own account. Add every way it is written: with initials, in another order.</p>
          {names.length > 0 && (
            <ul className="divide-y divide-line rounded-lg border border-line">
              {names.map((n) => (
                <li key={n} className="flex min-h-11 flex-wrap items-center gap-x-3 px-3">
                  <span className="min-w-0 flex-1 wrap-anywhere">{n}</span>
                  <button type="button" className="min-h-11 px-1 text-sm text-accent" onClick={() => setNames(names.filter((x) => x !== n))}>
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
          {names.length < MAX && (
            <form
              className="flex flex-wrap gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                if (text && !error) {
                  setNames([...names, text])
                  setDraft('')
                }
              }}
            >
              <label className="sr-only" htmlFor="owner-name">A name as banks show it</label>
              <input
                id="owner-name"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="A name as banks show it"
                aria-invalid={Boolean(error)}
                className="min-h-11 min-w-32 flex-1 rounded-lg border border-line bg-surface px-3"
              />
              <Button type="submit" disabled={!text || Boolean(error)}>Add</Button>
            </form>
          )}
          {error && <p className="text-xs text-danger" aria-live="polite">{error}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button kind="primary" disabled={!changed} onClick={() => void enqueue(actions.setOwnerNames(names))}>Save names</Button>
            {waiting && <Pending op={waiting} />}
          </div>
          <p className="text-xs text-muted">Kept on the server as your data. The app only asks; nothing changes until you answer.</p>
        </section>
      </div>
    </Sheet>
  )
}
