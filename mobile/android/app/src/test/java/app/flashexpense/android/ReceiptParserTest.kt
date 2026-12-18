package app.flashexpense.android

import app.flashexpense.android.parser.CachedReminder
import app.flashexpense.android.parser.CategoryEngine
import app.flashexpense.android.parser.ExpiryReminders
import app.flashexpense.android.parser.OcrLine
import app.flashexpense.android.parser.ParsedLineItem
import app.flashexpense.android.parser.ReceiptParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Pure-Kotlin JVM unit tests for on-device ML Kit ReceiptParser and local ExpiryReminders
 * (UpgradePhase 4 / 4.1, D-180, D-181). FAKE Indian invoice samples only.
 */
class ReceiptParserTest {
    private val categoryEngine = CategoryEngine.fromJson(Fixtures.text("shared/rules/categorise_v2.json"))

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
    fun footwearBillSplitColumnsAndExplorerChromeExtractsExactTotalMerchantAndCategory() {
        // Reproduces real Galaxy A55 bug where Windows Explorer toolbar ("Preview", "Search scratch")
        // appeared above the bill and ML Kit split "TOTAL AMOUNT" and "Rs.1,599.50" into separate blocks.
        val lines = listOf(
            OcrLine("Search scratch", left = 720, top = 20, right = 940, bottom = 46),
            OcrLine("Preview", left = 40, top = 24, right = 140, bottom = 48),
            OcrLine("Sort", left = 200, top = 24, right = 250, bottom = 48),
            OcrLine("View", left = 280, top = 24, right = 340, bottom = 48),
            OcrLine("CASH MEMO / RETAIL BILL", left = 160, top = 120, right = 600, bottom = 148),
            OcrLine("CITY FOOTWEAR MART", left = 140, top = 165, right = 660, bottom = 215),
            OcrLine("Phoenix Marketcity, Bengaluru 560048", left = 140, top = 228, right = 680, bottom = 252),
            OcrLine("Receipt #90421", left = 100, top = 270, right = 300, bottom = 294),
            OcrLine("Date: 2026-12-18", left = 480, top = 270, right = 700, bottom = 294),
            OcrLine("----------------------------------------", left = 100, top = 310, right = 720, bottom = 326),
            // Left column block emitted first by ML Kit
            OcrLine("Men's Running Shoes (Size 9) x1", left = 100, top = 360, right = 480, bottom = 386),
            OcrLine("Store Discount", left = 100, top = 400, right = 320, bottom = 426),
            OcrLine("TOTAL AMOUNT", left = 100, top = 460, right = 340, bottom = 492),
            OcrLine("Exchange within 7 days. Warranty: 6 months.", left = 100, top = 530, right = 680, bottom = 556),
            // Right column block emitted separately later by ML Kit (slightly offset Y)
            OcrLine("1,799.50", left = 580, top = 362, right = 720, bottom = 388),
            OcrLine("-200.00", left = 590, top = 402, right = 720, bottom = 428),
            OcrLine("Rs.1,599.50", left = 550, top = 464, right = 720, bottom = 496),
        )

        val got = ReceiptParser.parseLines(lines)
        assertEquals(159_950L, got.amountPaise)
        assertEquals("City Footwear Mart", got.merchant)
        assertEquals("2026-12-18", got.dateIso)
        assertEquals(7, got.returnDaysHint)
        assertEquals(6, got.warrantyMonthsHint)

        val suggested = ReceiptParser.suggestCategory(
            categoryEngine,
            got.merchant,
            ReceiptParser.visualRowTexts(lines),
        )
        assertEquals("shopping", suggested)
        assertNotEquals("food_drinks", suggested)
    }

    @Test
    fun electronicsBillSplitColumnsAndExplorerChromeExtractsExactTotalMerchantAndCategory() {
        val lines = listOf(
            OcrLine("Search scratch", left = 700, top = 18, right = 940, bottom = 44),
            OcrLine("File", left = 20, top = 18, right = 70, bottom = 44),
            OcrLine("Edit", left = 90, top = 18, right = 140, bottom = 44),
            OcrLine("TAX INVOICE", left = 240, top = 110, right = 460, bottom = 138),
            OcrLine("APEX DIGITAL ELECTRONICS PVT LTD", left = 110, top = 152, right = 740, bottom = 200),
            OcrLine("42 MG Road, Indiranagar, Bengaluru 560038", left = 110, top = 212, right = 720, bottom = 236),
            OcrLine("GSTIN: 29ABCDE1234F1Z5  Ph: +91 9876543210", left = 110, top = 246, right = 720, bottom = 270),
            OcrLine("INV-2026-8841", left = 110, top = 282, right = 310, bottom = 306),
            OcrLine("Date: 18/12/2026", left = 500, top = 282, right = 720, bottom = 306),
            OcrLine("----------------------------------------", left = 110, top = 320, right = 720, bottom = 336),
            // Left column block first
            OcrLine("Noise Cancelling Headphones x1", left = 110, top = 360, right = 490, bottom = 386),
            OcrLine("Sub Total", left = 110, top = 410, right = 260, bottom = 436),
            OcrLine("CGST 9%", left = 110, top = 446, right = 230, bottom = 472),
            OcrLine("SGST 9%", left = 110, top = 482, right = 230, bottom = 508),
            OcrLine("GRAND TOTAL", left = 110, top = 530, right = 340, bottom = 562),
            OcrLine("10 days replacement policy.", left = 110, top = 590, right = 480, bottom = 616),
            OcrLine("1 year manufacturer warranty", left = 110, top = 622, right = 500, bottom = 648),
            // Right column block later
            OcrLine("2,117.80", left = 580, top = 362, right = 720, bottom = 388),
            OcrLine("2,117.80", left = 580, top = 412, right = 720, bottom = 438),
            OcrLine("190.60", left = 600, top = 448, right = 720, bottom = 474),
            OcrLine("190.60", left = 600, top = 484, right = 720, bottom = 510),
            OcrLine("Rs.2,499.00", left = 540, top = 534, right = 720, bottom = 566),
        )

        val got = ReceiptParser.parseLines(lines)
        assertEquals(249_900L, got.amountPaise)
        assertEquals("Apex Digital Electronics", got.merchant)
        assertEquals("2026-12-18", got.dateIso)
        assertEquals(10, got.returnDaysHint)
        assertEquals(12, got.warrantyMonthsHint)

        val suggested = ReceiptParser.suggestCategory(
            categoryEngine,
            got.merchant,
            ReceiptParser.visualRowTexts(lines),
        )
        assertEquals("shopping", suggested)
        assertNotEquals("food_drinks", suggested)
    }

    @Test
    fun restaurantBillSplitColumnsExtractsExactTotalMerchantAndFoodCategory() {
        val lines = listOf(
            OcrLine("Preview", left = 24, top = 16, right = 120, bottom = 40),
            OcrLine("UDUPI DARSHINI CAFE", left = 160, top = 120, right = 620, bottom = 168),
            OcrLine("Bill No: 4092", left = 100, top = 190, right = 280, bottom = 214),
            OcrLine("Date: 18-Dec-2026", left = 480, top = 190, right = 700, bottom = 214),
            OcrLine("----------------------------------------", left = 100, top = 230, right = 720, bottom = 246),
            OcrLine("Masala Dosa x2", left = 100, top = 270, right = 320, bottom = 296),
            OcrLine("Paneer Butter Masala x1", left = 100, top = 306, right = 420, bottom = 332),
            OcrLine("Filter Coffee x2", left = 100, top = 342, right = 340, bottom = 368),
            OcrLine("Sub Total", left = 100, top = 390, right = 260, bottom = 416),
            OcrLine("CGST 2.5%", left = 100, top = 426, right = 240, bottom = 452),
            OcrLine("SGST 2.5%", left = 100, top = 462, right = 240, bottom = 488),
            OcrLine("NET PAYABLE", left = 100, top = 510, right = 340, bottom = 542),
            // Right column
            OcrLine("240.00", left = 600, top = 272, right = 720, bottom = 298),
            OcrLine("320.00", left = 600, top = 308, right = 720, bottom = 334),
            OcrLine("100.00", left = 600, top = 344, right = 720, bottom = 370),
            OcrLine("660.00", left = 600, top = 392, right = 720, bottom = 418),
            OcrLine("16.50", left = 610, top = 428, right = 720, bottom = 454),
            OcrLine("16.50", left = 610, top = 464, right = 720, bottom = 490),
            OcrLine("Rs.693.00", left = 560, top = 513, right = 720, bottom = 545),
        )

        val got = ReceiptParser.parseLines(lines)
        assertEquals(69_300L, got.amountPaise)
        assertEquals("Udupi Darshini Cafe", got.merchant)
        assertEquals("2026-12-18", got.dateIso)
        assertNull(got.returnDaysHint)
        assertNull(got.warrantyMonthsHint)

        val suggested = ReceiptParser.suggestCategory(
            categoryEngine,
            got.merchant,
            ReceiptParser.visualRowTexts(lines),
        )
        assertEquals("food_drinks", suggested)
    }

    @Test
    fun neverExtractsPolicyDurationAsTotalWhenAmountIsMissing() {
        val sample = """
            CITY FOOTWEAR MART
            TOTAL AMOUNT
            Exchange within 7 days.
            10 days replacement policy. 1 year manufacturer warranty.
        """.trimIndent()

        val got = ReceiptParser.parse(sample)
        assertNull(got.amountPaise)
        assertEquals("City Footwear Mart", got.merchant)
        assertEquals(7, got.returnDaysHint)
        assertEquals(12, got.warrantyMonthsHint)
    }

    @Test
    fun ocrCorruptedFootwearBillSplitCommaAndDotThousandsRepairsCleanly() {
        // Real Galaxy A55 failure: ML Kit read OO as 00 ("F00TWEAR") and split "Rs.1" + ",599.50"
        val splitLines = listOf(
            OcrLine("CITY F00TWEAR MART", left = 100, top = 80, right = 620, bottom = 130),
            OcrLine("Phoenix Mall, Whitefield, Bengaluru 560048", left = 100, top = 140, right = 740, bottom = 166),
            OcrLine("----------------------------------------", left = 100, top = 180, right = 740, bottom = 196),
            OcrLine("Bill Date: 2026-12-18", left = 100, top = 210, right = 380, bottom = 236),
            OcrLine("Receipt #90421", left = 480, top = 210, right = 700, bottom = 236),
            OcrLine("----------------------------------------", left = 100, top = 250, right = 740, bottom = 266),
            OcrLine("Running Shoes Size 9", left = 100, top = 290, right = 420, bottom = 316),
            OcrLine("1,799.50", left = 600, top = 290, right = 740, bottom = 316),
            OcrLine("Festival Discount", left = 100, top = 330, right = 360, bottom = 356),
            OcrLine("-200.00", left = 610, top = 330, right = 740, bottom = 356),
            OcrLine("TOTAL AMOUNT", left = 100, top = 400, right = 340, bottom = 432),
            OcrLine("Rs.1", left = 560, top = 402, right = 620, bottom = 432),
            OcrLine(",599.50", left = 624, top = 402, right = 740, bottom = 432),
            OcrLine("Exchange within 7 days with original bill.", left = 100, top = 480, right = 680, bottom = 506),
            OcrLine("Warranty: 6 months against sole defect.", left = 100, top = 514, right = 680, bottom = 540),
        )
        val gotSplit = ReceiptParser.parseLines(splitLines)
        assertEquals(159_950L, gotSplit.amountPaise)
        assertEquals("City Footwear Mart", gotSplit.merchant)
        assertEquals("2026-12-18", gotSplit.dateIso)
        assertEquals(7, gotSplit.returnDaysHint)
        assertEquals(6, gotSplit.warrantyMonthsHint)
        assertEquals("shopping", ReceiptParser.suggestCategory(categoryEngine, gotSplit.merchant))
        // "Size 9" must stay part of the item name with qty=1 (not stripped as qty=9)
        assertEquals(listOf(ParsedLineItem("Running Shoes Size 9", 1, 179_950L)), gotSplit.lineItems)

        // Dot-as-comma + trailing O-as-0 variant ("Rs.1.599.5O")
        val dotSample = """
            CITY F00TWEAR MART
            Bill Date: 2026-12-18
            TOTAL AMOUNT Rs.1.599.5O
            Exchange within 7 days. Warranty: 6 months.
        """.trimIndent()
        val gotDot = ReceiptParser.parse(dotSample)
        assertEquals(159_950L, gotDot.amountPaise)
        assertEquals("City Footwear Mart", gotDot.merchant)
        assertEquals("shopping", ReceiptParser.suggestCategory(categoryEngine, gotDot.merchant))
        assertEquals(7, gotDot.returnDaysHint)
        assertEquals(6, gotDot.warrantyMonthsHint)

        // Space-split currency variant ("Rs.1 599.50")
        val spaceSample = """
            CITY F00TWEAR MART
            TOTAL AMOUNT Rs.1 599.50
        """.trimIndent()
        assertEquals(159_950L, ReceiptParser.parse(spaceSample).amountPaise)
    }

    @Test
    fun ocrCorruptedElectronicsBillDotThousandsRepairsCleanly() {
        val sample = """
            TAX INVOICE
            APEX DIGITAL ELECTR0NICS PVT LTD
            42 MG Road, Indiranagar, Bengaluru 560038
            GSTIN: 29ABCDE1234F1Z5  Ph: +91 9876543210
            Invoice No: INV-2026-8841  Date: 18/12/2026
            Noise Cancelling Headphones x1   Rs.2,117.80
            CGST 9%                          190.60
            SGST 9%                          190.60
            Sub Total                        2,117.80
            GRAND TOTAL                      Rs.2.499.00
            10 days replacement policy.
            1 year manufacturer warranty included.
        """.trimIndent()

        val got = ReceiptParser.parse(sample)
        assertEquals(249_900L, got.amountPaise)
        assertEquals("Apex Digital Electronics", got.merchant)
        assertEquals("2026-12-18", got.dateIso)
        assertEquals(10, got.returnDaysHint)
        assertEquals(12, got.warrantyMonthsHint)
        assertEquals("shopping", ReceiptParser.suggestCategory(categoryEngine, got.merchant))
        assertEquals(listOf(ParsedLineItem("Noise Cancelling Headphones", 1, 211_780L)), got.lineItems)
    }

    @Test
    fun restaurantBillExtractsAllFourDishesAndExcludesSubtotalTaxAndTotal() {
        val lines = listOf(
            OcrLine("UDUPI DARSHINI CAFE", left = 80, top = 60, right = 480, bottom = 104),
            OcrLine("12th Main, Koramangala, Bengaluru 560034", left = 80, top = 114, right = 680, bottom = 140),
            OcrLine("GSTIN: 29ZZZZZ9999A1Z2", left = 80, top = 148, right = 420, bottom = 174),
            OcrLine("----------------------------------------", left = 80, top = 190, right = 740, bottom = 204),
            OcrLine("Bill No: 4092", left = 80, top = 216, right = 260, bottom = 242),
            OcrLine("Date: 18-Dec-2026", left = 460, top = 216, right = 720, bottom = 242),
            OcrLine("----------------------------------------", left = 80, top = 258, right = 740, bottom = 272),
            OcrLine("Masala Dosa", left = 80, top = 296, right = 260, bottom = 322),
            OcrLine("x2", left = 360, top = 296, right = 400, bottom = 322),
            OcrLine("180.00", left = 640, top = 296, right = 740, bottom = 322),
            OcrLine("Paneer Biryani", left = 80, top = 336, right = 300, bottom = 362),
            OcrLine("x1", left = 360, top = 336, right = 400, bottom = 362),
            OcrLine("260.00", left = 640, top = 336, right = 740, bottom = 362),
            OcrLine("Filter Coffee", left = 80, top = 376, right = 280, bottom = 402),
            OcrLine("x3", left = 360, top = 376, right = 400, bottom = 402),
            OcrLine("120.00", left = 640, top = 376, right = 740, bottom = 402),
            OcrLine("Fresh Lime Soda", left = 80, top = 416, right = 310, bottom = 442),
            OcrLine("x2", left = 360, top = 416, right = 400, bottom = 442),
            OcrLine("100.00", left = 640, top = 416, right = 740, bottom = 442),
            OcrLine("Sub-Total", left = 80, top = 456, right = 230, bottom = 482),
            OcrLine("660.00", left = 640, top = 456, right = 740, bottom = 482),
            OcrLine("CGST 2.5%", left = 80, top = 496, right = 220, bottom = 522),
            OcrLine("16.50", left = 660, top = 496, right = 740, bottom = 522),
            OcrLine("SGST 2.5%", left = 80, top = 536, right = 220, bottom = 562),
            OcrLine("16.50", left = 660, top = 536, right = 740, bottom = 562),
            OcrLine("NET PAYABLE", left = 80, top = 600, right = 280, bottom = 632),
            OcrLine("Rs.693.00", left = 600, top = 602, right = 750, bottom = 634),
            OcrLine("Thank you! Visit again.", left = 80, top = 670, right = 420, bottom = 696),
        )

        val got = ReceiptParser.parseLines(lines)
        assertEquals(69_300L, got.amountPaise)
        assertEquals("Udupi Darshini Cafe", got.merchant)
        assertEquals("2026-12-18", got.dateIso)
        assertEquals("food_drinks", ReceiptParser.suggestCategory(categoryEngine, got.merchant))
        assertEquals(
            listOf(
                ParsedLineItem("Masala Dosa", 2, 18_000L),
                ParsedLineItem("Paneer Biryani", 1, 26_000L),
                ParsedLineItem("Filter Coffee", 3, 12_000L),
                ParsedLineItem("Fresh Lime Soda", 2, 10_000L),
            ),
            got.lineItems,
        )
    }

    @Test
    fun restaurantBillNoisyMlKitSplitColumnsAndSlashedZeroStillExtractsAllFourDishes() {
        // Simulates real-device ML Kit quirks: thin dashed dividers (h=3), slight Y tilt across
        // 3 columns, descender height differences, `1OO.OO` slashed zero, `120,00` comma-as-dot,
        // `180.0` single decimal, and `l00` / dropped `.00` after `x2`.
        val lines = listOf(
            OcrLine("UDUPI DARSHINI CAFE", left = 80, top = 60, right = 480, bottom = 104),
            OcrLine("----------------", left = 80, top = 190, right = 240, bottom = 193),
            OcrLine("----------------", left = 250, top = 190, right = 420, bottom = 193),
            OcrLine("----------------", left = 430, top = 190, right = 740, bottom = 193),
            OcrLine("Bill No: 4092", left = 80, top = 216, right = 260, bottom = 240),
            OcrLine("Date: 18-Dec-2026", left = 460, top = 216, right = 720, bottom = 240),
            OcrLine("----------------------------------------", left = 80, top = 258, right = 740, bottom = 261),
            // Row 1: single decimal `180.0` + slight tilt
            OcrLine("Masala Dosa", left = 80, top = 294, right = 260, bottom = 318),
            OcrLine("x2", left = 360, top = 300, right = 398, bottom = 318),
            OcrLine("180.0", left = 640, top = 304, right = 740, bottom = 326),
            // Row 2: tall descender `Paneer Biryani` + `260.OO` slashed zero
            OcrLine("Paneer Biryani", left = 80, top = 336, right = 300, bottom = 368),
            OcrLine("x1", left = 360, top = 342, right = 398, bottom = 360),
            OcrLine("260.OO", left = 640, top = 344, right = 740, bottom = 366),
            // Row 3: comma-as-decimal `120,00` + leading `I` -> `1`
            OcrLine("Filter Coffee", left = 80, top = 382, right = 280, bottom = 406),
            OcrLine("x3", left = 360, top = 388, right = 398, bottom = 406),
            OcrLine("I20,00", left = 640, top = 390, right = 740, bottom = 412),
            // Row 4: dropped `.00` (`100`) after `x2`
            OcrLine("Fresh Lime Soda", left = 80, top = 428, right = 310, bottom = 452),
            OcrLine("x2", left = 360, top = 434, right = 398, bottom = 452),
            OcrLine("100", left = 660, top = 434, right = 740, bottom = 456),
            OcrLine("Sub-Total", left = 80, top = 474, right = 230, bottom = 498),
            OcrLine("660.00", left = 640, top = 476, right = 740, bottom = 500),
            OcrLine("CGST 2.5%", left = 80, top = 514, right = 220, bottom = 538),
            OcrLine("16.50", left = 660, top = 516, right = 740, bottom = 540),
            OcrLine("SGST 2.5%", left = 80, top = 554, right = 220, bottom = 578),
            OcrLine("16.50", left = 660, top = 556, right = 740, bottom = 580),
            OcrLine("NET PAYABLE", left = 80, top = 610, right = 280, bottom = 640),
            OcrLine("Rs.693.00", left = 600, top = 614, right = 750, bottom = 644),
        )

        val got = ReceiptParser.parseLines(lines)
        assertEquals(69_300L, got.amountPaise)
        assertEquals("Udupi Darshini Cafe", got.merchant)
        assertEquals(
            listOf(
                ParsedLineItem("Masala Dosa", 2, 18_000L),
                ParsedLineItem("Paneer Biryani", 1, 26_000L),
                ParsedLineItem("Filter Coffee", 3, 12_000L),
                ParsedLineItem("Fresh Lime Soda", 2, 10_000L),
            ),
            got.lineItems,
        )
    }

    @Test
    fun repairOcrTextFixesWordsWithoutCorruptingCodesAndSpecificDomainStemsBeatMart() {
        assertEquals("FOOTWEAR ELECTRONICS", ReceiptParser.repairOcrText("F00TWEAR ELECTR0NICS"))
        assertEquals("HOTEL SHOES", ReceiptParser.repairOcrText("H0TEL SH0ES"))
        assertEquals("INV-2026-8841 #90421 5G A55 x2 29ABCDE1234F1Z5", ReceiptParser.repairOcrText("INV-2026-8841 #90421 5G A55 x2 29ABCDE1234F1Z5"))
        // Specificity check: footwear (5) > mart (3) with margin 2 -> high-confidence shopping
        val fw = categoryEngine.score("CITY FOOTWEAR MART", direction = "debit", extraBusiness = true)
        assertEquals("shopping", fw.category)
        val el = categoryEngine.score("APEX ELECTRONICS MART", direction = "debit", extraBusiness = true)
        assertEquals("shopping", el.category)
        val cm = categoryEngine.score("CITY MART", direction = "debit", extraBusiness = true)
        assertEquals("groceries", cm.category)
    }

    @Test
    fun rejectsImplausibleSingleDigitTotalWhenRealMultiDigitAmountExists() {
        val sample = """
            CITY FOOTWEAR MART
            Running Shoes   1,599.50
            TOTAL AMOUNT    Rs.1
        """.trimIndent()
        assertEquals(159_950L, ReceiptParser.parse(sample).amountPaise)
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
