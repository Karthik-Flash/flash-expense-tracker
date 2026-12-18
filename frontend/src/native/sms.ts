// Bank SMS on this phone (5A, D-122, D-124; 5B-2, D-142, D-143): the Android plugin "FlashSms"
// (mobile/android .../FlashSmsPlugin.kt). In a browser there is no plugin and the status says
// so. The device token passes through here once (connectPhone) and is never stored here.

import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { useSyncExternalStore } from 'react'

import type { Api } from '../api/client.ts'
import type { Snapshot } from '../api/types.ts'
import type { OpenItem } from '../provisional.ts'
import { NOT_NATIVE, periodStart, type Period, type SmsStatus } from './smsState.ts'

/** A notification tap (5B-2, D-142): open this payment's sheet, or its category list. */
export interface OpenAt {
  txnId: number
  act: 'sheet' | 'category'
  /** 5G-A: the payment's basics from the notification (an APK from before: absent). */
  item?: OpenItem | null
}

export interface FlashSms {
  status(): Promise<SmsStatus>
  requestSms(): Promise<SmsStatus>
  requestNotifications(): Promise<SmsStatus>
  openAppInfo(): Promise<void>
  openSleepingApps(): Promise<{ opened: boolean }>
  connect(options: { token: string; apiUrl: string; user: string }): Promise<SmsStatus>
  /** keep: sign-out (the cursor, the queue and the login stay); else everything goes. */
  disconnect(options?: { keep?: boolean }): Promise<SmsStatus>
  startHistory(options: { sinceMs: number }): Promise<SmsStatus>
  syncNow(): Promise<SmsStatus>
  takeOpen(): Promise<{ open: OpenAt | null }>
  diagnostics(): Promise<{ text: string }>
  shareFile(options: { name: string; mime: string; base64: string }): Promise<{ shared: boolean }>
  /** 5G-B (D-154): whether the web app has something for Back to do (else Android's own
   *  back, with its predictive animation), and leaving the app when it had not after all. */
  setBackHandled?(options: { handled: boolean }): Promise<void>
  leave?(): Promise<void>
  /** UpgradePhase 1.1 & 2: sync learned merchant/VPA names and categories for instant offline alerts. */
  syncMerchantCache?(options: {
    entries: { key: string; name: string; category?: string; categoryName?: string }[]
    categories?: { slug: string; name: string }[]
  }): Promise<{ cached: number; categories?: number }>
  /** UpgradePhase 2: NotificationListenerService status, settings launcher, and OEM rebind. */
  notificationAccessStatus?(): Promise<{ enabled: boolean; connected: boolean }>
  openNotificationAccess?(): Promise<{ opened: boolean }>
  requestListenerRebind?(): Promise<{ requested: boolean; enabled: boolean; connected: boolean }>
  /** UpgradePhase 4: sync local return/warranty dates for offline WorkManager reminders. */
  syncAttachmentReminders?(options: {
    items: {
      id: number
      label: string
      merchant: string
      return_until_date: string | null
      warranty_until_date: string | null
    }[]
  }): Promise<{ count: number }>
  addListener(event: 'uploaded', listener: (e: { stored: number }) => void): Promise<PluginListenerHandle>
  addListener(event: 'open', listener: (e: OpenAt) => void): Promise<PluginListenerHandle>
  addListener(event: 'back', listener: () => void): Promise<PluginListenerHandle>
}

let plugin: FlashSms | null = Capacitor.isNativePlatform() ? registerPlugin<FlashSms>('FlashSms') : null
let status: SmsStatus = NOT_NATIVE
let wired: PluginListenerHandle | null = null
const listeners = new Set<() => void>()

/** The Android app: no service worker there, updates come as a new APK (D-125). */
export const isNativeApp = () => plugin !== null

function set(next: SmsStatus): SmsStatus {
  status = next
  for (const listener of listeners) listener()
  return next
}

const subscribe = (onChange: () => void) => {
  listeners.add(onChange)
  return () => void listeners.delete(onChange)
}

export function useSms(): SmsStatus {
  return useSyncExternalStore(subscribe, () => status)
}

export async function loadSms(): Promise<SmsStatus> {
  if (!plugin) return status
  try {
    return set(await plugin.status())
  } catch {
    return status
  }
}

/** After login: an upload that stored something refreshes the snapshot, so new payments show
 *  within seconds while the app is open (3.6). A phone connected by another login is
 *  disconnected first: its SMS never go to someone else's account. The same login after a
 *  sign-out reconnects by itself and keeps its place (5B-2, D-143): no new Bank SMS setup.
 *  `open`: a notification tap, at a cold start (now) or a warm one (later). */
export async function startSms(
  refresh: () => Promise<void>,
  user: string,
  reconnect?: () => Promise<unknown>,
  open?: (at: OpenAt) => void,
): Promise<void> {
  if (!plugin) return
  const s = await loadSms()
  // 5G-A (D-153): a notification tap opens first, before any network (a reconnect can wait
  // a minute for a sleeping server), and only for the login this phone uploads for.
  const mine = (at: OpenAt) => !status.user || status.user === user ? open?.(at) : undefined
  if (open) {
    const first = await plugin.takeOpen().catch(() => ({ open: null }))
    if (first.open) mine(first.open)
  }
  if (s.user && s.user !== user) set(await plugin.disconnect())
  else if (s.user === user && !s.connected && s.cursorMs !== undefined && s.permission === 'granted' && reconnect) {
    await reconnect().catch(() => {}) // offline: the next start tries again; the queue waits
  }
  if (wired) return
  wired = await plugin.addListener('uploaded', (e) => {
    void loadSms()
    if (e.stored > 0) void refresh()
  })
  if (open) await plugin.addListener('open', (e) => mine(e))
}

export async function allowSms(): Promise<SmsStatus> {
  return plugin ? set(await plugin.requestSms()) : status
}

/** Android 13+: the "Payments" notifications (D-142). Denied: everything else still works. */
export async function allowNotifications(): Promise<SmsStatus> {
  return plugin ? set(await plugin.requestNotifications()) : status
}

/** Registers this phone (online, the login token) and hands its device token to the plugin.
 *  Also Reconnect: the cursor and the queue stay, nothing is read twice (D-143). */
export async function connectPhone(api: Api, apiUrl: string, user: string): Promise<SmsStatus> {
  if (!plugin) return status
  const s = await loadSms()
  if (!s.deviceId) throw new Error('This phone has no id yet. Close the app and open it again.')
  const { token } = await api.registerDevice(s.deviceId, s.deviceName || 'Android phone')
  return set(await plugin.connect({ token, apiUrl, user }))
}

export async function startReading(period: Period, newestUtc: string | null | undefined): Promise<SmsStatus> {
  return plugin ? set(await plugin.startHistory({ sinceMs: periodStart(period, newestUtc) })) : status
}

/** Sync now: the inbox from where it was read up to, and an upload, at once (never history). */
export async function syncNow(): Promise<SmsStatus> {
  return plugin ? set(await plugin.syncNow()) : status
}

export async function openAppInfo(): Promise<void> {
  await plugin?.openAppInfo()
}

/** Samsung "Never auto sleeping apps", else Android's battery list (opened, never requested). */
export async function openSleepingApps(): Promise<void> {
  await plugin?.openSleepingApps()
}

/** "Copy diagnostics": the status and the last 100 events, codes and counts only (D-142). */
/** 5G-B (D-154): tell the phone whether Back is the web app's to handle. An APK from before
 *  has no such method: Back then leaves the app as it always did. */
export async function setBackHandled(handled: boolean): Promise<void> {
  await plugin?.setBackHandled?.({ handled }).catch(() => {})
}

/** Back on the phone, for the web app to act on; returns the function that stops listening. */
export async function onBackButton(listener: () => void): Promise<() => void> {
  if (!plugin?.setBackHandled) return () => {}
  const handle = await plugin.addListener('back', listener)
  return () => void handle.remove()
}

export async function leaveApp(): Promise<void> {
  await plugin?.leave?.().catch(() => {})
}

export async function diagnostics(): Promise<string> {
  return plugin ? (await plugin.diagnostics()).text : ''
}

/** 5F (D-146): a file through the Android share sheet; false in a browser. */
export async function shareFile(name: string, mime: string, base64: string): Promise<boolean> {
  if (!plugin) return false
  return (await plugin.shareFile({ name, mime, base64 })).shared
}

/** UpgradePhase 1.1: push compact learned merchant/VPA -> (name, category) map to Android SQLite. */
export async function syncMerchantCacheFromSnapshot(snapshot: Snapshot): Promise<void> {
  if (!plugin?.syncMerchantCache) return
  const map = new Map<string, { key: string; name: string; category?: string; categoryName?: string }>()
  for (const t of snapshot.transactions) {
    if (!t.display_name) continue
    const key = t.display_name.trim().toLowerCase()
    if (!key || map.has(key)) continue
    map.set(key, {
      key,
      name: t.display_name,
      category: t.category !== 'uncategorised' ? t.category : undefined,
      categoryName: t.category !== 'uncategorised' ? t.category_name : undefined,
    })
  }
  for (const p of snapshot.people ?? []) {
    const personName = (p.name ?? '').trim()
    if (!personName) continue
    for (const id of p.identifiers) {
      const raw = id.name?.trim().toLowerCase()
      if (!raw) continue
      const existing = map.get(raw)
      map.set(raw, {
        key: raw,
        name: personName,
        category: existing?.category,
        categoryName: existing?.categoryName,
      })
    }
  }
  const entries = [...map.values()].slice(0, 500)
  const categories = (snapshot.categories ?? []).map((c) => ({ slug: c.slug, name: c.name }))
  await plugin.syncMerchantCache({ entries, categories }).catch(() => {})
  if (plugin.syncAttachmentReminders) {
    const txnNames = new Map(snapshot.transactions.map((t) => [t.id, t.display_name ?? 'Payment']))
    const items = (snapshot.attachments ?? [])
      .filter((a) => a.return_until_date || a.warranty_until_date)
      .map((a) => ({
        id: a.id,
        label: a.label,
        merchant: a.merchant_note || txnNames.get(a.transaction_id) || a.label,
        return_until_date: a.return_until_date,
        warranty_until_date: a.warranty_until_date,
      }))
    await plugin.syncAttachmentReminders({ items }).catch(() => {})
  }
}

export async function notificationAccessStatus(): Promise<{ enabled: boolean; connected: boolean }> {
  if (!plugin?.notificationAccessStatus) return { enabled: false, connected: false }
  return plugin.notificationAccessStatus().catch(() => ({ enabled: false, connected: false }))
}

export async function openNotificationAccess(): Promise<void> {
  await plugin?.openNotificationAccess?.().catch(() => {})
}

export async function requestListenerRebind(): Promise<{ requested: boolean; enabled: boolean; connected: boolean }> {
  if (!plugin?.requestListenerRebind) return { requested: false, enabled: false, connected: false }
  const res = await plugin.requestListenerRebind().catch(() => ({ requested: false, enabled: false, connected: false }))
  await loadSms()
  return res
}

/** Sign-out (D-122; 5B-2, D-143): revoke this phone on the server (best effort, 5 s), then
 *  drop its token. The cursor and the queue stay for the same login, which reconnects by
 *  itself at its next sign-in; another login wipes them first. Direct, not through the outbox:
 *  sign-out deletes the outbox. */
export async function signOutPhone(api: Api): Promise<void> {
  if (!plugin) return
  const s = await loadSms()
  if (s.connected && !s.revoked && s.deviceId) {
    try {
      await api.send({ op_id: crypto.randomUUID(), method: 'DELETE', path: `/devices/${s.deviceId}`, body: null, defer: false }, AbortSignal.timeout(5000))
    } catch {
      // Offline: the token is dropped here anyway; revoke the phone from another device.
    }
  }
  try {
    set(await plugin.disconnect({ keep: true }))
  } catch {
    // nothing to drop
  }
}

/** Tests: a stand-in plugin (null: a browser). */
export function setPluginForTests(fake: FlashSms | null): void {
  plugin = fake
  wired = null
  status = NOT_NATIVE
}
