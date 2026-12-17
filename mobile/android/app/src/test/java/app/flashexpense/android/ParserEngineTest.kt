package app.flashexpense.android

import app.flashexpense.android.parser.GenericParser
import app.flashexpense.android.parser.MoneyAndTime
import app.flashexpense.android.parser.ParseOutcome
import app.flashexpense.android.parser.ParserEngine
import java.time.Instant
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Python <-> Kotlin parsing parity against the exact shared backend fixtures
 * (hdfc.json, sbi.json, generic_sms.json) + canonical UTR & event hash checks.
 */
class ParserEngineTest {
    private val engine = ParserEngine.fromJson(
        Fixtures.text("shared/rules/bank_senders.json"),
        Fixtures.text("shared/rules/templates_v1.json"),
    )

    private fun ms(iso: String): Long = Instant.parse(iso).toEpochMilli()

    @Test
    @Suppress("UNCHECKED_CAST")
    fun hdfcFixturesMatchPythonExactly() {
        val cases = MiniJson.parse(Fixtures.text("backend/tests/fixtures/sms/hdfc.json")) as List<Map<String, Any?>>
        assertTrue(cases.size >= 30)
        for (fx in cases) {
            val id = fx["id"] as String
            val expected = fx["expected"] as Map<String, Any?>
            val outcome = engine.parseMessage(fx["sender"] as String, fx["body"] as String, ms(fx["received_at"] as String))
            if (expected["type"] == "foreign_currency") {
                assertEquals(id, ParseOutcome.Unknown("foreign_currency_deferred", "HDFC"), outcome)
                continue
            }
            assertTrue("$id failed: $outcome", outcome is ParseOutcome.Parsed)
            val ev = (outcome as ParseOutcome.Parsed).event
            assertEquals(id, "HDFC", ev.bank)
            assertEquals(id, id.split("-")[1], ev.templateId)
            assertEquals(id, expected["type"], ev.type)
            assertEquals(id, (expected["amount_paise"] as? Number)?.toLong(), ev.amountPaise)
            assertEquals(id, expected["direction"], ev.direction)
            assertEquals(id, expected["account_last4"], ev.accountLast4)
            assertEquals(id, expected["channel"], ev.channel)
            assertEquals(id, expected["counterparty_raw"], ev.counterpartyRaw)
            assertEquals(id, expected["reference"], ev.reference)
            assertEquals(id, (expected["balance_paise"] as? Number)?.toLong(), ev.balancePaise)
            assertEquals(id, expected["txn_time_utc"], ev.txnTimeUtc)
            assertEquals(id, expected["time_inferred"], ev.timeInferred)
        }
    }

    @Test
    @Suppress("UNCHECKED_CAST")
    fun sbiFixturesMatchPythonExactly() {
        val cases = MiniJson.parse(Fixtures.text("backend/tests/fixtures/sms/sbi.json")) as List<Map<String, Any?>>
        assertTrue(cases.size >= 14)
        for (fx in cases) {
            val id = fx["id"] as String
            val expected = fx["expected"] as Map<String, Any?>
            val outcome = engine.parseMessage(fx["sender"] as String, fx["body"] as String, ms(fx["received_at"] as String))
            assertTrue("$id failed: $outcome", outcome is ParseOutcome.Parsed)
            val ev = (outcome as ParseOutcome.Parsed).event
            assertEquals(id, "SBI", ev.bank)
            assertEquals(id, id.split("-")[1], ev.templateId)
            assertEquals(id, expected["type"], ev.type)
            assertEquals(id, (expected["amount_paise"] as? Number)?.toLong(), ev.amountPaise)
            assertEquals(id, expected["direction"], ev.direction)
            assertEquals(id, expected["account_last4"], ev.accountLast4)
            assertEquals(id, expected["channel"], ev.channel)
            assertEquals(id, expected["counterparty_raw"], ev.counterpartyRaw)
            assertEquals(id, expected["reference"], ev.reference)
            assertEquals(id, (expected["balance_paise"] as? Number)?.toLong(), ev.balancePaise)
            assertEquals(id, expected["txn_time_utc"], ev.txnTimeUtc)
            assertEquals(id, expected["time_inferred"], ev.timeInferred)
        }
    }

    @Test
    @Suppress("UNCHECKED_CAST")
    fun genericFixturesMatchPythonExactly() {
        val doc = MiniJson.parse(Fixtures.text("backend/tests/fixtures/generic_sms.json")) as Map<String, Any?>
        val accepted = doc["accepted"] as List<Map<String, Any?>>
        val rejected = doc["rejected"] as List<Map<String, Any?>>
        assertTrue(accepted.size >= 80 && rejected.size >= 40)

        for (fx in accepted) {
            val id = fx["id"] as String
            val expect = fx["expect"] as Map<String, Any?>
            val outcome = engine.parseMessage(fx["sender"] as String, fx["body"] as String, ms(fx["received_at"] as String))
            assertTrue("$id expected Parsed, got $outcome", outcome is ParseOutcome.Parsed)
            val ev = (outcome as ParseOutcome.Parsed).event
            assertEquals(id, GenericParser.TEMPLATE_ID, ev.templateId)
            assertEquals(id, expect["type"], ev.type)
            assertEquals(id, expect["direction"], ev.direction)
            assertEquals(id, (expect["amount_paise"] as Number).toLong(), ev.amountPaise)
            assertEquals(id, expect["hints"], ev.hints)
            assertEquals(id, expect["txn_time_utc"], ev.txnTimeUtc)
            assertEquals(id, expect["time_inferred"], ev.timeInferred)
            assertEquals(id, expect["account_last4"], ev.accountLast4)
            assertEquals(id, expect["channel"], ev.channel)
            assertEquals(id, expect["counterparty_raw"], ev.counterpartyRaw)
            assertEquals(id, expect["reference"], ev.reference)
        }

        for (fx in rejected) {
            val id = fx["id"] as String
            val expect = fx["expect"] as Map<String, Any?>
            val outcome = engine.parseMessage(fx["sender"] as String, fx["body"] as String, ms(fx["received_at"] as String))
            assertTrue("$id expected Unknown, got $outcome", outcome is ParseOutcome.Unknown)
            val u = outcome as ParseOutcome.Unknown
            assertEquals(id, expect["unknown"], u.reason)
            assertEquals(id, expect["detail"], u.detail)
        }
    }

    @Test
    fun canonicalUtrAndFallbackBehavior() {
        assertEquals("612300000001", MoneyAndTime.canonicalUtr("612300000001", emptyList()))
        assertEquals("612300000001", MoneyAndTime.canonicalUtr("UPI/612300000001/P2M", emptyList()))
        assertEquals("HDFCN520260105123456", MoneyAndTime.canonicalUtr("hdfcn520260105123456", emptyList()))
        assertNull(MoneyAndTime.canonicalUtr("123456", emptyList())) // short card auth code: never UTR
        assertNull(MoneyAndTime.canonicalUtr("612300000001", listOf("mandate_reference")))

        val now = Instant.parse("2026-03-10T09:00:00Z").toEpochMilli()
        val sbiCard = engine.parseMessage(
            "VM-SBICRD-S",
            "Rs.499.00 spent on your SBI Credit Card ending 7733 at TESTMART on 10/03/26.",
            now,
        )
        assertTrue(sbiCard is ParseOutcome.Parsed)
        val ev = (sbiCard as ParseOutcome.Parsed).event
        assertEquals("SBI", ev.bank)
        assertEquals("credit_card", ev.channel)
        assertEquals(49900L, ev.amountPaise)
        assertTrue("generic" in ev.hints)

        val promo = engine.parseMessage("VM-HDFCBK-P", "Sent Rs.100 From HDFC Bank A/C *0001 To TEST On 05/01/26 Ref 612300000001 Not You? Call 1 BLOCK UPI to 2", now)
        assertEquals(ParseOutcome.Unknown("not_a_transaction", "HDFC", "promo"), promo)

        // Two genuine identical ref-less SMS get distinct occurrence indices (0 vs 1).
        val bh = MoneyAndTime.bodyHash("Spent Rs.50 From HDFC Bank Card x0002 At TEST CAFE")
        val h0 = MoneyAndTime.smsEventHash("HDFCBK", bh, "2026-03-10", 0)
        val h1 = MoneyAndTime.smsEventHash("HDFCBK", bh, "2026-03-10", 1)
        assertNotEquals(h0, h1)
        assertEquals(64, h0.length)
    }
}
