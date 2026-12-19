# Notes

Status, open items and where things are. Updated after every task. The commands are in
[docs/operations.md](docs/operations.md); how the system works is in
[Flashexpensetracker_Explained.md](Flashexpensetracker_Explained.md).

## Status

**Phase 4.5 Pre-Launch Polish implemented on `fix/phase4.5-txn-click-income-cat-scope`** (19 Dec 2026):
Fixed `Transactions` tab row clicks opening `TxnSheet` offscreen on long lists by portaling `Sheet`
to `document.body` (`ui.tsx`) and ending `.flash-tab-in` at `transform: none` without `will-change`
(`index.css`, D-191); upgraded incoming credits to a clean 3-way flow (`Paid back` | `Income /
Received` | `Ignore / Self-transfer`) across `Transactions.tsx`, `Answers.tsx`, `Todo.tsx`, and
`POST /api/v1/ingest/actions` (`action: "income"`), keeping `income` credits uncrossed in positive
green and displaying `Income / Received` totals on `Home` and `Insights` without altering `Spent`
or `Paid back` (D-192); and added Alembic migration `0025_party_rule_since.py`
(`parties.category_rule_since_utc`) powering `scope: "future"` ("This + upcoming payments") plus a
zero-network local Impact Preview Card with smart safe-first defaults for mixed-category payees in
`Transactions.tsx` (`lib/categoryScope.ts`, D-193).

**Cold-start resilience & explicit failure UX merged to `main`** (19 Dec 2026):
Added inner-CORS `ErrorBoundary` in `backend/app/main.py` mapping SQLAlchemy DB connectivity
errors (`OperationalError`, `InterfaceError`, pool `TimeoutError`) to `HTTP 503`
`{"detail": "Database temporarily unavailable", "code": "db_unavailable"}` and unhandled
exceptions to `HTTP 500` `{"detail": "Internal server error", "code": "server_error"}` while
preserving `Access-Control-Allow-Origin` for allowed origins (`https://localhost`, Vercel),
eliminating opaque WebView `Failed to fetch` errors; added typed `FailureKind` classifier
(`api/errors.ts`), 1-retry cold-start GET recovery (`http.ts`, 90s timeout + 3s backoff on
transient `502`/`503`/`504`, waking HTML, or online drops), IndexedDB v3 owner-keyed `analytics`
cache (`local.ts`, `Analytics.tsx`) with non-blocking waking/error banners, explicit top status
banner (`Waking up server…`, never `"Offline"` while online) with touch-visible `Refresh`, and a
**Last server / network failure** block in `Sync, Speed & Diagnostics` (`Speed.tsx`, D-190).

**Phase 4.4 Final Polish merged to `main`** (18 Dec 2026):
Linked manual-bill deletion from `Bills & Warranties` with post-log outbox race handling
(`deleteBillWithLinked`, `cancelOrDeleteManualCreate`, `SendAnswer.body` returning server-assigned
`txn_id` to cancel `pending` creates offline, chain `DELETE /transactions/{id}` on `sending`
creates before refresh, and remove only the attachment for bank/UPI records), added a
reference-counted background scroll lock (`lib/scrollLock.ts`, `overscroll-contain`, pull-to-refresh
guard, `preventScroll` focus) across `Sheet`, `Drawer`, and `BillLightbox`, reset scroll cleanly to
`top: 0` on delete (`requestScrollTop`), added the `"Transactions"` header title to
`Transactions.tsx`, and eliminated sync/snapshot overhead (coalescing burst drains to one snapshot
refresh in `outbox.ts`, skipping `ensure_fresh` on `recomputes=False` metadata writes in `ops.py`,
replacing the 3×N `label_detail` loop in `snapshot.py` with 2-query `v1.label_details`, and scoping
`SplitShare` fetches to active `split_ids` in `splits.py`, D-189).

**Phase 4.3 Lock-In merged to `main`** (18 Dec 2026):
Fixed inline `View bill` viewer with persistent app-private `filesDir/bill_previews/<key>.jpg`
copy (`LocalBillStore.kt`, immune to URI permission resets, `FileProvider` fallback) and solid
opaque `bg-zinc-950` portal `BillLightbox` with pinch/tap-to-zoom and single error state (D-186);
hardened GPay/UPI outgoing debit capture to `notif-1.1.0` (`N08`–`N11`, `You sent` debit guard,
`EXTRA_SUB_TEXT`/`EXTRA_TEXT_LINES`, NBSP normalization, single-item group-summary check, `Sync.kt`
rebind, privacy-safe `notif_ignored:<app>:<reason>` diagnostics, Python parity test
`test_notif_rules.py`) and fixed the 4th missing restaurant dish in `ReceiptParser.kt` (`260.OO`
consecutive slashed-zero fix, vertical-overlap clustering, divider-excluded `medianHeight`, D-187);
cleaned attachment labels (`Add return / warranty` / `Edit return & warranty`, `item/items` vs
`dish/dishes`, non-truncating card subtext), made dish-wise split strictly optional behind
`Split by dishes (N) ▾` defaulting to `Equal`, highlighted the `Admin` profile header & row in
`Drawer.tsx`, and cleared stale split/attachment counts immediately on manual delete (D-188).

**Phase 4.2 merged to `main`** (18 Dec 2026):
Shipped **OCR v2 + dish extractor** (D-182: EXIF orientation normalization, `>= 1400 px` upscale
capped at `2400 px`, `32 px` white padding in `ReceiptOcrPlugin.kt`; `repairOcrText` glyph repair,
split/dot Indian amount reassembly, single-digit total guard, specificity-first domain stems in
`categorise_v2.json` so `City Footwear Mart` -> `shopping`, and `ParsedLineItem` extractor with
word-boundary `HEADER_SKIP_RE`), **local phone-Gallery bill storage & atomic metadata sync**
(D-183: `LocalBillStore.kt` saving camera captures to `Pictures/Flash Bills` or app-private
storage, `ACTION_OPEN_DOCUMENT` persistable URIs, `SmsQueue.kt` DB v10 `local_bill_refs`,
`openInGallery`/`getBillPreview`, Alembic `0024_local_gallery_bills_and_items.py`, zero cloud
binary photo uploads, and inline atomic `attachment` on `POST /api/v1/transactions`), **inline
bill viewer & dish-by-dish split** (D-184: `BillPreview.tsx`, `computeDishSplit` with `BigInt`
proportional GST/discount proration), and **optimistic Bills UI + smooth GPU-composited
transitions** (D-185: `mergedAttachments()` with `Saving…` pill/shimmer, `prefers-reduced-motion`
safe `cubic-bezier(0.22, 1, 0.36, 1)` animations).

**UpgradePhase 4.1 merged to `main`** (18 Dec 2026):
Fixed 3 Galaxy A55 receipt-OCR bugs (D-181: ML Kit `OcrLine` bounding-box horizontal row
reconstruction in `ReceiptParser.kt` + `ReceiptOcrPlugin.kt`, strict currency/decimal amount
extraction blocking policy durations like `7 days`/`10 days` and discounts/invoice numbers,
OS/Explorer UI chrome filtering + header prominence scoring for merchant extraction, and
on-device `CategoryEngine` `suggested_category` prefill in `AddTxn.tsx`), added a dedicated
bottom-right **`+` FAB** inside `Bills & Warranties` (`Bills.tsx`) with 2-option Scan/Attach
sheet and bill-focused `AddTxn.tsx` (`Add payment or bill`), cleaned stale Vite dist folders
and temp scratch files (freed 2.18 MB), and refreshed architecture + "where to edit" docs
(`docs/FILE_MAP.md`, `README.md`, `CLAUDE.md`, `Flashexpensetracker_Explained.md`).

**UpgradePhase 4 + P0 Fixes merged to `main`** (18 Dec 2026):
Fixed two Galaxy A55 P0 bugs (D-177: full-width `QuickCategoriseActivity` bottom sheet configured
after `setContentView()` with nav-bar insets + race-safe `SmsQueue.markUploaded()` quick-action
promotion and non-poisoning `/ingest/actions` 404 handling so one-tap `Paid back` sticks across
`recompute()`), upgraded Bill Splitting UX (D-178: real profile name instead of "You", crisp
single-path WhatsApp icon, tall Splitwise-style `Split.tsx`, People tap-to-edit + 5s Undo toast +
collapsible `Recently settled`), and shipped **Bills, Return-Window & Warranty Vault + On-Device
ML Kit OCR** (D-179, D-180: migration `0023` `attachments` with RLS + private Supabase Storage
`receipts` bucket + 5 routes across 64-route `test_isolation.py`, Android `ReceiptOcrPlugin.kt`
with pinned ML Kit `16.0.1` + pure-Kotlin `ReceiptParser.kt` + offline `WorkManager` expiry
reminders, live `Bills & Warranties` Left Drawer hub, `Scan receipt` prefill in `+ Add`, and
expiring To-do cards).

**UpgradePhase 3.1 merged to `main`** (18 Dec 2026):
Overhauled navigation (Left Pro Hub drawer, 4-tab bottom bar `Home · Transactions · Insights · To-do`,
and Predictive-Back-safe horizontal swipe navigation across tabs + swipe-right on Home to open
drawer, D-174), simplified & beautified Bill Splitting (`Equal | Exact ₹ | Itemized`, masked-VPA-free
suggestions/titles, locked-share exact-paise rebalancing, and clean WhatsApp breakdown/DM cards,
D-175), and shipped the Pan-India Zero-ML Auto-Categorisation Engine (`categorise-2.0.0`, D-176):
shared `shared/rules/categorise_v2.json` (1,166 brands, 776 weighted stems, 36 prefix stems,
Business QR vs Consumer VPA guard) mirrored verbatim by Python `categorise_v2.py` and Android
Kotlin `CategoryEngine.kt` (instant offline categories + `QuickCategoriseActivity` suggested chip),
verified at 100% parity across 126 golden test cases.

**UpgradePhase 3 + Foundation Seal + UI Polish merged to `main`** (17 Dec 2026):
Sealed Stage 2 cross-source dedup asymmetry (`store.py`, D-171: delayed SMS → earlier notification
only), fixed window-level swipe-left drawer across all tabs and redesigned `To-do` into a crisp
card-based inbox (D-172), and shipped Single-Player Bill Splitting (D-173): migration `0022`
(`splits`, `split_shares`, `owner_settings.upi_vpa`), 4 idempotent split/settle routes (59 routes
in `test_isolation.py`), offline-safe `Split.tsx` (Equal/Itemized + linked payback settlement),
People owed banners, and a static ~2.5 KB zero-backend `/pay` UPI redirect page (`public/pay.html`).

**P0/P1 Data-Integrity Hotfix merged to `main` and applied to production** (17 Dec 2026):
Fixed three production regressions observed on the Galaxy A55: (1) added migration `0021` to
backfill `transactions.utr_norm`, legacy-safe pre-Phase-1 dedup matching in `store.py` (UTR +
legacy `ref` key + 1-to-1 ref-less `TransactionSource` SMS matching), and dry-run-first recovery
script `scripts/cleanup_phase1_dupes.py`; (2) audited Insights Uncategorised % (confirmed paise-only
spending math; updated `Analytics.tsx` to label multi-month shares and drill into the peak month);
(3) fixed simultaneous 2-second-apart GPay payment collapse across Android (`SmsQueue.kt` DB v8
`notif_when_ms` exact re-post check) and backend (`_same_simultaneous_twins` Stage 1 SMS enrichment).

**UpgradePhase 2.1 merged to `main` and verified on Galaxy A55 5G** (17 Dec 2026):
Fixed identical-amount dual-bank UPI deduplication across all 3 layers (Android `recent_notifs`
re-post ≤5s vs IST-day `occIndex`, `recent_alerts.paired` flag in `Notify.kt`, and backend
two-stage Tier 3 tight/delayed matcher in `store.py`), updated credit alert actions to
`Paid back` | `Transfer`, renamed app to **`Flash: Expense Tracker`**, moved Manual Entry to a
bottom-right **`+` FAB**, added a Predictive-Back-safe right-side slide-out **`Drawer`**, and
added compact IST clock timestamps under payee names (`txnClockTime()`).

**UpgradePhase 2 merged to `main` and verified on Galaxy A55 5G** (17 Dec 2026):
Play-safe on-device `NotificationListenerService` (`FlashNotificationListener.kt` +
`NotificationParser.kt` + `shared/rules/notif_rules_v1.json` for 12 Indian UPI & bank apps),
in-place cross-source local alert merging (`Notify.kt`) + backend human-name/VPA enrichment
(`merge_counterparty`), instant native translucent debit categorisation sheet
(`QuickCategoriseActivity.kt`, zero WebView boot, `set_category` & `ignore` device quick
actions), fast offline-safe Manual Entry (`AddTxn.tsx`, `POST/PATCH/DELETE /api/v1/transactions`),
in-app **Own Accounts** management (`Profile.tsx`, `GET/PUT/DELETE /api/v1/profile/accounts`),
and unified **Auto-Capture** + **Capture Health** screen (`BankSms.tsx`).

**UpgradePhase 1 + 1.1 merged to `main` and verified on Galaxy A55 5G** (17 Dec 2026):
100% on-device Kotlin SMS parsing (`ParserEngine.kt` + shared declarative `shared/rules/` JSON),
zero raw-SMS transmission/storage for phone uploads (`POST /api/v1/ingest/transactions`,
`ingest_events`), 3-tier deduplication (time-unbounded bank-agnostic UTR, event-scoped ref-less
key, ±2 h / same-IST-day date-only cross-source upgrade window + Android `seen_inbox_ids` &
telecom-redelivery hardening), generic fallback for HDFC/SBI, H10 reversal reconciliation +
`RF_same_utr`, instant local notifications (<20 ms) with local merchant cache, one-tap
"Paid back" / "Transfer" notification actions (`NotificationActionReceiver` +
`POST /api/v1/ingest/actions`), and `GZipMiddleware(minimum_size=500)`.

**Phase 5 is done and deployed** (28 Nov 2026): Flash on Android with bank SMS read on the
phone, several users with invites, Insights (analytics, export, profile, admin), rules and
per-credit answers, the back button, categorise-1.4.0, To-do clean-up and weekly backups.
Tags: `phase-5-done`, `phase-5-final`, `phase-5-wrapped`.

Engine versions: `hdfc-1.3.0`, `sbi-1.1.0`, `generic-1.1.0`, `notif-1.1.0`, `stmt-hdfc-1.1.0`,
`merchant-1.2.0`, `reconcile-1.8.0`, `categorise-2.0.0`. Alembic head: `0024`. Decisions:
D-001 to D-188 ([docs/DECISIONS.md](docs/DECISIONS.md)). What changed when:
[CHANGELOG.md](CHANGELOG.md). The per-task log of Phases 0 to 5 is in git history (tag
`phase-5-final`).

## Where things are

| What | Where |
| --- | --- |
| Quick "If you want to edit X, open this file" map | [docs/FILE_MAP.md](docs/FILE_MAP.md) |
| How it all works, file by file | [Flashexpensetracker_Explained.md](Flashexpensetracker_Explained.md) |
| Owner and developer commands, deploy steps, test plan | [docs/operations.md](docs/operations.md) |
| Why each choice was made | [docs/DECISIONS.md](docs/DECISIONS.md) |
| API, data model, engine | [docs/api.md](docs/api.md), [docs/data-model.md](docs/data-model.md), [docs/engine.md](docs/engine.md) |
| What Flash stores (privacy) | [docs/privacy.md](docs/privacy.md) |
| The To-do screen's logic | [docs/todo-screen.md](docs/todo-screen.md) |
| UI rules | [docs/ui-spec.md](docs/ui-spec.md) |
| Rules for Claude Code | [CLAUDE.md](CLAUDE.md) |

## Architecture

See [Flashexpensetracker_Explained.md](Flashexpensetracker_Explained.md), "System
overview" and "Infrastructure and cost".

## Back up and restore

See [docs/operations.md](docs/operations.md), "Back up and restore": the weekly task, the
manual run and a restore into a throwaway database first.

## Phase 6: the Play Store (next)

- Release signing (Play App Signing) and an Android App Bundle instead of the debug APK.
- The SMS permissions (READ_SMS, RECEIVE_SMS) need Google's approval through the
  Permissions Declaration as the app's core feature: plan for review time.
- A new personal developer account must run a closed test with at least 12 testers for 14
  days in a row before it can publish to production.
- The privacy policy (from [docs/privacy.md](docs/privacy.md)) and the store listing.

Later (Phase 7): statements, Gmail, budget cycles, roommate splits, subscriptions, a
first-salary mode, investment senders (D-026).

## Open items

Owner to-dos (some may already be done):

1. Vercel: `VITE_API_URL` is saved as a Secret; change it to a plain variable and redeploy
   with the build cache off.
2. Delete the cron-job.org job "Flash API warm 07-01 IST" if it is still there (D-112);
   `git config core.hooksPath .githooks` in every clone (D-109).
3. Register the weekly backup task once (docs/operations.md, "Back up and restore").
4. Add the name variants under Insights > Profile > "Your name as banks show it", so "Is
   this you?" can work; work through the To-do backlog.
5. `statement-import --apply` and `statement-names --apply` wait for the planner's OK
   after fresh dry runs; re-check September with `stmt-hdfc-1.1.0` ("balance breaks" 0).
6. `payback-audit --restore` (dry run) and the planner's call on `--apply` (D-111).
7. Verify the October People total person by person.

Not yet seen on a real phone (checked in headless Edge and by tests): the notification's
instant sheet, the back button with predictive back, Leave as is, This is income, Getting
started, About's versionCode, per-credit answers, Your rules, Analytics, the export share
sheet, the person sheet actions, "Moved between your accounts?", 200 % text. Not checked
at all: iOS, screen readers.

Engine and data:

- `categorise-2.0.0` (1,166 Indian brands, 776 weighted stems, Business QR vs Consumer VPA guard)
  runs identically in Python and Kotlin; add new regional brands or stems in
  `shared/rules/categorise_v2.json` and run `scripts/sync_rules.py`.
- Legacy pre-Phase-1 `raw_messages` rows remain untouched for historical statements/XML; all
  phone SMS/notification capture uses zero-raw-text `ingest_events` (`0020` + `0021`).
- "Leave as is" flags, display names and answered times are not in the owner export; a
  restore from an owner export asks those questions again.
- The unticked "merged refund" check (D-064): settle it with a statement month that has a
  refund.
- A shopkeeper's QR named after a person is guessed People (D-119, D-133).

Platform and tooling:

- Render's docs do not say whether its proxy appends or replaces X-Forwarded-For; the
  sign-up limit uses the last hop (D-150). Behind a proxied custom domain, check the hops.
- The cross-origin check can fail on the first run after heavy work (a cold headless
  Edge); it logs and reloads once after 45 s.
- Not run: the backup script's branch that starts Docker Desktop; the scheduled task
  itself (agents never register it).
- Accepted risk: npm audit, 4 moderate findings, build-time only (glob and minimatch via
  vite-plugin-pwa and workbox-build, the newest releases). Never `npm audit fix --force`.
- GitHub cannot enforce required checks on a private repo on the free plan; Render
  deploying only after CI passes is the gate (D-050).
- The logo was not checked against a trademark register (D-083).
- `frontend/vite.config.ts` still names `docs/HANDOFF.md` for the live URLs in a comment;
  they are in [docs/operations.md](docs/operations.md), "Links" (a code comment, left for
  Phase 6 because the wrap-up changed no code).

Known limits: 25+ Indian banks via declarative sender/template rules + generic fallback + 12
UPI/bank notification apps, INR only; the card bill pair rule waits for credit card SMS; the
server sleeps when idle (about a minute to wake; instant local notifications & phone cache cover
it, D-112, D-162); Starlette's httpx warning is accepted (D-010).
