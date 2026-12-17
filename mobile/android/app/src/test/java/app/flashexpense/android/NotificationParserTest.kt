package app.flashexpense.android

import app.flashexpense.android.parser.NotificationParser
import app.flashexpense.android.parser.ParseOutcome
import java.time.Instant
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure-JVM tests for on-device UPI & bank notification parsing (shared/rules/notif_rules_v1.json)
 * and cross-source payee display enrichment. Fake placeholder names/VPAs only.
 */
class NotificationParserTest {
    private val parser = NotificationParser.fromJson(Fixtures.text("shared/rules/notif_rules_v1.json"))
    private val now = Instant.parse("2026-03-10T06:00:00Z").toEpochMilli()

    @Test
    fun gpayCreditNotificationShapeParsesCleanly() {
        // Exact structural shape of a GPay incoming credit (e.g. SBI account with no bank SMS).
        val outcome = parser.parseNotification(
            packageName = "com.google.android.apps.nbu.paisa.user",
            title = "TEST PERSON ALPHA paid you ₹1.00",
            text = "Payment from PhonePe",
            bigText = null,
            postTimeMs = now,
        )
        assertTrue("expected Parsed, got $outcome", outcome is ParseOutcome.Parsed)
        val ev = (outcome as ParseOutcome.Parsed).event
        assertEquals("GPAY", ev.bank)
        assertEquals("N01_PAID_YOU", ev.templateId)
        assertEquals("credit", ev.type)
        assertEquals("credit", ev.direction)
        assertEquals(100L, ev.amountPaise)
        assertEquals("upi", ev.channel)
        assertEquals("TEST PERSON ALPHA", ev.counterpartyRaw)
        assertEquals(false, ev.timeInferred)
    }

    @Test
    fun gpayPhonePePaytmBhimAmazonCredAndBankPushAlertsParse() {
        // GPay debit
        val gpayDebit = parser.parseNotification(
            "com.google.android.apps.nbu.paisa.user",
            "You paid ₹250.00 to Test Cafe",
            "Paid from HDFC Bank",
            null,
            now,
        ) as ParseOutcome.Parsed
        assertEquals("debit", gpayDebit.event.direction)
        assertEquals(25000L, gpayDebit.event.amountPaise)
        assertEquals("Test Cafe", gpayDebit.event.counterpartyRaw)

        // PhonePe credit with Money Received headline
        val ppCredit = parser.parseNotification(
            "com.phonepe.app",
            "Money Received",
            "You received ₹500 from Test Friend Beta in your SBI bank account",
            null,
            now,
        ) as ParseOutcome.Parsed
        assertEquals("PHONEPE", ppCredit.event.bank)
        assertEquals("credit", ppCredit.event.direction)
        assertEquals(50000L, ppCredit.event.amountPaise)
        assertEquals("Test Friend Beta", ppCredit.event.counterpartyRaw)

        // Paytm debit with UTR
        val paytmDebit = parser.parseNotification(
            "net.one97.paytm",
            "Payment of ₹120 to Metro Bakery was successful",
            "UPI Ref No: 612300000444",
            null,
            now,
        ) as ParseOutcome.Parsed
        assertEquals("PAYTM", paytmDebit.event.bank)
        assertEquals("debit", paytmDebit.event.direction)
        assertEquals(12000L, paytmDebit.event.amountPaise)
        assertEquals("Metro Bakery", paytmDebit.event.counterpartyRaw)
        assertEquals("612300000444", paytmDebit.event.utrNorm)

        // CRED credit card bill payment
        val cred = parser.parseNotification(
            "com.dreamplug.androidapp",
            "Paid ₹12,500 towards HDFC Credit Card",
            "Payment successful",
            null,
            now,
        ) as ParseOutcome.Parsed
        assertEquals("CRED", cred.event.bank)
        assertEquals("debit", cred.event.direction)
        assertEquals(1250000L, cred.event.amountPaise)
        assertTrue("card_bill_payment" in cred.event.hints)

        // YONO SBI generic bank push fallback
        val yono = parser.parseNotification(
            "com.sbi.lotusintouch",
            "SBI Alert",
            "Your A/c XX0009 is debited by Rs.350.00 on 10/03/26 at TEST MART. Ref 612300000555",
            null,
            now,
        ) as ParseOutcome.Parsed
        assertEquals("SBI", yono.event.bank)
        assertEquals("debit", yono.event.direction)
        assertEquals(35000L, yono.event.amountPaise)
        assertEquals("0009", yono.event.accountLast4)
        assertEquals("612300000555", yono.event.utrNorm)
    }

    @Test
    fun rejectsCollectRequestsOtpsPromosFailedAndChatNotifications() {
        val rejectedCases = listOf(
            Triple("com.google.android.apps.nbu.paisa.user", "Test Friend requested ₹500", "Tap to pay"),
            Triple("com.phonepe.app", "Collect Request", "Test Merchant has requested ₹1,200. Approve to pay"),
            Triple("net.one97.paytm", "Win up to ₹100 cashback", "Scratch card unlocked!"),
            Triple("com.snapwork.hdfc", "OTP for your transaction", "123456 is your OTP for Rs.500"),
            Triple("com.google.android.apps.nbu.paisa.user", "Payment of ₹200 to Test Store failed", "Amount not debited"),
            Triple("com.google.android.apps.nbu.paisa.user", "Test Friend", "Hey did you reach home?"),
            Triple("com.whatsapp", "Test Friend paid you ₹500", "Unsupported package"),
        )
        for ((pkg, title, text) in rejectedCases) {
            val out = parser.parseNotification(pkg, title, text, null, now)
            assertTrue("should reject $pkg / $title -> got $out", out is ParseOutcome.Unknown)
        }
    }

    @Test
    fun notificationFingerprintAndDisplayPayeeEnrichment() {
        val fp1 = EventDedup.notifFingerprint("com.google.android.apps.nbu.paisa.user", "0|gpay|1", now, "h")
        val fp2 = EventDedup.notifFingerprint("com.google.android.apps.nbu.paisa.user", "0|gpay|1", now, "h")
        val fp3 = EventDedup.notifFingerprint("com.google.android.apps.nbu.paisa.user", "0|gpay|1", now + 60_000L, "h")
        assertEquals(fp1, fp2)
        assertNotEquals(fp1, fp3)

        assertTrue(EventDedup.isVpaOnly("*0008@ybl"))
        assertFalse(EventDedup.isVpaOnly("TEST PERSON ALPHA"))
        assertEquals("TEST PERSON ALPHA", EventDedup.mergeDisplayPayee("*0008@ybl", "TEST PERSON ALPHA"))
        assertEquals("TEST PERSON ALPHA", EventDedup.mergeDisplayPayee("TEST PERSON ALPHA", "*0008@ybl"))
    }
}
