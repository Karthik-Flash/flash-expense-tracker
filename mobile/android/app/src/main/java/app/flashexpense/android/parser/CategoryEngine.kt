package app.flashexpense.android.parser

import app.flashexpense.android.MiniJson
import java.util.Locale

/**
 * Result of Pan-India zero-ML on-device categorisation (`categorise-2.0.0`, D-176).
 * Parity with `backend/app/engine/categorise_v2.py` is enforced by `CategoryEngineTest` against
 * the shared 125-case corpus in `backend/tests/fixtures/categorise_v2.json`.
 */
data class CategoryScore(
    val category: String,
    val rule: String,
    val confidence: String, // "high" | "medium" | "low"
    val suggested: String? = null,
)

class CategoryEngine private constructor(
    val version: String,
    private val scoreThreshold: Int,
    private val marginThreshold: Int,
    private val stopWords: Set<String>,
    private val businessQrPrefixes: List<String>,
    private val businessQrHandleSubstrings: List<String>,
    private val consumerHandles: Set<String>,
    private val honorifics: Set<String>,
    private val notPersonWords: Set<String>,
    private val channelRules: Map<String, String>,
    private val hintRules: Map<String, String>,
    private val structuralSignals: List<Pair<String, String>>,
    private val brandEntries: List<BrandEntry>,
    private val stems: Map<String, Map<String, Int>>,
    private val weakWords: Map<String, String>,
    private val prefixStems: List<Pair<String, String>>,
) {
    private data class BrandEntry(val phrase: String, val compact: String, val slug: String)

    fun score(
        counterpartyRaw: String?,
        channel: String? = null,
        hints: List<String> = emptyList(),
        direction: String = "debit",
        namedKind: String? = null,
        extraBusiness: Boolean = false,
    ): CategoryScore {
        val ch = (channel ?: "").lowercase(Locale.ROOT).trim()
        val hintSet = hints.mapTo(HashSet()) { it.lowercase(Locale.ROOT) }

        if (direction == "debit") {
            channelRules[ch]?.let { slug ->
                return CategoryScore(slug, "CH_$ch", "high", slug)
            }
            for ((hKey, slug) in hintRules) {
                if (hKey in hintSet) {
                    val ruleName = if (hKey == "bank_charge") "HINT_fee" else "ROLE_card_bill"
                    return CategoryScore(slug, ruleName, "high", slug)
                }
            }
        }

        val raw = (counterpartyRaw ?: "").trim()
        if (raw.isEmpty()) {
            return CategoryScore("uncategorised", "NONE", "low", null)
        }

        val lower = raw.lowercase(Locale.ROOT)

        // Layer 1: Extract VPA, strip gateway prefixes & trailing store numbers, tokenize.
        val vpaMatch = VPA_RE.find(lower)
        val vpa = vpaMatch?.value ?: ""
        val atIdx = vpa.indexOf('@')
        val vpaLocal = if (atIdx >= 0) vpa.substring(0, atIdx) else vpa
        val vpaHandle = if (atIdx >= 0) vpa.substring(atIdx + 1) else ""

        val namePart = VPA_RE.replace(lower, " ").trim()
        val nameNoGw = stripGatewayPrefix(namePart)
        val rawNameTokens = ALNUM_RE.findAll(nameNoGw).map { it.value }.toList()
        val hasDigitsInName = rawNameTokens.any { tok -> tok.any { it.isDigit() } }
        val cleanedName = TRAILING_STORE_RE.replace(nameNoGw, "").trim().ifEmpty { nameNoGw }
        val nameTokens = ALNUM_RE.findAll(cleanedName).map { it.value }.toList()
        val namePhrase = nameTokens.joinToString(" ")
        val nameCompact = nameTokens.joinToString("")

        val vpaLocalClean = stripGatewayPrefix(vpaLocal)
        val vpaWords = ALPHA_RE.findAll(vpaLocalClean).map { it.value }.filter { it.length > 1 }.toList()
        val vpaCompact = ALNUM_RE.findAll(vpaLocalClean).map { it.value }.joinToString("")
        val isBusinessQr = isBusinessQrVpa(vpaLocal, vpaHandle)

        // Structural text signals (FASTag, BBPS, ATM WDL, CC bill, NACH EMI, etc.).
        val fullSignalText = " $namePhrase ${vpaLocal.replace('.', ' ').replace('-', ' ')} "
        for ((sig, slug) in structuralSignals) {
            if (" $sig " in fullSignalText || (sig.length >= 5 && sig in fullSignalText)) {
                return CategoryScore(slug, "KNOWN", "high", slug)
            }
        }

        // Layer 2: Pan-India Brand Registry (1,100+ brands).
        matchBrand(namePhrase, nameTokens, vpaWords, nameCompact, vpaCompact)?.let { hit ->
            return CategoryScore(hit, "KNOWN", "high", hit)
        }

        // Layer 3: Weighted Commerce & Regional Indian Stem Scorer.
        val scores = HashMap<String, Int>()
        val candidateWords = LinkedHashSet<String>(nameTokens.size + vpaWords.size).apply {
            addAll(nameTokens)
            addAll(vpaWords)
        }
        for (word in candidateWords) {
            if (word in stopWords || word in weakWords) continue
            val direct = stems[word]
            if (direct != null) {
                for ((slug, weight) in direct) {
                    scores[slug] = (scores[slug] ?: 0) + weight
                }
                continue
            }
            for ((pref, slug) in prefixStems) {
                if (word.length > pref.length && word.startsWith(pref)) {
                    scores[slug] = (scores[slug] ?: 0) + 4
                    break
                }
            }
        }

        if (("autopay" in hintSet || "mandate" in hintSet || ch == "autopay") && scores.isNotEmpty()) {
            for (boostSlug in BOOST_SLUGS) {
                if ((scores[boostSlug] ?: 0) > 0) {
                    scores[boostSlug] = (scores[boostSlug] ?: 0) + 1
                }
            }
        }

        val weakFound = candidateWords.filter { it in weakWords }
        val weakCats = weakFound.mapNotNullTo(LinkedHashSet()) { weakWords[it] }
        if (weakFound.size >= 2 && weakCats.size == 1) {
            val only = weakCats.first()
            scores[only] = (scores[only] ?: 0) + 4
        }

        val ranked = scores.entries
            .map { it.key to it.value }
            .sortedWith(compareByDescending<Pair<String, Int>> { it.second }.thenBy { it.first })
        val topSlug = ranked.firstOrNull()?.first
        val topScore = ranked.firstOrNull()?.second ?: 0
        val secondScore = if (ranked.size > 1) ranked[1].second else 0

        if (topSlug != null && topScore >= scoreThreshold && (topScore - secondScore) >= marginThreshold) {
            val conf = if (topScore >= 4) "high" else "medium"
            return CategoryScore(topSlug, "KEYWORD", conf, topSlug)
        }

        val isConflict = topSlug != null && secondScore > 0 && (topScore - secondScore) < marginThreshold
        if (isConflict) {
            return CategoryScore("uncategorised", "KW_conflict", "low", topSlug)
        }

        val lowSuggestion = when {
            topScore > 0 -> topSlug
            weakCats.size == 1 -> weakCats.first()
            else -> null
        }

        // Layer 4: Owner Person Kind, Business QR Guard, Consumer P2P & Weak Words.
        if (direction == "debit" && namedKind == "person") {
            return CategoryScore("people", "PERSON", "high", "people")
        }

        val allNonWeak = HashSet<String>(nameTokens.size + vpaWords.size).apply {
            addAll(nameTokens)
            addAll(vpaWords)
            removeAll(weakWords.keys)
        }
        val isBusiness = extraBusiness ||
            isBusinessQr ||
            namedKind == "business" ||
            ch in BUSINESS_CHANNELS ||
            hasDigitsInName ||
            allNonWeak.any { it in notPersonWords } ||
            topScore > 0 ||
            '*' in raw

        if (direction == "debit" && namedKind == null && !isBusiness) {
            val namedTokens = nameTokens.filter { it !in honorifics }
            val allAlpha = namedTokens.isNotEmpty() && namedTokens.all { tok -> tok.all { it in 'a'..'z' } }
            if (namedTokens.isNotEmpty()) {
                val hasHonorific = nameTokens.firstOrNull() in honorifics && namedTokens.size <= 4
                val shapedPerson = namedTokens.size in 2..4 && namedTokens.any { it.length >= 3 }
                if (allAlpha && (hasHonorific || shapedPerson)) {
                    return CategoryScore("people", "PERSON_name", "medium", "people")
                }
                if (allAlpha && namedTokens.size == 1 && isConsumerPersonalVpa(vpaLocal, vpaHandle)) {
                    return CategoryScore("people", "PERSON_vpa", "medium", "people")
                }
            } else if (isConsumerPersonalVpa(vpaLocal, vpaHandle)) {
                return CategoryScore("people", "PERSON_vpa", "medium", "people")
            }
        }

        if (weakCats.size == 1) {
            val only = weakCats.first()
            return CategoryScore(only, "KEYWORD_weak", "medium", only)
        }
        if (weakCats.size > 1) {
            return CategoryScore("uncategorised", "KW_conflict", "low", null)
        }

        return CategoryScore("uncategorised", "NONE", "low", lowSuggestion)
    }

    private fun stripGatewayPrefix(text: String): String {
        var s = text.trim()
        repeat(3) {
            val nxt = GATEWAY_SEP_RE.replaceFirst(s, "").trim()
            if (nxt == s) return s
            s = nxt
        }
        return s
    }

    private fun isBusinessQrVpa(vpaLocal: String, vpaHandle: String): Boolean {
        if (vpaHandle.isEmpty()) return false
        if (businessQrHandleSubstrings.any { it in vpaHandle }) return true
        if (PHONEPE_QR_RE.matches(vpaLocal)) return true
        return businessQrPrefixes.any { vpaLocal.startsWith(it) }
    }

    private fun isConsumerPersonalVpa(vpaLocal: String, vpaHandle: String): Boolean {
        if (vpaLocal.isEmpty() || vpaHandle.isEmpty() || '*' in vpaLocal) return false
        if (isBusinessQrVpa(vpaLocal, vpaHandle)) return false
        if (vpaHandle !in consumerHandles) return false
        return MOBILE_LOCAL_RE.matches(vpaLocal) || PERSONAL_LOCAL_RE.matches(vpaLocal)
    }

    private fun matchBrand(
        namePhrase: String,
        nameTokens: List<String>,
        vpaWords: List<String>,
        nameCompact: String,
        vpaCompact: String,
    ): String? {
        val padded = " $namePhrase "
        val exactSet = HashSet<String>(nameTokens.size + vpaWords.size + 2).apply {
            addAll(nameTokens)
            addAll(vpaWords)
            if (nameCompact.isNotEmpty()) add(nameCompact)
            if (vpaCompact.isNotEmpty()) add(vpaCompact)
        }
        val compacts = ArrayList<String>(2).apply {
            if (nameCompact.isNotEmpty()) add(nameCompact)
            if (vpaCompact.isNotEmpty()) add(vpaCompact)
        }
        val allPlusCompacts = ArrayList<String>(nameTokens.size + vpaWords.size + compacts.size).apply {
            addAll(nameTokens)
            addAll(vpaWords)
            addAll(compacts)
        }

        val best = HashMap<Int, MutableSet<String>>()
        for ((phrase, compact, slug) in brandEntries) {
            var hit = " $phrase " in padded || compact in exactSet
            if (!hit && compact.length >= 6) {
                hit = allPlusCompacts.any { w -> w.startsWith(compact) } ||
                    (compact.length >= 7 && (nameTokens.any { compact in it } || vpaWords.any { compact in it }))
            } else if (!hit && compact.length == 5) {
                hit = compacts.any { c -> c.startsWith(compact) }
            }
            if (hit) {
                best.getOrPut(compact.length) { HashSet() }.add(slug)
            }
        }
        if (best.isEmpty()) return null
        val maxLen = best.keys.max()
        val topSlugs = best[maxLen] ?: return null
        return if (topSlugs.size == 1) topSlugs.first() else null
    }

    companion object {
        private val VPA_RE = Regex("[a-z0-9._*-]+@[a-z0-9.-]+", RegexOption.IGNORE_CASE)
        private val ALNUM_RE = Regex("[a-z0-9]+")
        private val ALPHA_RE = Regex("[a-z]+")
        private val PHONEPE_QR_RE = Regex("^q\\d{4,}$")
        private val MOBILE_LOCAL_RE = Regex("^(?:91)?[6-9]\\d{9}$")
        private val PERSONAL_LOCAL_RE = Regex("^(?=.*[a-z])[a-z0-9._-]{3,}$")
        private val TRAILING_STORE_RE = Regex("(?:^|\\s)(?:store|branch|unit|no|#)?\\s*\\d{1,5}$")
        private val GATEWAY_SEP_RE = Regex(
            "^(?:(?:rzp|paytmqr|bharatpe|bqr)(?:[\\s*_/-]+|(?=[a-z0-9]))|" +
                "(?:razorpay|pinelabs|cashfree|juspay|billdesk|ccavenue|payu|" +
                "pos|ecom|instamojo|easebuzz|mswipe|ezetap|phonepe|gpay|yespay|fbpe|bil|pyu)[\\s*_/-]+)",
            RegexOption.IGNORE_CASE,
        )
        private val BOOST_SLUGS = listOf("subscriptions", "bills_recharges")
        private val BUSINESS_CHANNELS = setOf("card", "credit_card", "debit_card", "autopay", "nach")

        val DISPLAY_NAMES: Map<String, String> = mapOf(
            "food_drinks" to "Food & Drinks",
            "groceries" to "Groceries",
            "travel" to "Travel",
            "shopping" to "Shopping",
            "bills_recharges" to "Bills & Recharges",
            "subscriptions" to "Subscriptions",
            "health" to "Health",
            "personal_care" to "Personal Care",
            "entertainment" to "Entertainment",
            "education" to "Education",
            "rent_hostel" to "Rent & Hostel",
            "emi_loans" to "EMI & Loans",
            "investments" to "Investments",
            "gifts_donations" to "Gifts & Donations",
            "people" to "People",
            "cash" to "Cash",
            "card_bill" to "Card bill",
            "fees_charges" to "Fees & Charges",
            "other" to "Other",
            "uncategorised" to "Uncategorised",
        )

        fun displayName(slug: String?): String? = slug?.let { DISPLAY_NAMES[it] }

        @Suppress("UNCHECKED_CAST")
        fun fromJson(jsonText: String): CategoryEngine {
            val root = MiniJson.parse(jsonText) as Map<String, Any?>
            val version = root["version"] as? String ?: "categorise-2.0.0"
            val scoreThreshold = (root["score_threshold"] as? Number)?.toInt() ?: 3
            val marginThreshold = (root["margin_threshold"] as? Number)?.toInt() ?: 2

            fun strList(key: String): List<String> =
                ((root[key] as? List<*>) ?: emptyList<Any?>())
                    .mapNotNull { (it as? String)?.lowercase(Locale.ROOT)?.trim() }
                    .filter { it.isNotEmpty() }

            fun strMap(key: String): Map<String, String> =
                ((root[key] as? Map<*, *>) ?: emptyMap<Any?, Any?>())
                    .entries
                    .mapNotNull { (k, v) ->
                        val ks = (k as? String)?.lowercase(Locale.ROOT)?.trim()
                        val vs = v as? String
                        if (ks != null && vs != null) ks to vs else null
                    }
                    .toMap()

            val brandEntries = ArrayList<BrandEntry>()
            val rawBrands = root["brands"] as? Map<*, *> ?: emptyMap<Any?, Any?>()
            for ((slugObj, namesObj) in rawBrands) {
                val slug = slugObj as? String ?: continue
                val names = namesObj as? List<*> ?: continue
                for (nameObj in names) {
                    val name = (nameObj as? String)?.lowercase(Locale.ROOT) ?: continue
                    val tokens = ALNUM_RE.findAll(name).map { it.value }.toList()
                    if (tokens.isEmpty()) continue
                    val phrase = tokens.joinToString(" ")
                    val compact = tokens.joinToString("")
                    brandEntries.add(BrandEntry(phrase, compact, slug))
                }
            }

            val stemMap = HashMap<String, MutableMap<String, Int>>()
            val rawStems = root["stems"] as? Map<*, *> ?: emptyMap<Any?, Any?>()
            for ((slugObj, wordsObj) in rawStems) {
                val slug = slugObj as? String ?: continue
                val words = wordsObj as? Map<*, *> ?: continue
                for ((wordObj, weightObj) in words) {
                    val word = (wordObj as? String)?.lowercase(Locale.ROOT)?.trim() ?: continue
                    val weight = (weightObj as? Number)?.toInt() ?: continue
                    if (word.isNotEmpty()) {
                        stemMap.getOrPut(word) { HashMap() }[slug] = weight
                    }
                }
            }

            val weakWords = HashMap<String, String>()
            val rawWeak = root["weak_words"] as? Map<*, *> ?: emptyMap<Any?, Any?>()
            for ((slugObj, wordsObj) in rawWeak) {
                val slug = slugObj as? String ?: continue
                val words = wordsObj as? List<*> ?: continue
                for (wordObj in words) {
                    val word = (wordObj as? String)?.lowercase(Locale.ROOT)?.trim() ?: continue
                    if (word.isNotEmpty()) weakWords[word] = slug
                }
            }

            val structural = strMap("structural_signals").entries
                .map { it.key to it.value }
                .sortedByDescending { it.first.length }

            val prefixStems = strMap("prefix_stems").entries
                .map { it.key to it.value }
                .sortedByDescending { it.first.length }

            return CategoryEngine(
                version = version,
                scoreThreshold = scoreThreshold,
                marginThreshold = marginThreshold,
                stopWords = strList("stop_words").toHashSet(),
                businessQrPrefixes = strList("business_qr_prefixes"),
                businessQrHandleSubstrings = strList("business_qr_handle_substrings"),
                consumerHandles = strList("consumer_handles").toHashSet(),
                honorifics = strList("honorifics").toHashSet(),
                notPersonWords = strList("not_person_words").toHashSet(),
                channelRules = strMap("channel_rules"),
                hintRules = strMap("hint_rules"),
                structuralSignals = structural,
                brandEntries = brandEntries,
                stems = stemMap,
                weakWords = weakWords,
                prefixStems = prefixStems,
            )
        }
    }
}
