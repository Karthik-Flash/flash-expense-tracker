package app.flashexpense.android.parser

import app.flashexpense.android.MiniJson
import app.flashexpense.android.Wire
import java.time.Instant
import java.util.regex.Pattern

/**
 * Pure-Kotlin on-device parser for UPI and bank push notifications.
 * Reads bundled `assets/rules/notif_rules_v1.json`; zero Android framework imports so all rules
 * run in fast JVM unit tests. Raw notification text is discarded immediately after parsing.
 */
class NotificationParser private constructor(
    val version: String,
    private val packages: Map<String, PackageSpec>,
    private val rejectPatterns: List<Pattern>,
    private val templates: List<NotifTemplate>,
) {
    data class PackageSpec(val app: String, val channel: String)

    data class NotifTemplate(
        val id: String,
        val apps: Set<String>,
        val type: String,
        val direction: String,
        val channel: String,
        val hints: List<String>,
        val pattern: Pattern,
    )

    fun isSupportedPackage(packageName: String?): Boolean =
        packageName != null && packageName in packages

    fun appOf(packageName: String?): String? = packageName?.let { packages[it]?.app }

    fun supportedPackages(): Set<String> = packages.keys

    fun parseNotification(
        packageName: String,
        title: String?,
        text: String?,
        bigText: String?,
        postTimeMs: Long,
        subText: String? = null,
        textLines: List<String> = emptyList(),
    ): ParseOutcome {
        val spec = packages[packageName] ?: return ParseOutcome.Unknown("unsupported_package")
        val cleanTitle = cleanNotifText(title)
        val cleanText = cleanNotifText(text)
        val cleanBig = cleanNotifText(bigText)
        val cleanSub = cleanNotifText(subText)
        val cleanLines = textLines.mapNotNull(::cleanNotifText).distinct()
        val bodySource = when {
            cleanBig != null && (cleanText == null || cleanBig.length >= cleanText.length) -> cleanBig
            cleanText != null -> cleanText
            else -> cleanSub
        }
        val parts = listOfNotNull(cleanTitle, bodySource, cleanSub).distinct()
        val allParts = (parts + cleanLines).distinct()
        if (allParts.isEmpty()) return ParseOutcome.Unknown("empty_notification", spec.app)
        val combined = parts.joinToString(" | ").ifEmpty { allParts.joinToString(" | ") }
        val fullCombined = allParts.joinToString(" | ")

        if (GenericParser.FOREIGN.containsMatchIn(fullCombined)) {
            return ParseOutcome.Unknown("foreign_currency_deferred", spec.app)
        }
        for (rej in rejectPatterns) {
            if (rej.matcher(fullCombined).find()) {
                return ParseOutcome.Unknown("not_a_transaction", spec.app, "rejected_pattern")
            }
        }

        val candidates = buildList {
            if (cleanTitle != null) add(cleanTitle)
            if (cleanBody(bodySource) != null) add(bodySource!!)
            if (cleanText != null) add(cleanText)
            if (cleanBig != null) add(cleanBig)
            if (cleanTitle != null && cleanText != null && cleanTitle != cleanText) add("$cleanTitle | $cleanText")
            if (cleanTitle != null && cleanBig != null && cleanTitle != cleanBig) add("$cleanTitle | $cleanBig")
            addAll(cleanLines)
            if (cleanSub != null) add(cleanSub)
            add(combined)
            add(fullCombined)
        }.distinct()
        val txnTimeIso = MoneyAndTime.isoUtc(Instant.ofEpochMilli(postTimeMs))
        val ref = extractUtr(fullCombined)
        val utr = MoneyAndTime.canonicalUtr(ref, emptyList())
        val last4 = extractLast4(fullCombined)

        for (tpl in templates) {
            if (spec.app !in tpl.apps) continue
            for (cand in candidates) {
                val m = tpl.pattern.matcher(cand)
                if (!m.find()) continue
                val rawAmt = runCatching { m.group("amount") }.getOrNull() ?: continue
                val paise = MoneyAndTime.toPaiseOrNull(rawAmt) ?: continue
                if (paise <= 0L) continue
                val rawPayee = runCatching { m.group("payee") }.getOrNull()?.let(::cleanPayee)
                return ParseOutcome.Parsed(
                    ParsedEvent(
                        bank = spec.app,
                        templateId = tpl.id,
                        parserVersion = version,
                        type = tpl.type,
                        direction = tpl.direction,
                        amountPaise = paise,
                        currency = "INR",
                        accountLast4 = last4,
                        channel = tpl.channel,
                        counterpartyRaw = rawPayee,
                        reference = ref,
                        utrNorm = utr,
                        balancePaise = null,
                        txnTimeUtc = txnTimeIso,
                        timeInferred = false,
                        hints = tpl.hints,
                    ),
                )
            }
        }

        // Bank app push alerts (e.g. SBI YONO, HDFC, ICICI, Axis, Kotak) often reuse SMS wording.
        val generic = GenericParser.parse(spec.app, fullCombined, postTimeMs)
        if (generic is ParseOutcome.Parsed && generic.event.isMoney) {
            val ev = generic.event
            return ParseOutcome.Parsed(
                ev.copy(
                    templateId = "N_GEN",
                    parserVersion = version,
                    txnTimeUtc = if (ev.timeInferred == true) txnTimeIso else ev.txnTimeUtc,
                    timeInferred = false,
                    reference = ev.reference ?: ref,
                    utrNorm = ev.utrNorm ?: utr,
                    accountLast4 = ev.accountLast4 ?: last4,
                ),
            )
        }
        return ParseOutcome.Unknown("no_template", spec.app)
    }

    private fun cleanBody(s: String?): String? = s?.takeIf { it.isNotEmpty() }

    /** Normalize NBSP / narrow NBSP / thin spaces / zero-width chars before `Wire.normalBody`. */
    private fun cleanNotifText(raw: String?): String? {
        if (raw.isNullOrBlank()) return null
        val normalizedSpaces = raw
            .replace('\u00A0', ' ')
            .replace('\u202F', ' ')
            .replace('\u2009', ' ')
            .replace('\u2007', ' ')
            .replace("\u200B", "")
            .replace("\uFEFF", "")
        return Wire.normalBody(normalizedSpaces).takeIf { it.isNotEmpty() }
    }

    private fun cleanPayee(raw: String): String? {
        val trimmed = raw.trim().trimEnd('.', ',', ';', ':', '-', '!', ' ')
        if (trimmed.length < 2) return null
        if (trimmed.lowercase() in IGNORED_PAYEES) return null
        return trimmed.take(80)
    }

    private fun extractUtr(text: String): String? {
        val m = UTR_RE.matcher(text)
        return if (m.find()) m.group(1) else null
    }

    private fun extractLast4(text: String): String? {
        val m = LAST4_RE.matcher(text)
        return if (m.find()) m.group(1) else null
    }

    companion object {
        private val UTR_RE = Pattern.compile(
            "(?:UTR|UPI\\s*Ref(?:\\.?\\s*No\\.?)?|Ref(?:\\.?\\s*No\\.?)?|Txn\\s*ID)\\s*[:#-]?\\s*([A-Za-z0-9]{12,22})\\b",
            Pattern.CASE_INSENSITIVE,
        )
        private val LAST4_RE = Pattern.compile(
            "(?:a/c|acct|account|card)\\s*(?:no\\.?\\s*)?(?:ending\\s*(?:with\\s*)?)?(?:[xX*]{1,4}|\\.{2,3})?(\\d{4})\\b",
            Pattern.CASE_INSENSITIVE,
        )
        private val IGNORED_PAYEES = setOf(
            "your bank account",
            "bank account",
            "your account",
            "account",
            "upi",
            "you",
            "google pay",
            "gpay",
            "phonepe",
            "paytm",
            "bhim",
            "amazon pay",
            "cred",
            "payment successful",
            "payment sent",
            "payment received",
            "money sent",
            "money received",
            "transaction successful",
            "payment",
            "alert",
        )

        @Suppress("UNCHECKED_CAST")
        fun fromJson(json: String): NotificationParser {
            val root = MiniJson.parse(json) as Map<String, Any?>
            val version = root["version"] as? String ?: "notif-1.0.0"
            val pkgMap = LinkedHashMap<String, PackageSpec>()
            val rawPkgs = root["packages"] as? Map<String, Any?> ?: emptyMap()
            for ((pkg, specAny) in rawPkgs) {
                val spec = specAny as? Map<String, Any?> ?: continue
                val app = spec["app"] as? String ?: continue
                val ch = spec["channel"] as? String ?: "upi"
                pkgMap[pkg] = PackageSpec(app, ch)
            }
            val rejects = (root["reject_patterns"] as? List<*> ?: emptyList<Any>())
                .mapNotNull { it as? String }
                .map { Pattern.compile(it, Pattern.CASE_INSENSITIVE) }
            val templates = (root["templates"] as? List<*> ?: emptyList<Any>())
                .mapNotNull { it as? Map<String, Any?> }
                .map { m ->
                    NotifTemplate(
                        id = m["id"] as String,
                        apps = (m["apps"] as List<*>).mapNotNull { it as? String }.toSet(),
                        type = m["type"] as String,
                        direction = m["direction"] as String,
                        channel = m["channel"] as? String ?: "upi",
                        hints = (m["hints"] as? List<*> ?: emptyList<Any>()).mapNotNull { it as? String },
                        pattern = Pattern.compile(m["regex"] as String, Pattern.CASE_INSENSITIVE),
                    )
                }
            return NotificationParser(version, pkgMap, rejects, templates)
        }
    }
}
