// Insights (5F): Analytics (D-148), Export, Profile, and for the admin People who use Flash. Every figure and
// every file comes from the server (D-088, D-146); this screen only lays it out.

import { useEffect, useState } from 'react'

import { DEMO } from '../api/index.ts'
import { freshnessLine, useData, useSnapshot } from '../data/store.ts'
import { fileName, MIME, PRESETS, rangeOf, type Preset } from '../exportRange.ts'
import { dayLabel, fullLabel, today } from '../lib/dates.ts'
import { groupIndian } from '../lib/money.ts'
import { isNativeApp, shareFile } from '../native/sms.ts'
import { useApp, useNav } from '../state.tsx'
import { Button, Freshness, Header, Icon, Loaded, RowButton, Section } from '../ui.tsx'
import type { Rule, Snapshot } from '../api/types.ts'
import { actions, enqueue, useOutbox } from '../data/outbox.ts'
import type { SheetName } from '../view.ts'
import { InvestmentsSetting } from './Account.tsx'
import { AnalyticsSection } from './Analytics.tsx'

export function Insights() {
  const [load, retry] = useSnapshot()
  const { open } = useNav()
  const { signOut } = useApp()
  const go = (sheet: SheetName) => () => open({ sheet })
  return (
    <>
      <Header title="Insights" />
      <Freshness />
      <AnalyticsSection />
      <Loaded load={load} retry={retry}>
        {(s) => {
          const names = s.profile?.names ?? []
          const acctCount = s.profile?.accounts?.length ?? 0
          const admin = s.account?.role === 'admin' ? s.admin : undefined
          const active = admin?.invites.filter((i) => !i.used_utc && !i.revoked_utc && (!i.expires_utc || Date.parse(i.expires_utc) > Date.now())).length ?? 0
          return (
            <>
              <ExportSection />
              <Section title="Profile">
                <Facts s={s} />
                <Rules rules={s.profile?.rules ?? []} />
                <Link
                  onClick={go('profile')}
                  title="Your name & bank accounts"
                  detail={[
                    acctCount ? `${acctCount} ${acctCount === 1 ? 'account' : 'accounts'}` : 'Add your accounts & cards',
                    names.length ? names.join(', ') : 'Name not set',
                  ].join(' · ')}
                />
                <Link onClick={go('sms')} title="Auto-Capture" detail={isNativeApp() ? 'Payment notifications, Bank SMS & health' : 'Your phones; auto-capture runs in the Android app'} />
                <div>
                  <InvestmentsSetting server={s.profile?.settings} />
                </div>
                <Link onClick={go('privacy')} title="What Flash stores" detail="Parsed on your phone — raw text never sent" />
                <Link onClick={go('speed')} title="Speed and sync" detail="Launch times, changes waiting to sync" />
                <Link onClick={go('delete')} title="Delete my account" detail="Everything of yours, for good" />
                <Link onClick={signOut} title="Sign out" detail={s.account?.email ?? ''} />
              </Section>
              <About go={go} />
              {admin && (
                <Section title="Admin">
                  <Link
                    onClick={go('members')}
                    title="People who use Flash"
                    detail={`${admin.members.length} ${admin.members.length === 1 ? 'person' : 'people'} · ${active} ${active === 1 ? 'invite' : 'invites'} open`}
                  />
                </Section>
              )}
            </>
          )
        }}
      </Loaded>
    </>
  )
}

/** Export (5F, D-146): CSV or Excel of a range, built by the server. On the web a download,
 *  in the Android app the share sheet. */
function ExportSection() {
  const { api } = useApp()
  const [preset, setPreset] = useState<Preset>('month')
  const [custom, setCustom] = useState<[string, string]>([today().slice(0, 8) + '01', today()])
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [start, end] = rangeOf(preset, custom)
  const save = async (format: 'csv' | 'xlsx') => {
    setBusy(true)
    setStatus('')
    try {
      const blob = await api.exportFile(start, end, format)
      const name = fileName(start, end, format)
      if (isNativeApp()) {
        const base64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
          reader.onerror = () => reject(new Error('Could not read the file.'))
          reader.readAsDataURL(blob)
        })
        await shareFile(name, MIME[format], base64)
      } else {
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = name
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 10_000)
      }
      setStatus(`Saved ${name}`)
    } catch (e) {
      setStatus(e instanceof Error ? `Could not export: ${e.message}` : 'Could not export. Try again.')
    } finally {
      setBusy(false)
    }
  }
  const field = 'min-h-11 min-w-0 flex-1 rounded-lg border border-line bg-surface px-3 text-sm text-ink'
  return (
    <Section title="Export">
      <div className="space-y-3 px-4 py-3 text-sm">
        <label className="block text-xs text-muted">
          Period
          <select className={`${field} mt-1 w-full`} value={preset} onChange={(e) => setPreset(e.target.value as Preset)}>
            {PRESETS.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </select>
        </label>
        {preset === 'custom' && (
          <div className="flex flex-wrap gap-2">
            <label className="flex min-w-36 flex-1 flex-col text-xs text-muted">
              From
              <input type="date" className={field} value={custom[0]} max={today()} onChange={(e) => setCustom([e.target.value, custom[1]])} />
            </label>
            <label className="flex min-w-36 flex-1 flex-col text-xs text-muted">
              To
              <input type="date" className={field} value={custom[1]} max={today()} onChange={(e) => setCustom([custom[0], e.target.value])} />
            </label>
          </div>
        )}
        <p className="text-xs text-muted">{start} to {end}, IST. No SMS text, only what the app shows.</p>
        <div className="flex flex-wrap gap-2">
          <Button kind="primary" disabled={busy || !start || !end} onClick={() => void save('xlsx')}>Excel</Button>
          <Button disabled={busy || !start || !end} onClick={() => void save('csv')}>CSV</Button>
        </div>
        {status && <p className="text-xs text-muted" role="status">{status}</p>}
      </div>
    </Section>
  )
}

/** Premium A.2: who this is and what Flash holds for them. Phones: name, last upload, status. */
function Facts({ s }: { s: Snapshot }) {
  const data = useData()
  const info = s.profile?.data
  const year = (iso: string) => `${dayLabel(iso)} ${iso.slice(0, 4)}`
  const rows: [string, string][] = [
    ['Email', s.account?.email ?? '–'],
    ['Role', s.account?.role === 'admin' ? 'Admin' : 'Member'],
    ['Member since', s.account?.since_utc ? year(s.account.since_utc) : '–'],
    ['Payments', info ? groupIndian(info.payments) : groupIndian(s.transactions.length)],
    ['Data from', info?.first_utc && info.last_utc ? `${year(info.first_utc)} to ${year(info.last_utc)}` : 'No payments yet'],
    ['Last sync', freshnessLine(data).replace(/^Updated /, '') || '–'],
  ]
  for (const d of s.devices ?? []) {
    const state = d.revoked_utc ? 'Removed' : d.last_seen_utc ? `Last upload ${fullLabel(d.last_seen_utc)}` : 'No upload yet'
    rows.push([`Phone: ${d.name}`, state])
  }
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 px-4 py-3 text-sm">
      {rows.map(([term, value], n) => (
        <div key={n} className="contents">
          <dt className="text-muted">{term}</dt>
          <dd className="min-w-0 wrap-break-word tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Your rules (D-149): "All payments to <name>" answers, each with Undo through the outbox. */
function Rules({ rules }: { rules: Rule[] }) {
  const { ops } = useOutbox()
  const undone = new Set(ops.filter((o) => o.state !== 'failed').flatMap((o) => o.targets.rules ?? []))
  const failed = ops.filter((o) => o.state === 'failed' && o.targets.rules?.length).at(-1)
  const shown = rules.filter((r) => !undone.has(r.party_id))
  return (
    <div className="px-4 py-3 text-sm">
      <p>Your rules</p>
      {shown.length === 0 ? (
        <p className="mt-1 text-xs text-muted">None yet. Change a payment's category and choose "All payments to" to add one.</p>
      ) : (
        <ul className="mt-1 divide-y divide-line">
          {shown.map((r) => (
            <li key={r.party_id} className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 py-1">
              <span className="min-w-[min(8rem,45vw)] flex-1">
                <span className="block wrap-break-word">{r.name}</span>
                <span className="block text-xs text-muted">
                  {r.category_name} · {r.payments} {r.payments === 1 ? 'payment' : 'payments'}
                  {r.since_utc ? ` · from ${dayLabel(r.since_utc)}` : ''}
                </span>
              </span>
              <Button onClick={() => void enqueue(actions.undoRule(r))}>Undo</Button>
            </li>
          ))}
        </ul>
      )}
      {failed && <p className="mt-1 text-xs text-danger" role="alert">Could not undo {failed.item}: {failed.message ?? 'try again from Speed and sync'}.</p>}
    </div>
  )
}

const API_URL: string = import.meta.env.VITE_API_URL ?? ''

/** About (premium F): this app's version and versionCode, the server's version (GET /health,
 *  public), and what Flash keeps, in plain words. */
function About({ go }: { go: (sheet: SheetName) => () => void }) {
  const demo = DEMO
  const [server, setServer] = useState(demo ? 'demo' : '–')
  useEffect(() => {
    if (!API_URL || demo) return
    let live = true
    fetch(`${API_URL.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(90_000) })
      .then((r) => r.json())
      .then((b: { version?: unknown }) => live && typeof b.version === 'string' && setServer(b.version))
      .catch(() => live && setServer('not reachable'))
    return () => {
      live = false
    }
  }, [demo])
  const rows: [string, string][] = [
    ['App', __VERSION_LINE__],
    ['Android versionCode', __VERSION_CODE__ || 'web app'],
    ['Server', server],
  ]
  return (
    <Section title="About">
      <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1 px-4 pt-3 text-sm">
        {rows.map(([term, value]) => (
          <div key={term} className="contents">
            <dt className="text-muted wrap-break-word">{term}</dt>
            <dd className="min-w-0 wrap-break-word tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="space-y-2 px-4 py-3 text-sm text-muted">
        <p>Flash keeps your banks' payment SMS, what it reads from them and your answers, on a server only you can reach. Every other SMS stays on your phone and is never read or sent.</p>
        <p>
          Delete my account removes all of it for good.{' '}
          <button type="button" className="inline-flex min-h-11 min-w-11 items-center text-accent" onClick={go('privacy')}>What Flash stores</button>
        </p>
      </div>
    </Section>
  )
}

function Link({ onClick, title, detail }: { onClick: () => void; title: string; detail: string }) {
  return (
    <RowButton onClick={onClick}>
      <span className="min-w-[min(6rem,35vw)] flex-1">
        <span className="block">{title}</span>
        {detail && <span className="block text-xs wrap-break-word text-muted">{detail}</span>}
      </span>
      <Icon name="chevron-right" className="text-muted" />
    </RowButton>
  )
}
