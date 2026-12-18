package app.flashexpense.android

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import app.flashexpense.android.parser.CachedReminder
import app.flashexpense.android.parser.MoneyAndTime
import app.flashexpense.android.parser.ParsedEvent
import java.util.UUID

/**
 * On-device structured event queue (DB version 4). ZERO raw SMS bodies are stored here.
 *
 * Tables:
 * - `ready_events`: parsed structured transactions awaiting POST /api/v1/ingest/transactions;
 *   optionally carries `quick_action` if the user tapped a notification button before upload.
 * - `uploaded_events`: permanent hash ledger (`event_hash` PK) so 3/6/12-month historical
 *   rescans and delayed carrier SMS redeliveries never re-upload already-ingested SMS.
 * - `seen_inbox_ids`: local Telephony `_id` set so 10-min overlap rescans and "Scan history
 *   again" never re-count an already-processed inbox row in `recent_sms`.
 * - `recent_sms`: local-only SHA-256 hashes of normalised SMS bodies (30-day rolling window)
 *   for live vs inbox reconciliation within ±10 min and occurrence indexing for repeated ₹50 SMS.
 * - `pending_actions`: durable queue of one-tap notification actions (`payback_yes` /
 *   `payback_no`) when the event was already uploaded (sent to POST /api/v1/ingest/actions).
 * - `merchant_cache`: compact local map of learned merchant/VPA display names and categories
 *   synced from the web snapshot for instant offline notifications.
 * - `events`: last 100 diagnostic status entries (codes & counts only).
 */
class SmsQueue(context: Context) : SQLiteOpenHelper(context, "flash_queue.db", null, 10) {
    data class Event(val atMs: Long, val type: String, val detail: String)
    data class RecentAlert(
        val notifId: Int,
        val direction: String,
        val amountPaise: Long,
        val source: String,
        val eventHash: String,
        val counterpartyRaw: String?,
        val atMs: Long,
        val paired: Boolean = false,
    )

    data class LocalBillRef(
        val localRefKey: String,
        val galleryUri: String,
        val displayName: String,
        val mimeType: String,
        val savedToGallery: Boolean,
        val createdAt: Long,
    )

    override fun onCreate(db: SQLiteDatabase) {
        createV3(db)
        createV9Reminders(db)
        createV10LocalBills(db)
    }

    private fun createV3(db: SQLiteDatabase) {
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS ready_events (" +
                "client_event_hash TEXT PRIMARY KEY, " +
                "source TEXT NOT NULL, " +
                "origin TEXT NOT NULL, " +
                "bank TEXT NOT NULL, " +
                "template_id TEXT NOT NULL, " +
                "parser_version TEXT NOT NULL, " +
                "type TEXT NOT NULL, " +
                "direction TEXT NOT NULL, " +
                "amount_paise INTEGER NOT NULL, " +
                "currency TEXT NOT NULL, " +
                "account_last4 TEXT, " +
                "channel TEXT, " +
                "counterparty_raw TEXT, " +
                "reference TEXT, " +
                "utr_norm TEXT, " +
                "balance_paise INTEGER, " +
                "txn_time_utc TEXT NOT NULL, " +
                "time_inferred INTEGER NOT NULL, " +
                "received_at_utc TEXT NOT NULL, " +
                "received_ms INTEGER NOT NULL, " +
                "hints TEXT NOT NULL DEFAULT '', " +
                "quick_action TEXT, " +
                "quick_category TEXT, " +
                "quick_scope TEXT, " +
                "notify INTEGER NOT NULL DEFAULT 0)",
        )
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS uploaded_events (" +
                "event_hash TEXT PRIMARY KEY, " +
                "event_ms INTEGER NOT NULL)",
        )
        db.execSQL("CREATE TABLE IF NOT EXISTS seen_inbox_ids (msg_id TEXT PRIMARY KEY)")
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS recent_sms (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
                "sender_core TEXT NOT NULL, " +
                "body_hash TEXT NOT NULL, " +
                "origin TEXT NOT NULL, " +
                "event_ms INTEGER NOT NULL, " +
                "occ_index INTEGER NOT NULL)",
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS ix_recent_sms_lookup ON recent_sms (sender_core, body_hash, event_ms)")
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS pending_actions (" +
                "op_id TEXT PRIMARY KEY, " +
                "client_event_hash TEXT NOT NULL, " +
                "action TEXT NOT NULL, " +
                "category TEXT, " +
                "scope TEXT, " +
                "created_ms INTEGER NOT NULL)",
        )
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS merchant_cache (" +
                "lookup_key TEXT PRIMARY KEY, " +
                "display_name TEXT NOT NULL, " +
                "category_slug TEXT, " +
                "category_name TEXT)",
        )
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS events (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
                "at_ms INTEGER NOT NULL, " +
                "type TEXT NOT NULL, " +
                "detail TEXT NOT NULL)",
        )
        createV5Extras(db)
    }

    private fun createV5Extras(db: SQLiteDatabase) {
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS seen_notif_keys (" +
                "fingerprint TEXT PRIMARY KEY, " +
                "at_ms INTEGER NOT NULL)",
        )
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS recent_alerts (" +
                "notif_id INTEGER PRIMARY KEY, " +
                "direction TEXT NOT NULL, " +
                "amount_paise INTEGER NOT NULL, " +
                "source TEXT NOT NULL, " +
                "event_hash TEXT NOT NULL, " +
                "counterparty_raw TEXT, " +
                "at_ms INTEGER NOT NULL, " +
                "paired INTEGER NOT NULL DEFAULT 0)",
        )
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS recent_notifs (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
                "app_code TEXT NOT NULL, " +
                "sbn_key TEXT NOT NULL, " +
                "body_hash TEXT NOT NULL, " +
                "post_time_ms INTEGER NOT NULL, " +
                "notif_when_ms INTEGER NOT NULL DEFAULT 0, " +
                "ist_day TEXT NOT NULL, " +
                "occ_index INTEGER NOT NULL)",
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS ix_recent_notifs_day ON recent_notifs (app_code, body_hash, ist_day)")
        db.execSQL("CREATE INDEX IF NOT EXISTS ix_recent_notifs_key ON recent_notifs (app_code, sbn_key, body_hash)")
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS category_cache (" +
                "slug TEXT PRIMARY KEY, " +
                "name TEXT NOT NULL, " +
                "sort_order INTEGER NOT NULL DEFAULT 0)",
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 3) {
            // Drop legacy raw-SMS tables so zero raw SMS bodies remain on-device.
            db.execSQL("DROP TABLE IF EXISTS ready")
            db.execSQL("DROP TABLE IF EXISTS awaiting")
            db.execSQL("DROP TABLE IF EXISTS seen")
            createV3(db)
        } else {
            if (oldVersion < 4) {
                db.execSQL("CREATE TABLE IF NOT EXISTS seen_inbox_ids (msg_id TEXT PRIMARY KEY)")
            }
            if (oldVersion < 5) {
                createV5Extras(db)
            }
            if (oldVersion < 6) {
                runCatching { db.execSQL("ALTER TABLE ready_events ADD COLUMN quick_category TEXT") }
                runCatching { db.execSQL("ALTER TABLE ready_events ADD COLUMN quick_scope TEXT") }
                runCatching { db.execSQL("ALTER TABLE pending_actions ADD COLUMN category TEXT") }
                runCatching { db.execSQL("ALTER TABLE pending_actions ADD COLUMN scope TEXT") }
            }
            if (oldVersion < 7) {
                runCatching { db.execSQL("ALTER TABLE recent_alerts ADD COLUMN paired INTEGER NOT NULL DEFAULT 0") }
                db.execSQL(
                    "CREATE TABLE IF NOT EXISTS recent_notifs (" +
                        "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
                        "app_code TEXT NOT NULL, " +
                        "sbn_key TEXT NOT NULL, " +
                        "body_hash TEXT NOT NULL, " +
                        "post_time_ms INTEGER NOT NULL, " +
                        "notif_when_ms INTEGER NOT NULL DEFAULT 0, " +
                        "ist_day TEXT NOT NULL, " +
                        "occ_index INTEGER NOT NULL)",
                )
                db.execSQL("CREATE INDEX IF NOT EXISTS ix_recent_notifs_day ON recent_notifs (app_code, body_hash, ist_day)")
                db.execSQL("CREATE INDEX IF NOT EXISTS ix_recent_notifs_key ON recent_notifs (app_code, sbn_key, body_hash)")
            }
            if (oldVersion < 8) {
                runCatching {
                    db.execSQL("ALTER TABLE recent_notifs ADD COLUMN notif_when_ms INTEGER NOT NULL DEFAULT 0")
                }
            }
            if (oldVersion < 9) {
                createV9Reminders(db)
            }
            if (oldVersion < 10) {
                createV10LocalBills(db)
            }
        }
    }

    private fun createV10LocalBills(db: SQLiteDatabase) {
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS local_bill_refs (" +
                "local_ref_key TEXT PRIMARY KEY, " +
                "gallery_uri TEXT NOT NULL, " +
                "display_name TEXT NOT NULL, " +
                "mime_type TEXT NOT NULL, " +
                "saved_to_gallery INTEGER NOT NULL DEFAULT 1, " +
                "created_at INTEGER NOT NULL)",
        )
    }

    private fun createV9Reminders(db: SQLiteDatabase) {
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS attachment_reminders (" +
                "attachment_id INTEGER PRIMARY KEY, " +
                "label TEXT NOT NULL, " +
                "merchant TEXT NOT NULL, " +
                "return_until TEXT, " +
                "warranty_until TEXT, " +
                "notified_return INTEGER NOT NULL DEFAULT 0, " +
                "notified_warranty INTEGER NOT NULL DEFAULT 0)",
        )
    }

    /**
     * Reconcile live vs inbox copy on-device using only SHA-256 hashes (no raw SMS stored),
     * skip already-uploaded events permanently, and enqueue the structured event if new.
     * Returns the enqueued QueuedEvent, or null if twin/already uploaded/already queued.
     */
    fun enqueueParsedSms(
        senderCore: String,
        body: String,
        parsed: ParsedEvent,
        receivedMs: Long,
        origin: String,
        notify: Boolean,
        nowMs: Long = System.currentTimeMillis(),
        inboxMsgId: String? = null,
    ): QueuedEvent? {
        if (!parsed.isMoney) return null
        val bHash = MoneyAndTime.bodyHash(body)
        val db = writableDatabase
        db.beginTransaction()
        try {
            if (inboxMsgId != null) {
                val seenInbox = db.rawQuery("SELECT 1 FROM seen_inbox_ids WHERE msg_id = ?", arrayOf(inboxMsgId))
                    .use { it.moveToFirst() }
                if (seenInbox) {
                    db.setTransactionSuccessful()
                    return null
                }
                db.insertWithOnConflict(
                    "seen_inbox_ids",
                    null,
                    ContentValues().apply { put("msg_id", inboxMsgId) },
                    SQLiteDatabase.CONFLICT_IGNORE,
                )
            }
            val origins = ArrayList<String>()
            db.rawQuery(
                "SELECT origin FROM recent_sms WHERE sender_core = ? AND body_hash = ? AND event_ms BETWEEN ? AND ?",
                arrayOf(senderCore, bHash, (receivedMs - Wire.MATCH_MS).toString(), (receivedMs + Wire.MATCH_MS).toString()),
            ).use { c ->
                while (c.moveToNext()) origins.add(c.getString(0))
            }
            val decision = EventDedup.classify(origins, origin)
            db.insert(
                "recent_sms",
                null,
                ContentValues().apply {
                    put("sender_core", senderCore)
                    put("body_hash", bHash)
                    put("origin", origin)
                    put("event_ms", receivedMs)
                    put("occ_index", decision.occIndex)
                },
            )
            db.delete("recent_sms", "event_ms < ?", arrayOf((nowMs - RECENT_MS).toString()))
            if (decision.isTwin) {
                db.setTransactionSuccessful()
                return null
            }
            val istDay = EventDedup.eventIstDay(parsed.txnTimeUtc, parsed.timeInferred, receivedMs)
            val eventHash = EventDedup.eventHash(senderCore, bHash, receivedMs, decision.occIndex, istDay)
            val alreadyUploaded = db.rawQuery("SELECT 1 FROM uploaded_events WHERE event_hash = ?", arrayOf(eventHash))
                .use { it.moveToFirst() }
            if (alreadyUploaded) {
                db.setTransactionSuccessful()
                return null
            }
            val queued = QueuedEvent.fromParsed(eventHash, parsed, receivedMs, origin, source = "sms", notify = notify)
            val inserted = db.insertWithOnConflict("ready_events", null, toValues(queued), SQLiteDatabase.CONFLICT_IGNORE) != -1L
            db.setTransactionSuccessful()
            return if (inserted) queued else null
        } finally {
            db.endTransaction()
        }
    }

    /**
     * Separate true Samsung/OEM notification re-posts from distinct identical payments (D-170):
     * - Re-post: same `(app_code, sbn_key, body_hash)` with identical `post_time_ms` OR identical
     *   `notification.when` (>0). Never suppresses a 2nd payment arriving 2-5s later.
     * - New payment: different `sbn_key`, or new `post_time_ms` + new `notif_when_ms` -> assigned
     *   incremented `occIndex` (0, 1, 2...) across the IST day so each gets a unique `client_event_hash`.
     */
    fun enqueueParsedNotification(
        packageName: String,
        sbnKey: String,
        combinedText: String,
        parsed: ParsedEvent,
        postTimeMs: Long,
        nowMs: Long = System.currentTimeMillis(),
        notifWhenMs: Long = 0L,
    ): QueuedEvent? {
        if (!parsed.isMoney) return null
        val textHash = MoneyAndTime.bodyHash(combinedText)
        val istDay = MoneyAndTime.istDay(postTimeMs)
        val fp = EventDedup.notifFingerprint(packageName, sbnKey, postTimeMs, textHash)
        val db = writableDatabase
        db.beginTransaction()
        try {
            val seenFp = db.rawQuery("SELECT 1 FROM seen_notif_keys WHERE fingerprint = ?", arrayOf(fp))
                .use { it.moveToFirst() }
            if (seenFp) {
                db.setTransactionSuccessful()
                return null
            }
            val sameKeySeen = ArrayList<Pair<Long, Long>>()
            db.rawQuery(
                "SELECT post_time_ms, notif_when_ms FROM recent_notifs WHERE app_code = ? AND sbn_key = ? AND body_hash = ?",
                arrayOf(parsed.bank, sbnKey, textHash),
            ).use { c ->
                while (c.moveToNext()) sameKeySeen.add(c.getLong(0) to c.getLong(1))
            }
            if (EventDedup.isNotifRepost(sameKeySeen, postTimeMs, notifWhenMs)) {
                db.setTransactionSuccessful()
                return null
            }

            db.insertWithOnConflict(
                "seen_notif_keys",
                null,
                ContentValues().apply {
                    put("fingerprint", fp)
                    put("at_ms", postTimeMs)
                },
                SQLiteDatabase.CONFLICT_IGNORE,
            )
            db.delete("seen_notif_keys", "at_ms < ?", arrayOf((nowMs - RECENT_MS).toString()))

            // Count distinct occurrences of identical notification text across this IST day
            // so two identical ₹1 payments (even 2s or 20 min apart) get occIndex 0, 1, 2...
            val occIndex = db.rawQuery(
                "SELECT COUNT(*) FROM recent_notifs WHERE app_code = ? AND body_hash = ? AND ist_day = ?",
                arrayOf(parsed.bank, textHash, istDay),
            ).use { c -> if (c.moveToFirst()) c.getInt(0) else 0 }

            db.insert(
                "recent_notifs",
                null,
                ContentValues().apply {
                    put("app_code", parsed.bank)
                    put("sbn_key", sbnKey)
                    put("body_hash", textHash)
                    put("post_time_ms", postTimeMs)
                    put("notif_when_ms", notifWhenMs)
                    put("ist_day", istDay)
                    put("occ_index", occIndex)
                },
            )
            db.delete("recent_notifs", "post_time_ms < ?", arrayOf((nowMs - RECENT_MS).toString()))

            val eventHash = EventDedup.notifEventHash(
                appCode = parsed.bank,
                direction = parsed.direction ?: "debit",
                amountPaise = parsed.amountPaise ?: 0L,
                normTextHash = textHash,
                postTimeMs = postTimeMs,
                occIndex = occIndex,
            )
            val alreadyUploaded = db.rawQuery("SELECT 1 FROM uploaded_events WHERE event_hash = ?", arrayOf(eventHash))
                .use { it.moveToFirst() }
            if (alreadyUploaded) {
                db.setTransactionSuccessful()
                return null
            }
            val queued = QueuedEvent.fromParsed(
                eventHash = eventHash,
                parsed = parsed,
                receivedMs = postTimeMs,
                origin = "live",
                source = "notification",
                notify = true,
            )
            val inserted = db.insertWithOnConflict("ready_events", null, toValues(queued), SQLiteDatabase.CONFLICT_IGNORE) != -1L
            db.setTransactionSuccessful()
            return if (inserted) queued else null
        } finally {
            db.endTransaction()
        }
    }

    /** Find the newest UNPAIRED opposite-source local alert for the same (direction, amount) within <=2 min. */
    fun findCrossSourceAlert(
        direction: String,
        amountPaise: Long,
        source: String,
        nowMs: Long = System.currentTimeMillis(),
    ): RecentAlert? {
        val lo = nowMs - CROSS_ALERT_WINDOW_MS
        return readableDatabase.rawQuery(
            "SELECT notif_id, direction, amount_paise, source, event_hash, counterparty_raw, at_ms, paired " +
                "FROM recent_alerts WHERE direction = ? AND amount_paise = ? AND source != ? AND paired = 0 AND at_ms >= ? " +
                "ORDER BY at_ms DESC LIMIT 1",
            arrayOf(direction, amountPaise.toString(), source, lo.toString()),
        ).use { c ->
            if (c.moveToFirst()) {
                RecentAlert(
                    notifId = c.getInt(0),
                    direction = c.getString(1),
                    amountPaise = c.getLong(2),
                    source = c.getString(3),
                    eventHash = c.getString(4),
                    counterpartyRaw = c.getString(5),
                    atMs = c.getLong(6),
                    paired = c.getInt(7) == 1,
                )
            } else {
                null
            }
        }
    }

    fun recordAlert(
        notifId: Int,
        direction: String,
        amountPaise: Long,
        source: String,
        eventHash: String,
        counterpartyRaw: String?,
        atMs: Long = System.currentTimeMillis(),
        paired: Boolean = false,
    ) {
        val db = writableDatabase
        db.insertWithOnConflict(
            "recent_alerts",
            null,
            ContentValues().apply {
                put("notif_id", notifId)
                put("direction", direction)
                put("amount_paise", amountPaise)
                put("source", source)
                put("event_hash", eventHash)
                put("counterparty_raw", counterpartyRaw)
                put("at_ms", atMs)
                put("paired", if (paired) 1 else 0)
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
        db.delete("recent_alerts", "at_ms < ?", arrayOf((atMs - 24 * 60 * 60_000L).toString()))
    }

    /** Direct insert for already-constructed structured events (tests / future notification listener). */
    fun addReadyEvents(rows: List<QueuedEvent>): Int {
        if (rows.isEmpty()) return 0
        val db = writableDatabase
        var added = 0
        db.beginTransaction()
        try {
            for (r in rows) {
                val uploaded = db.rawQuery("SELECT 1 FROM uploaded_events WHERE event_hash = ?", arrayOf(r.clientEventHash))
                    .use { it.moveToFirst() }
                if (uploaded) continue
                if (db.insertWithOnConflict("ready_events", null, toValues(r), SQLiteDatabase.CONFLICT_IGNORE) != -1L) {
                    added++
                }
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        return added
    }

    fun nextBatch(limit: Int = Wire.BATCH): List<QueuedEvent> =
        readableDatabase.rawQuery(
            "SELECT client_event_hash, source, origin, bank, template_id, parser_version, type, direction, " +
                "amount_paise, currency, account_last4, channel, counterparty_raw, reference, utr_norm, " +
                "balance_paise, txn_time_utc, time_inferred, received_at_utc, received_ms, hints, " +
                "quick_action, quick_category, quick_scope, notify " +
                "FROM ready_events ORDER BY received_ms, client_event_hash LIMIT $limit",
            null,
        ).use { c ->
            val out = ArrayList<QueuedEvent>()
            while (c.moveToNext()) {
                val hintsRaw = c.getString(20) ?: ""
                out.add(
                    QueuedEvent(
                        clientEventHash = c.getString(0),
                        source = c.getString(1),
                        origin = c.getString(2),
                        bank = c.getString(3),
                        templateId = c.getString(4),
                        parserVersion = c.getString(5),
                        type = c.getString(6),
                        direction = c.getString(7),
                        amountPaise = c.getLong(8),
                        currency = c.getString(9),
                        accountLast4 = c.getString(10),
                        channel = c.getString(11),
                        counterpartyRaw = c.getString(12),
                        reference = c.getString(13),
                        utrNorm = c.getString(14),
                        balancePaise = if (c.isNull(15)) null else c.getLong(15),
                        txnTimeUtc = c.getString(16),
                        timeInferred = c.getInt(17) == 1,
                        receivedAtUtc = c.getString(18),
                        receivedMs = c.getLong(19),
                        hints = if (hintsRaw.isEmpty()) emptyList() else hintsRaw.split(","),
                        quickAction = c.getString(21),
                        quickCategory = c.getString(22),
                        quickScope = c.getString(23),
                        notify = c.getInt(24) == 1,
                    ),
                )
            }
            out
        }

    /**
     * Mark uploaded events permanently so historical rescans never re-upload them.
     *
     * Race guard (D-177): if the user tapped a notification quick action ("Paid back",
     * "Transfer", "Categorise", "Ignore") while this batch's HTTP POST was in flight, the action
     * was written to `ready_events` AFTER `nextBatch()` read the row with `quick_action = null`.
     * Promote any unsent quick action atomically into `pending_actions` before deleting the row
     * so `Sync.drainActions()` immediately sends it in the same sync cycle!
     */
    fun markUploaded(rows: List<QueuedEvent>, nowMs: Long = System.currentTimeMillis()) {
        if (rows.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (r in rows) {
                var curAction: String? = null
                var curCategory: String? = null
                var curScope: String? = null
                db.rawQuery(
                    "SELECT quick_action, quick_category, quick_scope FROM ready_events WHERE client_event_hash = ? LIMIT 1",
                    arrayOf(r.clientEventHash),
                ).use { c ->
                    if (c.moveToFirst()) {
                        curAction = c.getString(0)
                        curCategory = c.getString(1)
                        curScope = c.getString(2)
                    }
                }
                if (Wire.shouldPromoteQuickAction(r, curAction, curCategory, curScope)) {
                    db.insertWithOnConflict(
                        "pending_actions",
                        null,
                        ContentValues().apply {
                            put("op_id", UUID.randomUUID().toString())
                            put("client_event_hash", r.clientEventHash)
                            put("action", curAction)
                            put("category", curCategory)
                            put("scope", curScope)
                            put("created_ms", nowMs)
                        },
                        SQLiteDatabase.CONFLICT_REPLACE,
                    )
                }
                db.delete("ready_events", "client_event_hash = ?", arrayOf(r.clientEventHash))
                db.insertWithOnConflict(
                    "uploaded_events",
                    null,
                    ContentValues().apply {
                        put("event_hash", r.clientEventHash)
                        put("event_ms", r.receivedMs)
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun hasReadyEvent(clientEventHash: String): Boolean =
        readableDatabase.rawQuery(
            "SELECT 1 FROM ready_events WHERE client_event_hash = ? LIMIT 1",
            arrayOf(clientEventHash),
        ).use { it.moveToFirst() }

    /**
     * Record a one-tap notification action (Milestone 3) without waking the WebView:
     * - If the event is still in `ready_events`, attach `quick_action` directly so
     *   POST /api/v1/ingest/transactions applies it atomically on upload.
     * - Otherwise enqueue into `pending_actions` for POST /api/v1/ingest/actions.
     */
    fun recordQuickAction(
        clientEventHash: String,
        action: String,
        nowMs: Long = System.currentTimeMillis(),
        category: String? = null,
        scope: String? = null,
    ): Boolean {
        val db = writableDatabase
        db.beginTransaction()
        try {
            val updated = db.update(
                "ready_events",
                ContentValues().apply {
                    put("quick_action", action)
                    put("quick_category", category)
                    put("quick_scope", scope)
                },
                "client_event_hash = ?",
                arrayOf(clientEventHash),
            )
            if (updated == 0) {
                db.insertWithOnConflict(
                    "pending_actions",
                    null,
                    ContentValues().apply {
                        put("op_id", UUID.randomUUID().toString())
                        put("client_event_hash", clientEventHash)
                        put("action", action)
                        put("category", category)
                        put("scope", scope)
                        put("created_ms", nowMs)
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }
            db.setTransactionSuccessful()
            return updated > 0
        } finally {
            db.endTransaction()
        }
    }

    fun pendingActions(limit: Int = 50): List<QueuedAction> =
        readableDatabase.rawQuery(
            "SELECT op_id, client_event_hash, action, created_ms, category, scope FROM pending_actions ORDER BY created_ms LIMIT $limit",
            null,
        ).use { c ->
            val out = ArrayList<QueuedAction>()
            while (c.moveToNext()) {
                out.add(
                    QueuedAction(
                        opId = c.getString(0),
                        clientEventHash = c.getString(1),
                        action = c.getString(2),
                        createdMs = c.getLong(3),
                        category = c.getString(4),
                        scope = c.getString(5),
                    ),
                )
            }
            out
        }

    fun removeAction(opId: String) {
        writableDatabase.delete("pending_actions", "op_id = ?", arrayOf(opId))
    }

    fun replaceMerchantCache(entries: List<CachedMerchant>) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            db.execSQL("DELETE FROM merchant_cache")
            for (e in entries) {
                db.insertWithOnConflict(
                    "merchant_cache",
                    null,
                    ContentValues().apply {
                        put("lookup_key", e.lookupKey.lowercase())
                        put("display_name", e.displayName)
                        put("category_slug", e.categorySlug)
                        put("category_name", e.categoryName)
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun upsertMerchantCategory(
        counterpartyRaw: String?,
        displayName: String?,
        categorySlug: String,
        categoryName: String,
    ) {
        val raw = counterpartyRaw?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: return
        val name = displayName?.takeIf { it.isNotBlank() } ?: raw
        val keys = LinkedHashSet<String>()
        keys.add(raw)
        val vpa = Regex("[\\w.*-]+@[a-z0-9.-]+").find(raw)?.value
        if (vpa != null) {
            keys.add(vpa)
            keys.add("vpa:$vpa")
        }
        val cleaned = raw.replace(Regex("[^a-z0-9]+"), " ").trim()
        if (cleaned.isNotEmpty()) {
            keys.add(cleaned)
            keys.add("name:$cleaned")
        }
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (k in keys) {
                db.insertWithOnConflict(
                    "merchant_cache",
                    null,
                    ContentValues().apply {
                        put("lookup_key", k)
                        put("display_name", name)
                        put("category_slug", categorySlug)
                        put("category_name", categoryName)
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun replaceCategoryCache(items: List<CachedCategory>) {
        if (items.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            db.execSQL("DELETE FROM category_cache")
            items.forEachIndexed { idx, cat ->
                db.insertWithOnConflict(
                    "category_cache",
                    null,
                    ContentValues().apply {
                        put("slug", cat.slug)
                        put("name", cat.name)
                        put("sort_order", idx)
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun categories(): List<CachedCategory> =
        readableDatabase.rawQuery(
            "SELECT slug, name FROM category_cache ORDER BY sort_order, name",
            null,
        ).use { c ->
            val out = ArrayList<CachedCategory>()
            while (c.moveToNext()) out.add(CachedCategory(c.getString(0), c.getString(1)))
            if (out.isEmpty()) Wire.DEFAULT_CATEGORIES else out
        }

    fun lookupMerchant(counterpartyRaw: String?): CachedMerchant? {
        val raw = counterpartyRaw?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
        val keys = LinkedHashSet<String>()
        keys.add(raw)
        val vpa = Regex("[\\w.*-]+@[a-z0-9.-]+").find(raw)?.value
        if (vpa != null) {
            keys.add(vpa)
            keys.add("vpa:$vpa")
        }
        val cleaned = raw.replace(Regex("[^a-z0-9]+"), " ").trim()
        if (cleaned.isNotEmpty()) {
            keys.add(cleaned)
            keys.add("name:$cleaned")
        }
        for (k in keys) {
            readableDatabase.rawQuery(
                "SELECT lookup_key, display_name, category_slug, category_name FROM merchant_cache WHERE lookup_key = ?",
                arrayOf(k),
            ).use { c ->
                if (c.moveToFirst()) {
                    return CachedMerchant(c.getString(0), c.getString(1), c.getString(2), c.getString(3))
                }
            }
        }
        return null
    }

    /** (ready_events, pending_actions) counts for status UI. */
    fun counts(): Pair<Int, Int> = readableDatabase.rawQuery(
        "SELECT (SELECT COUNT(*) FROM ready_events), (SELECT COUNT(*) FROM pending_actions)",
        null,
    ).use { c -> if (c.moveToFirst()) c.getInt(0) to c.getInt(1) else 0 to 0 }

    fun uploadedCount(): Int = readableDatabase.rawQuery("SELECT COUNT(*) FROM uploaded_events", null)
        .use { c -> if (c.moveToFirst()) c.getInt(0) else 0 }

    fun log(type: String, detail: String = "", nowMs: Long = System.currentTimeMillis()) {
        val db = writableDatabase
        db.insert("events", null, ContentValues().apply { put("at_ms", nowMs); put("type", type); put("detail", detail.take(120)) })
        db.execSQL("DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT $EVENTS)")
    }

    fun events(): List<Event> =
        readableDatabase.rawQuery("SELECT at_ms, type, detail FROM events ORDER BY id DESC LIMIT $EVENTS", null).use { c ->
            generateSequence { if (c.moveToNext()) Event(c.getLong(0), c.getString(1), c.getString(2)) else null }.toList()
        }

    fun clear() {
        writableDatabase.apply {
            execSQL("DELETE FROM ready_events")
            execSQL("DELETE FROM uploaded_events")
            execSQL("DELETE FROM seen_inbox_ids")
            execSQL("DELETE FROM seen_notif_keys")
            execSQL("DELETE FROM recent_notifs")
            execSQL("DELETE FROM recent_alerts")
            execSQL("DELETE FROM recent_sms")
            execSQL("DELETE FROM pending_actions")
            execSQL("DELETE FROM merchant_cache")
            execSQL("DELETE FROM category_cache")
            execSQL("DELETE FROM attachment_reminders")
            execSQL("DELETE FROM events")
        }
    }

    /** Sync lightweight attachment return/warranty dates locally, preserving already-notified flags. */
    fun replaceAttachmentReminders(items: List<CachedReminder>) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            val prev = HashMap<Long, Pair<Boolean, Boolean>>()
            db.rawQuery(
                "SELECT attachment_id, notified_return, notified_warranty FROM attachment_reminders",
                null,
            ).use { c ->
                while (c.moveToNext()) {
                    prev[c.getLong(0)] = (c.getInt(1) == 1) to (c.getInt(2) == 1)
                }
            }
            db.execSQL("DELETE FROM attachment_reminders")
            for (item in items) {
                val (nr, nw) = prev[item.attachmentId] ?: (false to false)
                db.insertWithOnConflict(
                    "attachment_reminders",
                    null,
                    ContentValues().apply {
                        put("attachment_id", item.attachmentId)
                        put("label", item.label)
                        put("merchant", item.merchant)
                        put("return_until", item.returnUntilDate)
                        put("warranty_until", item.warrantyUntilDate)
                        put("notified_return", if (nr) 1 else 0)
                        put("notified_warranty", if (nw) 1 else 0)
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun attachmentReminders(): List<CachedReminder> =
        readableDatabase.rawQuery(
            "SELECT attachment_id, label, merchant, return_until, warranty_until, notified_return, notified_warranty " +
                "FROM attachment_reminders",
            null,
        ).use { c ->
            val out = ArrayList<CachedReminder>()
            while (c.moveToNext()) {
                out.add(
                    CachedReminder(
                        attachmentId = c.getLong(0),
                        label = c.getString(1),
                        merchant = c.getString(2),
                        returnUntilDate = c.getString(3),
                        warrantyUntilDate = c.getString(4),
                        notifiedReturn = c.getInt(5) == 1,
                        notifiedWarranty = c.getInt(6) == 1,
                    ),
                )
            }
            out
        }

    fun markReminderNotified(attachmentId: Long, kind: String) {
        val col = if (kind == "return") "notified_return" else "notified_warranty"
        writableDatabase.update(
            "attachment_reminders",
            ContentValues().apply { put(col, 1) },
            "attachment_id = ?",
            arrayOf(attachmentId.toString()),
        )
    }

    fun saveLocalBillRef(ref: LocalBillRef) {
        writableDatabase.insertWithOnConflict(
            "local_bill_refs",
            null,
            ContentValues().apply {
                put("local_ref_key", ref.localRefKey)
                put("gallery_uri", ref.galleryUri)
                put("display_name", ref.displayName)
                put("mime_type", ref.mimeType)
                put("saved_to_gallery", if (ref.savedToGallery) 1 else 0)
                put("created_at", ref.createdAt)
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    fun getLocalBillRef(localRefKey: String): LocalBillRef? =
        readableDatabase.rawQuery(
            "SELECT local_ref_key, gallery_uri, display_name, mime_type, saved_to_gallery, created_at " +
                "FROM local_bill_refs WHERE local_ref_key = ? LIMIT 1",
            arrayOf(localRefKey),
        ).use { c ->
            if (!c.moveToFirst()) return@use null
            LocalBillRef(
                localRefKey = c.getString(0),
                galleryUri = c.getString(1),
                displayName = c.getString(2),
                mimeType = c.getString(3),
                savedToGallery = c.getInt(4) == 1,
                createdAt = c.getLong(5),
            )
        }

    fun deleteLocalBillRef(localRefKey: String) {
        writableDatabase.delete("local_bill_refs", "local_ref_key = ?", arrayOf(localRefKey))
    }

    private fun toValues(e: QueuedEvent) = ContentValues().apply {
        put("client_event_hash", e.clientEventHash)
        put("source", e.source)
        put("origin", e.origin)
        put("bank", e.bank)
        put("template_id", e.templateId)
        put("parser_version", e.parserVersion)
        put("type", e.type)
        put("direction", e.direction)
        put("amount_paise", e.amountPaise)
        put("currency", e.currency)
        put("account_last4", e.accountLast4)
        put("channel", e.channel)
        put("counterparty_raw", e.counterpartyRaw)
        put("reference", e.reference)
        put("utr_norm", e.utrNorm)
        if (e.balancePaise != null) put("balance_paise", e.balancePaise) else putNull("balance_paise")
        put("txn_time_utc", e.txnTimeUtc)
        put("time_inferred", if (e.timeInferred) 1 else 0)
        put("received_at_utc", e.receivedAtUtc)
        put("received_ms", e.receivedMs)
        put("hints", e.hints.joinToString(","))
        put("quick_action", e.quickAction)
        put("quick_category", e.quickCategory)
        put("quick_scope", e.quickScope)
        put("notify", if (e.notify) 1 else 0)
    }

    private companion object {
        const val RECENT_MS = 30L * 24 * 60 * 60_000L
        const val CROSS_ALERT_WINDOW_MS = 2 * 60_000L
        const val EVENTS = 100
    }
}
