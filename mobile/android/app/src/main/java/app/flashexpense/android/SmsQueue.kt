package app.flashexpense.android

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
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
class SmsQueue(context: Context) : SQLiteOpenHelper(context, "flash_queue.db", null, 4) {
    data class Event(val atMs: Long, val type: String, val detail: String)

    override fun onCreate(db: SQLiteDatabase) {
        createV3(db)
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
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 3) {
            // Drop legacy raw-SMS tables so zero raw SMS bodies remain on-device.
            db.execSQL("DROP TABLE IF EXISTS ready")
            db.execSQL("DROP TABLE IF EXISTS awaiting")
            db.execSQL("DROP TABLE IF EXISTS seen")
            createV3(db)
        } else if (oldVersion < 4) {
            db.execSQL("CREATE TABLE IF NOT EXISTS seen_inbox_ids (msg_id TEXT PRIMARY KEY)")
        }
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
                "balance_paise, txn_time_utc, time_inferred, received_at_utc, received_ms, hints, quick_action, notify " +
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
                        notify = c.getInt(22) == 1,
                    ),
                )
            }
            out
        }

    /** Mark uploaded events permanently so historical rescans never re-upload them. */
    fun markUploaded(rows: List<QueuedEvent>) {
        if (rows.isEmpty()) return
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (r in rows) {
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

    /**
     * Record a one-tap notification action (Milestone 3) without waking the WebView:
     * - If the event is still in `ready_events`, attach `quick_action` directly so
     *   POST /api/v1/ingest/transactions applies it atomically on upload.
     * - Otherwise enqueue into `pending_actions` for POST /api/v1/ingest/actions.
     */
    fun recordQuickAction(clientEventHash: String, action: String, nowMs: Long = System.currentTimeMillis()): Boolean {
        val db = writableDatabase
        db.beginTransaction()
        try {
            val updated = db.update(
                "ready_events",
                ContentValues().apply { put("quick_action", action) },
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
            "SELECT op_id, client_event_hash, action, created_ms FROM pending_actions ORDER BY created_ms LIMIT $limit",
            null,
        ).use { c ->
            val out = ArrayList<QueuedAction>()
            while (c.moveToNext()) {
                out.add(QueuedAction(c.getString(0), c.getString(1), c.getString(2), c.getLong(3)))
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
            execSQL("DELETE FROM recent_sms")
            execSQL("DELETE FROM pending_actions")
            execSQL("DELETE FROM merchant_cache")
            execSQL("DELETE FROM events")
        }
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
        put("notify", if (e.notify) 1 else 0)
    }

    private companion object {
        const val RECENT_MS = 30L * 24 * 60 * 60_000L
        const val EVENTS = 100
    }
}
