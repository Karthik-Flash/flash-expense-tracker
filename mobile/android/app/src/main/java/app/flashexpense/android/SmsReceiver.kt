package app.flashexpense.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Telephony
import app.flashexpense.android.parser.ParseOutcome

/**
 * Live SMS receiver (Dual-SIM safe). Bank messages are parsed strictly ON-DEVICE using
 * ParserEngine; raw SMS text is discarded in memory and NEVER written to SQLite or uploaded.
 * Only structured parsed transaction fields are queued into SmsQueue for background sync.
 */
class SmsReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
        val store = Store(context)
        if (store.user == null || store.cursorMs == null) return // Bank SMS was never set up
        val parts = Telephony.Sms.Intents.getMessagesFromIntent(intent) ?: return
        val subId = intent.getIntExtra("subscription", intent.getIntExtra("android.telephony.extra.SUBSCRIPTION_INDEX", -1))
        val engine = Sync.engine(context)
        val senders = engine.senders
        val now = System.currentTimeMillis()
        val queue = SmsQueue(context)
        val cores = mutableListOf<String>()

        // Dual-SIM safe grouping: keep multipart SMS together per (sender address, SIM subId).
        val grouped = parts.filterNotNull().groupBy { (it.originatingAddress ?: "") to subId }
        for ((key, pieces) in grouped) {
            val address = key.first
            if (senders.bankOf(address) == null) continue
            val body = pieces.joinToString("") { it.messageBody ?: "" }
            if (!senders.accepts(address, body) || !Wire.sendable(address, body)) continue
            val outcome = engine.parseMessage(address, body, now)
            if (outcome !is ParseOutcome.Parsed || !outcome.event.isMoney) continue
            val core = SenderRules.parseSender(address).first
            val queued = queue.enqueueParsedSms(
                senderCore = core,
                body = body,
                parsed = outcome.event,
                receivedMs = now,
                origin = "live",
                notify = true,
                nowMs = now,
            )
            if (queued != null) {
                cores += core
                Notify.postInstant(context, queue, queued)
            }
        }
        if (cores.isEmpty()) return
        store.lastSmsSeenMs = now
        queue.log("sms_live", cores.joinToString(",")) // bank sender codes only
        Work.upload(context, "live")
    }
}
