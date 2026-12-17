package app.flashexpense.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * On a phone or emulator only (`gradlew connectedDebugAndroidTest`): the structured SQLite queue
 * (zero raw SMS storage) and the Keystore-sealed token.
 */
@RunWith(AndroidJUnit4::class)
class DeviceStorageTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    @Before
    fun clean() {
        SmsQueue(context).clear()
        Store(context).wipe()
    }

    private fun ev(hash: String, ms: Long) = QueuedEvent(
        clientEventHash = hash,
        source = "sms",
        origin = "inbox",
        bank = "HDFC",
        templateId = "H01",
        parserVersion = "hdfc-1.3.0",
        type = "debit",
        direction = "debit",
        amountPaise = 100L,
        accountLast4 = "0001",
        channel = "upi",
        counterpartyRaw = "TEST SHOP",
        reference = null,
        utrNorm = null,
        balancePaise = null,
        txnTimeUtc = Wire.isoUtc(ms),
        timeInferred = true,
        receivedAtUtc = Wire.isoUtc(ms),
        receivedMs = ms,
    )

    @Test
    fun theQueueStoresStructuredEventsAndTracksUploadedPermanently() {
        val queue = SmsQueue(context)
        val a = ev("hash-a", 2_000L)
        val b = ev("hash-b", 1_000L)
        assertEquals(2, queue.addReadyEvents(listOf(a, b)))
        assertEquals(0, queue.addReadyEvents(listOf(a)))
        assertEquals(2 to 0, queue.counts())
        assertEquals(listOf(b, a), queue.nextBatch())
        queue.markUploaded(listOf(b))
        assertEquals(listOf(a), queue.nextBatch())
        assertEquals(0, queue.addReadyEvents(listOf(b))) // permanently in uploaded_events
        assertTrue(queue.recordQuickAction("hash-a", "payback_yes")) // attached in-place
        assertEquals("payback_yes", queue.nextBatch().first().quickAction)
        assertEquals(false, queue.recordQuickAction("hash-b", "payback_no")) // queued in pending_actions
        assertEquals(1, queue.pendingActions().size)
        queue.clear()
        assertEquals(0 to 0, queue.counts())
    }

    @Test
    fun theTokenIsSealedAndWipedOnSignOut() {
        val store = Store(context)
        val id = store.deviceId
        store.saveToken("TEST-TOKEN-0123456789", "https://api.example.invalid", "test-user")
        assertEquals("TEST-TOKEN-0123456789", store.token())
        assertTrue(store.connected)
        val raw = context.getSharedPreferences("flash", 0).getString("token_sealed", "")!!
        assertTrue("TEST-TOKEN" !in raw)
        store.wipe()
        assertNull(store.token())
        assertEquals(id, store.deviceId)
    }
}
