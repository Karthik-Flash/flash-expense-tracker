import { useEffect, useState } from 'react'

import type { Device } from '../api/types.ts'
import { useAuth } from '../auth.ts'
import { enqueue, useOutbox } from '../data/outbox.ts'
import { useSnapshot } from '../data/store.ts'
import { dayLabel } from '../lib/dates.ts'
import { allowNotifications, allowSms, connectPhone, diagnostics, loadSms, openAppInfo, openSleepingApps, startReading, syncNow, useSms } from '../native/sms.ts'
import { errorText, eventText, firstRun, needsBatteryHint, PERIODS, smsStep, statusRows, type CheckKey, type Period, type SmsStatus } from '../native/smsState.ts'
import { useApp } from '../state.tsx'
import { Button, Sheet } from '../ui.tsx'
import { Pending } from './Transactions.tsx'

const API_URL: string = import.meta.env.VITE_API_URL ?? ''

/** The status rows (also at the top of the Speed sheet). Codes and counts: safe to paste. */
export function SmsRows({ status }: { status: SmsStatus }) {
  return (
    <dl className="mt-1 grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-0.5 tabular-nums [&_dt]:wrap-break-word">
      {statusRows(status).map(([term, value]) => (
        <div key={term} className="contents">
          <dt className="text-muted">{term}</dt>
          <dd className="wrap-break-word">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Premium F: the first-run checklist on Home until every item is done; each item ticks
 *  itself (firstRun) and opens what does it. Then nothing. */
export function FirstRun({ open }: { open: () => void }) {
  const sms = useSms()
  const [load] = useSnapshot()
  if (load.status !== 'ready') return null
  const items = firstRun(sms, load.data)
  if (items.every((i) => i.done)) return null
  const act = (key: CheckKey) => () => {
    if (key === 'notifications') void allowNotifications()
    else if (key === 'battery') void openSleepingApps()
    else open()
  }
  return (
    <section className="mx-4 mt-3 rounded-lg border border-line bg-surface px-4 py-3 text-sm" aria-label="Getting started">
      <h2 className="font-medium">Getting started</h2>
      <ul className="mt-1">
        {items.map((i) => (
          <li key={i.key} className="flex min-h-11 items-center gap-3">
            <span aria-hidden="true" className={`flex size-5 shrink-0 items-center justify-center rounded-full border ${i.done ? 'border-accent bg-accent text-on-accent' : 'border-line'}`}>
              {i.done && (
                <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 6 9 17l-5-5" />
                </svg>
              )}
            </span>
            <span className={`min-w-0 flex-1 wrap-break-word ${i.done ? 'text-muted line-through' : ''}`}>
              {i.label}
              <span className="sr-only">{i.done ? ', done' : ', to do'}</span>
            </span>
            {!i.done && (i.key !== 'sms' || sms.available) && (
              <button type="button" className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center px-1 text-accent" onClick={act(i.key)}>
                {i.key === 'sync' ? 'Open' : 'Set up'}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

/** Bank SMS on this phone (`?sms`, 5A): permission, connect, the history period, status. In a
 *  browser: the phones that upload, and Revoke. Only bank SMS ever leave the phone. */
export function BankSmsSheet({ onClose }: { onClose: () => void }) {
  const sms = useSms()
  const { api } = useApp()
  const [load] = useSnapshot()
  const snapshot = load.status === 'ready' ? load.data : null
  const newest = snapshot?.sms?.newest_utc ?? null
  const auth = useAuth()
  const user = auth.status === 'in' ? auth.user : ''
  // The default follows the snapshot: from the newest message the server has, when it has one.
  const [picked, setPeriod] = useState<Period | null>(null)
  const period: Period = picked ?? (newest ? 'server' : 3)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [rescan, setRescan] = useState(false) // "Scan history again" asks first (D-143)
  const [months, setMonths] = useState<(typeof PERIODS)[number]>(3)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    void loadSms()
    const timer = window.setInterval(() => void loadSms(), 3000)
    return () => window.clearInterval(timer)
  }, [])
  const step = smsStep(sms)
  const act = (work: () => Promise<unknown>) => async () => {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong. Try again.')
    } finally {
      setBusy(false)
    }
  }
  const connect = act(() => connectPhone(api, API_URL, user))
  const allow = act(async () => {
    const s = await allowSms()
    if (s.permission === 'granted' && !s.connected && !s.revoked) await connectPhone(api, API_URL, user)
  })
  return (
    <Sheet title="Bank SMS" onClose={onClose}>
      <div className="space-y-3 px-4 py-4 text-sm">
        <p className="text-muted">
          Flash parses only your banks' SMS locally on this phone — raw SMS text never leaves your device. Only the extracted payment details are synced to your account.
        </p>
        {step === 'browser' && <p>Bank SMS are read by the Flash app for Android. Here you can see your phones and revoke one.</p>}
        {step === 'permission' && (
          <>
            <p>Flash needs to read SMS, and to hear new ones, to find your bank messages.</p>
            <Button kind="primary" disabled={busy} onClick={() => void allow()}>Allow SMS access</Button>
          </>
        )}
        {step === 'blocked' && (
          <>
            <p className="font-medium">Android did not allow SMS access</p>
            <p className="text-muted">An app installed outside the Play Store needs one extra step:</p>
            <ol className="list-decimal space-y-1 pl-5">
              <li>Open App info (the button below).</li>
              <li>Tap ⋮ at the top right, then Allow restricted settings. If there is no ⋮, go on.</li>
              <li>Tap Permissions, then SMS, then Allow.</li>
              <li>Come back here.</li>
            </ol>
            <div className="flex flex-wrap gap-2">
              <Button kind="primary" onClick={() => void openAppInfo()}>Open App info</Button>
              <Button disabled={busy} onClick={() => void allow()}>Check again</Button>
            </div>
          </>
        )}
        {(step === 'connect' || step === 'revoked') && (
          <>
            {step === 'revoked' && <p className="font-medium">Phone disconnected</p>}
            <p>
              {step === 'revoked'
                ? 'The server no longer accepts this phone, so uploads stopped. Bank SMS that came meanwhile wait on this phone; Reconnect sends them. Nothing is read twice.'
                : sms.cursorMs !== undefined
                  ? 'Connect this phone again. It carries on from where it was; nothing is read twice.'
                  : 'Connect this phone to your account. This needs a connection.'}
            </p>
            <Button kind="primary" disabled={busy} onClick={() => void connect()}>{step === 'revoked' || sms.cursorMs !== undefined ? 'Reconnect' : 'Connect this phone'}</Button>
          </>
        )}
        {step === 'period' && (
          <fieldset className="space-y-1">
            <legend className="font-medium">Which messages to read first</legend>
            {newest && <PeriodChoice value="server" current={period} pick={setPeriod} label={`From your newest message on the server (${dayLabel(newest)})`} />}
            {PERIODS.map((months) => (
              <PeriodChoice key={months} value={months} current={period} pick={setPeriod} label={`The last ${months} months`} />
            ))}
            <div className="pt-2">
              <Button kind="primary" disabled={busy} onClick={() => void act(async () => { await startReading(period, newest); await allowNotifications() })()}>Start reading</Button>
            </div>
            <p className="text-xs text-muted">Messages the server already has are not counted twice.</p>
          </fieldset>
        )}
        {step === 'on' && (
          <>
            <p>
              On. Bank SMS are parsed on this phone right away with instant notifications, and synced in the background when online; a catch-up check also runs every hour and each time you open Flash.
              {sms.queued > 0 && ` ${sms.queued} ${sms.queued === 1 ? 'payment' : 'payments'} waiting to sync.`}
              {(sms.pendingActions ?? 0) > 0 && ` ${sms.pendingActions} quick ${sms.pendingActions === 1 ? 'action' : 'actions'} waiting to sync.`}
            </p>
            {sms.lastError && <p className="text-danger">Last problem: {errorText(sms.lastError)}.</p>}
            <div className="flex flex-wrap gap-2">
              <Button disabled={busy} onClick={() => void act(syncNow)()}>Sync now</Button>
              <Button disabled={busy} onClick={() => setRescan(true)}>Scan history again</Button>
            </div>
            {rescan && (
              <div className="rounded-lg border border-line px-3 py-2" role="group" aria-label="Scan history again">
                <p>Read the last {months} months of bank SMS again? Messages the server already has are not counted twice. Nothing is announced.</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {PERIODS.map((m) => (
                    <Button key={m} kind={m === months ? 'primary' : 'plain'} onClick={() => setMonths(m)}>{m} months</Button>
                  ))}
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button kind="primary" disabled={busy} onClick={() => void act(async () => { await startReading(months, null); setRescan(false) })()}>Scan again</Button>
                  <Button onClick={() => setRescan(false)}>Cancel</Button>
                </div>
              </div>
            )}
          </>
        )}
        {sms.available && sms.notifications && sms.notifications !== 'granted' && step !== 'browser' && step !== 'permission' && step !== 'blocked' && (
          <div className="rounded-lg border border-line px-3 py-2">
            <p>Instant alerts for new payments: "Paid ₹1,234 to …" and one-tap "Paid back" / "Not paid back" buttons for incoming transfers — right from your notification shade without opening the app.</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button onClick={() => void act(allowNotifications)()}>Turn on notifications</Button>
              {sms.notifications === 'denied' && <Button onClick={() => void openAppInfo()}>Open App info</Button>}
            </div>
          </div>
        )}
        {(needsBatteryHint(sms) || (sms.available && sms.manufacturer === 'samsung' && step === 'on')) && (
          <div className="rounded-lg border border-line px-3 py-2">
            <p>For uploads in the background, let Flash run freely.</p>
            {sms.manufacturer === 'samsung' ? (
              <ol className="mt-1 list-decimal space-y-1 pl-5">
                <li>App battery: Battery, then Unrestricted.</li>
                <li>Never auto sleeping apps: add Flash, so Samsung never puts it to sleep.</li>
              </ol>
            ) : (
              <p className="mt-1">App info, Battery, Unrestricted.</p>
            )}
            <div className="mt-2 flex flex-wrap gap-2">
              <Button onClick={() => void openAppInfo()}>App battery</Button>
              {sms.manufacturer === 'samsung' && <Button onClick={() => void openSleepingApps()}>Never auto sleeping apps</Button>}
            </div>
          </div>
        )}
        {error && <p className="text-danger" role="alert">{error}</p>}
        {sms.available && (
          <section>
            <h3 className="text-xs font-medium text-muted">Status</h3>
            <SmsRows status={sms} />
          </section>
        )}
        {sms.available && (
          <details className="rounded-lg border border-line px-3 py-2">
            <summary className="min-h-11 cursor-pointer content-center text-muted">Events on this phone</summary>
            {(sms.events ?? []).length === 0 ? (
              <p className="text-xs text-muted">Nothing yet.</p>
            ) : (
              <ul className="mt-1 space-y-0.5 text-xs tabular-nums">
                {(sms.events ?? []).map((e, i) => <li key={`${e.at}:${i}`} className="wrap-anywhere">{eventText(e)}</li>)}
              </ul>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Button onClick={() => void act(async () => { await navigator.clipboard.writeText(await diagnostics()); setCopied(true) })()}>Copy diagnostics</Button>
              {copied && <span className="text-xs text-muted" role="status">Copied: codes and counts only, no message text.</span>}
            </div>
          </details>
        )}
        <Phones devices={snapshot?.devices ?? []} mine={sms.deviceId} />
      </div>
    </Sheet>
  )
}

function PeriodChoice({ value, current, pick, label }: { value: Period; current: Period; pick: (p: Period) => void; label: string }) {
  return (
    <label className="flex min-h-11 items-center gap-3">
      <input type="radio" name="sms-period" checked={current === value} onChange={() => pick(value)} className="size-5 accent-accent" />
      <span>{label}</span>
    </label>
  )
}

/** The phones of this account, from the snapshot. Revoke goes through the outbox (D-091). */
function Phones({ devices, mine }: { devices: Device[]; mine: string | undefined }) {
  const { ops } = useOutbox()
  if (!devices.length) return null
  return (
    <section>
      <h3 className="text-xs font-medium text-muted">Phones</h3>
      <ul className="mt-1 divide-y divide-line rounded-lg border border-line">
        {devices.map((d) => {
          const path = `/devices/${d.device_id}`
          const op = ops.filter((o) => o.path === path).at(-1)
          return (
            <li key={d.device_id} className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
              <span className="min-w-0 flex-1">
                <span className="block wrap-anywhere">
                  {d.name}
                  {d.device_id === mine && <span className="text-muted"> · this phone</span>}
                </span>
                <span className="block text-xs text-muted">
                  {d.revoked_utc ? 'Revoked' : d.last_seen_utc ? `Last upload ${dayLabel(d.last_seen_utc)}` : 'No upload yet'}
                </span>
              </span>
              {op ? (
                <Pending op={op} />
              ) : (
                !d.revoked_utc && (
                  <button
                    type="button"
                    className="min-h-11 px-1 text-sm text-accent"
                    onClick={() => void enqueue({ kind: 'Phone', item: d.name, choice: 'Revoked', method: 'DELETE', path, body: null, targets: {} })}
                  >
                    Revoke
                  </button>
                )
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
