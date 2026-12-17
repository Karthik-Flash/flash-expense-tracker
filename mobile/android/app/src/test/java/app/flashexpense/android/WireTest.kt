package app.flashexpense.android

import javax.crypto.AEADBadTagException
import javax.crypto.KeyGenerator
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Structured event wire format (zero raw SMS body), cursor/pages, outcomes, and Keystore GCM seal. */
class WireTest {
    private fun row(id: Int, ms: Long) = InboxRow(id.toString(), "VM-HDFCBK-S", "Sent Rs.$id", ms)

    @Test
    fun structuredEventsBatchContainsZeroRawSmsBody() {
        val ev = QueuedEvent(
            clientEventHash = "a".repeat(64),
            source = "sms",
            origin = "live",
            bank = "HDFC",
            templateId = "H01",
            parserVersion = "hdfc-1.3.0",
            type = "debit",
            direction = "debit",
            amountPaise = 25000L,
            currency = "INR",
            accountLast4 = "0001",
            channel = "upi",
            counterpartyRaw = "TEST \"CAFE\"",
            reference = "612300000001",
            utrNorm = "612300000001",
            balancePaise = null,
            txnTimeUtc = "2026-03-10T06:00:00Z",
            timeInferred = true,
            receivedAtUtc = "2026-03-10T06:00:00.123Z",
            receivedMs = 1_773_122_400_123L,
            hints = listOf("autopay"),
            quickAction = null,
        )
        val json = Wire.eventsBatchJson(listOf(ev))
        val parsed = MiniJson.parse(json) as Map<*, *>
        val events = parsed["events"] as List<*>
        assertEquals(1, events.size)
        val item = events[0] as Map<*, *>
        assertFalse("raw SMS body must never be transmitted", "body" in item)
        assertFalse("raw sender must not be transmitted", "sender" in item)
        assertEquals("a".repeat(64), item["client_event_hash"])
        assertEquals("HDFC", item["bank"])
        assertEquals(25000L, (item["amount_paise"] as Number).toLong())
        assertEquals("612300000001", item["utr_norm"])
        assertEquals("TEST \"CAFE\"", item["counterparty_raw"])
        assertEquals(listOf("autopay"), item["hints"])
        assertEquals("\"₹ 33\"", Wire.quote("₹ 33"))
    }

    @Test
    fun actionJsonEncodesQuickActionCleanly() {
        val json = Wire.actionJson(QueuedAction("op-1", "b".repeat(64), "payback_yes", 1000L))
        val parsed = MiniJson.parse(json) as Map<*, *>
        assertEquals("b".repeat(64), parsed["client_event_hash"])
        assertEquals("payback_yes", parsed["action"])

        val catJson = Wire.actionJson(
            QueuedAction("op-2", "c".repeat(64), "set_category", 2000L, category = "food_drinks", scope = "merchant"),
        )
        val catParsed = MiniJson.parse(catJson) as Map<*, *>
        assertEquals("set_category", catParsed["action"])
        assertEquals("food_drinks", catParsed["category"])
        assertEquals("merchant", catParsed["scope"])
        assertTrue(Wire.DEFAULT_CATEGORIES.any { it.slug == "food_drinks" })
    }

    @Test
    fun liveAndInboxTwinReconciliationKeepsTwoIdenticalPayments() {
        // 1st payment: live arrives, then inbox twin arrives -> twin skipped
        val d1Live = EventDedup.classify(emptyList(), "live")
        assertFalse(d1Live.isTwin)
        assertEquals(0, d1Live.occIndex)

        val d1Inbox = EventDedup.classify(listOf("live"), "inbox")
        assertTrue(d1Inbox.isTwin)

        // 2nd identical ₹50 payment 3 min later: live arrives -> NOT a twin, occIndex = 1
        val d2Live = EventDedup.classify(listOf("live", "inbox"), "live")
        assertFalse(d2Live.isTwin)
        assertEquals(1, d2Live.occIndex)

        // 2nd payment's inbox twin arrives -> twin skipped
        val d2Inbox = EventDedup.classify(listOf("live", "inbox", "live"), "inbox")
        assertTrue(d2Inbox.isTwin)

        // Distinct deterministic hashes for occIndex 0 vs 1
        val h0 = EventDedup.eventHash("HDFCBK", "bh", 1_773_122_400_000L, 0)
        val h1 = EventDedup.eventHash("HDFCBK", "bh", 1_773_122_400_000L, 1)
        assertNotEquals(h0, h1)
    }

    @Test
    fun telecomRedeliveryHoursLaterCollapsesWhileTwo50RupeePaymentsStaySeparate() {
        // 1. Carrier redelivers exact same ref-less SMS 75 min later on same IST day:
        //    Outside ±10 min `recent_sms` window -> existingOrigins = empty -> occIndex = 0 ->
        //    IDENTICAL client_event_hash, permanently suppressed by `uploaded_events`.
        val t0 = java.time.Instant.parse("2026-03-10T04:30:00Z").toEpochMilli() // 10:00 IST
        val tPlus75m = t0 + 75 * 60_000L // 11:15 IST (same IST day, >10 min later)
        val bodyHash = app.flashexpense.android.parser.MoneyAndTime.bodyHash("Spent Rs.50 From HDFC Bank Card x0002 At CHAI POINT")

        val firstDecision = EventDedup.classify(emptyList(), "live")
        val redeliveryDecision = EventDedup.classify(emptyList(), "live") // >10 min later -> empty recent window
        assertEquals(0, firstDecision.occIndex)
        assertEquals(0, redeliveryDecision.occIndex)
        val hashFirst = EventDedup.eventHash("HDFCBK", bodyHash, t0, firstDecision.occIndex)
        val hashRedelivery = EventDedup.eventHash("HDFCBK", bodyHash, tPlus75m, redeliveryDecision.occIndex)
        assertEquals(hashFirst, hashRedelivery)

        // 2. Explicit-timestamp SMS redelivered across IST midnight (23:50 IST -> 00:40 next IST day):
        //    Using in-body txnTimeUtc IST day keeps the exact same hash so `uploaded_events` suppresses it.
        val lateNightTxn = "2026-03-10T18:20:00Z" // 23:50 IST on 2026-03-10
        val receivedSameNight = java.time.Instant.parse("2026-03-10T18:20:05Z").toEpochMilli()
        val redeliveredNextDay = java.time.Instant.parse("2026-03-10T19:10:00Z").toEpochMilli() // 00:40 IST on 2026-03-11
        val day1 = EventDedup.eventIstDay(lateNightTxn, timeInferred = false, receivedMs = receivedSameNight)
        val day2 = EventDedup.eventIstDay(lateNightTxn, timeInferred = false, receivedMs = redeliveredNextDay)
        assertEquals("2026-03-10", day1)
        assertEquals(day1, day2)
        assertEquals(
            EventDedup.eventHash("HDFCBK", bodyHash, receivedSameNight, 0, day1),
            EventDedup.eventHash("HDFCBK", bodyHash, redeliveredNextDay, 0, day2),
        )

        // 3. Two genuinely separate ₹50 ref-less payments 5 min apart (within ±10 min window):
        //    occIndex = 0 vs 1 -> DISTINCT hashes so both payments are preserved.
        val tPlus5m = t0 + 5 * 60_000L
        val secondPaymentDecision = EventDedup.classify(listOf("live", "inbox"), "live")
        assertFalse(secondPaymentDecision.isTwin)
        assertEquals(1, secondPaymentDecision.occIndex)
        val hashSecondPayment = EventDedup.eventHash("HDFCBK", bodyHash, tPlus5m, secondPaymentDecision.occIndex)
        assertNotEquals(hashFirst, hashSecondPayment)
    }

    @Test
    fun theInboxDateIsSentToTheMillisecond() {
        assertEquals("2026-03-10T06:00:00.123Z", Wire.isoUtc(1_773_122_400_123L))
        assertEquals("2026-03-10T06:00:00Z", Wire.isoUtc(1_773_122_400_000L))
    }

    @Test
    fun aRunRescansTenMinutesBeforeTheCursor() {
        assertEquals(1_000_000L - 600_000L, Wire.scanFrom(1_000_000L))
        assertEquals(0L, Wire.scanFrom(5_000L))
    }

    @Test
    fun pagesNeverSplitOneMillisecond() {
        val rows = (1..6).map { row(it, if (it in 3..5) 300L else it * 100L) }
        assertEquals(listOf("1", "2"), Wire.page(rows.asSequence(), limit = 2).map { it.msgId })
        assertEquals(listOf("1", "2", "3", "4", "5"), Wire.page(rows.asSequence(), limit = 3).map { it.msgId })
        assertEquals(6, Wire.page(rows.asSequence(), limit = 500).size)
        assertTrue(Wire.page(emptySequence()).isEmpty())
        assertEquals(500, Wire.page((1..1200).map { row(it, it.toLong()) }.asSequence()).size)
    }

    @Test
    fun whatAnAnswerMeans() {
        assertEquals(Wire.Outcome.STORED, Wire.outcome(200, null))
        assertEquals(Wire.Outcome.STORED, Wire.outcome(201, null))
        assertEquals(Wire.Outcome.REVOKED, Wire.outcome(401, "device_revoked"))
        assertEquals(Wire.Outcome.SIGNED_OUT, Wire.outcome(401, "invalid device token"))
        assertEquals(Wire.Outcome.SIGNED_OUT, Wire.outcome(403, null))
        assertEquals(Wire.Outcome.OFFLINE, Wire.outcome(0, null))
        for (status in listOf(500, 502, 503, 408, 429)) assertEquals(Wire.Outcome.SERVER, Wire.outcome(status, null))
        assertEquals(Wire.Outcome.INVALID, Wire.outcome(422, null))
        assertEquals(Wire.Outcome.REJECTED, Wire.outcome(404, null))
    }

    @Test
    fun readsTheServersAnswer() {
        val answer = "{\"results\":[{\"client_event_hash\":\"abc\",\"status\":\"stored\"}]," +
            "\"counts\":{\"duplicate\":3,\"stored\":2}}"
        assertEquals(2, Wire.storedCount(answer))
        assertEquals(0, Wire.storedCount(null))
        assertEquals("device_revoked", Wire.detail("{\"detail\":\"device_revoked\"}"))
        assertEquals(null, Wire.detail("{\"detail\":[{\"loc\":[\"body\"]}]}"))
    }

    @Test
    fun theTokenSealOpensOnlyWithItsKey() {
        val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val token = "f".repeat(43).toByteArray()
        val one = Gcm.seal(key, token)
        val two = Gcm.seal(key, token)
        assertArrayEquals(token, Gcm.open(key, one))
        assertNotEquals(one.toList(), two.toList())
        assertFalse(String(one, Charsets.ISO_8859_1).contains("fffff"))
        val tampered = one.copyOf().also { it[it.size - 1] = (it[it.size - 1].toInt() xor 1).toByte() }
        assertThrowsBadTag { Gcm.open(key, tampered) }
        val other = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        assertThrowsBadTag { Gcm.open(other, one) }
    }

    private fun assertThrowsBadTag(block: () -> Unit) {
        try {
            block()
        } catch (e: AEADBadTagException) {
            return
        }
        throw AssertionError("expected AEADBadTagException")
    }
}
