package app.flashexpense.android.parser

import java.math.BigDecimal
import java.time.LocalDate
import java.time.temporal.ChronoUnit
import java.util.Locale
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * Single ML Kit OCR line with its image bounding box (pixels).
 * Pure-Kotlin value object (zero Android imports) so JVM tests can simulate exact spatial layouts.
 */
data class OcrLine(
    val text: String,
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
) {
    val height: Int get() = (bottom - top).coerceAtLeast(1)
    val centerY: Double get() = (top + bottom) / 2.0
}

/**
 * Single extracted item/dish row from a scanned receipt (Phase 4.2, D-182).
 * Amounts are strict integer paise (never floats).
 */
data class ParsedLineItem(
    val name: String,
    val qty: Int,
    val amountPaise: Long,
)

/**
 * Structured fields extracted strictly on-device from ML Kit OCR text (UpgradePhase 4–4.2, D-180–D-182).
 * Raw OCR text is discarded immediately after parsing and never uploaded off the phone.
 */
data class ParsedReceipt(
    val amountPaise: Long?,
    val merchant: String?,
    val dateIso: String?, // YYYY-MM-DD
    val returnDaysHint: Int?,
    val warrantyMonthsHint: Int?,
    val lineItems: List<ParsedLineItem> = emptyList(),
)

private data class VisualRow(
    val text: String,
    val maxHeight: Int,
    val top: Int,
)

/**
 * Pure-Kotlin Indian receipt / invoice parser v2 (zero Android framework imports; JVM unit-tested).
 * Handles Indian GST invoices, restaurant bills, retail receipts, and electronics warranty slips,
 * including OCR glyph repair, split-token Indian amount reassembly, and line-item dish extraction.
 */
object ReceiptParser {
    private val GSTIN_RE = Regex("\\b\\d{2}[A-Z]{5}\\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]\\b", RegexOption.IGNORE_CASE)
    private val PHONE_RE = Regex("(?<!\\d)(?:\\+?91[-\\s]?)?[6-9]\\d{9}(?!\\d)")
    private val PINCODE_RE = Regex("\\b[1-9]\\d{5}\\b")
    private val TIME_RE = Regex("\\b\\d{1,2}:\\d{2}(?::\\d{2})?\\s*(?:AM|PM)?\\b", RegexOption.IGNORE_CASE)
    private val PCT_RE = Regex("\\b\\d+(?:\\.\\d+)?\\s*%")
    private val QTY_RE = Regex(
        "(?:\\bx\\s*\\d+\\b|\\b\\d+\\s*x\\b|\\bqty\\s*[:=-]?\\s*\\d+\\b|\\b\\d+(?:\\.\\d+)?\\s*(?:pcs?|nos?|kg|gms?|gm|ml|ltrs?)\\b)",
        RegexOption.IGNORE_CASE,
    )
    private val DURATION_RE = Regex(
        "\\b\\d{1,3}\\s*-?\\s*(?:days?|months?|mos?|years?|yrs?|hrs?|hours?|mins?|minutes?|weeks?)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val INV_NO_RE = Regex(
        "(?:#\\s*[A-Z0-9/-]*\\d[A-Z0-9/-]*|\\b(?:inv(?:oice)?|bill|receipt|order|txn|ref|token|table|kot|cin|pan|hsn|sac)\\s*(?:no\\.?|num(?:ber)?|id|#)?\\s*[:#-]+\\s*[A-Z0-9/-]*\\d[A-Z0-9/-]*|\\bINV[-/]\\d[A-Z0-9/-]*)",
        RegexOption.IGNORE_CASE,
    )
    private val NEGATIVE_AMT_RE = Regex(
        "(?<![A-Za-z0-9])-\\s*(?:(?:Rs\\.?|INR|\u20B9)\\s*)?\\d[\\d,.]*(?:\\.\\d{1,2})?",
        RegexOption.IGNORE_CASE,
    )

    // OCR amount reassembly regexes (run after stripping dates, phones, GSTIN, invoice nos).
    private val ZERO_IN_NUM_RE = Regex("(?<=[\\d,.])[Oo]+(?=[\\d,.]|\\b)")
    private val ZERO_AFTER_CUR_RE = Regex("(?<=Rs\\.?\\s?|INR\\s?|\u20B9\\s?)[Oo](?=[\\d,.])", RegexOption.IGNORE_CASE)
    private val LEADING_ONE_IN_NUM_RE = Regex("(?<=^|\\s)[Il|](?=\\d{1,4}[.,]\\d{1,2}\\b)")
    private val SPLIT_COMMA_RE = Regex("(\\d)\\s*,\\s*(\\d{2,3}(?:\\b|[.,]))")
    private val SPLIT_DECIMAL_SPACE_RE = Regex("(\\d)\\s*\\.\\s*(\\d{1,2})\\b")
    private val CUR_SPLIT_SPACE_RE = Regex(
        "(Rs\\.?|INR|\u20B9)\\s*(\\d{1,2})\\s+[.,]?\\s*(\\d{3}(?:\\.\\d{1,2})?)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val CUR_DOT_THOUSANDS_RE = Regex(
        "(?<!\\d)(\\d{1,3})\\.(\\d{2,3}(?:\\.\\d{2,3})*\\.\\d{1,2})(?!\\d)",
    )
    private val COMMA_AS_DECIMAL_RE = Regex("(?<!\\d)(\\d{1,3}(?:,\\d{2,3})+),(\\d{2})(?!\\d)")
    private val SINGLE_COMMA_DECIMAL_RE = Regex("(?<![\\d,])(\\d{1,5}),(\\d{2})(?!\\d)")
    private val COLON_DECIMAL_RE = Regex("(?<![\\d:])(\\d{3,5}):(\\d{2})(?!\\d)")

    private val CURRENCY_AMT_RE = Regex(
        "(?:(?:Rs\\.?|INR|\u20B9)\\s*)(\\d{1,3}(?:,\\d{2,3})*(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?)",
        RegexOption.IGNORE_CASE,
    )
    private val DECIMAL_AMT_RE = Regex(
        "(?<![A-Za-z0-9./-])(\\d{1,3}(?:,\\d{2,3})*\\.\\d{2}|\\d+\\.\\d{2})(?![A-Za-z0-9./-])",
    )
    private val PURE_INT_RE = Regex("^[:=\\-\\s]*(\\d{1,3}(?:,\\d{2,3})*|\\d{1,6})\\s*$")

    private val TIER1_TOTAL_RE = Regex(
        "\\b(?:grand\\s*total|net\\s*payable|amount\\s*payable|total\\s*payable|final\\s*total|bill\\s*amount|invoice\\s*total|net\\s*total|total\\s*amount|to\\s*pay|you\\s*pay|net\\s*amt|total\\s*due)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val TIER2_TOTAL_RE = Regex("\\btotal\\b", RegexOption.IGNORE_CASE)
    private val TIER1_EXCLUDE_RE = Regex(
        "\\b(?:sub\\s*-?\\s*total|subtotal|savings?|discount|mrp|round\\s*off)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val TIER2_EXCLUDE_RE = Regex(
        "\\b(?:sub\\s*-?\\s*total|subtotal|qty|quantity|items?|cgst|sgst|igst|total\\s+tax|tax\\s+total|gst\\s+total|savings?|discount|mrp|round\\s*off)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val ITEM_TABLE_END_RE = Regex(
        "\\b(?:sub\\s*-?\\s*total|subtotal|cgst|sgst|igst|utgst|vat|cess|service\\s*charge|packing\\s*charge|delivery\\s*charge|tax(?:es)?|gst\\s*\\d|discount|savings?|cashback|coupon|round\\s*off|rounding|grand\\s*total|net\\s*payable|amount\\s*payable|total\\s*payable|total\\s*amount|bill\\s*amount|net\\s*total|final\\s*total|to\\s*pay|total\\s*due|thank\\s+you|amount\\s+in\\s+words|payment\\s+mode|paid\\s+via|change\\s+due)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val POLICY_LINE_RE = Regex(
        "\\b(?:return|exchange|replacement|warranty|guarantee|policy|valid\\s+for|within\\s+\\d+\\s+days?|no\\s+refund)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val DISCOUNT_LINE_RE = Regex(
        "\\b(?:discount|savings?|cashback|round\\s*off)\\b",
        RegexOption.IGNORE_CASE,
    )

    private val DIVIDER_LINE_RE = Regex("^[\\-_=*~•·.\\s]{4,}$")
    private val TABLE_HEADER_RE = Regex(
        "\\b(?:item|description|particulars)\\b.*\\b(?:qty|rate|amount|price|amt)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val HEADER_SKIP_RE = Regex(
        "^(?:(?:tax\\s+invoice|retail\\s+invoice|gst\\s+invoice|invoice|cash\\s+memo|bill\\s+of\\s+supply|receipt|original|duplicate|triplicate|customer\\s+copy|merchant\\s+copy|welcome|gstin|gst\\s*no|thank\\s+you|sl\\.?\\s*no|sr\\.?\\s*no)\\b|(?:cin|pan|tel|ph|phone|mob|mobile|date|time|bill\\s*no|bill\\s*date|inv(?:oice)?\\s*no|order\\s*id|table|cashier|token)\\s*(?:no\\.?|num\\.?|id)?\\s*[:#\\-\\d]).*$",
        RegexOption.IGNORE_CASE,
    )
    private val UI_CHROME_EXACT = setOf(
        "preview", "search", "search scratch", "sort", "view", "share", "file", "edit",
        "home", "new", "cut", "copy", "paste", "rename", "delete", "properties", "open",
        "print", "details", "favorites", "downloads", "documents", "desktop", "pictures",
        "screenshot", "screenshots", "windows", "explorer", "chrome", "back", "next",
        "close", "cancel", "save", "done", "more", "select", "gallery", "photos", "camera",
        "recents", "this pc", "quick access", "local disk", "name", "type", "size", "status",
        "scratch", "folder", "folders", "options", "tools", "help", "zoom", "rotate",
    )
    private val UI_CHROME_PREFIX_RE = Regex(
        "^(?:search\\s+|preview\\b|sort\\s+by\\b|view\\s+as\\b|this\\s+pc\\b|quick\\s+access\\b|local\\s+disk\\b|c:\\\\|d:\\\\|https?://|www\\.)",
        RegexOption.IGNORE_CASE,
    )
    private val FILE_EXT_RE = Regex("\\.(?:png|jpe?g|webp|pdf|bmp|gif|txt|docx?|xlsx?)\\b", RegexOption.IGNORE_CASE)
    private val ADDRESS_NOISE_RE = Regex(
        "\\b(?:road|rd|street|st|floor|flr|nagar|layout|cross|main|sector|phase|block|opp|near|plot|shop\\s*no|bengaluru|bangalore|mumbai|delhi|hyderabad|chennai|pune|kolkata|india)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val MERCHANT_BOOST_RE = Regex(
        "\\b(?:mart|store|stores|cafe|caf[e\u00E9]|restaurant|electronics|pvt|ltd|limited|llp|pharmacy|medicals?|hotel|darshini|footwear|supermarket|hypermarket|mall|bakery|sweets|jewellers|traders|enterprises|opticals|clinic|hospital|diagnostics|garments|textiles|books?|hardware|motors|fuels|salon|spa|pizza|kitchen|bistro|bhavan|mess|dhaba|emporium|bazaar|market|digital|appliances|fashion|apparel|shoes|mobiles|telecom)\\b",
        RegexOption.IGNORE_CASE,
    )

    // OCR glyph repair helpers (word-context only; skips codes, units, ordinals, and short tokens).
    private val TOKEN_WRAP_RE = Regex("^([^A-Za-z0-9]*)([A-Za-z0-9]+)([^A-Za-z0-9]*)$")
    private val CODE_OR_UNIT_RE = Regex(
        "^(?:[xX]\\d+|\\d+[xX]|\\d+(?:st|nd|rd|th|g|d|m|l|ml|mg|kg|gm|gms|rs|gb|tb|mb|kb|hz|cm|mm|px|w|v)|[A-Za-z]\\d+[A-Za-z]?|\\d+[A-Za-z])$",
        RegexOption.IGNORE_CASE,
    )
    private val OCR_WORD_CHARS_RE = Regex("^[A-Za-z015]+$")

    // Line-item extraction helpers.
    private val LEADING_SERIAL_RE = Regex("^\\d{1,2}[.)]\\s+")
    private val ITEM_QTY_X_RE = Regex("(?:^|\\s|\\()x\\s*(\\d{1,2})(?:\\)|\\s|$)", RegexOption.IGNORE_CASE)
    private val ITEM_X_QTY_RE = Regex("(?:^|\\s|\\()(\\d{1,2})\\s*x(?:\\)|\\s|$)", RegexOption.IGNORE_CASE)
    private val ITEM_QTY_WORD_RE = Regex("\\bqty\\s*[:=-]?\\s*(\\d{1,2})\\b", RegexOption.IGNORE_CASE)
    private val TRAILING_QTY_RATE_RE = Regex("^(.*?)\\s+(\\d{1,2})\\s+(?:(?:Rs\\.?|INR|\u20B9)\\s*)?(\\d{1,3}(?:,\\d{2,3})*\\.\\d{2}|\\d+\\.\\d{2})\\s*$", RegexOption.IGNORE_CASE)
    private val TRAILING_QTY_INT_RE = Regex("^(.*?)\\s+(\\d{1,2})\\s*$")
    private val NON_QTY_PREV_WORDS = setOf(
        "size", "no", "pack", "gb", "tb", "mb", "ml", "mg", "kg", "gm", "cm", "mm", "inch", "in",
        "ft", "w", "v", "mah", "hz", "pro", "max", "plus", "gen", "series", "tier", "type",
        "level", "combo", "set", "model", "version", "ver", "part", "grade", "number", "num",
    )
    private val ITEM_STOP_NAMES = setOf(
        "total", "subtotal", "sub total", "tax", "gst", "cgst", "sgst", "igst", "qty", "amount",
        "price", "rate", "discount", "savings", "cash", "upi", "card", "change", "balance", "paid",
        "tendered", "net", "gross", "round off", "rounding", "payable", "bill", "invoice", "receipt",
    )
    private val ITEM_ANY_AMT_RE = Regex(
        "(?:(?:Rs\\.?|INR|\u20B9)\\s*)(\\d{1,3}(?:,\\d{2,3})*(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?)|(?<![A-Za-z0-9./-])(\\d{1,3}(?:,\\d{2,3})*\\.\\d{1,2}|\\d+\\.\\d{1,2})(?![A-Za-z0-9./-])",
        RegexOption.IGNORE_CASE,
    )
    private val ITEM_TRAILING_INT_RE = Regex("^(.*\\S)\\s+(\\d{1,5})\\s*$")

    private val DATE_ISO_RE = Regex("\\b(20\\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\\d|3[01])\\b")
    private val DATE_DMY_RE = Regex("\\b(0?[1-9]|[12]\\d|3[01])[-/.](0?[1-9]|1[0-2])[-/.](20\\d{2}|\\d{2})\\b")
    private val DATE_DMONY_RE = Regex(
        "\\b(0?[1-9]|[12]\\d|3[01])[-\\s]+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[-\\s,]+(20\\d{2}|\\d{2})\\b",
        RegexOption.IGNORE_CASE,
    )
    private val DATE_MONDY_RE = Regex(
        "\\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\s+(0?[1-9]|[12]\\d|3[01]),?\\s+(20\\d{2})\\b",
        RegexOption.IGNORE_CASE,
    )
    private val RETURN_HINT_RE = Regex(
        "(?:(\\d{1,2})\\s*-?\\s*days?\\s+(?:return|replacement|exchange)|(?:return|replacement|exchange)\\s+(?:within\\s+|window\\s*:?\\s*|policy\\s*:?\\s*)?(\\d{1,2})\\s*days?)",
        RegexOption.IGNORE_CASE,
    )
    private val WARRANTY_HINT_RE = Regex(
        "(?:(\\d{1,2})\\s*-?\\s*(years?|yrs?|months?|mos?)\\s+(?:manufacturer\\s+|brand\\s+|limited\\s+|std\\s+)?warranty|warranty\\s*(?::|-|of|for)?\\s*(\\d{1,2})\\s*-?\\s*(years?|yrs?|months?|mos?))",
        RegexOption.IGNORE_CASE,
    )
    private val MONTHS = mapOf(
        "jan" to 1, "feb" to 2, "mar" to 3, "apr" to 4, "may" to 5, "jun" to 6,
        "jul" to 7, "aug" to 8, "sep" to 9, "oct" to 10, "nov" to 11, "dec" to 12,
    )

    /** Plain-string entry point (useful when bounding boxes are unavailable or in simple tests). */
    fun parse(ocrText: String): ParsedReceipt {
        val rows = ocrText
            .replace("\r\n", "\n")
            .split('\n')
            .map { normalizeSpace(it) }
            .filter { it.isNotEmpty() }
            .mapIndexed { idx, text -> VisualRow(text = text, maxHeight = 0, top = idx) }
        return parseRows(rows, ocrText)
    }

    /**
     * Spatial entry point: clusters ML Kit `Text.Line` items with overlapping Y-centers into
     * horizontal visual rows sorted left-to-right before running extraction.
     */
    fun parseLines(ocrLines: List<OcrLine>): ParsedReceipt {
        val rows = reconstructRows(ocrLines)
        if (rows.isEmpty()) return ParsedReceipt(null, null, null, null, null, emptyList())
        val joinedText = rows.joinToString("\n") { it.text }
        return parseRows(rows, joinedText)
    }

    /**
     * Repair OCR digit-inside-word confusions (`0`->`O`/`o`, `1`->`I`/`l`, `5`->`S`/`s`) strictly
     * inside alphabetic word tokens (e.g. `F00TWEAR` -> `FOOTWEAR`, `ELECTR0NICS` -> `ELECTRONICS`).
     * Never mutates GSTINs, dates, prices, invoice numbers, quantities, or short alphanumeric codes.
     */
    fun repairOcrText(text: String): String {
        if (text.isBlank()) return text
        return text.split(Regex("\\s+")).joinToString(" ") { rawTok ->
            if (rawTok.isEmpty() || !rawTok.any { it == '0' || it == '1' || it == '5' }) return@joinToString rawTok
            if (GSTIN_RE.containsMatchIn(rawTok) || PHONE_RE.containsMatchIn(rawTok)) return@joinToString rawTok
            if (CURRENCY_AMT_RE.containsMatchIn(rawTok) || rawTok.startsWith("Rs.", ignoreCase = true) || rawTok.startsWith("₹")) {
                return@joinToString rawTok
            }
            if (rawTok.startsWith("#") || '-' in rawTok || '/' in rawTok || ':' in rawTok) return@joinToString rawTok
            val m = TOKEN_WRAP_RE.matchEntire(rawTok) ?: return@joinToString rawTok
            val (prefix, core, suffix) = m.destructured
            if (core.length < 4 || CODE_OR_UNIT_RE.matches(core)) return@joinToString rawTok
            if (!OCR_WORD_CHARS_RE.matches(core)) return@joinToString rawTok
            val letters = core.count { it.isLetter() }
            val digits = core.count { it.isDigit() }
            if (letters < 2 || digits == 0 || digits > letters) return@joinToString rawTok

            val upperCount = core.count { it.isUpperCase() }
            val lowerCount = core.count { it.isLowerCase() }
            val mostlyUpper = upperCount > lowerCount
            val chars = core.toCharArray()
            for (i in chars.indices) {
                val c = chars[i]
                if (c != '0' && c != '1' && c != '5') continue
                val prevLetter = i > 0 && chars[i - 1].isLetter()
                val nextLetter = i + 1 < chars.size && chars[i + 1].isLetter()
                val prevUpper = prevLetter && chars[i - 1].isUpperCase()
                val nextUpper = nextLetter && chars[i + 1].isUpperCase()
                val prevLower = prevLetter && chars[i - 1].isLowerCase()
                val useUpper = when {
                    mostlyUpper && !prevLower -> true
                    prevUpper && (nextUpper || i == chars.lastIndex) -> true
                    i == 0 && mostlyUpper -> true
                    else -> false
                }
                chars[i] = when (c) {
                    '0' -> if (useUpper) 'O' else 'o'
                    '1' -> if (useUpper) 'I' else 'l'
                    '5' -> if (useUpper) 'S' else 's'
                    else -> c
                }
            }
            prefix + String(chars) + suffix
        }
    }

    /**
     * On-device category suggestion for a scanned bill using `CategoryEngine` (`categorise-2.0.0`).
     * Scores extracted merchant first (with `extraBusiness = true` so store headers never fall into
     * `people`), then falls back to item lines if needed. Never transmits OCR text off-device.
     */
    fun suggestCategory(
        engine: CategoryEngine,
        merchant: String?,
        fallbackLines: List<String> = emptyList(),
    ): String? {
        if (!merchant.isNullOrBlank()) {
            val repairedMerchant = repairOcrText(merchant)
            val res = engine.score(repairedMerchant, direction = "debit", extraBusiness = true)
            if (res.category != "uncategorised") return res.category
            val sug = res.suggested
            if (!sug.isNullOrBlank() && sug != "uncategorised") return sug
        }
        val cleanFallback = fallbackLines
            .map { normalizeSpace(it) }
            .filter { line ->
                line.length >= 3 &&
                    !DIVIDER_LINE_RE.matches(line) &&
                    !HEADER_SKIP_RE.matches(line) &&
                    !POLICY_LINE_RE.containsMatchIn(line) &&
                    !TIER1_TOTAL_RE.containsMatchIn(line) &&
                    !UI_CHROME_PREFIX_RE.containsMatchIn(line) &&
                    line.lowercase(Locale.ROOT) !in UI_CHROME_EXACT
            }
        var weakFallback: String? = null
        for (line in cleanFallback) {
            val cleaned = repairOcrText(cleanForAmount(line))
            val res = engine.score(cleaned, direction = "debit", extraBusiness = true)
            if (res.category != "uncategorised" && res.category != "people") return res.category
            if (weakFallback == null && !res.suggested.isNullOrBlank() && res.suggested != "uncategorised" && res.suggested != "people") {
                weakFallback = res.suggested
            }
        }
        return weakFallback
    }

    /** Expose reconstructed row texts for on-device fallback item categorisation (never leaves phone). */
    fun visualRowTexts(ocrLines: List<OcrLine>): List<String> = reconstructRows(ocrLines).map { it.text }

    private fun parseRows(rows: List<VisualRow>, fullText: String): ParsedReceipt {
        if (rows.isEmpty()) return ParsedReceipt(null, null, null, null, null, emptyList())
        val lines = rows.map { it.text }
        val amount = extractTotalPaise(lines)
        val merchant = extractMerchant(rows)
        val dateIso = extractDate(fullText)
        val returnDays = extractReturnDays(fullText)
        val warrantyMonths = extractWarrantyMonths(fullText)
        val lineItems = extractLineItems(rows, merchant)
        return ParsedReceipt(amount, merchant, dateIso, returnDays, warrantyMonths, lineItems)
    }

    private fun reconstructRows(ocrLines: List<OcrLine>): List<VisualRow> {
        val clean = ocrLines
            .map { it.copy(text = normalizeSpace(it.text)) }
            .filter { it.text.isNotEmpty() }
        if (clean.isEmpty()) return emptyList()

        // Exclude tiny dashed divider lines from medianHeight so they never collapse row tolerance.
        val textHeights = clean
            .filter { !DIVIDER_LINE_RE.matches(it.text) && it.text.length >= 2 }
            .map { it.height }
            .sorted()
            .ifEmpty { clean.map { it.height }.sorted() }
        val medianHeight = textHeights[textHeights.size / 2].toDouble().coerceAtLeast(1.0)
        val yTol = (medianHeight * 0.65).coerceAtLeast(4.0)

        val sorted = clean.sortedWith(compareBy<OcrLine> { it.centerY }.thenBy { it.left })
        val groups = ArrayList<MutableList<OcrLine>>()
        var anchorY = sorted[0].centerY
        var anchorTop = sorted[0].top
        var anchorBottom = sorted[0].bottom
        var anchorMaxH = sorted[0].height
        var current = ArrayList<OcrLine>().apply { add(sorted[0]) }
        groups.add(current)

        fun horizontallyDisjoint(grp: List<OcrLine>, cand: OcrLine): Boolean {
            val candW = (cand.right - cand.left).coerceAtLeast(1)
            return grp.none { other ->
                val otherW = (other.right - other.left).coerceAtLeast(1)
                val overlapX = min(other.right, cand.right) - max(other.left, cand.left)
                overlapX >= min(candW, otherW) * 0.5
            }
        }

        for (i in 1 until sorted.size) {
            val line = sorted[i]
            val localTol = max(yTol, min(line.height, anchorMaxH) * 0.55)
            val overlapY = min(line.bottom, anchorBottom) - max(line.top, anchorTop)
            val sharesBand = overlapY >= min(line.height, anchorMaxH) * 0.35
            if ((abs(line.centerY - anchorY) <= localTol || sharesBand) && horizontallyDisjoint(current, line)) {
                current.add(line)
                anchorY = current.map { it.centerY }.average()
                anchorTop = min(anchorTop, line.top)
                anchorBottom = max(anchorBottom, line.bottom)
                anchorMaxH = max(anchorMaxH, line.height)
            } else {
                current = ArrayList<OcrLine>().apply { add(line) }
                groups.add(current)
                anchorY = line.centerY
                anchorTop = line.top
                anchorBottom = line.bottom
                anchorMaxH = line.height
            }
        }

        return groups.map { grp ->
            grp.sortBy { it.left }
            VisualRow(
                text = normalizeSpace(grp.joinToString(" ") { it.text }),
                maxHeight = grp.maxOf { it.height },
                top = grp.minOf { it.top },
            )
        }.filter { it.text.isNotEmpty() }
    }

    private fun normalizeSpace(s: String): String = s.trim().replace(Regex("\\s+"), " ")

    /**
     * Reassemble ML Kit split/corrupted Indian currency tokens on a cleaned line:
     * - `1,599.5O` -> `1,599.50`
     * - `Rs.1 ,599.50` -> `Rs.1,599.50`
     * - `Rs.1 599.50` -> `Rs.1,599.50` (currency-prefixed only, never joins bare qty `2 240.00`)
     * - `Rs.1.599.50` -> `Rs.1,599.50`
     * - `Rs.1,599,50` -> `Rs.1,599.50`
     */
    private fun normalizeAmountText(cleanedLine: String): String {
        var s = cleanedLine
        repeat(4) {
            s = ZERO_IN_NUM_RE.replace(s) { m -> "0".repeat(m.value.length) }
            s = ZERO_AFTER_CUR_RE.replace(s, "0")
        }
        s = LEADING_ONE_IN_NUM_RE.replace(s, "1")
        repeat(2) {
            s = SPLIT_COMMA_RE.replace(s) { m -> "${m.groupValues[1]},${m.groupValues[2]}" }
        }
        s = SPLIT_DECIMAL_SPACE_RE.replace(s) { m -> "${m.groupValues[1]}.${m.groupValues[2]}" }
        s = CUR_SPLIT_SPACE_RE.replace(s) { m -> "${m.groupValues[1]}${m.groupValues[2]},${m.groupValues[3]}" }
        s = CUR_DOT_THOUSANDS_RE.replace(s) { m ->
            val rest = m.groupValues[2]
            val lastDot = rest.lastIndexOf('.')
            val intTail = rest.substring(0, lastDot).replace('.', ',')
            val frac = rest.substring(lastDot + 1)
            "${m.groupValues[1]},$intTail.$frac"
        }
        s = COMMA_AS_DECIMAL_RE.replace(s) { m -> "${m.groupValues[1]}.${m.groupValues[2]}" }
        s = SINGLE_COMMA_DECIMAL_RE.replace(s) { m -> "${m.groupValues[1]}.${m.groupValues[2]}" }
        s = COLON_DECIMAL_RE.replace(s) { m -> "${m.groupValues[1]}.${m.groupValues[2]}" }
        return s
    }

    private fun cleanForAmount(line: String): String {
        var s = GSTIN_RE.replace(line, " ")
        s = PHONE_RE.replace(s, " ")
        s = DATE_ISO_RE.replace(s, " ")
        s = DATE_DMONY_RE.replace(s, " ")
        s = DATE_MONDY_RE.replace(s, " ")
        s = DATE_DMY_RE.replace(s, " ")
        s = TIME_RE.replace(s, " ")
        s = INV_NO_RE.replace(s, " ")
        s = DURATION_RE.replace(s, " ")
        s = PCT_RE.replace(s, " ")
        s = QTY_RE.replace(s, " ")
        s = NEGATIVE_AMT_RE.replace(s, " ")
        return normalizeAmountText(s)
    }

    private fun parseRupeeNumber(raw: String, allowLargeInteger: Boolean): Long? {
        val clean = raw.replace(",", "").trim()
        if (clean.isEmpty()) return null
        if (!allowLargeInteger && '.' !in clean && clean.length >= 6) return null
        return try {
            val paise = BigDecimal(clean).movePointRight(2).longValueExact()
            if (paise in 100L..10_000_000_00L) paise else null // Rs.1 to Rs.1,00,00,000
        } catch (_: Exception) {
            null
        }
    }

    private fun preferMultiDigit(amounts: List<Long>): List<Long> {
        if (amounts.size <= 1) return amounts
        val multi = amounts.filter { it >= 1000L }
        return if (multi.isNotEmpty()) multi else amounts
    }

    private fun currencyAmountsOnLine(line: String): List<Long> {
        if (POLICY_LINE_RE.containsMatchIn(line) || DISCOUNT_LINE_RE.containsMatchIn(line)) return emptyList()
        val safe = cleanForAmount(line)
        return CURRENCY_AMT_RE.findAll(safe)
            .mapNotNull { parseRupeeNumber(it.groupValues[1], allowLargeInteger = true) }
            .toList()
    }

    private fun decimalAmountsOnLine(line: String): List<Long> {
        if (POLICY_LINE_RE.containsMatchIn(line) || DISCOUNT_LINE_RE.containsMatchIn(line)) return emptyList()
        val safe = PINCODE_RE.replace(cleanForAmount(line), " ")
        return DECIMAL_AMT_RE.findAll(safe)
            .mapNotNull { parseRupeeNumber(it.groupValues[1], allowLargeInteger = false) }
            .toList()
    }

    private fun amountsOnTotalLine(line: String, keywordMatch: MatchResult): List<Long> {
        val cur = currencyAmountsOnLine(line)
        val dec = decimalAmountsOnLine(line)
        val combined = when {
            cur.isNotEmpty() && dec.isNotEmpty() -> {
                // If currency regex only caught a clipped single-digit rupee (e.g. `Rs.1`) while a
                // larger decimal exists on the same row (e.g. `599.50`), prefer multi-digit amounts.
                val bestCur = cur.maxOrNull() ?: 0L
                val bestDec = dec.maxOrNull() ?: 0L
                if (bestCur < 1000L && bestDec >= 1000L) dec else cur
            }
            cur.isNotEmpty() -> cur
            dec.isNotEmpty() -> dec
            else -> emptyList()
        }
        if (combined.isNotEmpty()) return preferMultiDigit(combined)

        val after = cleanForAmount(line.substring(keywordMatch.range.last + 1))
        val intHit = PURE_INT_RE.matchEntire(after)?.groupValues?.get(1)
        if (intHit != null) {
            parseRupeeNumber(intHit, allowLargeInteger = false)?.let { return listOf(it) }
        }
        return emptyList()
    }

    private fun amountsOnNextValueLine(nextLine: String): List<Long> {
        if (POLICY_LINE_RE.containsMatchIn(nextLine) || DISCOUNT_LINE_RE.containsMatchIn(nextLine)) return emptyList()
        if (TIER1_EXCLUDE_RE.containsMatchIn(nextLine)) return emptyList()
        val strippedWords = CURRENCY_AMT_RE.replace(normalizeAmountText(nextLine), " ")
            .split(Regex("[^A-Za-z]+"))
            .filter { it.length >= 2 }
        if (strippedWords.size > 2) return emptyList()
        val cur = currencyAmountsOnLine(nextLine)
        if (cur.isNotEmpty()) return preferMultiDigit(cur)
        return preferMultiDigit(decimalAmountsOnLine(nextLine))
    }

    private fun extractTotalPaise(lines: List<String>): Long? {
        val docCurrencyPool = lines
            .filter { !POLICY_LINE_RE.containsMatchIn(it) && !TIER2_EXCLUDE_RE.containsMatchIn(it) }
            .flatMap { currencyAmountsOnLine(it) }
        val docDecimalPool = lines
            .filter { !POLICY_LINE_RE.containsMatchIn(it) && !TIER2_EXCLUDE_RE.containsMatchIn(it) }
            .flatMap { decimalAmountsOnLine(it) }
        val hasMultiDigitInDoc = (docCurrencyPool.maxOrNull() ?: 0L) >= 1000L ||
            (docDecimalPool.maxOrNull() ?: 0L) >= 1000L

        fun acceptable(cand: Long): Boolean = cand >= 1000L || !hasMultiDigitInDoc

        // Tier 1: Explicit Grand Total / Net Payable / Bill Amount / Total Amount (bottom-up)
        for (i in lines.indices.reversed()) {
            val line = lines[i]
            if (POLICY_LINE_RE.containsMatchIn(line) || TIER1_EXCLUDE_RE.containsMatchIn(line)) continue
            val m = TIER1_TOTAL_RE.find(line) ?: continue
            val direct = amountsOnTotalLine(line, m).filter(::acceptable)
            if (direct.isNotEmpty()) return direct.last()
            if (i + 1 < lines.size) {
                val nextLineAmts = amountsOnNextValueLine(lines[i + 1]).filter(::acceptable)
                if (nextLineAmts.isNotEmpty()) return nextLineAmts.first()
            }
        }
        // Tier 2: Plain "Total" (excluding subtotal / qty / tax / discount / policy)
        for (i in lines.indices.reversed()) {
            val line = lines[i]
            if (POLICY_LINE_RE.containsMatchIn(line) || TIER2_EXCLUDE_RE.containsMatchIn(line)) continue
            val m = TIER2_TOTAL_RE.find(line) ?: continue
            val direct = amountsOnTotalLine(line, m).filter(::acceptable)
            if (direct.isNotEmpty()) return direct.last()
            if (i + 1 < lines.size) {
                val nextLineAmts = amountsOnNextValueLine(lines[i + 1]).filter(::acceptable)
                if (nextLineAmts.isNotEmpty()) return nextLineAmts.first()
            }
        }
        // Tier 3: Largest positive currency-marked amount (or `.dd` decimal if no currency symbol).
        val bestCur = docCurrencyPool.filter(::acceptable).maxOrNull()
        if (bestCur != null) return bestCur
        return docDecimalPool.filter(::acceptable).maxOrNull()
    }

    private fun extractMerchant(rows: List<VisualRow>): String? {
        val heights = rows.map { it.maxHeight }.filter { it > 0 }.sorted()
        val medianHeight = if (heights.isNotEmpty()) heights[heights.size / 2].toDouble() else 0.0

        val headerLimit = rows.indexOfFirst { row ->
            DIVIDER_LINE_RE.matches(row.text) ||
                TABLE_HEADER_RE.containsMatchIn(row.text) ||
                TIER1_TOTAL_RE.containsMatchIn(row.text) ||
                CURRENCY_AMT_RE.containsMatchIn(normalizeAmountText(row.text)) ||
                DECIMAL_AMT_RE.containsMatchIn(normalizeAmountText(row.text))
        }.let { idx -> if (idx in 1..16) idx else min(rows.size, 14) }

        var bestScore = Int.MIN_VALUE
        var bestLine: String? = null

        for (i in 0 until headerLimit) {
            val row = rows[i]
            val line = row.text
            if (line.length < 3 || line.length > 64) continue
            val repaired = repairOcrText(line)
            val lower = repaired.lowercase(Locale.ROOT)
            if (lower in UI_CHROME_EXACT) continue
            if (UI_CHROME_PREFIX_RE.containsMatchIn(repaired)) continue
            if (FILE_EXT_RE.containsMatchIn(repaired)) continue
            if (HEADER_SKIP_RE.matches(repaired)) continue
            if (POLICY_LINE_RE.containsMatchIn(repaired)) continue
            if (GSTIN_RE.containsMatchIn(line) || PHONE_RE.containsMatchIn(line)) continue
            if (DATE_ISO_RE.containsMatchIn(line) || DATE_DMY_RE.containsMatchIn(line) || DATE_DMONY_RE.containsMatchIn(line)) continue
            if (PINCODE_RE.containsMatchIn(line)) continue
            if (ADDRESS_NOISE_RE.containsMatchIn(repaired) && (line.count { it == ',' } >= 1 || line.any { it.isDigit() })) continue
            if ('@' in line || '\\' in line || '/' in line) continue

            val letters = repaired.count { it.isLetter() }
            val digits = repaired.count { it.isDigit() }
            if (letters < 3 || digits > letters / 2) continue

            val words = repaired.split(Regex("\\s+")).filter { it.any { c -> c.isLetter() } }
            if (words.isEmpty() || words.size > 8) continue
            if (words.all { it.lowercase(Locale.ROOT) in UI_CHROME_EXACT }) continue

            var score = 0
            val hasBusinessToken = MERCHANT_BOOST_RE.containsMatchIn(repaired)
            if (hasBusinessToken) score += 4
            val isAllCaps = letters >= 4 && repaired == repaired.uppercase(Locale.ROOT)
            if (isAllCaps) score += 2
            if (medianHeight > 0.0 && row.maxHeight >= medianHeight * 1.15) score += 3
            if (words.size in 2..5) score += 2
            if (words.size == 1 && !hasBusinessToken && !isAllCaps && repaired.length <= 10) score -= 3
            if (ADDRESS_NOISE_RE.containsMatchIn(repaired)) score -= 2

            if (score > bestScore) {
                bestScore = score
                bestLine = repaired
            }
        }

        val chosen = bestLine?.takeIf { bestScore >= 1 } ?: return null
        val trimmed = chosen
            .replace(Regex("\\b(?:PVT\\.?\\s*LTD\\.?|PRIVATE\\s+LIMITED|LIMITED|LLP)\\b", RegexOption.IGNORE_CASE), "")
            .trim(' ', '-', ':', '|', '*')
        if (trimmed.length < 2) return null
        val allCaps = trimmed == trimmed.uppercase(Locale.ROOT)
        return if (allCaps) {
            trimmed.lowercase(Locale.ROOT).split(Regex("\\s+")).joinToString(" ") { w ->
                w.replaceFirstChar { c -> c.titlecaseChar() }
            }.take(60)
        } else {
            trimmed.take(60)
        }
    }

    /**
     * Extract structured restaurant/retail line items positioned above Sub-Total / Tax / Discount /
     * Total rows and below the header/bill-no block.
     */
    private fun extractLineItems(rows: List<VisualRow>, merchant: String?): List<ParsedLineItem> {
        val merchantLower = merchant?.lowercase(Locale.ROOT)
        val out = ArrayList<ParsedLineItem>()
        for (row in rows) {
            val raw = row.text
            if (raw.length < 3 || DIVIDER_LINE_RE.matches(raw)) continue
            val lower = raw.lowercase(Locale.ROOT)
            if (lower in UI_CHROME_EXACT || UI_CHROME_PREFIX_RE.containsMatchIn(raw)) continue
            if (TABLE_HEADER_RE.containsMatchIn(raw)) continue
            if (merchantLower != null && repairOcrText(raw).lowercase(Locale.ROOT).startsWith(merchantLower)) continue

            // Stop once we enter summary/tax/discount/total/policy footer.
            if (ITEM_TABLE_END_RE.containsMatchIn(raw) || POLICY_LINE_RE.containsMatchIn(raw) || DISCOUNT_LINE_RE.containsMatchIn(raw)) {
                if (out.isNotEmpty() || TIER1_TOTAL_RE.containsMatchIn(raw)) break
                continue
            }
            if (TIER2_TOTAL_RE.containsMatchIn(raw)) {
                if (out.isNotEmpty()) break
                continue
            }
            if (HEADER_SKIP_RE.matches(raw) || GSTIN_RE.containsMatchIn(raw) || PHONE_RE.containsMatchIn(raw)) continue
            if (PINCODE_RE.containsMatchIn(raw)) continue
            if (NEGATIVE_AMT_RE.containsMatchIn(raw)) continue

            // Strip dates/times/invoice nos/percentages before finding the rightmost item amount,
            // while keeping quantity tokens so we can extract qty cleanly.
            var norm = DATE_ISO_RE.replace(raw, " ")
            norm = DATE_DMONY_RE.replace(norm, " ")
            norm = DATE_MONDY_RE.replace(norm, " ")
            norm = DATE_DMY_RE.replace(norm, " ")
            norm = TIME_RE.replace(norm, " ")
            norm = INV_NO_RE.replace(norm, " ")
            norm = PCT_RE.replace(norm, " ")
            norm = normalizeAmountText(norm)

            val matches = ITEM_ANY_AMT_RE.findAll(norm).toList()
            val amountPaise: Long
            var labelPart: String
            if (matches.isNotEmpty()) {
                val lastMatch = matches.last()
                val numStr = lastMatch.groupValues[1].ifEmpty { lastMatch.groupValues[2] }
                val hasCurrency = lastMatch.groupValues[1].isNotEmpty()
                amountPaise = parseRupeeNumber(numStr, allowLargeInteger = hasCurrency) ?: continue
                labelPart = norm.substring(0, lastMatch.range.first).trim()
            } else {
                // Fallback when ML Kit drops `.00` on an item row that carries an explicit qty (`x2 100`).
                val hasQty = ITEM_QTY_X_RE.containsMatchIn(norm) ||
                    ITEM_X_QTY_RE.containsMatchIn(norm) ||
                    ITEM_QTY_WORD_RE.containsMatchIn(norm)
                if (!hasQty) continue
                val tm = ITEM_TRAILING_INT_RE.matchEntire(norm) ?: continue
                val beforeInt = tm.groupValues[1].trim()
                if (!ITEM_QTY_X_RE.containsMatchIn(beforeInt) && !ITEM_X_QTY_RE.containsMatchIn(beforeInt) && !ITEM_QTY_WORD_RE.containsMatchIn(beforeInt)) {
                    continue
                }
                amountPaise = parseRupeeNumber(tm.groupValues[2], allowLargeInteger = false) ?: continue
                labelPart = beforeInt
            }
            if (labelPart.count { it.isLetter() } < 2) continue

            // Extract qty from `x2`, `2x`, `(x2)`, `qty: 2`, or `<qty> <rate.dd>`, or trailing `<qty>`
            // (guarding against `Size 9`, `Pack 2`, `128 GB`, etc.).
            var qty = 1
            val xRight = ITEM_QTY_X_RE.find(labelPart)
            val xLeft = if (xRight == null) ITEM_X_QTY_RE.find(labelPart) else null
            val qtyWord = if (xRight == null && xLeft == null) ITEM_QTY_WORD_RE.find(labelPart) else null
            when {
                xRight != null -> {
                    qty = (xRight.groupValues[1].toIntOrNull() ?: 1).coerceIn(1, 99)
                    labelPart = labelPart.removeRange(xRight.range).trim()
                }
                xLeft != null -> {
                    qty = (xLeft.groupValues[1].toIntOrNull() ?: 1).coerceIn(1, 99)
                    labelPart = labelPart.removeRange(xLeft.range).trim()
                }
                qtyWord != null -> {
                    qty = (qtyWord.groupValues[1].toIntOrNull() ?: 1).coerceIn(1, 99)
                    labelPart = labelPart.removeRange(qtyWord.range).trim()
                }
                else -> {
                    val qr = TRAILING_QTY_RATE_RE.matchEntire(labelPart)
                    if (qr != null) {
                        qty = (qr.groupValues[2].toIntOrNull() ?: 1).coerceIn(1, 99)
                        labelPart = qr.groupValues[1].trim()
                    } else {
                        val qi = TRAILING_QTY_INT_RE.matchEntire(labelPart)
                        if (qi != null) {
                            val before = qi.groupValues[1].trim()
                            val prevWord = before.substringAfterLast(' ').lowercase(Locale.ROOT).trim('(', ')', '.', '-', ':')
                            val n = qi.groupValues[2].toIntOrNull()
                            if (n != null && n in 1..20 && prevWord !in NON_QTY_PREV_WORDS && before.count { it.isLetter() } >= 2) {
                                qty = n
                                labelPart = before
                            }
                        }
                    }
                }
            }

            // Strip any trailing serial number, unit rate, currency marker, or dangling punctuation.
            var cleanedName = LEADING_SERIAL_RE.replace(labelPart, "")
            cleanedName = DECIMAL_AMT_RE.replace(cleanedName, " ")
            cleanedName = cleanedName.replace(Regex("\\b(?:Rs\\.?|INR|\u20B9)\\b", RegexOption.IGNORE_CASE), " ")
            cleanedName = normalizeSpace(cleanedName).trim(' ', '-', ':', '|', '*', '@', '(', ')')
            if (cleanedName.count { it.isLetter() } < 2 || cleanedName.length > 80) continue
            cleanedName = repairOcrText(cleanedName)
            val cleanedLower = cleanedName.lowercase(Locale.ROOT)
            if (cleanedLower in ITEM_STOP_NAMES || cleanedLower in UI_CHROME_EXACT) continue
            if (ADDRESS_NOISE_RE.containsMatchIn(cleanedName) && cleanedName.count { it == ',' } >= 1) continue

            val finalName = if (cleanedName.count { it.isLetter() } >= 4 && cleanedName == cleanedName.uppercase(Locale.ROOT)) {
                cleanedName.lowercase(Locale.ROOT).split(Regex("\\s+")).joinToString(" ") { w ->
                    w.replaceFirstChar { c -> c.titlecaseChar() }
                }
            } else {
                cleanedName
            }
            out.add(ParsedLineItem(name = finalName.take(64), qty = qty, amountPaise = amountPaise))
            if (out.size >= 40) break
        }
        return out
    }

    private fun extractDate(text: String): String? {
        DATE_ISO_RE.find(text)?.let { m ->
            return safeDate(m.groupValues[1].toInt(), m.groupValues[2].toInt(), m.groupValues[3].toInt())
        }
        DATE_DMONY_RE.find(text)?.let { m ->
            val d = m.groupValues[1].toInt()
            val mo = MONTHS[m.groupValues[2].lowercase(Locale.ROOT).take(3)] ?: return@let
            val y = normalizeYear(m.groupValues[3].toInt())
            return safeDate(y, mo, d)
        }
        DATE_MONDY_RE.find(text)?.let { m ->
            val mo = MONTHS[m.groupValues[1].lowercase(Locale.ROOT).take(3)] ?: return@let
            val d = m.groupValues[2].toInt()
            val y = m.groupValues[3].toInt()
            return safeDate(y, mo, d)
        }
        DATE_DMY_RE.find(text)?.let { m ->
            val d = m.groupValues[1].toInt()
            val mo = m.groupValues[2].toInt()
            val y = normalizeYear(m.groupValues[3].toInt())
            return safeDate(y, mo, d)
        }
        return null
    }

    private fun normalizeYear(y: Int): Int = if (y < 100) 2000 + y else y

    private fun safeDate(year: Int, month: Int, day: Int): String? = try {
        if (year in 2020..2035) LocalDate.of(year, month, day).toString() else null
    } catch (_: Exception) {
        null
    }

    private fun extractReturnDays(text: String): Int? {
        val m = RETURN_HINT_RE.find(text) ?: return null
        val raw = m.groupValues[1].ifEmpty { m.groupValues[2] }.toIntOrNull() ?: return null
        return raw.takeIf { it in 1..90 }
    }

    private fun extractWarrantyMonths(text: String): Int? {
        val m = WARRANTY_HINT_RE.find(text) ?: return null
        val n = m.groupValues[1].ifEmpty { m.groupValues[3] }.toIntOrNull() ?: return null
        val unit = m.groupValues[2].ifEmpty { m.groupValues[4] }.lowercase(Locale.ROOT)
        val months = if (unit.startsWith("y")) n * 12 else n
        return months.takeIf { it in 1..120 }
    }
}

/** Local cached bill/warranty reminder record (synced from snapshot, checked offline in WorkManager). */
data class CachedReminder(
    val attachmentId: Long,
    val label: String,
    val merchant: String,
    val returnUntilDate: String?, // YYYY-MM-DD
    val warrantyUntilDate: String?, // YYYY-MM-DD
    val notifiedReturn: Boolean = false,
    val notifiedWarranty: Boolean = false,
)

data class DueExpiryReminder(
    val attachmentId: Long,
    val kind: String, // "return" | "warranty"
    val daysLeft: Int,
    val title: String,
    val text: String,
)

/** Pure expiry reminder scheduler (JVM unit-tested; zero Render calls needed). */
object ExpiryReminders {
    const val RETURN_LEAD_DAYS = 2
    const val WARRANTY_LEAD_DAYS = 7

    fun dueReminders(items: List<CachedReminder>, todayIstIso: String): List<DueExpiryReminder> {
        val today = runCatching { LocalDate.parse(todayIstIso) }.getOrNull() ?: return emptyList()
        val out = ArrayList<DueExpiryReminder>()
        for (item in items) {
            val subject = item.merchant.ifBlank { item.label }
            if (!item.notifiedReturn && !item.returnUntilDate.isNullOrBlank()) {
                val target = runCatching { LocalDate.parse(item.returnUntilDate) }.getOrNull()
                if (target != null) {
                    val days = ChronoUnit.DAYS.between(today, target).toInt()
                    if (days in 0..RETURN_LEAD_DAYS) {
                        val whenStr = when (days) {
                            0 -> "ends today"
                            1 -> "ends tomorrow"
                            else -> "ends in $days days"
                        }
                        out.add(
                            DueExpiryReminder(
                                attachmentId = item.attachmentId,
                                kind = "return",
                                daysLeft = days,
                                title = "Return window $whenStr",
                                text = "$subject (${item.label}) · Return by ${item.returnUntilDate}",
                            ),
                        )
                    }
                }
            }
            if (!item.notifiedWarranty && !item.warrantyUntilDate.isNullOrBlank()) {
                val target = runCatching { LocalDate.parse(item.warrantyUntilDate) }.getOrNull()
                if (target != null) {
                    val days = ChronoUnit.DAYS.between(today, target).toInt()
                    if (days in 0..WARRANTY_LEAD_DAYS) {
                        val whenStr = when (days) {
                            0 -> "expires today"
                            1 -> "expires tomorrow"
                            else -> "expires in $days days"
                        }
                        out.add(
                            DueExpiryReminder(
                                attachmentId = item.attachmentId,
                                kind = "warranty",
                                daysLeft = days,
                                title = "Warranty $whenStr",
                                text = "$subject (${item.label}) · Valid until ${item.warrantyUntilDate}",
                            ),
                        )
                    }
                }
            }
        }
        return out
    }
}
