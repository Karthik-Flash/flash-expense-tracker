package app.flashexpense.android.parser

import app.flashexpense.android.BankSenders
import app.flashexpense.android.MiniJson
import app.flashexpense.android.SenderRules
import app.flashexpense.android.Wire
import java.math.BigDecimal
import java.security.MessageDigest
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.regex.Matcher
import java.util.regex.Pattern

/**
 * Structured result of on-device SMS parsing. Never carries the raw SMS body.
 * Parity with backend/app/engine/ (hdfc-1.3.0, sbi-1.1.0, generic-1.1.0) is verified in
 * ParserEngineTest against backend/tests/fixtures/sms/{hdfc,sbi}.json and generic_sms.json.
 */
data class ParsedEvent(
    val bank: String,
    val templateId: String,
    val parserVersion: String,
    val type: String, // debit, credit, refund, other_info, mandate, upcoming_debit, ...
    val direction: String?, // debit | credit | null
    val amountPaise: Long?,
    val currency: String?,
    val accountLast4: String?,
    val channel: String?,
    val counterpartyRaw: String?,
    val reference: String?,
    val utrNorm: String?,
    val balancePaise: Long?,
    val txnTimeUtc: String?, // ISO-8601 UTC ending Z
    val timeInferred: Boolean?,
    val hints: List<String> = emptyList(),
) {
    val isMoney: Boolean
        get() = type in MONEY_TYPES && (amountPaise ?: 0L) > 0L

    companion object {
        val MONEY_TYPES = setOf("debit", "credit", "refund")
    }
}

sealed class ParseOutcome {
    data class Parsed(val event: ParsedEvent) : ParseOutcome()
    data class Unknown(val reason: String, val bank: String? = null, val detail: String? = null) : ParseOutcome()
}

/** Exact money & time helpers mirroring backend/app/engine/money.py and timeparse.py. */
object MoneyAndTime {
    val IST: ZoneOffset = ZoneOffset.ofHoursMinutes(5, 30)
    private const val RUPEE = "\u20B9"

    private val AMOUNT_RE = Pattern.compile(
        "(?:(?:Rs|INR)\\.?|$RUPEE)?\\s?(?<int>\\d+|\\d{1,2}(?:,\\d{2})*,\\d{3})(?:\\.(?<dec>\\d{1,2}))?",
        Pattern.CASE_INSENSITIVE,
    )

    private val MONTHS = mapOf(
        "JAN" to 1, "FEB" to 2, "MAR" to 3, "APR" to 4, "MAY" to 5, "JUN" to 6,
        "JUL" to 7, "AUG" to 8, "SEP" to 9, "OCT" to 10, "NOV" to 11, "DEC" to 12,
    )

    private val DATETIME_RE = Regex("^(\\d{4})-(\\d{2})-(\\d{2}):(\\d{2}):(\\d{2}):(\\d{2})$")
    private val NUMERIC_DATE_RE = Regex("^(\\d{2})([-/])(\\d{2})\\2(\\d{2}|\\d{4})$")
    private val MONTH_DATE_RE = Regex("^(\\d{2})-([A-Za-z]{3})-(\\d{2}|\\d{4})$")
    private val ISO_DATE_RE = Regex("^(\\d{4})-(\\d{2})-(\\d{2})$")
    private val REF12_RE = Regex("(?<!\\d)\\d{12}(?!\\d)")
    private val NEFT_UTR_RE = Regex("^[A-Za-z0-9]{16,22}$")

    /** 'Rs.1,25,000.50' -> 12500050L. Null when malformed or western grouping > 99,999. */
    fun toPaiseOrNull(raw: String): Long? {
        val m = AMOUNT_RE.matcher(raw.trim())
        if (!m.matches()) return null
        val integer = m.group("int")?.replace(",", "") ?: return null
        if (integer.length > 1 && integer.startsWith("0")) return null
        val dec = m.group("dec") ?: "0"
        return try {
            BigDecimal("$integer.$dec").movePointRight(2).longValueExact()
        } catch (_: ArithmeticException) {
            null
        }
    }

    /** Canonical globally unique payment ref (12-digit UPI/IMPS RRN or 16-22 char NEFT/RTGS UTR). */
    fun canonicalUtr(reference: String?, hints: List<String>): String? {
        if (reference.isNullOrBlank() || "mandate_reference" in hints) return null
        val trimmed = reference.trim()
        val found12 = REF12_RE.findAll(trimmed).map { it.value }.toList()
        if (found12.size == 1) return found12[0]
        if (NEFT_UTR_RE.matches(trimmed) && trimmed.count { it.isDigit() } >= 6) {
            return trimmed.uppercase()
        }
        return null
    }

    fun validDate(text: String): Boolean {
        return try {
            when {
                ISO_DATE_RE.matches(text) -> {
                    val g = ISO_DATE_RE.matchEntire(text)!!.groupValues
                    LocalDate.of(g[1].toInt(), g[2].toInt(), g[3].toInt())
                    true
                }
                NUMERIC_DATE_RE.matches(text) -> {
                    val g = NUMERIC_DATE_RE.matchEntire(text)!!.groupValues
                    val y = g[4].toInt().let { if (g[4].length == 2) 2000 + it else it }
                    LocalDate.of(y, g[3].toInt(), g[1].toInt())
                    true
                }
                MONTH_DATE_RE.matches(text) -> {
                    val g = MONTH_DATE_RE.matchEntire(text)!!.groupValues
                    val mo = MONTHS[g[2].uppercase()] ?: return false
                    val y = g[3].toInt().let { if (g[3].length == 2) 2000 + it else it }
                    LocalDate.of(y, mo, g[1].toInt())
                    true
                }
                else -> false
            }
        } catch (_: Exception) {
            false
        }
    }

    fun parseIstDateTime(text: String): Instant? {
        val g = DATETIME_RE.matchEntire(text)?.groupValues ?: return null
        return try {
            LocalDateTime.of(g[1].toInt(), g[2].toInt(), g[3].toInt(), g[4].toInt(), g[5].toInt(), g[6].toInt())
                .toInstant(IST)
        } catch (_: Exception) {
            null
        }
    }

    fun isoUtc(instant: Instant): String = DateTimeFormatter.ISO_INSTANT.format(instant)

    fun istDay(epochMs: Long): String = Instant.ofEpochMilli(epochMs).atOffset(IST).toLocalDate().toString()

    fun sha256Hex(vararg parts: Any): String {
        val joined = parts.joinToString("\u001F") { it.toString() }
        val bytes = MessageDigest.getInstance("SHA-256").digest(joined.toByteArray(Charsets.UTF_8))
        return bytes.joinToString("") { "%02x".format(it) }
    }

    /** Deterministic event hash for SMS (independent of Android _id or live-<n>). */
    fun smsEventHash(senderCore: String, normBodyHash: String, istDay: String, occIndex: Int): String =
        sha256Hex("sms", senderCore, normBodyHash, istDay, occIndex)

    fun bodyHash(body: String): String = sha256Hex("body", Wire.normalBody(body))

    fun monthNumber(mon: String): Int? = MONTHS[mon.uppercase()]
}

/** Exact port of backend/app/engine/parsers/generic.py (generic-1.1.0). */
object GenericParser {
    const val VERSION = "generic-1.1.0"
    const val TEMPLATE_ID = "GEN"
    const val HINT = "generic"
    const val REFUND_HINT = "generic_refund"
    private const val RUPEE = "\u20B9"
    private const val SAME_SENTENCE = "(?:[^.;]|\\.(?=\\d))"

    val FOREIGN: Regex = Regex("\\b(?:USD|EUR|GBP|AED|SGD|AUD|CAD|JPY|CHF) ?\\d", RegexOption.IGNORE_CASE)
    private val AMOUNT = Regex("(?:\\b(?:Rs|INR)\\.?|$RUPEE)\\s?(\\d[\\d,]*(?:\\.\\d+)?)", RegexOption.IGNORE_CASE)
    private val BALANCE_BEFORE = Regex(
        "(?:\\bbal(?:ance)?|\\bavl|\\bavail(?:able)?|\\blimit|\\blmt|\\boutstanding|\\bo/s)" +
            "(?:\\s+(?:bal(?:ance)?|amt|amount|lmt|limit))?\\.?\\s*(?:is|of|:|-|=)?\\s*$",
        RegexOption.IGNORE_CASE,
    )
    private val OTP_WARNING = Regex(
        "(?:(?:never|do\\s*not|don'?t|not\\s+to)\\s+share|never\\s+asks?\\s+for)\\s+" +
            "(?:your\\s+|the\\s+|this\\s+|any\\s+)?(?:otp|one[\\s-]?time[\\s-]?password|pin|cvv)",
        RegexOption.IGNORE_CASE,
    )
    private val OTP = Regex("\\b(?:otp|one[\\s-]?time[\\s-]?password|verification\\s+code)\\b", RegexOption.IGNORE_CASE)
    private val REQUEST = Regex(
        "\\b(?:has|have|is|had)\\s+(?:requested|requesting)\\b|\\bcollect\\s+request\\b" +
            "|\\bpayment\\s+request\\b|\\brequested\\s+(?:money|payment|rs|inr)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val PROMO = Regex(
        "\\bpre-?approved\\b|\\bpre-?qualified\\b|\\boffers?\\b|\\beligible\\b|\\bapply\\s+now\\b" +
            "|\\bcongrat(?:ulation)?s\\b|\\bvouchers?\\b|\\blucky\\b|\\bwin\\b|\\bhurry\\b|\\blimited\\s+period\\b" +
            "|\\binstant\\s+loan\\b|\\bloan\\s+(?:of|up\\s?to|upto)\\b|\\bget\\s+up\\s?to\\b|\\bcashback\\s+up\\s?to\\b" +
            "|\\b(?:bonus|reward)\\s+points?\\b|\\bupgrade\\s+your\\s+card\\b|\\bemi\\s+available\\b" +
            "|\\bconvert\\b[^.;]{0,25}\\bto\\s+emi\\b",
        RegexOption.IGNORE_CASE,
    )
    private val CREDIT_LIMIT = Regex(
        "\\b(?:credit|card|spend(?:ing)?)\\s+limit\\b[^.;]{0,50}\\b" +
            "(?:enhanced|increased|revised|upgraded|updated|modified|reduced|extended|utilization)\\b" +
            "|\\b(?:enhanced|increased|revised|upgraded|new)\\s+(?:credit|card)\\s+limit\\b",
        RegexOption.IGNORE_CASE,
    )
    private val FAILED = Regex(
        "\\b(?:failed|failure|declined|unsuccessful|not\\s+successful|not\\s+completed" +
            "|could\\s*n[o']t\\s+be|could\\s+not\\s+be|unable\\s+to\\s+process|rejected|insufficient" +
            "|reversed|reversal|cancell?ed|invalid\\s+pin|dishonoured|bounced" +
            "|(?:txn|transaction|card)\\s+blocked|exceeded\\b[^.;]{0,20}\\blimit)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val MANDATE = Regex("\\b(?:e-?mandate|mandate|auto-?pay|standing\\s+instruction|si)\\b", RegexOption.IGNORE_CASE)
    private val MANDATE_NOTICE = Regex(
        "\\b(?:registered|created|set\\s?up|activated|modified|revoked|paused|pre-?debit" +
            "|notification|will|upcoming|scheduled|due)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val BILL = Regex("\\b(?:credit\\s+card|card\\s+bill|statement)\\b", RegexOption.IGNORE_CASE)
    private val DUE = Regex(
        "\\bis\\s+due\\b|\\bdue\\s+(?:on|date|by)\\b|\\b(?:payment|amount|amt|total|min(?:imum)?)\\.?\\s+" +
            "(?:amount\\s+|amt\\s+)?due\\b|\\bminimum\\s+amount\\b|\\bmin\\.?\\s+amt\\b",
        RegexOption.IGNORE_CASE,
    )
    private val SCHEDULED = Regex(
        "\\bwill\\s+be\\s+(?:debited|credited|deducted|charged|processed|paid)\\b|\\bscheduled\\b" +
            "|\\bupcoming\\b|\\bto\\s+be\\s+(?:debited|deducted)\\b|\\breminder\\b|\\bshall\\s+be\\b",
        RegexOption.IGNORE_CASE,
    )
    private val VERBS = Pattern.compile(
        "\\b(?<debit>debited|spent|paid|sent|withdrawn|purchased?|(?:txn|transaction)\\s+of\\b" +
            "(?=$SAME_SENTENCE{0,60}?\\bat\\b))|\\b(?<credit>credited|received|deposited)\\b",
        Pattern.CASE_INSENSITIVE,
    )
    private val REFUND = Regex("\\brefund", RegexOption.IGNORE_CASE)
    private val BALANCE_WORD = Regex("\\b(?:bal(?:ance)?|avl|available)\\b", RegexOption.IGNORE_CASE)
    private val VPA = Regex("(?<![\\w.*-])([\\w.*-]*\\w@[a-z][a-z0-9]+)(?![\\w@]|\\.\\w)", RegexOption.IGNORE_CASE)
    private val MASK = Regex("(?<![\\w*])[xX*]+[-\\s]?(\\d{3,4})\\b(?!@)")
    private val ENDING = Regex("\\bending\\s+(?:in\\s+|with\\s+)?[xX*]*(\\d{4})\\b", RegexOption.IGNORE_CASE)
    private val REFERENCES = listOf(
        Regex("\\b(?:upi|imps|neft|rtgs)/(?:p2[pam]/)?([a-z0-9]{6,22})(?=/)", RegexOption.IGNORE_CASE),
        Regex(
            "\\b(?:ref(?:erence)?|rrn|utr|txn|transaction)\\.?(?:\\s*(?:no|number|id))?\\.?" +
                "\\s*[:#-]?\\s*([a-z0-9]{6,22})\\b",
            RegexOption.IGNORE_CASE,
        ),
        Regex("\\b(?:upi|imps|neft|rtgs)[:\\s-]+(\\d{9,22})\\b", RegexOption.IGNORE_CASE),
    )
    private val ATM = Regex("\\batm\\b", RegexOption.IGNORE_CASE)
    private val CASH = Regex("\\b(?:withdrawn|withdrawal|cash)\\b", RegexOption.IGNORE_CASE)
    private val CARD = Regex(
        "\\bcard\\b[^.;]{0,20}?(?:[xX*]+\\d{3,4}|\\bending\\b|\\bno\\b)" +
            "|\\b(?:spent|purchased?|txn|transaction)\\b[^.;]{0,40}?\\bcard\\b",
        RegexOption.IGNORE_CASE,
    )
    private val CREDIT_CARD = Regex("\\bcredit\\s+card\\b", RegexOption.IGNORE_CASE)
    private val CARD_PAYMENT = Regex(
        "\\b(?:payment|paid)\\b$SAME_SENTENCE{0,60}\\b(?:received|credited)\\b",
        RegexOption.IGNORE_CASE,
    )
    private val CHANNELS = listOf(
        "upi" to Regex("\\bupi\\b", RegexOption.IGNORE_CASE),
        "imps" to Regex("\\bimps\\b", RegexOption.IGNORE_CASE),
        "neft" to Regex("\\b(?:neft|rtgs)\\b", RegexOption.IGNORE_CASE),
        "netbanking" to Regex("\\b(?:net\\s?banking|internet\\s+banking)\\b", RegexOption.IGNORE_CASE),
    )
    private const val NAME_WORD = "[A-Za-z][A-Za-z.&'-]*"
    private const val NAME = "(?=($NAME_WORD(?:\\s+$NAME_WORD){0,4}))"
    private val DEBIT_SLOT = Regex("\\b(?:to|at|towards)\\s+(?:(?:vpa|beneficiary|merchant)\\s+)?$NAME", RegexOption.IGNORE_CASE)
    private val CREDIT_SLOT = Regex("\\b(?:from|by)\\s+$NAME", RegexOption.IGNORE_CASE)
    private val PATH_NAME = Regex("\\b(?:upi|imps|neft)/(?:p2[pam]/)?[^/\\s]+/$NAME", RegexOption.IGNORE_CASE)
    private val BENEFICIARY = Regex(";\\s*($NAME_WORD(?:\\s+$NAME_WORD){0,4})\\s+credited\\b", RegexOption.IGNORE_CASE)
    private val TRAILER = Regex(
        "\\bnot\\s+(?:you|done|initiated|by\\s+you)\\b|\\bif\\s+not\\b|\\bcall\\b|\\bsms\\b" +
            "|\\bto\\s+block\\b|\\bdispute\\b|\\bin\\s+case\\b|\\bhelpline\\b|\\bt&c\\b",
        RegexOption.IGNORE_CASE,
    )
    private val STOP = setOf(
        "on", "via", "ref", "refno", "rrn", "utr", "upi", "imps", "neft", "rtgs", "info", "avl", "bal",
        "balance", "not", "if", "call", "sms", "dt", "date", "at", "for", "in", "is", "was", "has", "from",
        "by", "to", "and", "the", "with", "txn", "of", "using", "thru", "through", "towards", "rs", "inr",
        "your", "a/c", "ac", "acct", "credited", "debited", "received", "sent", "paid", "spent",
        "deposited", "withdrawn", "autopay", "mandate",
    )
    private val NOT_A_NAME = setOf(
        "a/c", "ac", "acct", "account", "card", "bank", "you", "your", "atm", "self", "cash", "vpa",
        "upi", "imps", "neft", "rtgs", "linked", "mobile", "number", "customer", "wallet",
    )
    private val DATES = listOf(
        Pattern.compile("(?<y>\\d{4})-(?<m>\\d{2})-(?<d>\\d{2})"),
        Pattern.compile("(?<!\\d)(?<d>\\d{1,2})[-/.](?<m>\\d{1,2})[-/.](?<y>\\d{4}|\\d{2})(?!\\d)"),
        Pattern.compile(
            "(?<!\\d)(?<d>\\d{1,2})[- ]?(?<mon>jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)" +
                "[a-z]*[- ,]*(?<y>\\d{4}|\\d{2})(?!\\d)",
            Pattern.CASE_INSENSITIVE,
        ),
    )
    private val TIME = Pattern.compile(
        "(?:\\s*,?\\s*(?:at\\s+)?|:)(?<h>\\d{1,2}):(?<mi>\\d{2})(?::(?<s>\\d{2}))?\\s*(?<ap>am|pm)?",
        Pattern.CASE_INSENSITIVE,
    )

    private const val DATE_BEFORE_MS = 45L * 86_400_000L
    private const val DATE_AFTER_MS = 86_400_000L

    fun normalise(body: String): String = body.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" ")

    fun clean(body: String): String = OTP_WARNING.replace(normalise(body), " ")

    private fun negative(text: String): String? = when {
        OTP.containsMatchIn(text) -> "otp"
        REQUEST.containsMatchIn(text) -> "request"
        PROMO.containsMatchIn(text) -> "promo"
        CREDIT_LIMIT.containsMatchIn(text) -> "credit_limit"
        FAILED.containsMatchIn(text) -> "failed"
        MANDATE.containsMatchIn(text) && MANDATE_NOTICE.containsMatchIn(text) -> "mandate_notice"
        BILL.containsMatchIn(text) && DUE.containsMatchIn(text) -> "card_bill_due"
        SCHEDULED.containsMatchIn(text) || DUE.containsMatchIn(text) -> "scheduled"
        else -> null
    }

    private fun direction(text: String): String? {
        val m = VERBS.matcher(text)
        if (!m.find()) return null
        return if (m.group("debit") != null) "debit" else "credit"
    }

    private fun amounts(text: String): List<String> = AMOUNT.findAll(text).mapNotNull { m ->
        val start = maxOf(0, m.range.first - 30)
        if (BALANCE_BEFORE.containsMatchIn(text.substring(start, m.range.first))) null else m.groupValues[1]
    }.toList()

    private fun mask(text: String): String? {
        val found = LinkedHashSet<String>()
        for (rx in listOf(MASK, ENDING)) {
            for (m in rx.findAll(text)) found.add(m.groupValues[1])
        }
        return if (found.size == 1) found.first() else null
    }

    private fun reference(text: String): String? {
        for (rx in REFERENCES) {
            for (m in rx.findAll(text)) {
                val value = m.groupValues[1]
                if (value.count { it.isDigit() } >= 6) return value
            }
        }
        return null
    }

    private fun nameOf(raw: String): String? {
        val words = ArrayList<String>()
        for (word in raw.split(Regex("\\s+"))) {
            if (word.isEmpty()) continue
            if (word.lowercase().trim('.') in STOP) break
            words.add(word.trimEnd('.'))
        }
        if (words.isEmpty() || words.any { it.lowercase() in NOT_A_NAME }) return null
        val name = words.joinToString(" ")
        return if (name.count { it.isLetter() } >= 2) name else null
    }

    private fun counterparty(text: String, dir: String, vpas: List<String>): String? {
        val uniqueVpas = vpas.toSet()
        if (uniqueVpas.size == 1) return vpas[0]
        if (uniqueVpas.isNotEmpty()) return null
        val head = TRAILER.find(text)?.let { text.substring(0, it.range.first) } ?: text
        val slots = if (dir == "debit") listOf(PATH_NAME, BENEFICIARY, DEBIT_SLOT) else listOf(PATH_NAME, CREDIT_SLOT)
        for (rx in slots) {
            for (m in rx.findAll(head)) {
                val candidate = nameOf(m.groupValues[1])
                if (candidate != null) return candidate
            }
        }
        return null
    }

    private fun channel(text: String, dir: String, vpas: List<String>): String? {
        if (dir == "debit" && ATM.containsMatchIn(text) && CASH.containsMatchIn(text)) return "atm"
        if (CARD.containsMatchIn(text)) return if (CREDIT_CARD.containsMatchIn(text)) "credit_card" else "debit_card"
        if (vpas.isNotEmpty()) return "upi"
        return CHANNELS.firstOrNull { (_, rx) -> rx.containsMatchIn(text) }?.first
    }

    fun eventTime(text: String, receivedAtMs: Long): Pair<Instant, Boolean> {
        val received = Instant.ofEpochMilli(receivedAtMs)
        for (rx in DATES) {
            val dm = rx.matcher(text)
            while (dm.find()) {
                val tm = TIME.matcher(text)
                tm.region(dm.end(), text.length)
                if (!tm.lookingAt()) continue
                val found = buildDateTime(dm, tm) ?: continue
                val diff = found.toEpochMilli() - receivedAtMs
                if (diff in -DATE_BEFORE_MS..DATE_AFTER_MS) return found to false
            }
        }
        return received to true
    }

    private fun buildDateTime(d: Matcher, t: Matcher): Instant? {
        return try {
            val mon = d.optGroup("mon")
            val month = if (mon != null) MoneyAndTime.monthNumber(mon) ?: return null else (d.optGroup("m")?.toInt() ?: return null)
            val yStr = d.optGroup("y") ?: return null
            val year = yStr.toInt() + if (yStr.length == 2) 2000 else 0
            val day = d.optGroup("d")?.toInt() ?: return null
            var hour = t.optGroup("h")?.toInt() ?: return null
            val ap = t.optGroup("ap")
            if (ap != null) {
                if (hour !in 1..12) return null
                hour = (hour % 12) + if (ap.equals("pm", true)) 12 else 0
            }
            val min = t.optGroup("mi")?.toInt() ?: return null
            val sec = t.optGroup("s")?.toInt() ?: 0
            LocalDateTime.of(year, month, day, hour, min, sec).toInstant(MoneyAndTime.IST)
        } catch (_: Exception) {
            null
        }
    }

    fun parse(bank: String, body: String, receivedAtMs: Long): ParseOutcome {
        val text = clean(body)
        if (FOREIGN.containsMatchIn(text)) return ParseOutcome.Unknown("foreign_currency_deferred", bank)
        negative(text)?.let { return ParseOutcome.Unknown("not_a_transaction", bank, it) }

        val dir = direction(text)
        val amts = amounts(text)
        if (dir == null) {
            if (BALANCE_WORD.containsMatchIn(text)) return ParseOutcome.Unknown("not_a_transaction", bank, "balance_only")
            if (amts.isNotEmpty()) return ParseOutcome.Unknown("generic_unsure", bank, "no_verb")
            return ParseOutcome.Unknown("not_a_transaction", bank, "other")
        }
        if (amts.isEmpty()) return ParseOutcome.Unknown("generic_unsure", bank, "no_amount")
        val values = LinkedHashSet<Long>()
        for (a in amts) {
            val paise = MoneyAndTime.toPaiseOrNull(a) ?: return ParseOutcome.Unknown("generic_unsure", bank, "amount_format")
            values.add(paise)
        }
        if (values.size > 1) return ParseOutcome.Unknown("generic_unsure", bank, "several_amounts")

        val vpas = VPA.findAll(text).map { it.groupValues[1] }.toList()
        val withoutVpas = VPA.replace(text, " ")
        val last4 = mask(withoutVpas)
        val ref = reference(withoutVpas)
        if (last4 == null && ref == null && vpas.isEmpty()) {
            return ParseOutcome.Unknown("generic_unsure", bank, "no_anchor")
        }

        val hints = mutableListOf(HINT)
        if (dir == "credit" && REFUND.containsMatchIn(text)) hints += REFUND_HINT
        if (dir == "credit" && CREDIT_CARD.containsMatchIn(text) && CARD_PAYMENT.containsMatchIn(text)) {
            hints += "card_bill_payment"
        }
        val ch = channel(withoutVpas, dir, vpas)
        val (whenUtc, inferred) = eventTime(withoutVpas, receivedAtMs)
        val party = if (ch == "atm") null else counterparty(text, dir, vpas)
        return ParseOutcome.Parsed(
            ParsedEvent(
                bank = bank,
                templateId = TEMPLATE_ID,
                parserVersion = VERSION,
                type = dir,
                direction = dir,
                amountPaise = values.first(),
                currency = "INR",
                accountLast4 = last4,
                channel = ch,
                counterpartyRaw = party,
                reference = ref,
                utrNorm = MoneyAndTime.canonicalUtr(ref, hints),
                balancePaise = null,
                txnTimeUtc = MoneyAndTime.isoUtc(whenUtc),
                timeInferred = inferred,
                hints = hints,
            ),
        )
    }
}

private fun Matcher.optGroup(name: String): String? =
    try {
        group(name)
    } catch (_: IllegalArgumentException) {
        null
    }

/**
 * Pure-Kotlin bank SMS parser reading the shared rules JSON (assets/rules/bank_senders.json
 * and assets/rules/templates_v1.json). No Android dependencies: tested directly on the JVM.
 */
class ParserEngine(
    val senders: BankSenders,
    val rulesVersion: String,
    private val banks: Map<String, BankConfig>,
) {
    data class TemplateRule(
        val id: String,
        val pattern: Pattern,
        val type: String,
        val channel: String?,
        val hints: List<String>,
    )

    data class RefuseRule(val reason: String, val pattern: Pattern)

    data class BankConfig(
        val bank: String,
        val version: String,
        val infoFallback: String?,
        val foreignCurrency: List<Pattern>,
        val refusePatterns: List<RefuseRule>,
        val templates: List<TemplateRule>,
    )

    private val anyAmount = Regex(
        "(?:\\b(?:Rs|INR)\\.?|\u20B9) ?\\d|\\b(?:USD|EUR|GBP|AED|SGD|AUD|CAD|JPY|CHF) ?\\d",
        RegexOption.IGNORE_CASE,
    )

    fun parseMessage(sender: String, body: String, receivedAtMs: Long): ParseOutcome {
        val (core, suffix) = SenderRules.parseSender(sender)
        val bank = senders.bankOfOrAll(core) ?: return ParseOutcome.Unknown("unknown_sender")
        if (senders.isNotBank(bank)) return ParseOutcome.Unknown("no_parser_for_bank", bank)
        if (suffix == "P") return ParseOutcome.Unknown("not_a_transaction", bank, "promo")

        val cfg = banks[bank]
        if (cfg != null) {
            val outcome = parseWithBank(cfg, body, receivedAtMs)
            if (outcome is ParseOutcome.Unknown && outcome.reason == "no_template") {
                return GenericParser.parse(bank, body, receivedAtMs)
            }
            return outcome
        }
        return GenericParser.parse(bank, body, receivedAtMs)
    }

    private fun parseWithBank(cfg: BankConfig, body: String, receivedAtMs: Long): ParseOutcome {
        val text = GenericParser.normalise(body)
        if (cfg.foreignCurrency.any { it.matcher(text).find() } ||
            (cfg.bank == "SBI" && GenericParser.FOREIGN.containsMatchIn(text))
        ) {
            return ParseOutcome.Unknown("foreign_currency_deferred", cfg.bank)
        }
        val matches = cfg.templates.mapNotNull { t ->
            val m = t.pattern.matcher(text)
            if (m.matches()) t to m else null
        }
        if (matches.size > 1) {
            return ParseOutcome.Unknown("ambiguous", cfg.bank, "templates " + matches.joinToString(",") { it.first.id })
        }
        if (matches.size == 1) {
            val (t, m) = matches[0]
            return buildParsed(cfg, t, m, text, receivedAtMs)
        }
        if (cfg.refusePatterns.isNotEmpty()) {
            val cleaned = GenericParser.clean(body)
            for (r in cfg.refusePatterns) {
                if (r.pattern.matcher(cleaned).find()) {
                    return ParseOutcome.Unknown("not_a_transaction", cfg.bank, r.reason)
                }
            }
        }
        if (cfg.infoFallback != null && !anyAmount.containsMatchIn(text)) {
            return ParseOutcome.Parsed(
                ParsedEvent(
                    bank = cfg.bank,
                    templateId = cfg.infoFallback,
                    parserVersion = cfg.version,
                    type = "other_info",
                    direction = null,
                    amountPaise = null,
                    currency = null,
                    accountLast4 = null,
                    channel = null,
                    counterpartyRaw = null,
                    reference = null,
                    utrNorm = null,
                    balancePaise = null,
                    txnTimeUtc = null,
                    timeInferred = null,
                ),
            )
        }
        return ParseOutcome.Unknown("no_template", cfg.bank)
    }

    private fun buildParsed(
        cfg: BankConfig,
        t: TemplateRule,
        m: Matcher,
        text: String,
        receivedAtMs: Long,
    ): ParseOutcome {
        val card = m.optGroup("card")
        val card2 = m.optGroup("card2")
        if (card2 != null && card2 != card) {
            return ParseOutcome.Unknown("ambiguous", cfg.bank, "${t.id}: card number differs")
        }
        val date = m.optGroup("date")
        if (date != null && !MoneyAndTime.validDate(date)) {
            return ParseOutcome.Unknown("ambiguous", cfg.bank, "${t.id}: invalid date")
        }
        val amountRaw = m.optGroup("amount")
        val amount = if (amountRaw != null) {
            MoneyAndTime.toPaiseOrNull(amountRaw) ?: return ParseOutcome.Unknown("ambiguous", cfg.bank, "${t.id}: bad amount")
        } else {
            null
        }
        val balRaw = m.optGroup("bal")
        val balance = if (balRaw != null) {
            MoneyAndTime.toPaiseOrNull(balRaw) ?: return ParseOutcome.Unknown("ambiguous", cfg.bank, "${t.id}: bad balance")
        } else {
            null
        }

        val isMoney = t.type in ParsedEvent.MONEY_TYPES
        val (timeUtc, inferred) = if (!isMoney) {
            null to null
        } else if (cfg.bank == "SBI") {
            val (inst, inf) = GenericParser.eventTime(text, receivedAtMs)
            MoneyAndTime.isoUtc(inst) to inf
        } else {
            val dt = m.optGroup("dt")
            if (dt != null) {
                val parsed = MoneyAndTime.parseIstDateTime(dt)
                    ?: return ParseOutcome.Unknown("ambiguous", cfg.bank, "${t.id}: invalid dt")
                MoneyAndTime.isoUtc(parsed) to false
            } else {
                MoneyAndTime.isoUtc(Instant.ofEpochMilli(receivedAtMs)) to true
            }
        }

        val rawParty = m.optGroup("party") ?: m.optGroup("vpa")
        val party = if (cfg.bank == "SBI") {
            rawParty?.trim(' ', '.', ',', '-')?.ifEmpty { null }
        } else {
            rawParty?.trim()?.ifEmpty { null }
        }
        val ref = m.optGroup("ref")
        val direction = when (t.type) {
            "debit" -> "debit"
            "credit", "refund" -> "credit"
            else -> null
        }
        return ParseOutcome.Parsed(
            ParsedEvent(
                bank = cfg.bank,
                templateId = t.id,
                parserVersion = cfg.version,
                type = t.type,
                direction = direction,
                amountPaise = amount,
                currency = if (amount != null) "INR" else null,
                accountLast4 = m.optGroup("last4") ?: card,
                channel = t.channel,
                counterpartyRaw = party,
                reference = ref,
                utrNorm = MoneyAndTime.canonicalUtr(ref, t.hints),
                balancePaise = balance,
                txnTimeUtc = timeUtc,
                timeInferred = inferred,
                hints = t.hints,
            ),
        )
    }

    companion object {
        private fun expand(raw: String, parts: Map<String, String>): String {
            var out = raw
            for ((k, v) in parts) out = out.replace(k, v)
            return out.replace("(?P<", "(?<")
        }

        @Suppress("UNCHECKED_CAST")
        fun fromJson(sendersJson: String, templatesJson: String): ParserEngine {
            val senders = BankSenders.parse(sendersJson)
            val root = MiniJson.parse(templatesJson) as Map<String, Any?>
            val rulesVersion = (root["rules_version"] as? String) ?: "rules-1.0.0"
            val parts = (root["parts"] as? Map<String, String>) ?: emptyMap()
            val banksMap = (root["banks"] as? Map<String, Any?>) ?: emptyMap()
            val configs = LinkedHashMap<String, BankConfig>()
            for ((bank, rawCfg) in banksMap) {
                val cfg = rawCfg as Map<String, Any?>
                val ci = cfg["case_insensitive"] == true
                val flags = if (ci) Pattern.CASE_INSENSITIVE else 0
                val foreign = (cfg["foreign_currency"] as? List<String> ?: emptyList())
                    .map { Pattern.compile(expand(it, parts), flags) }
                val refuse = (cfg["refuse_patterns"] as? List<Map<String, Any?>> ?: emptyList())
                    .map { RefuseRule(it["reason"] as String, Pattern.compile(expand(it["pattern"] as String, parts), Pattern.CASE_INSENSITIVE)) }
                val templates = (cfg["templates"] as? List<Map<String, Any?>> ?: emptyList()).map { t ->
                    TemplateRule(
                        id = t["id"] as String,
                        pattern = Pattern.compile(expand(t["pattern"] as String, parts), flags),
                        type = t["type"] as String,
                        channel = t["channel"] as? String,
                        hints = (t["hints"] as? List<String>) ?: emptyList(),
                    )
                }
                configs[bank] = BankConfig(
                    bank = bank,
                    version = cfg["version"] as String,
                    infoFallback = cfg["info_fallback"] as? String,
                    foreignCurrency = foreign,
                    refusePatterns = refuse,
                    templates = templates,
                )
            }
            return ParserEngine(senders, rulesVersion, configs)
        }
    }
}
