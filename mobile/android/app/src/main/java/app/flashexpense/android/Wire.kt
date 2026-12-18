package app.flashexpense.android

import app.flashexpense.android.parser.MoneyAndTime
import app.flashexpense.android.parser.ParsedEvent
import java.time.Instant
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Ephemeral inbox row read in memory during an on-device scan. Parsed immediately by
 * ParserEngine; raw SMS text is NEVER persisted to SQLite or uploaded off the phone.
 */
data class InboxRow(
    val msgId: String,
    val sender: String,
    val body: String,
    val receivedMs: Long,
    val origin: String = "inbox",
    val notify: Boolean = false,
)

/**
 * Structured transaction event queued for POST /api/v1/ingest/transactions.
 * Carries zero raw SMS text — only extracted fields + deterministic client_event_hash.
 */
data class QueuedEvent(
    val clientEventHash: String,
    val source: String = "sms", // sms | notification | manual
    val origin: String = "inbox", // live | inbox
    val bank: String,
    val templateId: String,
    val parserVersion: String,
    val type: String, // debit | credit | refund
    val direction: String, // debit | credit
    val amountPaise: Long,
    val currency: String = "INR",
    val accountLast4: String?,
    val channel: String?,
    val counterpartyRaw: String?,
    val reference: String?,
    val utrNorm: String?,
    val balancePaise: Long?,
    val txnTimeUtc: String,
    val timeInferred: Boolean,
    val receivedAtUtc: String,
    val receivedMs: Long,
    val hints: List<String> = emptyList(),
    val quickAction: String? = null, // payback_yes | payback_no | set_category | ignore | null
    val quickCategory: String? = null,
    val quickScope: String? = null, // merchant | txn | null
    val notify: Boolean = false,
) {
    companion object {
        fun fromParsed(
            eventHash: String,
            parsed: ParsedEvent,
            receivedMs: Long,
            origin: String,
            source: String = "sms",
            notify: Boolean = false,
        ): QueuedEvent = QueuedEvent(
            clientEventHash = eventHash,
            source = source,
            origin = origin,
            bank = parsed.bank,
            templateId = parsed.templateId,
            parserVersion = parsed.parserVersion,
            type = parsed.type,
            direction = parsed.direction ?: if (parsed.type == "debit") "debit" else "credit",
            amountPaise = parsed.amountPaise ?: 0L,
            currency = parsed.currency ?: "INR",
            accountLast4 = parsed.accountLast4,
            channel = parsed.channel,
            counterpartyRaw = parsed.counterpartyRaw,
            reference = parsed.reference,
            utrNorm = parsed.utrNorm,
            balancePaise = parsed.balancePaise,
            txnTimeUtc = parsed.txnTimeUtc ?: Wire.isoUtc(receivedMs),
            timeInferred = parsed.timeInferred ?: true,
            receivedAtUtc = Wire.isoUtc(receivedMs),
            receivedMs = receivedMs,
            hints = parsed.hints,
            quickAction = null,
            notify = notify,
        )
    }
}

/** Durable one-tap notification action queued for POST /api/v1/ingest/actions. */
data class QueuedAction(
    val opId: String,
    val clientEventHash: String,
    val action: String, // payback_yes | payback_no | set_category | ignore
    val createdMs: Long,
    val category: String? = null,
    val scope: String? = null, // merchant | txn | null
)

/** Compact local category entry synced from snapshot for QuickCategoriseActivity. */
data class CachedCategory(
    val slug: String,
    val name: String,
)

/** Compact local merchant/VPA override entry synced from snapshot for instant offline notifications. */
data class CachedMerchant(
    val lookupKey: String,
    val displayName: String,
    val categorySlug: String?,
    val categoryName: String?,
)

/** A payment the server made from an upload (or constructed locally for instant notification). */
data class NewPayment(
    val deviceMsgId: String,
    val id: Long,
    val direction: String,
    val amountPaise: Long,
    val name: String?,
    val categoryName: String?,
    val role: String?,
    val paidBackQuestion: Boolean,
    val category: String? = null,
    val timeUtc: String? = null,
    val clientEventHash: String? = null,
)

/**
 * Pure live/inbox reconciliation decision (JVM-testable). Given recent observations of the
 * same (senderCore, normBodyHash) within ±10 min, decides whether an arriving copy is a twin
 * of the other origin or a genuine occurrence with its deterministic occurrence index (0, 1, ...).
 */
object EventDedup {
    data class Decision(val isTwin: Boolean, val occIndex: Int)

    fun classify(existingOrigins: List<String>, incomingOrigin: String): Decision {
        val mine = existingOrigins.count { it == incomingOrigin }
        val other = existingOrigins.size - mine
        return if (other > mine) Decision(isTwin = true, occIndex = mine) else Decision(isTwin = false, occIndex = mine)
    }

    fun eventIstDay(txnTimeUtc: String?, timeInferred: Boolean?, receivedMs: Long): String {
        if (timeInferred == false && !txnTimeUtc.isNullOrBlank()) {
            val parsedMs = runCatching { Instant.parse(txnTimeUtc).toEpochMilli() }.getOrNull()
            if (parsedMs != null) return MoneyAndTime.istDay(parsedMs)
        }
        return MoneyAndTime.istDay(receivedMs)
    }

    fun eventHash(
        senderCore: String,
        normBodyHash: String,
        receivedMs: Long,
        occIndex: Int,
        istDay: String = MoneyAndTime.istDay(receivedMs),
    ): String = MoneyAndTime.smsEventHash(senderCore, normBodyHash, istDay, occIndex)

    /** Fingerprint for Samsung/OEM re-posts of the exact same notification instance. */
    fun notifFingerprint(pkg: String, sbnKey: String, postTimeMs: Long, normTextHash: String): String =
        MoneyAndTime.sha256Hex("notif_fp", pkg, sbnKey, postTimeMs, normTextHash)

    const val CROSS_ALERT_MS = 2 * 60_000L

    /**
     * True ONLY when an arriving notification on the exact same `sbn.key` + normalized text is a
     * Samsung/OEM re-post of the exact same notification instance: identical `postTimeMs` OR
     * identical `notification.when` (>0). Never suppress a second genuine payment just because
     * it arrived within a few seconds of the first (P1 fix, D-170).
     */
    fun isNotifRepost(
        sameKeySeen: List<Pair<Long, Long>>,
        incomingPostMs: Long,
        incomingWhenMs: Long = 0L,
    ): Boolean = sameKeySeen.any { (postMs, whenMs) ->
        postMs == incomingPostMs || (incomingWhenMs > 0L && whenMs == incomingWhenMs)
    }

    /**
     * Pure rule for in-place Flash alert pairing: ONLY an unpaired opposite-source alert
     * (`sms` <-> `notification`) within <=2 min may be updated in-place. Never merge same-source
     * alerts or hijack an already-paired alert.
     */
    fun canPairAlert(
        existingSource: String,
        existingPaired: Boolean,
        incomingSource: String,
        ageMs: Long,
    ): Boolean = !existingPaired && existingSource != incomingSource && ageMs in 0L..CROSS_ALERT_MS

    /** Deterministic event hash for parsed push notifications (independent of sbn.key). */
    fun notifEventHash(
        appCode: String,
        direction: String,
        amountPaise: Long,
        normTextHash: String,
        postTimeMs: Long,
        occIndex: Int,
    ): String = MoneyAndTime.sha256Hex(
        "notif",
        appCode,
        direction,
        amountPaise,
        normTextHash,
        MoneyAndTime.istDay(postTimeMs),
        occIndex,
    )

    /** True when raw counterparty text looks like a pure/masked UPI ID rather than a human name. */
    fun isVpaOnly(raw: String?): Boolean {
        val s = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return false
        return '@' in s && ' ' !in s
    }

    /** Combine a clean human/merchant name with a VPA when two cross-source alerts arrive together. */
    fun mergeDisplayPayee(first: String?, second: String?): String? {
        val a = first?.trim()?.takeIf { it.isNotEmpty() }
        val b = second?.trim()?.takeIf { it.isNotEmpty() }
        if (a == null) return b
        if (b == null) return a
        if (isVpaOnly(a) && !isVpaOnly(b)) return b
        if (isVpaOnly(b) && !isVpaOnly(a)) return a
        return if (b.length > a.length && !b.contains('*')) b else a
    }
}

/**
 * Pure wire encoding, answer parsing, paging, notification formatting and AES-GCM sealing.
 * No Android classes, so every rule runs in fast JVM unit tests.
 */
object Wire {
    const val BATCH = 500 // the server's limit per upload
    const val OVERLAP_MS = 10 * 60_000L // each run rescans the last 10 minutes before the cursor
    const val AWAIT_MS = 24 * 60 * 60_000L
    const val MATCH_MS = 10 * 60_000L // a live SMS and its inbox row: within 10 minutes
    const val MAX_BODY_BYTES = 2048
    const val MAX_SENDER = 64
    const val GRACE_MS = 2 * 60_000L
    const val NOTIFY_MS = 2 * 60 * 60_000L

    /** JSON string literal: quotes, backslashes and control characters escaped. */
    fun quote(text: String): String = buildString(text.length + 2) {
        append('"')
        for (c in text) {
            when {
                c == '"' -> append("\\\"")
                c == '\\' -> append("\\\\")
                c == '\n' -> append("\\n")
                c == '\r' -> append("\\r")
                c == '\t' -> append("\\t")
                c < ' ' || c == '\u2028' || c == '\u2029' -> append("\\u%04x".format(c.code))
                else -> append(c)
            }
        }
        append('"')
    }

    private fun optStr(value: String?): String = value?.let(::quote) ?: "null"
    private fun optLong(value: Long?): String = value?.toString() ?: "null"

    /** Epoch ms -> UTC ISO with milliseconds. */
    fun isoUtc(ms: Long): String = Instant.ofEpochMilli(ms).toString()

    /**
     * POST /api/v1/ingest/transactions body: strictly structured parsed fields, ZERO raw SMS text.
     */
    fun eventsBatchJson(rows: List<QueuedEvent>): String = rows.joinToString(",", "{\"events\":[", "]}") { e ->
        val hintsJson = e.hints.joinToString(",", "[", "]") { quote(it) }
        buildString {
            append('{')
            append("\"client_event_hash\":${quote(e.clientEventHash)},")
            append("\"source\":${quote(e.source)},")
            append("\"origin\":${quote(e.origin)},")
            append("\"bank\":${quote(e.bank)},")
            append("\"template_id\":${quote(e.templateId)},")
            append("\"parser_version\":${quote(e.parserVersion)},")
            append("\"type\":${quote(e.type)},")
            append("\"direction\":${quote(e.direction)},")
            append("\"amount_paise\":${e.amountPaise},")
            append("\"currency\":${quote(e.currency)},")
            append("\"account_last4\":${optStr(e.accountLast4)},")
            append("\"channel\":${optStr(e.channel)},")
            append("\"counterparty_raw\":${optStr(e.counterpartyRaw)},")
            append("\"reference\":${optStr(e.reference)},")
            append("\"utr_norm\":${optStr(e.utrNorm)},")
            append("\"balance_paise\":${optLong(e.balancePaise)},")
            append("\"txn_time_utc\":${quote(e.txnTimeUtc)},")
            append("\"time_inferred\":${e.timeInferred},")
            append("\"received_at_utc\":${quote(e.receivedAtUtc)},")
            append("\"hints\":$hintsJson,")
            append("\"quick_action\":${optStr(e.quickAction)},")
            append("\"quick_category\":${optStr(e.quickCategory)},")
            append("\"quick_scope\":${optStr(e.quickScope)}")
            append('}')
        }
    }

    /** POST /api/v1/ingest/actions body for one-tap notification actions. */
    fun actionJson(action: QueuedAction): String = buildString {
        append("{\"client_event_hash\":${quote(action.clientEventHash)},\"action\":${quote(action.action)}")
        if (action.category != null) append(",\"category\":${quote(action.category)}")
        if (action.scope != null) append(",\"scope\":${quote(action.scope)}")
        append('}')
    }

    /** Fallback spending categories matching backend/app/engine/categorise.py when offline before first sync. */
    val DEFAULT_CATEGORIES: List<CachedCategory> = listOf(
        CachedCategory("food_drinks", "Food & Drinks"),
        CachedCategory("groceries", "Groceries"),
        CachedCategory("travel", "Travel"),
        CachedCategory("shopping", "Shopping"),
        CachedCategory("bills_recharges", "Bills & Recharges"),
        CachedCategory("subscriptions", "Subscriptions"),
        CachedCategory("health", "Health"),
        CachedCategory("personal_care", "Personal Care"),
        CachedCategory("entertainment", "Entertainment"),
        CachedCategory("education", "Education"),
        CachedCategory("rent_hostel", "Rent & Hostel"),
        CachedCategory("emi_loans", "EMI & Loans"),
        CachedCategory("investments", "Investments"),
        CachedCategory("gifts_donations", "Gifts & Donations"),
        CachedCategory("people", "People"),
        CachedCategory("cash", "Cash"),
        CachedCategory("card_bill", "Card bill"),
        CachedCategory("fees_charges", "Fees & Charges"),
        CachedCategory("other", "Other"),
    )

    /** Pure rule: was a newer quick action written to ready_events while an upload batch was in flight? */
    fun shouldPromoteQuickAction(
        sent: QueuedEvent,
        currentAction: String?,
        currentCategory: String?,
        currentScope: String?,
    ): Boolean = currentAction != null &&
        (currentAction != sent.quickAction || currentCategory != sent.quickCategory || currentScope != sent.quickScope)

    /** Guard before on-device parsing (mirrors server size caps). */
    fun sendable(sender: String, body: String): Boolean =
        sender.isNotEmpty() && sender.length <= MAX_SENDER && body.isNotEmpty() &&
            body.toByteArray(Charsets.UTF_8).size <= MAX_BODY_BYTES

    private const val WHITESPACE =
        " \t\n\r\u000b\u000c\u001c\u001d\u001e\u001f\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004" +
            "\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"

    /** NFC, whitespace runs collapsed to one space, trimmed (shared with backend/app/pipeline/dedupe.py). */
    fun normalBody(body: String): String {
        val text = java.text.Normalizer.normalize(body, java.text.Normalizer.Form.NFC)
        val out = StringBuilder(text.length)
        var inRun = false
        for (c in text) {
            if (c in WHITESPACE) {
                if (!inRun) out.append(' ')
                inRun = true
            } else {
                out.append(c)
                inRun = false
            }
        }
        return out.toString().trim(' ')
    }

    fun mayNotify(row: InboxRow, nowMs: Long): Boolean =
        row.notify && (row.origin == "live" || nowMs - row.receivedMs <= NOTIFY_MS)

    fun scanFrom(cursorMs: Long): Long = maxOf(0L, cursorMs - OVERLAP_MS)

    fun page(rows: Sequence<InboxRow>, limit: Int = BATCH): List<InboxRow> {
        val out = ArrayList<InboxRow>()
        for (row in rows) {
            if (out.size >= limit && row.receivedMs != out.last().receivedMs) break
            out.add(row)
        }
        return out
    }

    fun expired(hintMs: Long, nowMs: Long): Boolean = nowMs - hintMs > AWAIT_MS

    enum class Outcome(val code: String) {
        STORED("ok"),
        REVOKED("revoked"),
        SIGNED_OUT("unauthorised"),
        OFFLINE("offline"),
        SERVER("server_error"),
        INVALID("invalid"),
        REJECTED("rejected"),
    }

    fun outcome(status: Int, detail: String?): Outcome = when {
        status == 200 || status == 201 -> Outcome.STORED
        status == 401 && detail == "device_revoked" -> Outcome.REVOKED
        status == 401 || status == 403 -> Outcome.SIGNED_OUT
        status <= 0 -> Outcome.OFFLINE
        status >= 500 || status == 408 || status == 429 -> Outcome.SERVER
        status == 413 || status == 422 -> Outcome.INVALID
        else -> Outcome.REJECTED
    }

    enum class Next { CLEAR, SPLIT, DROP_ONE, STOP, RETRY }

    fun next(outcome: Outcome, batchSize: Int): Next = when (outcome) {
        Outcome.STORED -> Next.CLEAR
        Outcome.INVALID -> if (batchSize > 1) Next.SPLIT else Next.DROP_ONE
        Outcome.REVOKED, Outcome.SIGNED_OUT -> Next.STOP
        else -> Next.RETRY
    }

    fun newPayments(json: String?): List<NewPayment> {
        val root = json?.let { runCatching { MiniJson.parse(it) }.getOrNull() } as? Map<*, *> ?: return emptyList()
        val items = root["new_transactions"] as? List<*> ?: return emptyList()
        return items.mapNotNull { item ->
            val m = item as? Map<*, *> ?: return@mapNotNull null
            val msgId = (m["device_msg_id"] as? String) ?: (m["client_event_hash"] as? String) ?: return@mapNotNull null
            NewPayment(
                deviceMsgId = msgId,
                id = (m["id"] as? Number)?.toLong() ?: return@mapNotNull null,
                direction = m["direction"] as? String ?: return@mapNotNull null,
                amountPaise = (m["amount_paise"] as? Number)?.toLong() ?: return@mapNotNull null,
                name = m["display_name"] as? String,
                categoryName = m["category_name"] as? String,
                role = m["role"] as? String,
                paidBackQuestion = m["paid_back_question"] == true,
                category = m["category"] as? String,
                timeUtc = m["time_utc"] as? String,
                clientEventHash = m["client_event_hash"] as? String,
            )
        }
    }

    fun openItem(p: NewPayment): String? {
        val time = p.timeUtc ?: return null
        val parts = listOf(
            "\"id\":${p.id}",
            "\"time_utc\":${quote(time)}",
            "\"amount_paise\":${p.amountPaise}",
            "\"direction\":${quote(p.direction)}",
            "\"display_name\":${p.name?.let(::quote) ?: "null"}",
            "\"category\":${quote(p.category ?: "uncategorised")}",
            "\"category_name\":${quote(p.categoryName ?: "Uncategorised")}",
            "\"role\":${quote(p.role ?: if (p.direction == "credit") "uncertain" else "spend")}",
        )
        return parts.joinToString(",", "{", "}")
    }

    fun rupees(paise: Long): String {
        val whole = paise / 100
        val rest = (paise % 100).toInt()
        val digits = whole.toString()
        val grouped = if (digits.length <= 3) digits else {
            val head = digits.dropLast(3)
            head.reversed().chunked(2).joinToString(",").reversed() + "," + digits.takeLast(3)
        }
        return "₹" + grouped + if (rest == 0) "" else ".%02d".format(rest)
    }

    fun notificationText(p: NewPayment): String {
        val name = p.name?.takeIf { it.isNotBlank() }
        return if (p.direction == "debit") {
            "Paid ${rupees(p.amountPaise)}" + (name?.let { " to $it" } ?: "") +
                (p.categoryName?.let { " · $it" } ?: "")
        } else {
            "Received ${rupees(p.amountPaise)}" + (name?.let { " from $it" } ?: "") +
                if (p.paidBackQuestion) " · Paid back or transfer?" else ""
        }
    }

    fun detail(json: String?): String? =
        json?.let { Regex("\"detail\"\\s*:\\s*\"([^\"\\\\]*)\"").find(it)?.groupValues?.get(1) }

    fun storedCount(json: String?): Int =
        json?.let { Regex("\"stored\"\\s*:\\s*(\\d+)").find(it)?.groupValues?.get(1)?.toInt() } ?: 0
}

/** AES-256-GCM, 12-byte IV first. The key lives in the Android Keystore on the phone. */
object Gcm {
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val IV_BYTES = 12

    fun seal(key: SecretKey, plain: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val iv = cipher.iv
        require(iv.size == IV_BYTES) { "unexpected IV size" }
        return iv + cipher.doFinal(plain)
    }

    fun open(key: SecretKey, sealed: ByteArray): ByteArray {
        require(sealed.size > IV_BYTES) { "too short" }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, sealed, 0, IV_BYTES))
        return cipher.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES)
    }
}

/** Small stdlib JSON parser usable in both Android runtime and JVM unit tests. */
object MiniJson {
    fun parse(text: String): Any? = Reader(text).run { value().also { space(); require(at == s.length) { "trailing text" } } }

    private class Reader(val s: String) {
        var at = 0

        fun space() {
            while (at < s.length && s[at] in " \t\r\n") at++
        }

        fun value(): Any? {
            space()
            require(at < s.length) { "end of text" }
            return when (val c = s[at]) {
                '{' -> obj()
                '[' -> arr()
                '"' -> str()
                't' -> word("true", true)
                'f' -> word("false", false)
                'n' -> word("null", null)
                else -> if (c == '-' || c.isDigit()) num() else error("unexpected character")
            }
        }

        private fun word(w: String, v: Any?): Any? {
            require(s.startsWith(w, at)) { "bad word" }
            at += w.length
            return v
        }

        private fun num(): Number {
            val start = at
            while (at < s.length && (s[at].isDigit() || s[at] in "+-.eE")) at++
            val t = s.substring(start, at)
            return if (t.any { it in ".eE" }) t.toDouble() else t.toLong()
        }

        private fun str(): String {
            at++
            val out = StringBuilder()
            while (true) {
                require(at < s.length) { "open string" }
                val c = s[at++]
                when (c) {
                    '"' -> return out.toString()
                    '\\' -> {
                        val e = s[at++]
                        when (e) {
                            'n' -> out.append('\n')
                            't' -> out.append('\t')
                            'r' -> out.append('\r')
                            'b' -> out.append('\b')
                            'f' -> out.append('\u000c')
                            'u' -> {
                                out.append(s.substring(at, at + 4).toInt(16).toChar())
                                at += 4
                            }
                            else -> out.append(e)
                        }
                    }
                    else -> out.append(c)
                }
            }
        }

        private fun arr(): List<Any?> {
            at++
            val out = ArrayList<Any?>()
            space()
            if (s[at] == ']') return out.also { at++ }
            while (true) {
                out.add(value())
                space()
                when (s[at++]) {
                    ',' -> continue
                    ']' -> return out
                    else -> error("bad array")
                }
            }
        }

        private fun obj(): Map<String, Any?> {
            at++
            val out = LinkedHashMap<String, Any?>()
            space()
            if (s[at] == '}') return out.also { at++ }
            while (true) {
                space()
                val key = str()
                space()
                require(s[at++] == ':') { "bad object" }
                out[key] = value()
                space()
                when (s[at++]) {
                    ',' -> continue
                    '}' -> return out
                    else -> error("bad object")
                }
            }
        }
    }
}
