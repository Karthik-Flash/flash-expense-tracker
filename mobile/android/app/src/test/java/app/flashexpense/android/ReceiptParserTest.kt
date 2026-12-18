package app.flashexpense.android

import app.flashexpense.android.parser.CachedReminder
import app.flashexpense.android.parser.ExpiryReminders
import app.flashexpense.android.parser.ReceiptParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Pure-Kotlin JVM unit tests for on-device ML Kit ReceiptParser and local ExpiryReminders
 * (UpgradePhase 4, D-180). FAKE Indian invoice samples only.
 */
class ReceiptParserTest {
    @Test
    fun parsesIndianElectronicsGstInvoiceWithWarrantyAndReturnHints() {
        val sample = """
            TAX INVOICE
            APEX DIGITAL ELECTRONICS PVT LTD
            42 MG Road, Indiranagar, Bengaluru 560038
            GSTIN: 29ABCDE1234F1Z5
            Ph: +91 9876543210
            Date: 18/12/2026
            Noise Cancelling Headphones x1   Rs. 2,117.80
            CGST 9%                          190.60
            SGST 9%                          190.60
            Sub Total                        2,117.80
            Grand Total                      Rs. 2,499.00
            10 days replacement policy. 1 year manufacturer warranty.
        """.trimIndent()

        val got = ReceiptParser.parse(sample)
        assertEquals(249_900L, got.amountPaise)
        assertEquals("Apex Digital Electronics", got.merchant)
        assertEquals("2026-12-18", got.dateIso)
        assertEquals(10, got.returnDaysHint)
        assertEquals(12, got.warrantyMonthsHint)
    }

    @Test
    fun parsesIndianRestaurantBillAndIgnoresSubtotalAndGstNumber() {
        val sample = """
            UDUPI DARSHINI CAFE
            GSTIN 29ZZZZZ9999A1Z2
            Bill Date: 15-Dec-2026
            Masala Dosa         80.00
            Filter Coffee       40.00
            Sub-Total          120.00
            GST 5%               6.00
            Net Payable
            ₹126.00
            Thank you visit again
        """.trimIndent()

        val got = ReceiptParser.parse(sample)
        assertEquals(12_600L, got.amountPaise)
        assertEquals("Udupi Darshini Cafe", got.merchant)
        assertEquals("2026-12-15", got.dateIso)
        assertNull(got.returnDaysHint)
        assertNull(got.warrantyMonthsHint)
    }

    @Test
    fun parsesRetailReceiptWithSixMonthWarrantyAndSevenDayReturn() {
        val sample = """
            CITY FOOTWEAR MART
            Invoice: 2026-11-30
            Running Shoes   1,799.50
            Discount         -200.00
            Total Amount    1,599.50
            Exchange within 7 days. Warranty: 6 months.
        """.trimIndent()

        val got = ReceiptParser.parse(sample)
        assertEquals(159_950L, got.amountPaise)
        assertEquals("City Footwear Mart", got.merchant)
        assertEquals("2026-11-30", got.dateIso)
        assertEquals(7, got.returnDaysHint)
        assertEquals(6, got.warrantyMonthsHint)
    }

    @Test
    fun expiryRemindersFireWithinLeadWindowOncePerItem() {
        val items = listOf(
            CachedReminder(1L, "Invoice", "Test Headphones", "2026-12-20", "2027-12-18"),
            CachedReminder(2L, "Warranty card", "Test Laptop", "2026-12-10", "2026-12-23"),
            CachedReminder(3L, "Receipt", "Already Notified", "2026-12-19", "2026-12-20", notifiedReturn = true, notifiedWarranty = true),
            CachedReminder(4L, "Invoice", "Far Future", "2027-01-15", "2028-01-15"),
        )
        val due = ExpiryReminders.dueReminders(items, "2026-12-18")
        assertEquals(2, due.size)
        assertEquals(1L, due[0].attachmentId)
        assertEquals("return", due[0].kind)
        assertEquals(2, due[0].daysLeft)
        assertEquals(2L, due[1].attachmentId)
        assertEquals("warranty", due[1].kind)
        assertEquals(5, due[1].daysLeft)
    }
}
