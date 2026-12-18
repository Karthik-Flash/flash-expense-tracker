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
    fun gpayPhonePePaytmOutgoingDebitVariantsAndNbspParseCleanly() {
        val gpay = "com.google.android.apps.nbu.paisa.user"

        // 1. "You paid <Merchant> ₹30"
        val v1 = parser.parseNotification(gpay, "You paid Test Chai ₹30", "Paid via HDFC Bank", null, now) as ParseOutcome.Parsed
        assertEquals("debit", v1.event.direction)
        assertEquals(3000L, v1.event.amountPaise)
        assertEquals("Test Chai", v1.event.counterpartyRaw)

        // 2. Merchant-as-title + "Paid ₹30"
        val v2 = parser.parseNotification(gpay, "Test Chai", "Paid ₹30", null, now) as ParseOutcome.Parsed
        assertEquals("debit", v2.event.direction)
        assertEquals(3000L, v2.event.amountPaise)
        assertEquals("Test Chai", v2.event.counterpartyRaw)

        // 3. Merchant-as-title + "You paid ₹30.00" in bigText + subText UTR
        val v3 = parser.parseNotification(
            gpay,
            "Test Chai",
            "Paid ₹30",
            "You paid ₹30.00 via SBI",
            now,
            subText = "UPI Ref No: 612300000999",
        ) as ParseOutcome.Parsed
        assertEquals("debit", v3.event.direction)
        assertEquals(3000L, v3.event.amountPaise)
        assertEquals("Test Chai", v3.event.counterpartyRaw)
        assertEquals("612300000999", v3.event.utrNorm)

        // 4. NBSP between currency and digits: "₹\u00A030 paid"
        val v4 = parser.parseNotification(gpay, "Test Chai", "₹\u00A030 paid", null, now) as ParseOutcome.Parsed
        assertEquals("debit", v4.event.direction)
        assertEquals(3000L, v4.event.amountPaise)
        assertEquals("Test Chai", v4.event.counterpartyRaw)

        // 5. "You sent ₹30 to Test Chai" MUST be debit (never misclassified as credit from "You"!)
        val v5 = parser.parseNotification(gpay, "You sent ₹30 to Test Chai", "Completed", null, now) as ParseOutcome.Parsed
        assertEquals("debit", v5.event.direction)
        assertEquals(3000L, v5.event.amountPaise)
        assertEquals("Test Chai", v5.event.counterpartyRaw)

        // 6. Merchant-as-title + "Sent ₹30.00"
        val v6 = parser.parseNotification(gpay, "Test Chai", "Sent ₹30.00", null, now) as ParseOutcome.Parsed
        assertEquals("debit", v6.event.direction)
        assertEquals(3000L, v6.event.amountPaise)
        assertEquals("Test Chai", v6.event.counterpartyRaw)

        // 7. Merchant-as-title + "Payment of ₹30 successful"
        val v7 = parser.parseNotification("net.one97.paytm", "Test Chai", "Payment of ₹30 successful", null, now) as ParseOutcome.Parsed
        assertEquals("debit", v7.event.direction)
        assertEquals(3000L, v7.event.amountPaise)
        assertEquals("Test Chai", v7.event.counterpartyRaw)

        // 8. Generic headline + EXTRA_TEXT_LINES
        val v8 = parser.parseNotification(
            "com.phonepe.app",
            "PhonePe",
            null,
            null,
            now,
            textLines = listOf("You paid ₹30.00 to Test Chai"),
        ) as ParseOutcome.Parsed
        assertEquals("debit", v8.event.direction)
        assertEquals(3000L, v8.event.amountPaise)
        assertEquals("Test Chai", v8.event.counterpartyRaw)

        // 9. Collect request / promo / reward / pending still strictly rejected
        val extraRejects = listOf(
            Triple(gpay, "Test Chai", "You requested ₹30"),
            Triple(gpay, "Test Chai", "Get up to ₹50 cashback offer"),
            Triple(gpay, "Test Chai", "Payment of ₹30 pending"),
            Triple(gpay, "Google Pay", "Rewards unlocked! Tap now"),
        )
        for ((pkg, t, body) in extraRejects) {
            val out = parser.parseNotification(pkg, t, body, null, now)
            assertTrue("should reject $t | $body -> $out", out is ParseOutcome.Unknown)
        }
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

    @Test
    fun twoIdentical1RupeeDualBankPaymentsProduceTwoDistinctHashesAndTwoAlerts() {
        // Real-world dual-bank scenario (D-167, D-170):
        // 20:49 GPay #1 (SBI, no SMS) + 20:50 GPay #2 (HDFC) + 20:50:02 HDFC SMS.
        val t2049 = Instant.parse("2026-03-10T15:19:00Z").toEpochMilli() // 20:49 IST
        val t2050 = Instant.parse("2026-03-10T15:20:00Z").toEpochMilli() // 20:50 IST (60s later)
        val textHash = app.flashexpense.android.parser.MoneyAndTime.bodyHash(
            "TEST PERSON ALPHA paid you ₹1.00 | Payment from PhonePe",
        )

        // 1. Samsung re-post with identical postTime OR identical notification.when IS suppressed
        assertTrue(EventDedup.isNotifRepost(listOf(t2049 to t2049), t2049, t2049))
        assertTrue(EventDedup.isNotifRepost(listOf(t2049 to t2049), t2049 + 500L, t2049))

        // 2. Second genuine payment 60s later (even if GPay reuses sbn.key) is NOT a re-post
        assertFalse(EventDedup.isNotifRepost(listOf(t2049 to t2049), t2050, t2050))

        // 3. Incremented occIndex (0 vs 1) yields two distinct client_event_hash values
        val hash1 = EventDedup.notifEventHash("GPAY", "credit", 100L, textHash, t2049, 0)
        val hash2 = EventDedup.notifEventHash("GPAY", "credit", 100L, textHash, t2050, 1)
        assertNotEquals(hash1, hash2)

        // 4. Alert pairing: GPay #2 NEVER overwrites GPay #1 (same source), HDFC SMS pairs
        //    ONLY with unpaired opposite-source alert, and an already-paired alert cannot be hijacked.
        assertFalse(EventDedup.canPairAlert("notification", existingPaired = false, "notification", 60_000L))
        assertFalse(EventDedup.canPairAlert("sms", existingPaired = false, "sms", 60_000L))
        assertTrue(EventDedup.canPairAlert("notification", existingPaired = false, "sms", 2_000L))
        assertFalse(EventDedup.canPairAlert("notification", existingPaired = true, "sms", 2_000L))
        assertFalse(EventDedup.canPairAlert("notification", existingPaired = false, "sms", 180_000L))
    }

    @Test
    fun twoSimultaneousGpayPaymentsTwoSecondsApartKeepBothHashesAndBothNotifIds() {
        // P1 regression (D-170): Two identical ₹1 GPay notifications arriving 2s apart in the
        // same minute (e.g. SBI + HDFC) even on the SAME sbn.key must NOT be suppressed as a
        // re-post, must get 2 distinct client_event_hash values, and 2 distinct Flash notifIds.
        val t1 = Instant.parse("2026-03-10T16:16:00Z").toEpochMilli() // 21:46:00 IST
        val t2 = t1 + 2_000L // 21:46:02 IST (2 seconds later!)
        val textHash = app.flashexpense.android.parser.MoneyAndTime.bodyHash(
            "TEST PERSON ALPHA paid you ₹1.00 | Payment from PhonePe",
        )

        // Different postTime AND different notification.when -> NEVER suppressed as re-post!
        assertFalse(EventDedup.isNotifRepost(listOf(t1 to t1), t2, t2))
        // True re-post of t1 (same notification.when even if postTime shifts) -> suppressed!
        assertTrue(EventDedup.isNotifRepost(listOf(t1 to t1), t1 + 1_500L, t1))

        val hash1 = EventDedup.notifEventHash("GPAY", "credit", 100L, textHash, t1, 0)
        val hash2 = EventDedup.notifEventHash("GPAY", "credit", 100L, textHash, t2, 1)
        assertNotEquals(hash1, hash2)
        assertNotEquals(Notify.instantNotificationId(hash1), Notify.instantNotificationId(hash2))

        // Same-source alert 2s apart MUST NOT overwrite the first Flash notification
        assertFalse(EventDedup.canPairAlert("notification", existingPaired = false, "notification", 2_000L))
        // Opposite-source HDFC SMS 2s later pairs cleanly with the unpaired GPay notification
        assertTrue(EventDedup.canPairAlert("notification", existingPaired = false, "sms", 2_000L))
    }
}
