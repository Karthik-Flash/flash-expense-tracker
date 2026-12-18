# Flash: Expense Tracker — Architecture & "Where to Edit" Map

Quick operational map of the **post-Phase 4.3** codebase (`Alembic head 0024`, `categorise-2.0.0`, `notif-1.1.0`).
For deep technical rationale see [Flashexpensetracker_Explained.md](../Flashexpensetracker_Explained.md) and [docs/DECISIONS.md](DECISIONS.md).

---

## 1. End-to-End Architecture

```mermaid
flowchart LR
  subgraph Phone["Android Phone (Capacitor 8 + Native Kotlin)"]
    SMS["Bank SMS\n(SMS_RECEIVED + Inbox)"] --> Parser["On-Device Engines\nParserEngine · NotificationParser\nCategoryEngine (categorise-2.0.0)"]
    Notif["UPI/Bank Push\nFlashNotificationListener"] --> Parser
    Parser --> LocalDB[("Local SQLite\nSmsQueue · uploaded_events\nmerchant/category/reminder caches")]
    LocalDB --> Instant["Instant Alerts (<20ms)\nNotify.kt · Paid back|Transfer\nQuickCategoriseActivity"]
    Instant -- "One-tap actions" --> LocalDB
    Cam["Camera / Photo Picker"] --> OCR["On-Device ML Kit OCR\nReceiptOcrPlugin + ReceiptParser\n(raw OCR text discarded)"]
    LocalDB -- "WorkManager\nPOST /ingest/transactions & /actions\n(structured fields only, device token)" --> API
    OCR -- "Structured prefill + JPEG <=1600px" --> WebView
    WebView["React + Vite + Tailwind\nIndexedDB snapshot + offline outbox"] -- "GET /sync/snapshot (ETag)\nIdempotent writes (JWT)" --> API
  end

  Browser["Web PWA + Static /pay\n(Vercel CDN)"] -- "HTTPS (JWT)" --> API
  Browser -. "upi://pay deep link\n(zero backend)" .-> UPI["GPay / PhonePe / Paytm"]

  subgraph Backend["FastAPI + SQLAlchemy (Render Free, Singapore)"]
    API["REST API (GZip, 64 isolated routes)"] --> Pipe["3-Tier Dedup + Reconcile\nstore.py · dedupe.py · categorise_v2.py"]
  end

  Pipe -- "TLS + RLS" --> PG[("Supabase Postgres\ningest_events · transactions · splits\nattachments · owner overrides")]
  API -- "Signed URLs (5m)" --> Storage[("Supabase Private Storage\nreceipts bucket")]
  API -- "JWKS (ES256)" --> Auth["Supabase Auth"]
  Rules["shared/rules/*.json\n(synced via scripts/sync_rules.py)"] -. "bundled identically" .-> Parser
  Rules -. "bundled identically" .-> Pipe
```

### Non-Negotiable Invariants
- **Zero raw text off-device:** Raw SMS bodies, raw UPI notification text, and raw ML Kit OCR text are parsed strictly on-device and **never** transmitted to or stored on FastAPI/Supabase (`D-160`, `D-165`, `D-180`).
- **Exact money & timezone math:** Integer paise everywhere (`D-001`); UTC stored in Postgres, IST (`Asia/Kolkata`) used for display and calendar bucketing (`D-002`).
- **Multi-user isolation & RLS:** Every Postgres table has RLS enabled, is wiped by `account.py` (`Delete my account`), and every OpenAPI route is checked by `backend/tests/test_isolation.py`.
- **Single-source declarative rules:** Edit files in `shared/rules/` only, then run `backend\.venv\Scripts\python.exe scripts\sync_rules.py` so Python and Android ship byte-identical JSON.

---

## 2. If You Want to Edit X, Open This File

| What you want to change | Exact files to edit | Notes / Verification |
| --- | --- | --- |
| **App name, icons, splash, theme, PWA manifest** | `mobile/android/app/src/main/res/values/strings.xml`, `mobile/android/app/src/main/res/values/styles.xml`, `frontend/capacitor.config.ts`, `frontend/index.html`, `frontend/vite.config.ts`, `frontend/src/index.css` | Android `AppTheme.QuickSheet` lives in `styles.xml`. Theme tokens & WCAG contrast are tested by `frontend/src/lib/palette.test.ts`. |
| **Bank SMS senders, SMS templates & UPI/bank push rules** | `shared/rules/bank_senders.json`, `shared/rules/templates_v1.json`, `shared/rules/notif_rules_v1.json` | Run `python scripts/sync_rules.py` after editing! Copies to `backend/app/engine/shared/` and `mobile/android/app/src/main/assets/rules/`. |
| **On-device SMS / Notification parser engines** | `mobile/android/app/src/main/java/app/flashexpense/android/parser/ParserEngine.kt`, `NotificationParser.kt`, `FlashNotificationListener.kt`, `SmsReceiver.kt`, `Inbox.kt`, `SmsQueue.kt` | Backend mirror: `backend/app/engine/parsers/` (`hdfc.py`, `sbi.py`, `generic.py`). Run `.\gradlew.bat testDebugUnitTest` + `pytest`. |
| **Pan-India auto-categorisation (`categorise-2.0.0`)** | `shared/rules/categorise_v2.json` (brands, weighted stems, prefix stems, Business QR / Consumer VPA lists); scorers: `backend/app/engine/categorise_v2.py` & `mobile/android/app/src/main/java/app/flashexpense/android/parser/CategoryEngine.kt` | Run `python scripts/sync_rules.py`. 100% Python ↔ Kotlin parity enforced by `backend/tests/test_categorise_v2.py` & `CategoryEngineTest.kt` against `backend/tests/fixtures/categorise_v2.json`. |
| **Instant notifications, buttons (`Paid back` / `Transfer` / `Categorise`) & quick sheet** | `mobile/android/app/src/main/java/app/flashexpense/android/Notify.kt`, `NotificationActionReceiver.kt`, `QuickCategoriseActivity.kt`, `Wire.kt`, `Sync.kt` | Backend action handlers live in `backend/app/api/devices.py` (`/api/v1/ingest/transactions`, `/api/v1/ingest/actions`). |
| **On-device ML Kit Receipt OCR v2, Gallery store & expiry reminders** | `mobile/android/app/src/main/java/app/flashexpense/android/parser/ReceiptParser.kt` (bbox rows, OCR glyph repair, amount reassembly, dish extractor, `ExpiryReminders`), `ReceiptOcrPlugin.kt`, `LocalBillStore.kt` (MediaStore Gallery + `filesDir/bill_previews/` persistent copy + `local_bill_refs` DB v10), `frontend/src/native/ocr.ts` | Tested by `ReceiptParserTest.kt`. Bill photos stay 100% on-device (zero cloud uploads); `getBillPreview` reads persistent local copy first (<20 ms); `openInGallery` falls back to it via `FileProvider` if deleted from Gallery. |
| **Bills, Return-Window & Warranty Vault UI + Backend** | UI: `frontend/src/screens/Bills.tsx` (optimistic `mergedAttachments`, `+` FAB, payment picker, `AttachBillView`), `frontend/src/screens/BillPreview.tsx` (`BillThumb`, `BillLightbox`, `InlineSplitBillCard`), `frontend/src/lib/bills.ts`. Backend: `backend/app/pipeline/attachments.py`, `backend/app/api/v1.py`, `backend/alembic/versions/0023_attachments_warranties.py`, `0024_local_gallery_bills_and_items.py` | Metadata-only Postgres sync (`local_ref_key`, `line_items_json`); atomic inline `attachment` on `POST /api/v1/transactions`. Expiring cards also surface in `Todo.tsx`. |
| **Bill Splitting UI, Dish Split, WhatsApp cards & static `/pay` UPI link** | UI: `frontend/src/screens/Split.tsx`, `frontend/src/screens/People.tsx`, `frontend/src/lib/splits.ts` (`computeDishSplit` BigInt proportional GST/discount). Static redirect: `frontend/public/pay.html`. Backend: `backend/app/pipeline/splits.py`, `backend/alembic/versions/0022_bill_splits.py` | `/pay` is zero-backend and strictly validates `pa` (VPA) and numeric `am`. Exact paise math tested in `frontend/src/lib/splits.test.ts` & `backend/tests/test_splits.py`. |
| **4-Tab Bottom Bar, Left Pro Hub Drawer & Swipe Navigation** | `frontend/src/App.tsx` (4 tabs `Home · Transactions · Insights · To-do`, swipe gestures, `+` FAB), `frontend/src/screens/Drawer.tsx`, `frontend/src/lib/swipe.ts`, `frontend/src/view.ts` (hash routes), `frontend/src/back.ts` | Left Drawer holds Tools (`Splits & People`, `Labels & Trips`, `Bills & Warranties`, `Export`), Capture & Accounts, and App settings. Outer 28 px edge stays clear for Android Predictive Back. |
| **Add payment or bill (`+` FAB) & Offline Outbox** | `frontend/src/screens/AddTxn.tsx`, `frontend/src/data/outbox.ts`, `frontend/src/data/local.ts`, `frontend/src/data/store.ts` | All owner writes queue in IndexedDB `outbox.ts` with `Idempotency-Key` so cold starts and offline taps never block. |
| **Main screens (`Home`, `Transactions`, `Insights`, `To-do`, `Auto-Capture`, `Profile`)** | `frontend/src/screens/Home.tsx`, `Transactions.tsx`, `Insights.tsx`, `Analytics.tsx`, `Todo.tsx`, `Answers.tsx`, `BankSms.tsx`, `Account.tsx`, `Labels.tsx` | Pure UI helpers live in `frontend/src/screens/common.ts`, `derive.ts`, and `frontend/src/lib/` (keeps `oxlint` `only-export-components` clean). |
| **3-Tier Deduplication, Reconcile & Legacy Migration Safety** | `backend/app/pipeline/store.py`, `backend/app/pipeline/dedupe.py`, `backend/app/engine/reconcile.py`, `scripts/cleanup_phase1_dupes.py` | Tier 1: time-unbounded canonical `utr_norm`. Tier 2: event-scoped `client_event_hash`. Tier 3: directional asymmetric `sms` ↔ `notification` upgrade + human-name enrichment. |
| **Backend API routes, Snapshot, Auth & Account Deletion** | `backend/app/api/v1.py`, `devices.py`, `snapshot.py`, `analytics.py`, `export.py`, `users.py`, `ops.py`, `auth.py`, `backend/app/pipeline/account.py`, `backend/app/models.py` | Update `backend/tests/test_isolation.py` and `account.py` whenever adding a table or route. |
| **Database migrations (Alembic)** | `backend/alembic/versions/0001_...` through `0024_local_gallery_bills_and_items.py` | Additive only, RLS enabled, working `downgrade()`, verified on both SQLite and Postgres 17 in `backend/tests/test_migrations.py`. |
| **Hosting, CI/CD & Android USB APK builds** | `infra/render.yaml`, `.github/workflows/ci.yml`, `frontend/scripts/android.mjs`, `frontend/vercel.json`, `docs/operations.md` | Full Windows PowerShell commands for local dev, DB backups, CI checks, and Galaxy A55 USB installs are in [docs/operations.md](operations.md). |

---

## 3. Essential Commands (Windows PowerShell)

```powershell
# 1. Sync shared JSON rules (required after editing shared/rules/*)
backend\.venv\Scripts\python.exe scripts\sync_rules.py
backend\.venv\Scripts\python.exe scripts\sync_rules.py --check

# 2. Backend lint + full test suites
backend\.venv\Scripts\ruff.exe check . ; backend\.venv\Scripts\ruff.exe format --check .
backend\.venv\Scripts\python.exe -m pytest -q scripts
Push-Location backend; .\.venv\Scripts\python.exe -m pytest -q; Pop-Location

# 3. Frontend lint + typecheck + tests + production build
Push-Location frontend; npm run lint; npm run typecheck; npm test; npm run build; Pop-Location

# 4. Android Kotlin JVM unit tests
$env:JAVA_HOME = 'D:\Applications2\AndroidStudio\jbr'
Push-Location mobile\android; .\gradlew.bat testDebugUnitTest --console=plain; Pop-Location

# 5. Build debug APK & install on USB-connected Android phone
$env:JAVA_HOME = 'D:\Applications2\AndroidStudio\jbr'
Push-Location frontend; npm run android:apk; Pop-Location
D:\Android\Sdk\platform-tools\adb.exe install -r mobile\android\app\build\outputs\apk\debug\app-debug.apk
```
