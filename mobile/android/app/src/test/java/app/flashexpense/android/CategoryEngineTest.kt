package app.flashexpense.android

import app.flashexpense.android.parser.CategoryEngine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 100% Python <-> Kotlin parity tests for Pan-India Zero-ML Auto-Categorisation (`categorise-2.0.0`).
 * Runs the exact same 125-case shared fixture (`backend/tests/fixtures/categorise_v2.json`) and
 * rulebook (`shared/rules/categorise_v2.json`) used by `backend/tests/test_categorise_v2.py`.
 */
class CategoryEngineTest {
    private val engine = CategoryEngine.fromJson(Fixtures.text("shared/rules/categorise_v2.json"))

    @Test
    @Suppress("UNCHECKED_CAST")
    fun sharedGoldenCorpusMatchesPython100Percent() {
        val root = MiniJson.parse(Fixtures.text("backend/tests/fixtures/categorise_v2.json")) as Map<String, Any?>
        val cases = root["cases"] as List<Map<String, Any?>>
        assertTrue("expected >= 120 golden cases, got ${cases.size}", cases.size >= 120)

        val failures = ArrayList<String>()
        for (c in cases) {
            val id = c["id"] as String
            val counterparty = c["counterparty"] as? String
            val channel = c["channel"] as? String
            val hints = ((c["hints"] as? List<*>) ?: emptyList<Any?>()).mapNotNull { it as? String }
            val direction = (c["direction"] as? String) ?: "debit"
            val want = c["want"] as String
            val wantConf = c["confidence"] as String

            val got = engine.score(
                counterpartyRaw = counterparty,
                channel = channel,
                hints = hints,
                direction = direction,
            )
            if (got.category != want || got.confidence != wantConf) {
                failures.add("$id ($counterparty): want=($want,$wantConf) got=(${got.category},${got.confidence},${got.rule})")
            }
        }
        assertEquals(emptyList<String>(), failures)
    }

    @Test
    fun businessQrNeverBecomesPeopleAndSuggestedChipWorks() {
        val qr = engine.score("Ramesh Kumar paytmqr281005050101@paytm")
        assertEquals("uncategorised", qr.category)
        assertEquals("low", qr.confidence)

        val conflict = engine.score("SHARMA PHARMACY AND BAKERY")
        assertEquals("uncategorised", conflict.category)
        assertEquals("KW_conflict", conflict.rule)
        assertTrue("expected suggested category on conflict", conflict.suggested != null)
    }

    @Test
    fun displayNameCoversAllCategories() {
        assertEquals("Food & Drinks", CategoryEngine.displayName("food_drinks"))
        assertEquals("Bills & Recharges", CategoryEngine.displayName("bills_recharges"))
        assertEquals("Groceries", CategoryEngine.displayName("groceries"))
        assertEquals("People", CategoryEngine.displayName("people"))
    }
}
