// Explicit network & server failure classifier + last-failure diagnostics log (D-190).
// Never labels an online server/timeout/5xx failure as "Offline".

import { useSyncExternalStore } from 'react'

export type FailureKind =
  | 'offline'
  | 'timeout'
  | 'server_unreachable'
  | 'db_unavailable'
  | 'server_error'
  | 'auth_expired'
  | 'rate_limited'
  | 'request_error'

export interface ClassifiedFailure {
  kind: FailureKind
  httpStatus: number | null
  code: string | null
  message: string
}

export interface FailureRecord extends ClassifiedFailure {
  /** Route path without query strings or user ids (D-104). */
  endpoint: string
  /** ms since the epoch. */
  at: number
}

const STORAGE_KEY = 'flash-last-failure'

/** True ONLY when the device explicitly reports no network interface. */
export function isDeviceOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false
}

/** Human-readable explanation for every FailureKind (D-190). */
export function failureMessage(kind: FailureKind, httpStatus?: number | null, fallback?: string): string {
  switch (kind) {
    case 'offline':
      return 'No internet connection on this phone.'
    case 'timeout':
      return 'Server took too long to wake up (timed out after 90s). Tap Try again.'
    case 'server_unreachable':
      return "Phone is online, but Flash server couldn't be reached (server may be waking up, restarting, or blocked by network)."
    case 'db_unavailable':
      return 'Database is temporarily unavailable. Try again in a moment.'
    case 'server_error':
      return `Server error (HTTP ${httpStatus ?? 500}). Try again in a moment.`
    case 'auth_expired':
      return 'Session expired. Please sign in again.'
    case 'rate_limited':
      return 'Too many requests. Wait a moment and try again.'
    case 'request_error':
      return fallback || 'The server did not accept this.'
  }
}

/** Short label for the top status banner (never says "Offline" unless `kind === 'offline'`). */
export function failureShortLabel(kind: FailureKind, httpStatus?: number | null): string {
  switch (kind) {
    case 'offline':
      return 'Offline'
    case 'timeout':
      return 'Server waking up (timed out)'
    case 'server_unreachable':
      return 'Server unreachable'
    case 'db_unavailable':
      return 'Database unavailable (503)'
    case 'server_error':
      return httpStatus ? `Server error (${httpStatus})` : 'Server error'
    case 'auth_expired':
      return 'Session expired'
    case 'rate_limited':
      return 'Too many requests'
    case 'request_error':
      return httpStatus ? `Request failed (${httpStatus})` : 'Request failed'
  }
}

export function kindFromStatus(status: number, code: string | null = null, offline = isDeviceOffline()): FailureKind {
  if (status === 0) return offline ? 'offline' : 'server_unreachable'
  if (status === 401) return 'auth_expired'
  if (status === 429) return 'rate_limited'
  if (status === 503 && code === 'db_unavailable') return 'db_unavailable'
  if (status >= 500) return 'server_error'
  return 'request_error'
}

interface ErrorLike {
  status?: unknown
  kind?: unknown
  code?: unknown
  name?: unknown
  message?: unknown
}

/** Classify any thrown fetch/API/timeout error into a typed FailureKind. */
export function classifyFailure(
  err: unknown,
  opts: { offline?: boolean; timedOut?: boolean } = {},
): ClassifiedFailure {
  const offline = opts.offline ?? isDeviceOffline()
  const e = (err && typeof err === 'object' ? err : null) as ErrorLike | null
  const status = typeof e?.status === 'number' ? e.status : null
  const code = typeof e?.code === 'string' && e.code ? e.code : null
  const knownKind = typeof e?.kind === 'string' ? (e.kind as FailureKind) : null
  const name = typeof e?.name === 'string' ? e.name : ''
  const rawMessage = typeof e?.message === 'string' ? e.message : ''

  if (offline && (status === null || status === 0) && !opts.timedOut) {
    return { kind: 'offline', httpStatus: null, code: null, message: failureMessage('offline') }
  }
  if (opts.timedOut || knownKind === 'timeout' || name === 'TimeoutError' || name === 'AbortError') {
    return { kind: 'timeout', httpStatus: null, code: null, message: failureMessage('timeout') }
  }
  if (status !== null && status > 0) {
    const kind = knownKind ?? kindFromStatus(status, code, offline)
    const message = kind === 'request_error' && rawMessage ? rawMessage : failureMessage(kind, status, rawMessage)
    return { kind, httpStatus: status, code, message }
  }
  if (knownKind === 'offline') {
    return { kind: 'offline', httpStatus: null, code: null, message: failureMessage('offline') }
  }
  if (offline) {
    return { kind: 'offline', httpStatus: null, code: null, message: failureMessage('offline') }
  }
  return { kind: 'server_unreachable', httpStatus: null, code, message: failureMessage('server_unreachable') }
}

// --- Last failure diagnostics (device-only, zero PII) ----------------------------------

const listeners = new Set<() => void>()
let latest: FailureRecord | null = loadStored()

function loadStored(): FailureRecord | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<FailureRecord> | null
    if (!parsed || typeof parsed.kind !== 'string' || typeof parsed.endpoint !== 'string' || typeof parsed.at !== 'number') {
      return null
    }
    return {
      kind: parsed.kind as FailureKind,
      httpStatus: typeof parsed.httpStatus === 'number' ? parsed.httpStatus : null,
      code: typeof parsed.code === 'string' ? parsed.code : null,
      endpoint: parsed.endpoint,
      message: typeof parsed.message === 'string' ? parsed.message : failureMessage(parsed.kind as FailureKind, parsed.httpStatus),
      at: parsed.at,
    }
  } catch {
    return null
  }
}

function sanitizeEndpoint(path: string): string {
  const clean = path.split('?', 1)[0]
  return clean.startsWith('/api/') ? clean : `/api/v1${clean.startsWith('/') ? clean : `/${clean}`}`
}

export function recordFailure(failure: ClassifiedFailure, endpoint: string, at = Date.now()): FailureRecord {
  const rec: FailureRecord = { ...failure, endpoint: sanitizeEndpoint(endpoint), at }
  latest = rec
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, JSON.stringify(rec))
  } catch {
    // Private window: keep in memory only.
  }
  for (const listener of listeners) listener()
  return rec
}

export function clearLastFailure(): void {
  latest = null
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Ignore storage errors.
  }
  for (const listener of listeners) listener()
}

export function readLastFailure(): FailureRecord | null {
  return latest
}

const subscribe = (onChange: () => void) => {
  listeners.add(onChange)
  return () => void listeners.delete(onChange)
}

export function useLastFailure(): FailureRecord | null {
  return useSyncExternalStore(subscribe, readLastFailure)
}
