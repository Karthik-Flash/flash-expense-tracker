package app.flashexpense.android.parser

import java.math.BigDecimal
import java.time.LocalDate
import java.time.temporal.ChronoUnit
import java.util.Locale

/**
 * Structured fields extracted strictly on-device from ML Kit OCR text (UpgradePhase 4, D-180).
 * Raw OCR text is discarded immediately after parsing and never uploaded off the phone.
 */
data class ParsedReceipt(
    val amountPaise: Long?,
    val merchant: String?,
    val dateIso: String?, // YYYY-MM-DD
    val returnDaysHint: Int?,
    val warrantyMonthsHint: Int?,
)

/**
 * Pure-Kotlin Indian receipt / invoice parser (zero Android framework imports; JVM unit-tested).
 * Handles Indian GST invoices, restaurant bills, retail receipts, and electronics warranty slips.
 */
object ReceiptParser {
    private val GSTIN_RE = Regex("\\b\\d{2}[A-Z]{5}\\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]\\b", RegexOption.IGNORE_CASE)
    private val PHONE_RE = Regex("(?<!\\d)(?:\\+?91[-\\s]?)?[6-9]\\d{9}(?!\\d)")
    private val PINCODE_RE = Regex("\\b[1-9]\\d{5}\\b")
    private val CURRENCY_AMT_RE = Regex(
        "(?:(?:Rs\\.?|INR|\u20B9)\\s*)(\\d{1,3}(?:,\\d{2,3})*(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?)",
        RegexOption.IGNORE_CASE,
    )
    private val PLAIN_AMT_RE = Regex("(?<![A-Za-z0-9./-])(\\d{1,3}(?:,\\d{2,3})*(?:\\.\\d{2})|\\d+\\.\\d{2}|\\d{1,6})(?![A-Za-z0-9./-])")

    private val TIER1_TOTAL_RE = Regex(
        "\\b(?:grand\\s*total|net\\s*payable|amount\\s*payable|total\\s*payable|final\\s*total|bill\\s*amount|invoice\\s*total|net\\s*total|total\\s*amount|to\\s*pay|you\\s*pay|net\\s*amt|total\\s*due)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val TIER2_TOTAL_RE = Regex("\\btotal\\b", RegexOption.IGNORE_CASE)
    private val EXCLUDE_TOTAL_RE = Regex(
        "\\b(?:sub\\s*-?\\s*total|subtotal|qty|quantity|items?|tax|cgst|sgst|igst|gst|savings?|discount|mrp|round)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val HEADER_SKIP_RE = Regex(
        "^(?:tax\\s+invoice|retail\\s+invoice|invoice|cash\\s+memo|bill\\s+of\\s+supply|receipt|original|duplicate|welcome|gstin|gst\\s*no|cin|pan|tel|phone|mob|date|bill\\s*no|order\\s*id|thank\\s+you).*$",
        RegexOption.IGNORE_CASE,
    )
    private val ADDRESS_NOISE_RE = Regex(
        "\\b(?:road|rd|street|st|floor|flr|nagar|layout|cross|main|sector|phase|block|opp|near|plot|shop\\s*no|bengaluru|bangalore|mumbai|delhi|hyderabad|chennai|pune|kolkata|india)\\b",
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

    fun parse(ocrText: String): ParsedReceipt {
        val lines = ocrText
            .replace("\r\n", "\n")
            .split('\n')
            .map { it.trim().replace(Regex("\\s+"), " ") }
            .filter { it.isNotEmpty() }
        if (lines.isEmpty()) return ParsedReceipt(null, null, null, null, null)

        val amount = extractTotalPaise(lines)
        val merchant = extractMerchant(lines)
        val dateIso = extractDate(ocrText)
        val returnDays = extractReturnDays(ocrText)
        val warrantyMonths = extractWarrantyMonths(ocrText)
        return ParsedReceipt(amount, merchant, dateIso, returnDays, warrantyMonths)
    }

    private fun cleanForAmount(line: String): String {
        var s = GSTIN_RE.replace(line, " ")
        s = PHONE_RE.replace(s, " ")
        s = DATE_ISO_RE.replace(s, " ")
        s = DATE_DMY_RE.replace(s, " ")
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

    private fun amountsOnLine(line: String, preferCurrency: Boolean): List<Long> {
        val safe = cleanForAmount(line)
        val currencyHits = CURRENCY_AMT_RE.findAll(safe)
            .mapNotNull { parseRupeeNumber(it.groupValues[1], allowLargeInteger = true) }
            .toList()
        if (currencyHits.isNotEmpty() || preferCurrency) return currencyHits
        val noPin = PINCODE_RE.replace(safe, " ")
        return PLAIN_AMT_RE.findAll(noPin)
            .mapNotNull { parseRupeeNumber(it.groupValues[1], allowLargeInteger = false) }
            .toList()
    }

    private fun extractTotalPaise(lines: List<String>): Long? {
        // Tier 1: Explicit Grand Total / Net Payable / Bill Amount (scan bottom-up)
        for (i in lines.indices.reversed()) {
            val line = lines[i]
            if (!TIER1_TOTAL_RE.containsMatchIn(line)) continue
            val direct = amountsOnLine(line, preferCurrency = false)
            if (direct.isNotEmpty()) return direct.last()
            if (i + 1 < lines.size) {
                val nextLineAmts = amountsOnLine(lines[i + 1], preferCurrency = false)
                if (nextLineAmts.isNotEmpty()) return nextLineAmts.first()
            }
        }
        // Tier 2: Generic "Total" (excluding subtotal / qty / tax / discount)
        for (i in lines.indices.reversed()) {
            val line = lines[i]
            if (!TIER2_TOTAL_RE.containsMatchIn(line) || EXCLUDE_TOTAL_RE.containsMatchIn(line)) continue
            val direct = amountsOnLine(line, preferCurrency = false)
            if (direct.isNotEmpty()) return direct.last()
            if (i + 1 < lines.size) {
                val nextLineAmts = amountsOnLine(lines[i + 1], preferCurrency = false)
                if (nextLineAmts.isNotEmpty()) return nextLineAmts.first()
            }
        }
        // Tier 3: Largest explicit currency-marked amount in the document
        val allCurrency = lines.flatMap { amountsOnLine(it, preferCurrency = true) }
        return allCurrency.maxOrNull()
    }

    private fun extractMerchant(lines: List<String>): String? {
        for (line in lines.take(7)) {
            if (line.length < 3 || line.length > 64) continue
            if (HEADER_SKIP_RE.matches(line)) continue
            if (GSTIN_RE.containsMatchIn(line) || PHONE_RE.containsMatchIn(line)) continue
            if (ADDRESS_NOISE_RE.containsMatchIn(line) && line.count { it == ',' } >= 1) continue
            val letters = line.count { it.isLetter() }
            val digits = line.count { it.isDigit() }
            if (letters < 3 || digits > letters) continue
            val trimmed = line
                .replace(Regex("\\b(?:PVT\\.?\\s*LTD\\.?|PRIVATE\\s+LIMITED|LIMITED|LLP)\\b", RegexOption.IGNORE_CASE), "")
                .trim(' ', '-', ':', '|', '*')
            if (trimmed.length < 2) continue
            val allCaps = trimmed == trimmed.uppercase(Locale.ROOT)
            return if (allCaps) {
                trimmed.lowercase(Locale.ROOT).split(Regex("\\s+")).joinToString(" ") { w ->
                    w.replaceFirstChar { c -> c.titlecaseChar() }
                }.take(60)
            } else {
                trimmed.take(60)
            }
        }
        return null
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
