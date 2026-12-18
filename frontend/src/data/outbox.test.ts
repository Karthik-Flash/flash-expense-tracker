import 'fake-indexeddb/auto'

import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { openDB } from 'idb'

import { ApiError, type Api, type SendAnswer, type SendRequest } from '../api/client.ts'
import type { Category, Sender, Snapshot, SnapshotAnswer, Txn } from '../api/types.ts'
import { putOp, readLocal, readOutbox, wipeLocal } from './local.ts'
import {
  actions,
  backoffDelay,
  cancelOrDeleteManualCreate,
  deleteBillWithLinked,
  discard,
  drain,
  mergedAttachments,
  enqueue,
  markFor,
  markText,
  pendingManualTxns,
  retry,
  startOutbox,
  stopOutbox,
  syncLine,
  syncState,
  timing,
  todoView,
  undo,
  unsynced,
  type Op,
} from './outbox.ts'
import { clearData, dataState, startData } from './store.ts'

// FAKE data only.
const FOOD: Category = { slug: 'food_drinks', name: 'Food & Drinks' }
const txn = (id: number, over: Partial<Txn> = {}): Txn => ({
  id,
  time_utc: '2026-11-10T06:00:00Z',
  amount_paise: 10000,
  direction: 'debit',
  display_name: 'Test Shop',
  person_id: null,
  role: 'spend',
  role_basis: 'engine',
  category: 'uncategorised',
  category_name: 'Uncategorised',
  category_basis: 'engine',
  label: null,
  ...over,
})
const sender = (id: string): Sender => ({
  id, display_name: `Person ${id}`, total_paise: 5000, count: 1, role: 'uncertain', basis: 'engine',
  status: 'to_confirm', last_time_utc: '2026-11-10T06:00:00Z', income_label: null,
})
const snap = { schema_version: 1, generated_at: '', owner_id: 'owner-a', engine_versions: {}, transactions: [txn(1)],
  months: [{ month: '2026-11', summary: { spent_paise: 10000 } }], todo: { senders: [], answered: [], merchants: [], unnamed: 0 },
  labels: [], categories: [FOOD] } as unknown as Snapshot

type Mode = 'ok' | 'offline' | 'lose' | 'hang' | { status: number; detail: unknown } | { status: number; body: unknown }

/** A FAKE server with the Idempotency-Key rule: the same op_id is applied once. */
function server(snapshot: () => Promise<SnapshotAnswer> = async () => ({ status: 200, etag: '"e"', snapshot: snap, bytes: 1 })) {
  const applied: string[] = []
  const defers: boolean[] = []
  const answers = new Map<string, SendAnswer>()
  let modes: Mode[] = []
  let release = () => {}
  const api: Api = {
    demo: false,
    registerDevice: async () => ({ token: 'test-token' }),
    createInvite: async () => ({ code: 'TEST-CODE-0001' }),
    exportFile: async () => new Blob(),
    analytics: async () => ({ status: 304 }),
    deleteAccount: async () => ({ status: 200, detail: null, message: '' }),
    snapshot: () => snapshot(),
    async send(req: SendRequest) {
      const mode = modes.shift() ?? 'ok'
      defers.push(req.defer)
      if (mode === 'offline') throw new ApiError(0, 'Could not reach the server.')
      if (mode === 'hang') await new Promise<void>((r) => (release = r))
      const done = answers.get(req.op_id)
      if (done) return done
      if (typeof mode === 'object' && 'detail' in mode) return { status: mode.status, detail: mode.detail, message: `TEST ${mode.status}` }
      applied.push(`${req.method} ${req.path}`)
      const answer: SendAnswer =
        typeof mode === 'object' && 'body' in mode
          ? { status: mode.status, detail: null, message: '', body: mode.body }
          : { status: 200, detail: null, message: '' }
      answers.set(req.op_id, answer)
      if (mode === 'lose') throw new ApiError(0, 'Could not reach the server.') // applied, answer lost
      return answer
    },
  }
  return { api, applied, defers, answers, next: (...m: Mode[]) => (modes = m), release: () => release() }
}

const tap = (id: number) => actions.setCategory(txn(id), FOOD, 'transaction', 'Test Shop')
const states = () => syncState().ops.map((o) => o.state)

afterEach(async () => {
  timing.syncedMs = 2_000
  stopOutbox()
  await clearData()
  await wipeLocal()
})

test('IndexedDB version 1 to 2 keeps the stored copy and adds the outbox', async () => {
  const old = await openDB('flash', 1, {
    upgrade(d) {
      d.createObjectStore('snapshot')
      d.createObjectStore('meta')
      d.createObjectStore('timings', { autoIncrement: true })
    },
  })
  const meta = { etag: '"v1"', fetched_at: 1, owner_id: 'owner-a', user_id: 'user-a', schema_version: 1 }
  await old.put('snapshot', snap, 'current')
  await old.put('meta', meta, 'current')
  old.close()
  assert.deepEqual(await readLocal(), { snapshot: snap, meta })
  assert.deepEqual(await readOutbox(), [])
})

test('an offline tap waits on its item; no total moves', async () => {
  const s = server()
  await startData(s.api, 'user-a')
  s.next('offline', 'offline')
  await startOutbox(s.api)
  const before = dataState().snapshot
  await enqueue(tap(1))
  await drain()
  const op = syncState().ops[0]
  assert.equal(op.state, 'pending')
  const mark = markFor(syncState().ops, txn(1)).category
  assert.equal(mark?.choice, 'Food & Drinks')
  assert.equal(markText(mark!), 'Saved on phone · syncing')
  assert.equal(dataState().snapshot, before) // the snapshot (every total) is untouched
  assert.deepEqual(syncLine(syncState().ops, false), { waiting: '1 saved on phone, syncing', failed: '', signIn: false })
  assert.ok(syncState().nextAttemptAt)
})

test('back online: first in first out, one recompute at the end', async () => {
  const s = server()
  s.next('offline')
  await startOutbox(s.api)
  await enqueue(tap(1))
  await enqueue(actions.setLabel(txn(2), { new: 'Test Trip' }, 'Test Shop'))
  await enqueue(actions.clearLabel(txn(3), 'Test Shop'))
  await drain()
  assert.deepEqual(s.applied, ['PUT /transactions/1/category', 'PUT /transactions/2/label', 'DELETE /transactions/3/label'])
  assert.deepEqual(states(), ['confirmed', 'confirmed', 'confirmed'])
  assert.deepEqual(s.defers.slice(-3), [true, true, false]) // only the last asks for the recompute
})

test('an answer lost after the server applied it: the same op_id, applied once', async () => {
  const s = server()
  s.next('lose')
  await startOutbox(s.api)
  const op = await enqueue(tap(1))
  await drain()
  assert.equal(syncState().ops[0].state, 'pending')
  await drain()
  assert.equal(syncState().ops[0].state, 'confirmed')
  assert.equal(syncState().ops[0].op_id, op.op_id)
  assert.deepEqual(s.applied, ['PUT /transactions/1/category'])
  assert.equal(s.answers.size, 1)
})

test('network, 5xx and 409 in_progress wait 5 s, 15 s, 60 s, then 5 min', async () => {
  assert.deepEqual([1, 2, 3, 4, 5, 9].map(backoffDelay), [5_000, 15_000, 60_000, 300_000, 300_000, 300_000])
  const s = server()
  s.next({ status: 503, detail: 'x' }, { status: 409, detail: 'in_progress' }, 'offline')
  await startOutbox(s.api)
  await enqueue(tap(1))
  for (const wait of [5_000, 15_000, 60_000]) {
    const at = Date.now()
    await drain()
    const due = (syncState().nextAttemptAt ?? 0) - at
    assert.ok(due >= wait && due < wait + 1000, `${due} for ${wait}`)
    assert.equal(syncState().ops[0].state, 'pending')
  }
  await drain()
  assert.equal(syncState().ops[0].state, 'confirmed')
  assert.equal(syncState().nextAttemptAt, null) // a success resets the wait
})

test('401: one token refresh, then "Sign in to sync"; nothing is dropped', async () => {
  const s = server()
  let refreshes = 0
  s.next({ status: 401, detail: null })
  await startOutbox(s.api, async () => (refreshes++, false))
  await enqueue(tap(1))
  await drain()
  assert.equal(refreshes, 1)
  assert.equal(syncState().signIn, true)
  assert.deepEqual(states(), ['pending'])
  assert.equal(syncLine(syncState().ops, syncState().signIn).signIn, true)
  assert.equal((await readOutbox()).length, 1)

  s.next({ status: 401, detail: null }, 'ok')
  await startOutbox(s.api, async () => (refreshes++, true)) // signed in again
  await drain()
  assert.equal(refreshes, 2)
  assert.deepEqual(states(), ['confirmed'])
})

test('a 4xx fails that op only; Retry keeps the op_id, Discard drops it', async () => {
  const s = server()
  s.next({ status: 404, detail: 'no such transaction' }, 'ok', { status: 422, detail: 'idempotency_key_reused' })
  await startOutbox(s.api)
  const first = await enqueue(tap(1))
  await enqueue(tap(2))
  const third = await enqueue(tap(3))
  await drain()
  assert.deepEqual(states(), ['failed', 'confirmed', 'failed'])
  assert.equal(syncState().ops[0].last_error, 'rejected')
  assert.equal(syncState().ops[0].message, 'TEST 404')
  assert.deepEqual(syncLine(syncState().ops, false).failed, '2 not saved')
  await retry(syncState().ops[0])
  await drain()
  assert.equal(syncState().ops[0].op_id, first.op_id)
  assert.equal(syncState().ops[0].state, 'confirmed')
  const reused = third.op_id
  await retry(syncState().ops[2])
  assert.notEqual(syncState().ops[2].op_id, reused) // the key was reused: a new one
  await drain()
  assert.equal(syncState().ops[2].state, 'confirmed')

  s.next({ status: 422, detail: 'not a category of the list' })
  await enqueue(tap(4))
  await drain()
  await discard(syncState().ops[3])
  assert.equal(syncState().ops.length, 3)
  assert.equal((await readOutbox()).length, 3)
})

test('Undo before sending; not once it is being sent', async () => {
  const s = server()
  s.next('hang')
  await startOutbox(s.api)
  await enqueue(tap(1))
  const second = await enqueue(tap(2))
  assert.equal(syncState().ops[0].state, 'sending')
  assert.equal(await undo(syncState().ops[0]), false)
  assert.equal(await undo(second), true)
  s.release()
  await drain()
  assert.deepEqual(s.applied, ['PUT /transactions/1/category'])
  assert.equal((await readOutbox()).length, 1)
})

test('a confirmed op stays until a snapshot asked for after it is applied', async () => {
  timing.syncedMs = 0 // the 'Synced' moment is tested in sync.test.ts
  let answerSnapshot: (a: SnapshotAnswer) => void = () => {}
  const s = server(() => new Promise((r) => (answerSnapshot = r)))
  await startData(s.api, 'user-a') // a refresh is asked for now, before the tap
  await startOutbox(s.api)
  await enqueue(tap(1))
  await drain()
  assert.deepEqual(states(), ['confirmed'])
  answerSnapshot({ status: 200, etag: '"old"', snapshot: snap, bytes: 1 }) // asked before the tap
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(states(), ['confirmed'])
  answerSnapshot({ status: 200, etag: '"new"', snapshot: snap, bytes: 1 }) // the refresh after the drain
  for (let i = 0; i < 50 && states().length; i++) await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(states(), [])
  assert.deepEqual(await readOutbox(), [])
})

test('the outbox survives a reload; an op left sending is sent again', async () => {
  const s = server()
  s.next('offline')
  await startOutbox(s.api)
  await enqueue(tap(1))
  await drain()
  stopOutbox() // the app closes
  const stuck = { ...(await readOutbox())[0], seq: 2, op_id: crypto.randomUUID(), state: 'sending' } as Op
  await putOp(stuck)
  await startOutbox(s.api) // and opens again
  await drain()
  assert.deepEqual(states(), ['confirmed', 'confirmed'])
  assert.equal(s.applied.length, 2)
})

test('sign-out warning counts what is not on the server; To-do leaves out waiting answers', () => {
  const op = (state: Op['state'], targets: Op['targets'], kind = 'x'): Op =>
    ({ seq: 1, op_id: '', created_at: '', kind, item: '', choice: '', method: 'PUT', path: '/category', body: null, targets,
       state, attempts: 0, last_error: '', key_reused: false, confirmed_at: null })
  const ops = [op('pending', { senders: ['s_1'] }), op('failed', { senders: ['s_2'] }), op('confirmed', { txns: [1] }),
    op('sending', { txns: [9], merchants: ['Test Shop'] }, 'All from Test Shop: Food & Drinks')]
  assert.equal(unsynced(ops), 3)
  const todo = {
    senders: [sender('s_1'), sender('s_2'), sender('s_3')], answered: [],
    merchants: [{ name: 'Test Shop', total_paise: 1, count: 1, txn_id: 9 }, { name: 'Other Shop', total_paise: 1, count: 1, txn_id: 8 }],
    unnamed: 0,
  }
  const v = todoView(todo, ops)
  assert.deepEqual(v.senders.map((x) => x.id), ['s_2', 's_3']) // a failed answer is still to do
  assert.deepEqual(v.merchants.map((m) => m.name), ['Other Shop'])
  assert.equal(v.waiting.length, 2)
})

test('D-149: a per-credit answer and undoing a rule are outbox writes with their own paths', () => {
  const credit = actions.answerCredit({ id: 42 }, 'not_paid_back', 'Rohit V')
  assert.deepEqual([credit.method, credit.path, credit.body], ['PUT', '/transactions/42/payback', { answer: 'not_paid_back' }])
  const forget = actions.answerCredit({ id: 42 }, null, 'Rohit V')
  assert.deepEqual([forget.method, forget.path, forget.body], ['DELETE', '/transactions/42/payback', null])
  const undoRule = actions.undoRule({ party_id: 7, name: 'Swiggy', category_name: 'Food & Drinks' })
  assert.deepEqual([undoRule.method, undoRule.path, undoRule.targets], ['DELETE', '/rules/7', { rules: [7] }])
  const rule = actions.setCategory({ id: 9, display_name: 'Swiggy' }, { slug: 'groceries', name: 'Groceries' } as never, 'merchant', 'Swiggy')
  assert.ok(rule.kind.startsWith('All payments to Swiggy'))
})

test('D-156: Leave as is and This is income are outbox writes; To-do drops a left payee at once', () => {
  const leave = actions.leaveQuestion({ id: 9 }, 'category', 'Test Shop', { merchants: ['Test Shop'] })
  assert.deepEqual([leave.method, leave.path, leave.body, leave.kind], ['PUT', '/transactions/9/leave', { question: 'category' }, 'Leave as is'])
  const again = actions.askAgain({ id: 9 }, 'Test Shop')
  assert.deepEqual([again.method, again.path, again.body], ['DELETE', '/transactions/9/leave', null])
  const income = actions.answerCredit({ id: 42 }, 'income', 'Rohit V')
  assert.deepEqual([income.path, income.body, income.choice], ['/transactions/42/payback', { answer: 'income' }, 'Income'])
  const op = { ...leave, seq: 1, op_id: '', created_at: '', state: 'pending', attempts: 0, last_error: '', key_reused: false, confirmed_at: null } as Op
  const sent = { ...actions.leaveQuestion({ id: 7 }, 'sender', 'Ravi', { senders: ['s_1'] }), seq: 2, op_id: '', created_at: '', state: 'pending', attempts: 0, last_error: '', key_reused: false, confirmed_at: null } as Op
  const todo = {
    senders: [sender('s_1'), sender('s_2')], answered: [],
    merchants: [{ name: 'Test Shop', total_paise: 1, count: 1, txn_id: 9 }, { name: 'Other Shop', total_paise: 1, count: 1, txn_id: 8 }],
    unnamed: 0,
  }
  const v = todoView(todo, [op, sent])
  assert.deepEqual(v.merchants.map((m) => m.name), ['Other Shop'])
  assert.deepEqual(v.senders.map((x) => x.id), ['s_2'])
  assert.equal(v.waiting.length, 2) // both show under "Waiting to sync"
})

test('D-185: mergedAttachments projects pending inline manual bills, patches, and hides deletes immediately', () => {
  const mk = (seq: number, n: ReturnType<typeof actions.createManualTxn> | ReturnType<typeof actions.deleteAttachment>): Op =>
    ({ ...n, seq, op_id: `op-${seq}`, created_at: '2026-12-18T10:00:00Z', state: 'pending', attempts: 0, last_error: '', key_reused: false, confirmed_at: null }) as Op

  const add = actions.createManualTxn({
    direction: 'debit',
    amount_paise: 69_300,
    counterparty: 'Udupi Darshini Cafe',
    txn_time_utc: '2026-12-18T10:00:00Z',
    category: 'food_drinks',
    label_id: null,
    channel: 'upi',
    attachment: {
      label: 'Receipt',
      merchant_note: 'Udupi Darshini Cafe',
      local_ref_key: 'ref-abc',
      line_items: [{ name: 'Masala Dosa', qty: 2, amount_paise: 18_000 }],
      mime_type: 'image/jpeg',
    },
  })
  const del = actions.deleteAttachment(5, 'Old Bill')
  const server = [
    {
      id: 5,
      transaction_id: 50,
      label: 'Invoice',
      merchant_note: 'Old Bill',
      return_until_date: null,
      warranty_until_date: null,
      has_file: false,
      mime_type: null,
      size_bytes: null,
      created_at: null,
      updated_at: null,
    },
    {
      id: 6,
      transaction_id: 60,
      label: 'Receipt',
      merchant_note: 'Kept Bill',
      return_until_date: '2026-12-25',
      warranty_until_date: null,
      has_file: false,
      mime_type: null,
      size_bytes: null,
      created_at: null,
      updated_at: null,
    },
  ]
  const out = mergedAttachments(server, [mk(1, add), mk(2, del)])
  assert.equal(out.length, 2)
  assert.equal(out[0].merchant_note, 'Udupi Darshini Cafe')
  assert.equal(out[0].pending, true)
  assert.equal(out[0].local_ref_key, 'ref-abc')
  assert.equal(out[0].pendingAmountPaise, 69_300)
  assert.equal(out[1].id, 6)
})

const manualBill = (name = 'Test Bakery') =>
  actions.createManualTxn({
    direction: 'debit',
    amount_paise: 12_500,
    counterparty: name,
    txn_time_utc: '2026-12-18T10:00:00Z',
    category: 'food_drinks',
    label_id: null,
    channel: 'cash',
    attachment: { label: 'Receipt', merchant_note: name, local_ref_key: 'fake-ref-1' },
  })

test('D-189: deleting a pending manual bill cancels POST /transactions with zero network calls', async () => {
  const s = server()
  await startData(s.api, 'user-a')
  await startOutbox(s.api)
  // Put an offline failure first or cancel before drain starts: enqueue while paused via offline mode.
  s.next('offline')
  const created = await enqueue(manualBill('Test Coffee'))
  await drain()
  assert.equal(created.state, 'pending')
  assert.equal(pendingManualTxns(syncState().ops, [FOOD], []).length, 1)
  assert.equal(mergedAttachments([], syncState().ops).length, 1)

  await deleteBillWithLinked(mergedAttachments([], syncState().ops)[0], undefined, 'Test Coffee')
  assert.deepEqual(syncState().ops, [])
  assert.deepEqual(await readOutbox(), [])
  assert.deepEqual(s.applied, [])
  assert.equal(pendingManualTxns(syncState().ops, [FOOD], []).length, 0)
  assert.equal(mergedAttachments([], syncState().ops).length, 0)
})

test('D-189: deleting an in-flight manual bill hides it at once and chains DELETE on the resolved server id', async () => {
  const applied: string[] = []
  let markStarted = () => {}
  const started = new Promise<void>((r) => (markStarted = r))
  let releaseCreate = () => {}
  const gate = new Promise<void>((r) => (releaseCreate = r))
  const api: Api = {
    ...server().api,
    async send(req) {
      if (req.method === 'POST' && req.path === '/transactions') {
        markStarted()
        await gate
        applied.push('POST /transactions')
        return { status: 201, detail: null, message: '', body: { result: { id: 777, manual: true } } }
      }
      applied.push(`${req.method} ${req.path}`)
      return { status: 200, detail: null, message: '', body: { result: { id: 777 } } }
    },
  }
  await startData(api, 'user-a')
  await startOutbox(api)

  const created = await enqueue(manualBill('Test Hardware'))
  const inflight = drain()
  await started
  assert.equal(syncState().ops[0]?.state, 'sending')

  await cancelOrDeleteManualCreate(created.seq, 'Test Hardware')
  // Immediately vanished from both Bills and Transactions while POST is still in-flight.
  assert.equal(pendingManualTxns(syncState().ops, [FOOD], []).length, 0)
  assert.equal(mergedAttachments([], syncState().ops).length, 0)

  releaseCreate()
  await inflight
  assert.deepEqual(applied, ['POST /transactions', 'DELETE /transactions/777'])
  assert.equal(syncState().ops.filter((o) => o.method === 'POST').length, 0)
})

test('D-189: deleting a just-confirmed manual bill uses its resolved server id before snapshot sweep', async () => {
  const s = server()
  await startData(s.api, 'user-a')
  await startOutbox(s.api)
  s.next({ status: 201, body: { result: { id: 888, manual: true } } }, 'ok')

  const created = await enqueue(manualBill('Test Pharmacy'))
  await drain()
  assert.equal(created.state, 'confirmed')

  await cancelOrDeleteManualCreate(created.seq, 'Test Pharmacy')
  await drain()
  assert.deepEqual(s.applied, ['POST /transactions', 'DELETE /transactions/888'])
})

test('D-189: post-sync delete removes manual payment + bill, but only attachment for bank transactions', async () => {
  const s = server()
  await startData(s.api, 'user-a')
  await startOutbox(s.api)

  // Manual txn: queue a pending extra attachment while offline, then delete the bill -> cancels pending attach & deletes txn.
  s.next('offline', 'ok', 'ok')
  await enqueue(actions.createAttachment(55, 'Test Manual', { label: 'Receipt' }))
  await drain()
  await deleteBillWithLinked({ id: 10, transaction_id: 55 }, txn(55, { manual: true }), 'Test Manual')
  await drain()
  assert.deepEqual(s.applied, ['DELETE /transactions/55'])

  // Auto-captured bank txn: deletes only the attachment, never the transaction.
  await deleteBillWithLinked({ id: 11, transaction_id: 99 }, txn(99, { manual: false }), 'Test Bank')
  await drain()
  assert.deepEqual(s.applied, ['DELETE /transactions/55', 'DELETE /attachments/11'])
})

test('D-189: drain coalesces a multi-op burst into a single snapshot refresh', async () => {
  let fetches = 0
  let markFirst = () => {}
  const firstStarted = new Promise<void>((r) => (markFirst = r))
  let releaseFirst = () => {}
  const gate = new Promise<void>((r) => (releaseFirst = r))
  let sent = 0
  const base = server(async () => {
    fetches += 1
    return { status: 200, etag: `"e${fetches}"`, snapshot: snap, bytes: 1 }
  })
  const api: Api = {
    ...base.api,
    async send() {
      sent += 1
      if (sent === 1) {
        markFirst()
        await gate
      }
      return { status: 200, detail: null, message: '' }
    },
  }
  await startData(api, 'user-a')
  await startOutbox(api)
  const before = fetches

  await enqueue(tap(1))
  const inflight = drain()
  await firstStarted
  await enqueue(tap(1))
  await enqueue(tap(1))
  releaseFirst()
  await inflight
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(sent, 3)
  assert.equal(fetches - before, 1)
})
