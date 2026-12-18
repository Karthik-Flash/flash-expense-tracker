# Flash: Expense Tracker

Flash turns Indian bank SMS alerts, UPI push notifications, manual entries, and scanned paper
receipts into a clear monthly picture: how much you spent, how much friends owe or paid you
back, where it went, which warranties or return windows are expiring, and what still needs your
decision. Built for students and early-career earners in India who split bills constantly, with
**zero bank logins** and **100% on-device parsing**.

| Home | Transactions | To-do | Home, dark |
| --- | --- | --- | --- |
| <img src="docs/images/demo-home-light.jpg" width="180" alt="Home: Net, Spent and Paid back for the month, spending by category"> | <img src="docs/images/demo-transactions-light.jpg" width="180" alt="Transactions grouped by day with filters"> | <img src="docs/images/demo-todo-light.jpg" width="180" alt="To-do: questions only the owner can answer"> | <img src="docs/images/demo-home-chart-dark.jpg" width="180" alt="Home in dark mode with the category ring chart"> |

Demo data only (made-up names and amounts).

## Key features

- **100% on-device Auto-Capture (SMS + UPI Notifications):** Reads bank SMS and UPI/bank push
  notifications (GPay, PhonePe, Paytm, BHIM, SBI, HDFC, ICICI, Axis, Kotak, and 25+ Indian banks)
  strictly on the phone. **Zero raw SMS or notification text ever leaves the device.**
- **Instant offline alerts & zero-boot quick actions:** Fires local notifications in <20 ms with
  one-tap **`Paid back` | `Transfer`** buttons on incoming credits and a translucent native
  **`Categorise`** bottom sheet on debits — no need to open the app or wait for the server.
- **Pan-India Zero-ML Auto-Categorisation (`categorise-2.0.0`):** Deterministic brand & regional
  commerce engine (1,166 Indian brands, 776 weighted stems, Business QR vs Consumer VPA guards)
  running identically in Python and Android Kotlin. Your overrides and rules always win.
- **3-Tier Bulletproof Deduplication:** Time-unbounded canonical UTR matching, event-scoped
  ref-less keys (preserving same-minute identical ₹50 payments), and asymmetric SMS ↔ notification
  enrichment (keeping clean human names from UPI push alongside UTR/bank/account from SMS).
- **Single-Player Bill Splitting:** Equal, Exact ₹, and Itemized splits with exact integer-paise
  rebalancing, People owed ledger with 1-tap settle/undo, formatted WhatsApp breakdown & DM
  cards, and a zero-backend `/pay` UPI deep-link redirect.
- **Bills, Return-Window & Warranty Vault + On-Device ML Kit OCR:** Scan receipts privately on
  Android (extracts total, merchant, category, date, return & warranty deadlines; raw OCR text
  discarded immediately), attach compressed photos/PDFs to private storage, and receive offline
  expiry notifications before return/warranty deadlines pass.
- **Fast Manual Entry, Insights & Offline-First Sync:** Bottom-right `+` FAB, 4-tab swipeable
  shell (`Home · Transactions · Insights · To-do`) with Left Pro Hub Drawer, IndexedDB snapshot +
  idempotent outbox, Excel/CSV export, and multi-user invite isolation.

## Privacy promise

- **Raw SMS, notification text, and receipt OCR text never leave your phone.** Only structured
  transaction fields (amount, bank, masked last-4, UTR, merchant/payee, timestamp, category) are
  synced to your private account.
- **No bank logins, no lending, no ads, no credit scoring.** Nothing is shared or sold.
- **Row-level isolation & full deletion:** Every user sees only their own data (enforced across
  64 API routes + Postgres RLS); `Delete my account` wipes all rows and private receipt objects.

Full text: [docs/privacy.md](docs/privacy.md).

## Architecture

```mermaid
flowchart LR
  Phone["Android App (Capacitor + Kotlin)\nOn-device SMS/Notif Parser · CategoryEngine\nML Kit Receipt OCR · Instant Actions"] -- "structured events only (device token)" --> API
  Phone -- "snapshot (ETag), idempotent writes (JWT)" --> API
  Web["Website + static /pay\n(Vercel CDN)"] --> API
  API["FastAPI on Render\n3-tier dedup · reconcile · categorise-2.0.0"] --> DB[("Supabase Postgres (RLS)\nAuth + Private Storage")]
  Rules["shared/rules/*.json"] -. "sync_rules.py" .-> Phone
  Rules -. "sync_rules.py" .-> API
  CI["GitHub Actions CI"] -- "green: deploy + migrate" --> API
  CI -. "push: build" .-> Web
```

- Quick **"If you want to edit X, open this file"** map: **[docs/FILE_MAP.md](docs/FILE_MAP.md)**
- Deep file-by-file technical walk-through: [Flashexpensetracker_Explained.md](Flashexpensetracker_Explained.md)

## Repository map

| Folder | What it holds |
| --- | --- |
| `shared/rules/` | Single-source declarative JSON rules (bank senders, SMS templates, notification rules, `categorise_v2.json`) synced to backend & Android |
| `backend/` | FastAPI app, pure Python engine, owner CLI, Alembic migrations (`0001`–`0023`), pytest |
| `frontend/` | React + Vite + TypeScript + Tailwind app (web PWA, Android WebView UI, static `/pay` page) |
| `mobile/` | Capacitor 8 Android project, Kotlin on-device parsers, `FlashNotificationListener`, `QuickCategoriseActivity`, ML Kit `ReceiptOcrPlugin` |
| `scripts/` | Rule sync (`sync_rules.py`), redaction, DB backups, duplicate cleanup, and pytest |
| `infra/` | Render service reference (`render.yaml`) and hosting guide |
| `docs/` | `FILE_MAP.md`, `DECISIONS.md`, API, data model, engine, privacy, operations, UI spec |
| `data/` | Ignored by git; only its README is tracked |

## Developer quick start (Windows, PowerShell)

Prerequisites (pinned in the repo): Python 3.12 (`PYTHON_VERSION` 3.12.12 on Render), Node 24
(CI), Docker Desktop for Postgres 17, and for the APK Android Studio's bundled JDK 25 and the
Android SDK (compile/target SDK 36, minimum 26), Gradle 9.9.2 and AGP 9.5.1 (wrapper),
Capacitor 8.6.2.

**Backend** (from `backend\`):

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-dev.txt
Copy-Item .env.example .env            # local SQLite by default
.\.venv\Scripts\python.exe -m uvicorn app.main:app --reload --port 8000   # http://localhost:8000/health
.\.venv\Scripts\python.exe -m pytest -q                                    # SQLite
docker run -d --rm --name flash-pg-test -e POSTGRES_USER=flash -e POSTGRES_PASSWORD=flash-ci -e POSTGRES_DB=flash_test -p 15432:5432 postgres:17
$env:TEST_DATABASE_URL = 'postgresql+psycopg://flash:flash-ci@127.0.0.1:15432/flash_test'
.\.venv\Scripts\python.exe -m pytest -q                                    # Postgres 17
```

Lint & rule sync (from the repo root):

```powershell
backend\.venv\Scripts\python.exe scripts\sync_rules.py --check
backend\.venv\Scripts\ruff.exe check . ; backend\.venv\Scripts\ruff.exe format --check .
backend\.venv\Scripts\python.exe -m pytest -q scripts
```

**Frontend** (from `frontend\`):

```powershell
npm ci
Copy-Item .env.example .env
npm run dev        # http://localhost:5173; VITE_DEMO=1 in .env runs on demo data
npm run lint; npm run typecheck; npm test; npm run build
```

**Debug APK** (from `frontend\`, with the Supabase sign-in values in `frontend\.env`):

```powershell
$env:JAVA_HOME = 'D:\Applications2\AndroidStudio\jbr'   # Android Studio's JDK
npm run android:apk                                     # prints the APK path and versionCode
adb install -r ..\mobile\android\app\build\outputs\apk\debug\app-debug.apk
```

Kotlin JVM unit tests: from `mobile\android\`, `.\gradlew.bat testDebugUnitTest --console=plain`.

## Deployment

- **Vercel** builds and serves `frontend/` (including static `/pay.html`) on every push to `main`.
- **Render** (free web service, Singapore) waits for CI to pass, then runs
  `pip install -r requirements.txt && alembic upgrade head` and starts
  `uvicorn app.main:app` (`infra/render.yaml`). A failed migration keeps the old version serving.
- **Supabase** holds Postgres (RLS), Auth, and Private Storage (`receipts` bucket); a daily
  cron-job.org call keeps it from pausing.
- **CI** (`.github/workflows/ci.yml`): rule-sync parity, ruff and pytest on SQLite, migrations
  and pytest on Postgres 17, frontend lint, typecheck, tests and build.

Owner commands, deploy steps, backups and the phone test plan: [docs/operations.md](docs/operations.md).

## Status

Upgrades 1 through 4.1 (on-device SMS + UPI notification parsing, instant offline notifications &
quick actions, Pan-India `categorise-2.0.0`, 4-tab swipe navigation + Left Pro Hub Drawer,
single-player Bill Splitting + `/pay`, and Bills/Warranties Vault + on-device ML Kit OCR) are
complete and verified on hardware. Play Store closed test & launch prep (Phase 6) is next.
See [docs/FILE_MAP.md](docs/FILE_MAP.md), [Flashexpensetracker_Explained.md](Flashexpensetracker_Explained.md),
[docs/DECISIONS.md](docs/DECISIONS.md), [docs/privacy.md](docs/privacy.md) and [CHANGELOG.md](CHANGELOG.md).

## Licence

MIT; see [LICENSE](LICENSE).
