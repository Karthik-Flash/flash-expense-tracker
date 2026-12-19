import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { ApiError } from './client.ts'
import {
  classifyFailure,
  clearLastFailure,
  failureShortLabel,
  readLastFailure,
  recordFailure,
} from './errors.ts'

afterEach(() => {
  clearLastFailure()
})

test('D-190: classifyFailure distinguishes every FailureKind and never labels online errors as Offline', () => {
  // 1. Offline: ONLY when device reports navigator.onLine === false.
  const off = classifyFailure(new TypeError('Failed to fetch'), { offline: true })
  assert.equal(off.kind, 'offline')
  assert.equal(off.message, 'No internet connection on this phone.')
  assert.equal(failureShortLabel(off.kind), 'Offline')

  // 2. Online TypeError / status 0 -> server_unreachable (NEVER "Offline").
  const unreach = classifyFailure(new TypeError('Failed to fetch'), { offline: false })
  assert.equal(unreach.kind, 'server_unreachable')
  assert.match(unreach.message, /Phone is online, but Flash server couldn't be reached/)
  assert.equal(failureShortLabel(unreach.kind), 'Server unreachable')

  // 3. Timeout while online -> timeout.
  const to1 = classifyFailure(new DOMException('aborted', 'AbortError'), { offline: false, timedOut: true })
  assert.equal(to1.kind, 'timeout')
  assert.equal(to1.message, 'Server took too long to wake up (timed out after 90s). Tap Try again.')
  assert.equal(failureShortLabel(to1.kind), 'Server waking up (timed out)')

  const to2 = classifyFailure(new DOMException('timeout', 'TimeoutError'), { offline: false })
  assert.equal(to2.kind, 'timeout')

  // 4. Structured 503 db_unavailable.
  const db = classifyFailure(
    new ApiError(503, 'Database is temporarily unavailable. Try again in a moment.', {
      kind: 'db_unavailable',
      code: 'db_unavailable',
    }),
    { offline: false },
  )
  assert.equal(db.kind, 'db_unavailable')
  assert.equal(db.httpStatus, 503)
  assert.equal(db.code, 'db_unavailable')
  assert.equal(db.message, 'Database is temporarily unavailable. Try again in a moment.')
  assert.equal(failureShortLabel(db.kind, db.httpStatus), 'Database unavailable (503)')

  // 5. Generic 5xx server errors (500, 502, 504, plain 503).
  for (const status of [500, 502, 503, 504]) {
    const err = classifyFailure(new ApiError(status, ''), { offline: false })
    assert.equal(err.kind, 'server_error')
    assert.equal(err.httpStatus, status)
    assert.equal(err.message, `Server error (HTTP ${status}). Try again in a moment.`)
    assert.equal(failureShortLabel(err.kind, err.httpStatus), `Server error (${status})`)
  }

  // 6. 401 auth_expired.
  const auth = classifyFailure(new ApiError(401, ''), { offline: false })
  assert.equal(auth.kind, 'auth_expired')
  assert.equal(auth.message, 'Session expired. Please sign in again.')
  assert.equal(failureShortLabel(auth.kind), 'Session expired')

  // 7. 429 rate_limited.
  const rate = classifyFailure(new ApiError(429, ''), { offline: false })
  assert.equal(rate.kind, 'rate_limited')
  assert.equal(rate.message, 'Too many requests. Wait a moment and try again.')
  assert.equal(failureShortLabel(rate.kind), 'Too many requests')
})

test('D-190: recordFailure sanitizes query strings and stores diagnostics on device', () => {
  const c = classifyFailure(new ApiError(503, '', { kind: 'db_unavailable', code: 'db_unavailable' }), { offline: false })
  const rec = recordFailure(c, '/analytics?start=2026-07&end=2026-12', 123456789)
  assert.equal(rec.endpoint, '/api/v1/analytics')
  assert.equal(rec.kind, 'db_unavailable')
  assert.equal(rec.httpStatus, 503)
  assert.equal(rec.code, 'db_unavailable')
  assert.equal(rec.at, 123456789)
  assert.deepEqual(readLastFailure(), rec)

  clearLastFailure()
  assert.equal(readLastFailure(), null)
})
