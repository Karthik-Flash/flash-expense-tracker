package app.flashexpense.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationManagerCompat

/**
 * Non-exported receiver for one-tap notification actions ("Paid back" / "Transfer" / "Ignore").
 * Cancels the notification immediately without launching MainActivity or waking the WebView,
 * records the action durably in SmsQueue (attached to the pending event if not yet uploaded,
 * or queued in pending_actions for POST /api/v1/ingest/actions), and triggers WorkManager sync.
 */
class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_QUICK_ANSWER) return
        val eventHash = intent.getStringExtra(EXTRA_EVENT_HASH)?.takeIf { it.isNotBlank() } ?: return
        val quickAction = intent.getStringExtra(EXTRA_QUICK_ACTION)?.takeIf { it in VALID_ACTIONS } ?: return
        val notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1)
        if (notifId > 0) {
            NotificationManagerCompat.from(context).cancel(notifId)
        }
        val queue = SmsQueue(context)
        val attached = queue.recordQuickAction(eventHash, quickAction)
        queue.log("quick_action", "$quickAction (${if (attached) "attached" else "queued"})")
        Work.upload(context, "quick_action")
    }

    companion object {
        const val ACTION_QUICK_ANSWER = "app.flashexpense.android.QUICK_ANSWER"
        const val EXTRA_EVENT_HASH = "flash_event_hash"
        const val EXTRA_QUICK_ACTION = "flash_quick_action"
        const val EXTRA_NOTIF_ID = "flash_notif_id"
        const val PAYBACK_YES = "payback_yes"
        const val PAYBACK_NO = "payback_no"
        const val IGNORE = "ignore"
        val VALID_ACTIONS = setOf(PAYBACK_YES, PAYBACK_NO, IGNORE)
    }
}
