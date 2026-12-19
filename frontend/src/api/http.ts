// HTTP adapter for /api/v1 (docs/api.md). Every request carries the Supabase access token
// and Accept: application/json (a waking Render answers browser-like requests with an HTML
// page). 401 and 403 also tell the login layer (auth.ts).
// Idempotent GET requests perform 1 automatic backoff retry on transient cold-start
// waking responses (502/503/504, waking HTML, or an online network drop; D-190).

import { ApiError, type Api, type SendAnswer, type SendRequest } from './client.ts'
import { failureMessage, isDeviceOffline, kindFromStatus } from './errors.ts'
import { HEADER } from './headers.ts'
import type { Analytics, AnalyticsAnswer, Snapshot, SnapshotAnswer } from './types.ts'

type Lost = (status: 401 | 403) => void

export const COLD_START_TIMEOUT_MS = 90_000
/** Tunable in unit tests so backoff retries run instantaneously. */
export const httpTiming = { retryDelayMs: 3_000 }

const TRANSIENT_STATUSES = new Set([502, 503, 504])

/** What a failed request says to the owner. Uses explicit FailureKind wording (D-190). */
export function errorText(status: number, detail: unknown, code: string | null = null): string {
  if (status === 0) return failureMessage(isDeviceOffline() ? 'offline' : 'server_unreachable')
  if (status === 401) return failureMessage('auth_expired')
  if (status === 403) return 'This account has no access.'
  if (status === 429) return failureMessage('rate_limited')
  if (status === 503 && code === 'db_unavailable') return failureMessage('db_unavailable')
  if (status >= 500) return failureMessage('server_error', status)
  if (typeof detail === 'string' && detail) {
    const text = detail[0].toUpperCase() + detail.slice(1)
    return text.endsWith('.') ? text : `${text}.`
  }
  return 'The server did not accept this.'
}

function parseErrorPayload(body: unknown): { detail: unknown; code: string | null } {
  if (!body || typeof body !== 'object') return { detail: null, code: null }
  const obj = body as { detail?: unknown; code?: unknown }
  return {
    detail: obj.detail ?? null,
    code: typeof obj.code === 'string' && obj.code ? obj.code : null,
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function withTimeout(ms: number, outer?: AbortSignal): { signal: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController()
  let expired = false
  const timer = setTimeout(() => {
    expired = true
    controller.abort()
  }, ms)
  const onOuterAbort = () => controller.abort()
  if (outer?.aborted) controller.abort()
  else outer?.addEventListener('abort', onOuterAbort, { once: true })
  return {
    signal: controller.signal,
    timedOut: () => expired,
    cleanup: () => {
      clearTimeout(timer)
      outer?.removeEventListener('abort', onOuterAbort)
    },
  }
}

/** POST /signup (5C, D-128): no login, an invite code. '' when the account exists, else
 *  what to tell the person (the server's words are generic on purpose). */
export async function signUp(baseUrl: string, email: string, password: string, code: string): Promise<string> {
  const guard = withTimeout(COLD_START_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetch(baseUrl.replace(/\/+$/, '') + '/api/v1/signup', {
      method: 'POST',
      cache: 'no-store',
      signal: guard.signal,
      headers: { [HEADER.accept]: 'application/json', [HEADER.contentType]: 'application/json' },
      body: JSON.stringify({ email, password, code }),
    })
  } catch {
    return guard.timedOut() ? failureMessage('timeout') : errorText(0, null)
  } finally {
    guard.cleanup()
  }
  if (response.ok) return ''
  const parsed = parseErrorPayload(await response.json().catch(() => null))
  if (response.status === 422 && typeof parsed.detail !== 'string') return 'Check the email, and use a password of 8 to 72 characters.'
  return typeof parsed.detail === 'string' ? parsed.detail : errorText(response.status, null, parsed.code)
}

export class HttpApi implements Api {
  readonly demo = false
  private readonly base: string
  private readonly token: () => Promise<string | null>
  private readonly lost: Lost
  private readonly renew: () => Promise<boolean>

  /** `renew`: one token refresh after a 401 (5B-2): only when that fails is the login lost. */
  constructor(base: string, token: () => Promise<string | null>, lost: Lost, renew: () => Promise<boolean> = async () => false) {
    this.base = base.replace(/\/+$/, '') + '/api/v1'
    this.token = token
    this.lost = lost
    this.renew = renew
  }

  /** Core request helper with 1 token refresh on 401 and 1 cold-start retry on transient GET failures. */
  private async request(
    method: string,
    path: string,
    init: { headers?: Record<string, string>; signal?: AbortSignal; body?: string } = {},
    again = true,
    canRetryBoot = method === 'GET',
  ): Promise<Response> {
    const netError = () => {
      const kind = isDeviceOffline() ? 'offline' : 'server_unreachable'
      return new ApiError(0, failureMessage(kind), { kind })
    }
    let token: string | null
    try {
      token = await this.token()
    } catch {
      throw netError()
    }
    if (!token) {
      this.lost(401)
      throw new ApiError(401, errorText(401, null), { kind: 'auth_expired' })
    }
    let response: Response
    try {
      response = await fetch(this.base + path, {
        method,
        cache: 'no-store',
        signal: init.signal,
        headers: {
          [HEADER.authorization]: `Bearer ${token}`,
          [HEADER.accept]: 'application/json',
          ...init.headers,
        },
        body: init.body,
      })
    } catch (e) {
      if (init.signal?.aborted) throw e
      if (canRetryBoot && !isDeviceOffline()) {
        await sleepAbortable(httpTiming.retryDelayMs, init.signal)
        return this.request(method, path, init, again, false)
      }
      throw netError()
    }
    if (response.ok || response.status === 304) return response
    if (response.status === 401 && again && (await this.renew().catch(() => false))) {
      return this.request(method, path, init, false, canRetryBoot)
    }
    if (canRetryBoot && TRANSIENT_STATUSES.has(response.status) && !isDeviceOffline() && !init.signal?.aborted) {
      await sleepAbortable(httpTiming.retryDelayMs, init.signal)
      return this.request(method, path, init, again, false)
    }
    if (response.status === 401 || response.status === 403) this.lost(response.status)
    const parsed = parseErrorPayload(await response.json().catch(() => null))
    const kind = kindFromStatus(response.status, parsed.code)
    throw new ApiError(response.status, errorText(response.status, parsed.detail, parsed.code), { kind, code: parsed.code })
  }

  private async getJsonOrRetry<T>(
    path: string,
    init: { headers?: Record<string, string>; signal?: AbortSignal },
    parse: (text: string, response: Response) => T | null,
  ): Promise<{ status: 304 } | { status: 200; response: Response; value: T }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const canRetry = attempt === 0 && !isDeviceOffline() && !init.signal?.aborted
      try {
        const response = await this.request('GET', path, init, true, false)
        if (response.status === 304) return { status: 304 }
        const text = await response.text()
        const value = parse(text, response)
        if (value !== null) return { status: 200, response, value }
        // Render's waking HTML interstitial occasionally answers HTTP 200 with HTML instead of JSON.
        if (canRetry) {
          await sleepAbortable(httpTiming.retryDelayMs, init.signal)
          continue
        }
        throw new ApiError(502, errorText(502, null), { kind: 'server_error', code: 'invalid_json' })
      } catch (e) {
        if (init.signal?.aborted) throw e
        const transient =
          e instanceof ApiError &&
          ((e.status === 0 && e.kind === 'server_unreachable') || TRANSIENT_STATUSES.has(e.status))
        if (canRetry && transient) {
          await sleepAbortable(httpTiming.retryDelayMs, init.signal)
          continue
        }
        throw e
      }
    }
    throw new ApiError(502, errorText(502, null), { kind: 'server_error' })
  }

  async snapshot(etag: string | null, signal: AbortSignal): Promise<SnapshotAnswer> {
    const res = await this.getJsonOrRetry<{ snapshot: Snapshot; bytes: number }>(
      '/sync/snapshot',
      { signal, headers: etag ? { [HEADER.ifNoneMatch]: etag } : {} },
      (text) => {
        try {
          const snapshot = JSON.parse(text) as Snapshot
          return { snapshot, bytes: new TextEncoder().encode(text).length }
        } catch {
          return null
        }
      },
    )
    if (res.status === 304) return { status: 304 }
    return { status: 200, etag: res.response.headers.get('ETag') ?? '', snapshot: res.value.snapshot, bytes: res.value.bytes }
  }

  async registerDevice(deviceId: string, name: string): Promise<{ token: string }> {
    const guard = withTimeout(COLD_START_TIMEOUT_MS)
    try {
      const body = JSON.stringify({ device_id: deviceId, name })
      const response = await this.request('POST', '/devices', { headers: { [HEADER.contentType]: 'application/json' }, body, signal: guard.signal })
      const answer = (await response.json().catch(() => null)) as { token?: unknown } | null
      if (typeof answer?.token !== 'string') throw new ApiError(502, errorText(502, null))
      return { token: answer.token }
    } catch (e) {
      if (guard.timedOut()) throw new ApiError(0, failureMessage('timeout'), { kind: 'timeout' })
      throw e
    } finally {
      guard.cleanup()
    }
  }

  async exportFile(start: string, end: string, format: 'csv' | 'xlsx'): Promise<Blob> {
    const guard = withTimeout(COLD_START_TIMEOUT_MS)
    try {
      const query = new URLSearchParams({ start, end, format }).toString()
      const response = await this.request('GET', `/export?${query}`, { headers: { [HEADER.accept]: '*/*' }, signal: guard.signal })
      return response.blob()
    } catch (e) {
      if (guard.timedOut()) throw new ApiError(0, failureMessage('timeout'), { kind: 'timeout' })
      throw e
    } finally {
      guard.cleanup()
    }
  }

  async analytics(start: string, end: string, etag: string | null, signal?: AbortSignal): Promise<AnalyticsAnswer> {
    const guard = withTimeout(COLD_START_TIMEOUT_MS, signal)
    try {
      const query = new URLSearchParams({ start, end }).toString()
      const headers: Record<string, string> = etag ? { [HEADER.ifNoneMatch]: etag } : {}
      const res = await this.getJsonOrRetry<Analytics>(`/analytics?${query}`, { headers, signal: guard.signal }, (text) => {
        try {
          const parsed = JSON.parse(text) as Analytics | null
          return parsed?.months ? parsed : null
        } catch {
          return null
        }
      })
      if (res.status === 304) return { status: 304 }
      return { status: 200, etag: res.response.headers.get('ETag') ?? '', analytics: res.value }
    } catch (e) {
      if (guard.timedOut()) throw new ApiError(0, failureMessage('timeout'), { kind: 'timeout' })
      throw e
    } finally {
      guard.cleanup()
    }
  }

  async createInvite(): Promise<{ code: string }> {
    const guard = withTimeout(COLD_START_TIMEOUT_MS)
    try {
      const response = await this.request('POST', '/invites', { signal: guard.signal })
      const answer = (await response.json().catch(() => null)) as { code?: unknown } | null
      if (typeof answer?.code !== 'string') throw new ApiError(502, errorText(502, null))
      return { code: answer.code }
    } catch (e) {
      if (guard.timedOut()) throw new ApiError(0, failureMessage('timeout'), { kind: 'timeout' })
      throw e
    } finally {
      guard.cleanup()
    }
  }

  async attachmentUrl(attachmentId: number): Promise<{ url: string; mime_type: string | null }> {
    const guard = withTimeout(30_000)
    try {
      const response = await this.request('GET', `/attachments/${attachmentId}/url`, { signal: guard.signal })
      const answer = (await response.json().catch(() => null)) as { url?: unknown; mime_type?: string | null } | null
      if (typeof answer?.url !== 'string') throw new ApiError(502, errorText(502, null))
      return { url: answer.url, mime_type: answer.mime_type ?? null }
    } catch (e) {
      if (guard.timedOut()) throw new ApiError(0, failureMessage('timeout'), { kind: 'timeout' })
      throw e
    } finally {
      guard.cleanup()
    }
  }

  async createManualTxnNow(body: Record<string, unknown>, opId: string): Promise<{ id: number }> {
    const guard = withTimeout(30_000)
    try {
      const response = await this.request('POST', '/transactions', {
        headers: { [HEADER.contentType]: 'application/json', [HEADER.idempotencyKey]: opId },
        body: JSON.stringify(body),
        signal: guard.signal,
      })
      const answer = (await response.json().catch(() => null)) as { result?: { id?: unknown } } | null
      if (typeof answer?.result?.id !== 'number') throw new ApiError(502, errorText(502, null))
      return { id: answer.result.id }
    } catch (e) {
      if (guard.timedOut()) throw new ApiError(0, failureMessage('timeout'), { kind: 'timeout' })
      throw e
    } finally {
      guard.cleanup()
    }
  }

  /** Not through request(): a 409 here is an answer to show, not a lost session. */
  async deleteAccount(): Promise<SendAnswer> {
    const token = await this.token().catch(() => null)
    if (!token) return { status: 401, detail: null, message: errorText(401, null) }
    const guard = withTimeout(COLD_START_TIMEOUT_MS)
    let response: Response
    try {
      response = await fetch(this.base + '/account/delete', {
        method: 'POST',
        cache: 'no-store',
        signal: guard.signal,
        headers: { [HEADER.authorization]: `Bearer ${token}`, [HEADER.accept]: 'application/json', [HEADER.contentType]: 'application/json' },
        body: JSON.stringify({ confirm: 'DELETE' }),
      })
    } catch {
      if (guard.timedOut()) throw new ApiError(0, failureMessage('timeout'), { kind: 'timeout' })
      throw new ApiError(0, errorText(0, null))
    } finally {
      guard.cleanup()
    }
    const parsed = parseErrorPayload(await response.json().catch(() => null))
    return { status: response.status, detail: parsed.detail, message: response.ok ? '' : errorText(response.status, parsed.detail, parsed.code) }
  }

  /** One owner action from the outbox, with its Idempotency-Key. A 401 or 403 is answered,
   *  not acted on: the outbox keeps the action and asks for a sign-in (D-093). */
  async send(request: SendRequest, signal: AbortSignal): Promise<SendAnswer> {
    let token: string | null
    try {
      token = await this.token()
    } catch {
      throw new ApiError(0, errorText(0, null))
    }
    if (!token) return { status: 401, detail: null, message: errorText(401, null) }
    let response: Response
    try {
      response = await fetch(this.base + request.path, {
        method: request.method,
        cache: 'no-store',
        signal,
        headers: {
          [HEADER.authorization]: `Bearer ${token}`,
          [HEADER.accept]: 'application/json',
          [HEADER.idempotencyKey]: request.op_id,
          ...(request.defer ? { [HEADER.deferRecompute]: '1' } : {}),
          ...(request.body === null || request.body === undefined ? {} : { [HEADER.contentType]: 'application/json' }),
        },
        body: request.body === null || request.body === undefined ? undefined : JSON.stringify(request.body),
      })
    } catch (e) {
      if (signal.aborted) throw e
      throw new ApiError(0, errorText(0, null))
    }
    const json: unknown = await response.json().catch(() => null)
    const parsed = parseErrorPayload(json)
    return {
      status: response.status,
      detail: parsed.detail,
      message: response.ok ? '' : errorText(response.status, parsed.detail, parsed.code),
      ...(response.ok && json !== null ? { body: json } : {}),
    }
  }
}
