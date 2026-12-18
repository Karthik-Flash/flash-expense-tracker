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
 * Structured fields extracted strictly on-device from ML Kit OCR text (UpgradePhase 4 / 4.1, D-180, D-181).
 * Raw OCR text is discarded immediately after parsing and never uploaded off the phone.
 */
data class ParsedReceipt(
    val amountPaise: Long?,
    val merchant: String?,
    val dateIso: String?, // YYYY-MM-DD
    val returnDaysHint: Int?,
    val warrantyMonthsHint: Int?,
)

private data class VisualRow(
    val text: String,
    val maxHeight: Int,
    val top: Int,
)

/**
 * Pure-Kotlin Indian receipt / invoice parser (zero Android framework imports; JVM unit-tested).
 * Handles Indian GST invoices, restaurant bills, retail receipts, and electronics warranty slips.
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
        "(?<![A-Za-z0-9])-\\s*(?:(?:Rs\\.?|INR|\u20B9)\\s*)?\\d[\\d,]*(?:\\.\\d{1,2})?",
        RegexOption.IGNORE_CASE,
    )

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
    private val POLICY_LINE_RE = Regex(
        "\\b(?:return|exchange|replacement|warranty|guarantee|policy|valid\\s+for|within\\s+\\d+\\s+days?|no\\s+refund)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val DISCOUNT_LINE_RE = Regex(
        "\\b(?:discount|savings?|cashback|round\\s*off)\\b",
        RegexOption.IGNORE_CASE,
    )

    private val DIVIDER_LINE_RE = Regex("^[\\-_=*~•·.]{4,}$")
    private val TABLE_HEADER_RE = Regex(
        "\\b(?:item|description|particulars)\\b.*\\b(?:qty|rate|amount|price|amt)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val HEADER_SKIP_RE = Regex(
        "^(?:tax\\s+invoice|retail\\s+invoice|gst\\s+invoice|invoice|cash\\s+memo|bill\\s+of\\s+supply|receipt|original|duplicate|triplicate|customer\\s+copy|merchant\\s+copy|welcome|gstin|gst\\s*no|cin|pan|tel|ph|phone|mob|mobile|date|time|bill\\s*no|bill\\s*date|inv(?:oice)?\\s*no|order\\s*id|table|cashier|token|thank\\s+you|sl\\.?\\s*no|sr\\.?\\s*no).*$",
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
        if (rows.isEmpty()) return ParsedReceipt(null, null, null, null, null)
        val joinedText = rows.joinToString("\n") { it.text }
        return parseRows(rows, joinedText)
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
            val res = engine.score(merchant, direction = "debit", extraBusiness = true)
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
            val cleaned = cleanForAmount(line)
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
        if (rows.isEmpty()) return ParsedReceipt(null, null, null, null, null)
        val lines = rows.map { it.text }
        val amount = extractTotalPaise(lines)
        val merchant = extractMerchant(rows)
        val dateIso = extractDate(fullText)
        val returnDays = extractReturnDays(fullText)
        val warrantyMonths = extractWarrantyMonths(fullText)
        return ParsedReceipt(amount, merchant, dateIso, returnDays, warrantyMonths)
    }

    private fun reconstructRows(ocrLines: List<OcrLine>): List<VisualRow> {
        val clean = ocrLines
            .map { it.copy(text = normalizeSpace(it.text)) }
            .filter { it.text.isNotEmpty() }
        if (clean.isEmpty()) return emptyList()

        val sortedHeights = clean.map { it.height }.sorted()
        val medianHeight = sortedHeights[sortedHeights.size / 2].toDouble().coerceAtLeast(1.0)
        val yTol = (medianHeight * 0.6).coerceAtLeast(4.0)

        val sorted = clean.sortedWith(compareBy<OcrLine> { it.centerY }.thenBy { it.left })
        val groups = ArrayList<MutableList<OcrLine>>()
        var anchorY = sorted[0].centerY
        var anchorMaxH = sorted[0].height
        var current = ArrayList<OcrLine>().apply { add(sorted[0]) }
        groups.add(current)

        for (i in 1 until sorted.size) {
            val line = sorted[i]
            val localTol = max(yTol, min(line.height, anchorMaxH) * 0.5)
            if (abs(line.centerY - anchorY) <= localTol) {
                current.add(line)
                anchorY = current.map { it.centerY }.average()
                anchorMaxH = max(anchorMaxH, line.height)
            } else {
                current = ArrayList<OcrLine>().apply { add(line) }
                groups.add(current)
                anchorY = line.centerY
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
        return s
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

    /**
     * Amounts explicitly marked with currency (`Rs.`, `INR`, `₹`) or `.dd` decimals.
     * Bare integers are ONLY accepted if `allowPureTrailingInt` is true AND the remainder after
     * a Total keyword on the same line is solely a clean integer (never from a prose sentence).
     */
    private fun amountsOnTotalLine(line: String, keywordMatch: MatchResult): List<Long> {
        val cur = currencyAmountsOnLine(line)
        if (cur.isNotEmpty()) return cur
        val dec = decimalAmountsOnLine(line)
        if (dec.isNotEmpty()) return dec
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
        // Reject prose sentences (e.g. "Exchange within 7 days" or "10 days replacement policy").
        val strippedWords = CURRENCY_AMT_RE.replace(nextLine, " ")
            .split(Regex("[^A-Za-z]+"))
            .filter { it.length >= 2 }
        if (strippedWords.size > 2) return emptyList()
        val cur = currencyAmountsOnLine(nextLine)
        if (cur.isNotEmpty()) return cur
        return decimalAmountsOnLine(nextLine)
    }

    private fun extractTotalPaise(lines: List<String>): Long? {
        // Tier 1: Explicit Grand Total / Net Payable / Bill Amount / Total Amount (bottom-up)
        for (i in lines.indices.reversed()) {
            val line = lines[i]
            if (POLICY_LINE_RE.containsMatchIn(line) || TIER1_EXCLUDE_RE.containsMatchIn(line)) continue
            val m = TIER1_TOTAL_RE.find(line) ?: continue
            val direct = amountsOnTotalLine(line, m)
            if (direct.isNotEmpty()) return direct.last()
            if (i + 1 < lines.size) {
                val nextLineAmts = amountsOnNextValueLine(lines[i + 1])
                if (nextLineAmts.isNotEmpty()) return nextLineAmts.first()
            }
        }
        // Tier 2: Plain "Total" (excluding subtotal / qty / tax / discount / policy)
        for (i in lines.indices.reversed()) {
            val line = lines[i]
            if (POLICY_LINE_RE.containsMatchIn(line) || TIER2_EXCLUDE_RE.containsMatchIn(line)) continue
            val m = TIER2_TOTAL_RE.find(line) ?: continue
            val direct = amountsOnTotalLine(line, m)
            if (direct.isNotEmpty()) return direct.last()
            if (i + 1 < lines.size) {
                val nextLineAmts = amountsOnNextValueLine(lines[i + 1])
                if (nextLineAmts.isNotEmpty()) return nextLineAmts.first()
            }
        }
        // Tier 3: Largest positive currency-marked amount (or `.dd` decimal if no currency symbol),
        // strictly excluding policy/discount/subtotal/tax lines and NEVER bare integers.
        val currencyPool = lines
            .filter { !POLICY_LINE_RE.containsMatchIn(it) && !TIER2_EXCLUDE_RE.containsMatchIn(it) }
            .flatMap { currencyAmountsOnLine(it) }
        if (currencyPool.isNotEmpty()) return currencyPool.maxOrNull()

        val decimalPool = lines
            .filter { !POLICY_LINE_RE.containsMatchIn(it) && !TIER2_EXCLUDE_RE.containsMatchIn(it) }
            .flatMap { decimalAmountsOnLine(it) }
        return decimalPool.maxOrNull()
    }

    private fun extractMerchant(rows: List<VisualRow>): String? {
        val heights = rows.map { it.maxHeight }.filter { it > 0 }.sorted()
        val medianHeight = if (heights.isNotEmpty()) heights[heights.size / 2].toDouble() else 0.0

        // Stop scanning once we enter the invoice item table / first price row / dashed divider.
        val headerLimit = rows.indexOfFirst { row ->
            DIVIDER_LINE_RE.matches(row.text) ||
                TABLE_HEADER_RE.containsMatchIn(row.text) ||
                TIER1_TOTAL_RE.containsMatchIn(row.text) ||
                CURRENCY_AMT_RE.containsMatchIn(row.text) ||
                DECIMAL_AMT_RE.containsMatchIn(row.text)
        }.let { idx -> if (idx in 1..16) idx else min(rows.size, 14) }

        var bestScore = Int.MIN_VALUE
        var bestLine: String? = null

        for (i in 0 until headerLimit) {
            val row = rows[i]
            val line = row.text
            if (line.length < 3 || line.length > 64) continue
            val lower = line.lowercase(Locale.ROOT)
            if (lower in UI_CHROME_EXACT) continue
            if (UI_CHROME_PREFIX_RE.containsMatchIn(line)) continue
            if (FILE_EXT_RE.containsMatchIn(line)) continue
            if (HEADER_SKIP_RE.matches(line)) continue
            if (POLICY_LINE_RE.containsMatchIn(line)) continue
            if (GSTIN_RE.containsMatchIn(line) || PHONE_RE.containsMatchIn(line)) continue
            if (DATE_ISO_RE.containsMatchIn(line) || DATE_DMY_RE.containsMatchIn(line) || DATE_DMONY_RE.containsMatchIn(line)) continue
            if (PINCODE_RE.containsMatchIn(line)) continue
            if (ADDRESS_NOISE_RE.containsMatchIn(line) && (line.count { it == ',' } >= 1 || line.any { it.isDigit() })) continue
            if ('@' in line || '\\' in line || '/' in line) continue

            val letters = line.count { it.isLetter() }
            val digits = line.count { it.isDigit() }
            if (letters < 3 || digits > letters / 2) continue

            val words = line.split(Regex("\\s+")).filter { it.any { c -> c.isLetter() } }
            if (words.isEmpty() || words.size > 8) continue
            // Reject lines made purely of UI chrome tokens (e.g. "File Edit View")
            if (words.all { it.lowercase(Locale.ROOT) in UI_CHROME_EXACT }) continue

            var score = 0
            val hasBusinessToken = MERCHANT_BOOST_RE.containsMatchIn(line)
            if (hasBusinessToken) score += 4
            val isAllCaps = letters >= 4 && line == line.uppercase(Locale.ROOT)
            if (isAllCaps) score += 2
            if (medianHeight > 0.0 && row.maxHeight >= medianHeight * 1.15) score += 3
            if (words.size in 2..5) score += 2
            if (words.size == 1 && !hasBusinessToken && !isAllCaps && line.length <= 10) score -= 3
            if (ADDRESS_NOISE_RE.containsMatchIn(line)) score -= 2

            if (score > bestScore) {
                bestScore = score
                bestLine = line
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
