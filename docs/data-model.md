# Data model and import pipeline

Phase 2 stores every bank SMS once, keeps every parse of it, and turns money
messages into transactions without guessing. Code: `backend/app/models.py`,
migration `backend/alembic/versions/0002_import_pipeline_tables.py`,
`backend/app/pipeline/`, `backend/app/importers/sms_backup.py`,
`backend/app/cli.py`. Decisions: D-046 to D-050.

```
SMS Backup XML --importer--> raw_messages --engine--> parse_results --money?--> transactions
   (filters: registry senders,     (1 per SMS)          (1 per SMS and         (1 per event)
    no OTP / promotional / MMS)                          parser version)            |
                                                         transaction_sources <------+
                                                         duplicate_candidates (pairs, open)
```

## Conventions

- Money is `BIGINT` paise (Python `int`), never floats. `transactions.amount_paise > 0`.
- Every time is `timestamptz` in UTC. The ORM column type rejects naive
  datetimes and always returns UTC (SQLite, used in tests, has no time zone
  type, so UTC is attached on read). IST is for display and month buckets only.
- `owner_id` (UUID) on `import_batches`, `raw_messages`, `transactions`. From
  setting `OWNER_ID`, default `00000000-0000-0000-0000-000000000001` until auth.
- Postgres: row level security is **enabled with no policies** on every new
  table and on `heartbeat` (`0003`). The app connects as the table owner. The
  Data API exposes only the `keepalive` schema (D-053), so RLS is defence in
  depth, not the access control.

## Tables

| Table | Key columns | Constraints |
| ----- | ----------- | ----------- |
| `import_batches` | `source`, `started_at`, `finished_at`, `status` (running, done, failed), `input_fingerprint` (sha256 of the input bytes, never the file name), `app_version`, `parser_versions` (JSON), `counts` (JSON) | |
| `raw_messages` | `source` (sms_backup, manual, statement, live_sms (the phone, 5A), gmail), `sender_raw`, `sender_core`, `body`, `received_at`, `content_hash`, `first_batch_id` | UNIQUE (`owner_id`, `content_hash`) |
| `parse_results` | `raw_message_id`, `parser_version`, `status` (parsed, unknown), `unknown_reason`, `unknown_detail`, `is_current`, every `ParsedMessage` field (`hints` as JSON) | UNIQUE (`raw_message_id`, `parser_version`); one `is_current` row per message (partial unique index) |
| `transactions` | `dedupe_key`, `type`, `direction`, `amount_paise`, `currency`, `account_last4`, `channel`, `counterparty_raw`, `reference`, `balance_paise`, `txn_time_utc`, `time_inferred`, `bank`, `hints`, `status` (active, superseded) | UNIQUE (`owner_id`, `dedupe_key`); `amount_paise > 0` |
| `transaction_sources` | `transaction_id`, `raw_message_id`, `parse_result_id` | UNIQUE (`raw_message_id`) |
| `duplicate_candidates` | `txn_a` < `txn_b`, `rule`, `status` (open, confirmed, dismissed) | UNIQUE (`txn_a`, `txn_b`) |

Indexes: `transactions.txn_time_utc`, `transactions.status`, a candidate
lookup on (`owner_id`, `bank`, `direction`, `amount_paise`),
`parse_results.is_current`, `.unknown_reason`, `.type`,
`raw_messages.sender_core`, `import_batches.status`,
`duplicate_candidates.status`.

**What lives where.** Non-money results (mandate, upcoming_debit,
other_info including `H_INFO` notices and MF orders) live in
`parse_results` only, queryable by `type` for later features (forecasts,
subscriptions). Unknown results are the **unknown queue**: current rows with
`status = 'unknown'`, by `unknown_reason`. Messages from a known bank without
a parser yet get `no_parser_for_bank` with `parser_version = 'none'`.
`unknown_detail` can contain values from the message; it is stored, never
printed.

## Dedupe rules (`app/pipeline/dedupe.py`, D-046)

1. **Raw level.** `content_hash = sha256(sender_core, body, received_at in
   epoch ms)`. The source is excluded, so the same SMS arriving later by live
   SMS (Phase 5) is still a duplicate. `VM-HDFCBK` and `AD-HDFCBK-S` share
   the core `HDFCBK`. Re-importing a message is a no-op.
2. **Transaction level**, money results only:
   - with a per-payment reference: `sha256("ref", bank, direction,
     amount_paise, reference)`. The account is excluded so email and
     statements can merge with SMS later;
   - without one: `sha256("raw", content_hash)`. No fuzzy merging.
   - A reference that identifies a **mandate** (engine hint
     `mandate_reference`: HDFC H08 SI Hub ID, H13 Mandate ID) repeats on
     every monthly charge, so those results use the raw key. Otherwise two
     same-amount subscription charges would become one transaction.
   - Zero amounts create no transaction (counted as `zero_amount`).
3. **Fuzzy candidates**, recorded and never merged: same owner, bank,
   `account_last4`, direction and amount within 10 minutes gives one
   `duplicate_candidates` row (rule `same_amount_10min`), unless both
   carry a reference: equal references are one mandate, different ones are
   two payments (D-069). Typical case: an AutoPay success SMS and the card
   "Spent" SMS for the same charge (D-047).
4. Different directions never merge or match: a self-transfer is a debit and
   a credit for Reconcile to pair.

## Import (`python -m app.cli import-sms`)

Streams the XML (file or every `*.xml` in a folder) with `iterparse`,
clearing finished elements. Per SMS:

1. Skip, counted by reason: `mms`, `invalid` (no body or date),
   `unregistered_sender` (core not in `SENDER_BANKS`), `promotional`
   (TRAI suffix P), `otp` (`app/engine/filters.py`, same rule and shared test
   table as `scripts/redact_sms.py`). Skipped messages are never stored.
2. Raw insert, or count a duplicate and stop.
3. Parse, insert the current `parse_results` row.
4. Money result: find the transaction by dedupe key (merge) or create it, and
   link it in `transaction_sources`.
5. New transaction: record duplicate candidates.

Ids can skip: on Postgres a dry run uses sequence values and rolls back,
and sequences never give values back. On the real import the dry run took
batch id 1, so the first saved batch is 2. Harmless; nothing depends on
ids being dense.

Commits every 500 messages. All steps for one message share a transaction,
so a crash loses only uncommitted messages; a re-run skips the committed
ones as duplicates and finishes the rest. The batch row records versions,
fingerprint, counts and status (`failed` if it raised). `--dry-run` does
everything inside one transaction and rolls it back.

## Reparse (`python -m app.cli reparse`)

Parser versions are per bank (`hdfc-1.1.1`; `none` without a parser). For
each raw message whose current result is behind its bank's version:

1. Parse again, insert a new `parse_results` row (or reuse the row for that
   version if one exists), move `is_current` to it.
2. Transaction:
   - no link yet and now money: merge or create, as on import;
   - linked, same key or a key no other transaction has: update the
     transaction **in place** (its id stays stable for the same event);
   - linked, the key belongs to another transaction: move the source there
     and mark the old one `superseded` once it has no sources left;
   - linked but no longer money: remove the link, supersede the orphan.

Nothing is deleted from `raw_messages` or `parse_results`. A second run finds
nothing stale and changes nothing.

## Invariants (each has a test)

| | Invariant | Test |
| -- | --------- | ---- |
| I1 | Same file imported twice: 0 new raw messages, 0 new transactions | `test_i1_*` |
| I2 | Overlapping backups sharing messages: no duplicates | `test_i2_*` |
| I3 | Every transaction traces to ≥ 1 raw message and the parse result (with `parser_version`) that produced it | `test_i3_*` |
| I4 | Reparse after a version bump: idempotent, transaction ids stable, nothing deleted | `test_i4_*` (3 tests) |
| I5 | Non-money results never create transactions; Unknown results form the queryable queue | `test_i5_*` |
| I6 | OTP, promotional and unregistered senders are never stored | `test_i6_*` |
| I7 | Money is integer paise; stored times are UTC and round-trip exactly | `test_i7_*` |
| I8 | Crash midway then re-run equals one clean run | `test_i8_*` |
| I9 | Logs and CLI output contain no bodies, amounts, references or account digits | `tests/test_cli.py` |

Tests run on SQLite locally and on a Postgres 17 service container in CI
(`TEST_DATABASE_URL`), which also runs `alembic upgrade head` and
`alembic check`.

## What Reconcile adds (Phase 3)

Design: [design/phase-3-backbone.md](design/phase-3-backbone.md) (D-059 to
D-067). Reconcile reads the active `transactions` and the owner's data. It
gives every transaction one role, finds duplicate pairs itself (an AutoPay
success SMS plus the card spend among them), pairs self-transfers and card
bill payments (hint `card_bill_payment`), and links refunds to their
purchases. It links and flags; nothing is merged or deleted (D-062).
`duplicate_candidates` is frozen: import still records into it, and its
`status` is never written. Closing mandates on cancellation (hint
`mandate_cancelled`) is deferred to Phase 6 (D-067). Phase 2 only records;
it never merges on a guess.

## Owner tables (migration `0004`)

What the owner tells the app. Written only by owner commands (`owner-load`
now; the terminal review and the app later). Import, reparse and recompute
read them and never write them. They hold the owner's own words and
transaction ids, never merchant keys (D-065). Everything in them is private:
never printed, never in git, fixtures or logs. RLS is enabled with no
policies, as on every table.

| Table | Key columns | Constraints |
| ----- | ----------- | ----------- |
| `own_accounts` | `label`, `kind` (bank_account, credit_card, wallet, fd), `bank`, `source` | UNIQUE (`owner_id`, `label`) |
| `own_identifiers` | `own_account_id`, `kind` (last4, text), `value`, `source` | UNIQUE (`owner_id`, `kind`, `value`, `own_account_id`) |
| `owner_names` | `name`, `source` (`0013`, D-117: "Your name as banks show it"; RLS on) | UNIQUE (`owner_id`, `name`) |
| `data_versions` | `version` (`0017`, D-140: raised by every write, upload and recompute; the snapshot's ETag; RLS on; deleted with the account) | PRIMARY KEY (`owner_id`) |
| `owner_settings` | `count_investments_in_spent` (default false), `updated_at`, `source` (`0016`, D-136: the owner's settings; no row: every default; RLS on; deleted with the account) | PRIMARY KEY (`owner_id`) |
| `parties` | `label`, `kind` (person, business; unsure since `0008`; self and investment since `0013`), `dismissed` (`0013`: suggestions answered No, and the kind before It's me or Investments), `income_label` (null: not an income source), `display_name` (`0008`), `source`, `answered_at` (`0010`), `name_source` (`0012`: who gave `display_name`: app, terminal, file or statement; null before 4A), `category_left_at` and `sender_left_at` (`0019`, D-156: "Leave as is"; null: still asked) | UNIQUE (`owner_id`, `label`) |
| `party_texts` | `party_id`, `text`, `source`; `created_at`, `ended_at` since `0008` | one active row per (`owner_id`, `text`) since `0008` |
| `owner_link_decisions` | `kind` (duplicate, self_transfer, card_bill, refund, fd), `txn_a`, `txn_b`, `verdict` (same, different), `decided_at`, `source` | UNIQUE (`owner_id`, `kind`, `txn_a`, `txn_b`); CHECK `txn_a < txn_b` |
| `owner_roles` | `transaction_id` (primary key), `role` (every role except duplicate), `decided_at`, `source`, `scope` (0018: `one` for a per-credit Paid back answer, D-149; else null) | |

`source` says who wrote a row: `file`, `terminal` or `app` (D-070). The
checked values repeat the engine's vocabulary; a test keeps the two in step,
because a change needs a migration.

## Owner file (`python -m app.cli owner-load <file> [--dry-run]`)

One JSON file that the owner keeps outside the repo, in
`D:\FlashPrivate\private\`. Agents never read it. Example with fake values:
[owner.example.json](owner.example.json).

| Key | Meaning |
| --- | ------- |
| `accounts[].label` | The owner's name for the account. Required, at most 80 characters, unique among accounts (case does not matter) |
| `accounts[].kind` | `bank_account`, `credit_card`, `wallet` or `fd` |
| `accounts[].bank` | The bank code the app uses (`HDFC`, `SBI`, `ICICI`, `AXIS`, `KOTAK`, `YES`, `INDIA_POST`, `PHONEPE`). Needed when `last4` is given |
| `accounts[].last4` | The account's last 4 digits and the last 4 of every debit card on it; for a credit card, the card's last 4. Strings of 4 digits |
| `accounts[].texts` | How the account shows up as a counterparty in an SMS: the owner's name, a UPI ID, a biller name. Copy it as the SMS shows it; case, spacing and punctuation do not matter |
| `parties[].label` | The owner's name for a person or business. Required, unique among parties |
| `parties[].kind` | `person` or `business` |
| `parties[].income` | Only for an income source: its name, for example "Pocket money" |
| `parties[].texts` | How the party shows up as a counterparty: names and UPI IDs. At least one |

- **Strict.** An unknown key, a wrong type, a bad kind or bank, a label used
  twice, a last 4 listed twice at one bank, an entry with nothing to match
  on, and one text claimed in two places (compared the way the engine
  matches, so `Test Owner` and `TEST-OWNER` are the same text) are all
  errors. Every problem is reported, each by its field path
  (`parties[2].texts[0]: same text as accounts[1].texts[0]`), never by its
  value. With any error nothing is loaded.
- **One database transaction.** The file's rows are made equal to the file:
  entries are matched by label, so an unchanged entry keeps its id; new ones
  are added, changed ones updated, missing ones removed. Loading the same
  file twice changes nothing.
- **Only file rows.** Rows whose `source` is not `file`, and every decision,
  are never changed or removed. The file may not claim a label or text that
  such a row holds.
- **Output**: counts per table (added, updated, removed, unchanged), the
  number of income sources, and the field paths of texts that match no
  transaction (a likely typo). `--dry-run` checks and counts, saves nothing.
- Decisions are not part of the file yet (D-070).

## Derived tables (migration `0005`)

What the engine works out. Written only by `recompute`; the owner tables are
only read. Deleting every row and running `recompute` gives the same rows
back. RLS is enabled with no policies.

| Table | Key columns | Constraints |
| ----- | ----------- | ----------- |
| `txn_derived` | `transaction_id` (primary key); merchant: `merchant_key`, `merchant_kind`, `merchant_confidence`, `display_name`, `brand_id`, `merchant_reasons` (JSON); owner match: `party_id`, `own_account_id` (ON DELETE SET NULL); role: `role`, `role_rule`, `role_basis` (engine, owner), `role_reasons` (JSON), `duplicate_of` | CHECK (`role` = 'duplicate') = (`duplicate_of` IS NOT NULL) |
| `txn_links` | `kind`, `txn_a`, `txn_b`, `status` (linked, candidate), `rule`, `reason`, `decided_by` (engine, owner) | UNIQUE (`kind`, `txn_a`, `txn_b`); CHECK `txn_a < txn_b` |
| `derive_runs` | `started_at`, `finished_at`, `status`, `trigger` (import, reparse, owner, manual), `versions` (JSON), `counts` (JSON, counts only) | |

- One `txn_derived` row per active transaction. The merchant is the engine's;
  when the transaction's text belongs to an owner party, the party's kind and
  label are stored as `merchant_kind` and `display_name`. The key stays the
  engine's.
- A link is identified by its kind and its two transactions. Its `id`
  changes when the link changes.
- `derive_runs` gets a row only when a run wrote something, so the derived
  tables always match the last row and the engine versions on it.

## Recompute (`python -m app.cli recompute [--dry-run] [--accept-key-changes]`)

Reads the active transactions, the owner tables and the recorded
`duplicate_candidates` pairs, calls the pure `derive()`, and writes only the
rows that differ, in one database transaction (`app/pipeline/recompute.py`).

- A run with nothing to change writes nothing. A changed row is replaced
  (delete, then insert), rows go 1000 to a statement, so a run is eleven
  reads and about five writes whatever the size.
- It runs as the last step of `import-sms`, `reparse` and `owner-load` (not
  on a dry run), and by hand. If it fails after an import, the import stays
  saved, the derived tables stay as they were, the command exits with an
  error, and `recompute` is run again once the cause is fixed.
- **Key-change check.** When the stored rows were made by another merchant
  engine version and a transaction would lose or change its party or own
  account, it stops, writes nothing and exits with code 3. Check the owner
  file, then run it with `--accept-key-changes`.
- Owner data that cannot hold (one text in two places, a decision that does
  not fit) stops it with the engine's message; nothing is written.
- Output is counts only. Any other error prints only the error's type.
- `reconcile-stats` shows the "stored run": the last run, its versions and
  the number of stored rows that differ from a fresh derive (0 right after a
  recompute).

## Invariants I10 to I21

| | Invariant | Test |
| -- | --------- | ---- |
| I10 | One `txn_derived` row and one role per active transaction; none for a superseded one | `test_storage.py::test_i10_*` |
| I11 | Recompute twice: the second run writes nothing | `test_i11_*` |
| I12 | Derived data is a pure function: emptied and recomputed, the rows are the same | `test_i12_*` |
| I13 | Import, reparse and recompute never change an owner table | `test_i13_*` |
| I14 | The owner always wins | `test_i14_*` |
| I15 | A duplicate group counts once | `test_i15_*` (storage and engine) |
| I16 | Totals from stored roles equal the sums over roles of a fresh derive | `test_i16_*` (storage and engine) |
| I17 | A candidate changes no role and no total | `test_reconcile_links.py::test_i17_*` |
| I18 | Roles respect direction | `test_reconcile.py::test_i18_*` |
| I19 | Links are sound | `test_reconcile_links.py::test_i15_i19_*` |
| I20 | Owner decisions survive reparse | `test_i20_*` |
| I21 | Commands print counts, ids and versions only, also on errors | `test_i21_*`, `test_owner_load.py` |

RLS on every app table and no policy anywhere: `tests/test_migration.py`
(Postgres job). Migrations are tested up and down, empty and with data.

## Review, export, totals (owner only)

- `reconcile-review [--list]`: terminal only. Decisions are written with
  source `terminal` (the owner tables have no `review` source; the review is
  the terminal). A link decision replaces an earlier one on the same pair.
- `owner-export <file>`: one JSON file, format `flash-owner-export-1`, every
  owner row. Decisions carry `a`, `b` (ids) and `a_key`, `b_key` (dedupe
  keys); a role decision carries `transaction` and `dedupe_key`. Ids and
  creation times of accounts and parties are not kept; labels are.
- `owner-load <export>`: restores only into empty owner tables, every row
  with its source. Each decision is attached by dedupe key; "mapped to another
  id" counts those whose id changed. A key that is not in the database stops
  the restore: import the messages first.
- `totals --month YYYY-MM`: terminal only, reads `txn_derived` joined to
  `transactions`, refuses when no recompute has run, the versions differ, or
  stored rows differ from a fresh derive.

## Categories and labels (migration `0006`)

Additive. RLS on the three new tables.

| Table or column | What | Constraints |
| --------------- | ---- | ----------- |
| `parties.category` | The owner's default category for the party (slug, null: none); `parties.category_rule_since_utc` (`0025`, D-193: nullable UTC timestamp — when set by `scope: "future"`, rule applies only to `txn_time_utc >= category_rule_since_utc`; `DELETE /rules/{party_id}` clears both) | |
| `owner_categories` | `transaction_id` (primary key), `category`, `decided_at`, `source`: the owner's decision on one transaction | |
| `labels` | `name`, `source`: a label the owner made (D-056) | UNIQUE (`owner_id`, `name`) |
| `txn_labels` | `transaction_id` (primary key), `label_id`, `source` | one label per transaction |
| `txn_derived.category`, `.category_rule`, `.category_basis` | The engine's result, never blank (defaults `uncategorised`, `NONE`, `engine`) | index on `category` |

- A category is a slug; no CHECK, so a new category needs no migration.
- `owner-load`: a party may state `"category"`. One the file does not state
  is left as it is. `owner-export` and the restore cover `categories` and
  `labels`, by dedupe key.
- `recompute` writes the three derived columns and records
  `"categorise"` in `derive_runs.versions`.

| | Invariant | Test |
| -- | --------- | ---- |
| I22 | Exactly one category per active transaction, always from the list | `test_category_storage.py::test_i22_*` |
| I23 | The breakdown adds up to Spent for any range | `test_i23_*` (storage and engine) |
| I24 | Transaction decision beats party default beats engine | `test_i24_*` |
| I25 | Recompute twice changes nothing | `test_i25_*` |
| I26 | Corrections survive reparse | `test_i26_*` |
| I27 | A transaction imported after a merchant correction gets that category | `test_i27_*` |

## People and the label limit (migration `0008`, D-096, D-097)

| Column | What |
| ------ | ---- |
| `parties.display_name` | The owner's name for a person, from the app (30 characters). Shown over the label; the label stays the entry's key |
| `parties.kind` | Also `unsure`: named or joined, no answer yet. The engine's own rules decide its credits and People category |
| `party_texts.created_at`, `.ended_at` | A join that ends (Separate, or a move by Same as) sets `ended_at`; the row is never deleted. Recompute, owner-load and owner-export read active rows only |
| `uq_party_text_active` | Unique index (`owner_id`, `text`) where `ended_at` is null; it replaces the unique constraint `uq_party_text` |
| `labels.name` | 30 characters (was 80) and CHECK `length(name) <= 30` (SQLite holds it too) |

- The upgrade counts labels over 30 characters first and stops with
  "0008 stopped: N label(s) are longer than 30 characters" before changing
  anything. The downgrade deletes ended rows, turns `unsure` into `business`
  and drops the names.
- Reparse keeps transaction ids and recompute matches texts by merchant key,
  so names and joins survive both (D-065).
- `owner-export` writes a party's texts of another source than the party
  under `more_texts` (`{"text", "source"}`) and its app name as
  `display_name`; the restore takes both. Ended rows are not exported (the
  pg_dump backup keeps them).

## Checks and the read trigger (migration `0009`, D-101, D-102)

| Table / column | What |
| -------------- | ---- |
| `txn_checks` | Owner data: the owner's "Looks right" on a generic row. One row per transaction (`transaction_id` primary key), `owner_id`, `checked_at`, `source`. Row level security on, no policies |
| `derive_runs.trigger` | Also `read`: the first read after a deploy recomputed (D-102) |

- The downgrade drops `txn_checks` and records `read` runs as `owner`.
- Generic transactions are ordinary transactions with hint `generic`;
  parser version `generic-1.0.0` on their parse results. Unknown reasons
  `not_a_transaction` and `generic_unsure` (detail: the reason) need no
  migration (`unknown_reason` has no CHECK).
- "Not a payment" is an `owner_roles` row with role `ignored` (D-103).

## Client operations (migration `0007`, D-092)

`client_ops` keeps the final answer of each owner write sent with an
`Idempotency-Key` (`docs/api.md`). One small row per tap, never deleted. Row
level security on, no policies.

| Column | What |
| ------ | ---- |
| `owner_id`, `op_id` | Primary key: the key belongs to its owner |
| `received_at` | UTC |
| `method`, `path` | The request |
| `request_hash` | SHA-256 of method, path and canonical body: the same key on another request is a 422 |
| `status_code`, `response_body` | The answer replayed for the same key (2xx or 4xx; a 5xx is never stored) |
| `completed_at` | UTC; the row commits with the write, so it is never seen in progress |
| `recompute_pending` | The write deferred its recompute (D-094); the next read runs it and clears the mark |

It holds no money, no message text and no counterparty text.

## Devices (migration `0014`, D-122)

A phone that uploads bank SMS. Row level security on, no policies. Rows are
never deleted: a revoked phone keeps its row with `revoked_at`.

| Column | What |
| ------ | ---- |
| `owner_id`, `device_id` | Unique together: the phone's own id (a UUID per install, kept across sign-outs) |
| `name` | "samsung SM-S918B", at most 60 characters |
| `token_hash` | SHA-256 of the device token (unique); the token itself is never stored |
| `created_at`, `last_seen_at`, `revoked_at` | UTC; `last_seen_at` is the last upload |

It holds no message, no money and no counterparty text. Uploads go through
the same store as import-sms: `raw_messages.source` `live_sms`, one
`import_batches` row (source `live_sms`) per upload, the same content hash,
so a message the laptop imported and the phone uploaded is one raw message.

**Statement rows keep their id (D-126).** An SMS that merges into a
transaction first read from the bank statement (`statement-import`), by its
reference or by the same amount and day (`store.statement_twin`), replaces
that transaction's fields with its own words but keeps the transaction's id,
so the owner's category, label, role and check on it stay. A later reparse of
the SMS updates the same transaction in place. Tested on both routes (phone
and laptop) and after a reparse (`tests/test_devices.py`).

## Users, invites and deleting an account (migration `0015`, D-128 to D-131)

RLS on, no policies, on all three.

| Table | Columns |
| ----- | ------- |
| `app_users` | `auth_uid` (primary key: the Supabase user id), `owner_id` (unique), `role` (admin, member), `email`, `created_at`, `last_seen_at` (10-minute steps) |
| `invites` | `code_hash` (SHA-256, unique; the code is never stored), `created_by` and `used_by` (owner ids), `created_at`, `expires_at` (7 days), `used_at`, `revoked_at` |
| `auth_deletions` | `auth_uid`, `requested_at`, `attempts`, `last_error` (an error type): logins of deleted accounts still to delete in Supabase |

**Delete my account** is the one place rows of owner and derived data are
deleted (D-131). `app/pipeline/account.py` takes the tables from the models,
children first, and deletes in one transaction: every table with `owner_id`;
`parse_results`, `transaction_sources` and `duplicate_candidates` through the
owner's raw messages and transactions; the invites the owner used or made;
the `app_users` row. `heartbeat` and `auth_deletions` hold no one's data. A
new table with none of these shapes stops the deletion, and
`tests/test_users.py` checks every table of the models and that no row of the
owner is left while the other user's rows are untouched.

## Login and the API (D-078)

No migration. Settings: `SUPABASE_URL`, `AUTH_USERS` (`"<sub>:<owner_id>"`,
comma-separated). API writes are owner rows with source `app`
(`app/pipeline/owner_actions.py`), committed in one transaction with their
recompute. `recompute()` takes `owner_lock()`: a per-owner lock in the
process, and `pg_advisory_xact_lock` on Postgres. Routes: `docs/api.md`.


5B-2: `raw_messages.origin` (`0017`, D-139), nullable: `inbox` or `live` for a phone upload, null for every other source and every older row.


---

## UpgradePhase 1 Schema & 3-Tier Deduplication (`0020`, D-159, D-160)

- **`ingest_events` (`0020`, RLS on, deleted with account):** Stores structured on-device event metadata with **no raw SMS body column**: `owner_id`, `client_event_hash` (unique per owner via `uq_ingest_event_owner_hash`), `source` (`sms | notification | manual`), `origin` (`live | inbox`), `parser_version`, `received_at`, `transaction_id` (FK → `transactions.id`), `created_at`.
- **`transactions.utr_norm` (`0020`, backfilled in `0021`, indexed via `ix_txn_owner_utr`):** Stores the canonical globally unique UTR/RRN (12-digit UPI/IMPS RRN or 16–22 char NEFT/RTGS UTR; null for short card auth codes and mandate IDs). Migration `0021` safely backfills pre-Phase-1 rows without breaking existing duplicates, and `_find_legacy_or_utr_match()` matches legacy `ref`-keyed and `raw_messages`-backed SMS rows before creating new structured transactions (D-169).
- **3-Tier Deduplication:**
  1. **Tier 1 (Bank-agnostic UTR key):** `sha256("utr", direction, amount_paise, utr_norm)` — merges SMS + notification alerts even when bank labels differ while keeping opposite-direction legs distinct for self-transfer/reversal reconciliation.
  2. **Tier 2 (Event-scoped key for ref-less events):** `sha256("evt", source, client_event_hash)` — preserves multiple legitimate identical payments within the same minute via on-device occurrence indices (`0`, `1`, ...).
  3. **Tier 3 (±2 h / same IST calendar day cross-source upgrade window, D-163, D-164):** Compares parsed in-body `txn_time_utc` (preferred over SMS `received_at`) and matches ref-less notification ↔ delayed SMS on `(owner_id, direction, amount_paise)` + compatible payee (including VPA-only SMS ↔ human-name notification) when exactly one unlinked opposite-source match exists within ±2 hours OR on the same IST calendar day when either side has `time_inferred=True`. SMS wins for `bank`, `account_last4`, and `utr_norm`, while `merge_counterparty()` preserves both the notification's clean human name and the SMS's VPA metadata (`"<Name> <vpa>"`); >1 match writes `DuplicateCandidate(rule="cross_source_2h")`.
- **Manual entries & Own Accounts (D-166):** Manual transactions (`POST /api/v1/transactions`) write `transactions` (`bank="MANUAL"`, `hints=["manual"]`) + `ingest_events(source="manual")`; deletes mark `status="superseded"`. Own bank accounts & credit cards created in-app write `own_accounts` + `own_identifiers(kind="last4")` with `source="app"` (leaving `source="file"` rows immutable).
- **Single-Player Bill Splits (`0022`, D-173, RLS on, deleted with account):**
  - `owner_settings.upi_vpa`: nullable lowercase VPA (`name@handle`) for WhatsApp `/pay` settlement links.
  - `splits`: `owner_id`, `transaction_id` (unique per owner, `ON DELETE CASCADE`), `mode` (`equal | itemized`), `total_paise`, `owner_share_paise`, `note`, timestamps.
  - `split_shares`: `owner_id`, `split_id` (`ON DELETE CASCADE`), `party_id` (nullable FK `ON DELETE SET NULL`), `participant_name`, `share_paise`, `settled_paise`, `settled_txn_id` (nullable FK `ON DELETE SET NULL`), `status` (`pending | partial | settled`), timestamps.
- **Bills, Return-Window & Warranty Vault (`0023` + `0024`, D-179, D-183, RLS on, deleted with account):**
  - `attachments`: `owner_id`, `transaction_id` (`ON DELETE CASCADE`), nullable `local_ref_key` (`String(80)` — on-device UUID mapped in Android SQLite DB v10 `local_bill_refs` to MediaStore Gallery `Pictures/Flash Bills` or app-private `filesDir/bills/`), nullable `line_items_json` (`TEXT` JSON array of `{name, qty, amount_paise}`), nullable legacy `storage_path`, `mime_type` (`image/jpeg | image/png | image/webp | application/pdf`), `size_bytes` (`<= 5,242,880`), `label`, `merchant_note`, `return_until_date` (`DATE`), `warranty_until_date` (`DATE`), timestamps. Account deletion (`account.py`) deletes DB rows (and any legacy storage objects); bill photos live exclusively on the user's phone.
