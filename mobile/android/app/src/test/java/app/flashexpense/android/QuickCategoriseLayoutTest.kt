package app.flashexpense.android

import android.view.Gravity
import android.view.ViewGroup
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression tests for Milestone 1 P0 fixes (D-177):
 * 1. QuickCategoriseActivity window layout parameters & 2-column chip row chunking (prevents
 *    collapsed ~60dp vertical strip regression on Samsung One UI).
 * 2. In-flight quick action promotion guard (`Wire.shouldPromoteQuickAction`) so tapping
 *    "Paid back" while POST /ingest/transactions is in flight is never lost on markUploaded().
 * 3. Distinct PendingIntent notification IDs with stride >= 4 for action slots.
 */
class QuickCategoriseLayoutTest {
    @Test
    fun quickSheetLayoutUsesFullWidthBottomSheetParams() {
        assertEquals(ViewGroup.LayoutParams.MATCH_PARENT, QuickSheetLayout.WINDOW_WIDTH)
        assertEquals(ViewGroup.LayoutParams.WRAP_CONTENT, QuickSheetLayout.WINDOW_HEIGHT)
        assertEquals(Gravity.BOTTOM, QuickSheetLayout.WINDOW_GRAVITY)
        assertEquals(0.55f, QuickSheetLayout.DIM_AMOUNT, 0.001f)
        assertEquals(2, QuickSheetLayout.COLUMNS)

        val rows = QuickSheetLayout.chunkRows(listOf("Food", "Travel", "Health", "Cash", "Other"))
        assertEquals(3, rows.size)
        assertEquals(listOf("Food", "Travel"), rows[0])
        assertEquals(listOf("Health", "Cash"), rows[1])
        assertEquals(listOf("Other"), rows[2])
    }

    @Test
    fun inFlightQuickActionPromotesWhenWrittenAfterBatchRead() {
        val sentWithoutAction = QueuedEvent(
            clientEventHash = "a".repeat(64),
            source = "notification",
            origin = "live",
            bank = "GPAY",
            templateId = "N_GPAY_CR",
            parserVersion = "notif-1.0.0",
            type = "credit",
            direction = "credit",
            amountPaise = 25000L,
            accountLast4 = null,
            channel = "upi",
            counterpartyRaw = "TEST PERSON ALPHA",
            reference = null,
            utrNorm = null,
            balancePaise = null,
            txnTimeUtc = "2026-12-18T06:00:00Z",
            timeInferred = false,
            receivedAtUtc = "2026-12-18T06:00:00Z",
            receivedMs = 1797573600000L,
            quickAction = null,
        )
        // User tapped "Paid back" while HTTP POST was in flight -> MUST promote to pending_actions!
        assertTrue(Wire.shouldPromoteQuickAction(sentWithoutAction, "payback_yes", null, null))
        assertFalse(Wire.shouldPromoteQuickAction(sentWithoutAction, null, null, null))

        // Already sent with payback_yes -> do not duplicate into pending_actions.
        val sentWithAction = sentWithoutAction.copy(quickAction = "payback_yes")
        assertFalse(Wire.shouldPromoteQuickAction(sentWithAction, "payback_yes", null, null))

        // User changed category while in flight -> MUST promote!
        val sentWithCat = sentWithoutAction.copy(
            quickAction = "set_category",
            quickCategory = "food_drinks",
            quickScope = "merchant",
        )
        assertTrue(Wire.shouldPromoteQuickAction(sentWithCat, "set_category", "groceries", "merchant"))
        assertFalse(Wire.shouldPromoteQuickAction(sentWithCat, "set_category", "food_drinks", "merchant"))
    }

    @Test
    fun instantNotificationIdLeavesRoomForFourActionSlots() {
        val idA = Notify.instantNotificationId("hash-a")
        val idB = Notify.instantNotificationId("hash-b")
        assertTrue(idA >= 100_000_000)
        assertEquals(0, (idA - 100_000_000) % 4)
        assertEquals(0, (idB - 100_000_000) % 4)
        assertNotEquals(idA, idB)
    }
}
